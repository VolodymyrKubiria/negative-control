#!/usr/bin/env bash
# negative-control · https://github.com/VolodymyrKubiria/negative-control
# Copyright 2026 Volodymyr Kubiria
# SPDX-License-Identifier: Apache-2.0
# critical-path-guard — a stop-cock on files that have been broken quietly before.
#
# THE FAILURE MODE IT EXISTS FOR
#   Some code paths are load-bearing in a way the test suite does not express:
#   an invariant chain, a migration ladder, a security boundary. An agent editing
#   them "helpfully" does not look reckless in the diff — it looks like cleanup.
#   In the project this came from, one such chain was broken twice by silent
#   edits before this hook existed.
#
# WHAT IT DOES
#   Escalates any touch of a configured path into permissionDecision="ask" with
#   an alarm message. This is NOT a ban. It is a deliberate pause: the human
#   confirms, and the model gets told why this file is different.
#
# BOTH ENTRANCES
#   Reads tool_input.file_path AND the text of a Bash command. A guard that only
#   watches file_path is bypassed by `sed -i`, `tee`, a heredoc, or a redirect —
#   and those are exactly what an agent reaches for when Edit feels awkward.
#
# THE ECONOMY OF AN ALARM
#   Talking ABOUT a file is not editing it. Commit messages, `git log/diff/show`
#   and grep output mention paths by construction. An alarm that fires on those
#   desensitises exactly as fast as one that never fires — so reading commands
#   are excluded, and the Bash branch requires a POSITIVE sign of writing.
#
# CONFIGURATION
#   config/critical-paths.json
#     {
#       "reason": "text shown to the model when the guard fires",
#       "paths":  ["FileOne.kt", "src/core/**/Ledger.ts", "migrations/"]
#     }
#   Override the directory with NC_CONFIG_DIR.
#
# CONTROLS
#   bash scripts/probe.sh critical-path-guard
#   bash scripts/probe.sh critical-path-guard --mutate

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${NC_CONFIG_DIR:-$HERE/../config}"
CONF="$CONFIG_DIR/critical-paths.json"

# blind:off — the controls themselves are not detection logic (scripts/blind.mjs)
# ── controls ────────────────────────────────────────────────────────────────
# Must run before stdin is read, or --self-test would block waiting for input.
if [ "${1:-}" = "--self-test" ]; then
  command -v jq >/dev/null 2>&1 || { echo "🔴 self-test needs jq"; exit 1; }
  fail=0
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  run() { printf '%s' "$2" | NC_CONFIG_DIR="$1" bash "$0"; }

  printf '{"reason":"t","paths":["src/core/Ledger.ts"]}\n' > "$tmp/critical-paths.json"
  mkdir -p "$tmp/blind"
  printf '{"reason":"t","paths":[]}\n' > "$tmp/blind/critical-paths.json"

  edit_protected='{"tool_input":{"file_path":"/repo/src/core/Ledger.ts"}}'
  edit_ordinary='{"tool_input":{"file_path":"/repo/src/ui/Button.tsx"}}'

  # ① POSITIVE: a config that parses to zero paths must SAY it is blind.
  out="$(run "$tmp/blind" "$edit_protected")"
  printf '%s' "$out" | grep -q "UNSOUND" \
    || { echo "🔴 ① blind config did not announce itself"; fail=1; }

  # ② NEGATIVE CONTROL on ①: a healthy config must never claim to be blind.
  #    Without this, a hook that shouts UNSOUND unconditionally would pass ①.
  out="$(run "$tmp" "$edit_protected")"
  printf '%s' "$out" | grep -q "UNSOUND" \
    && { echo "🔴 ② healthy config wrongly reported UNSOUND"; fail=1; }

  # ③ The blind branch must not swallow the hook's real job: with a healthy
  #    config the protected path still raises the ordinary alarm. Anchored to
  #    the alarm text, not to "some output" — ① and ② both produce output too.
  printf '%s' "$out" | grep -q "attempted change to a protected path" \
    || { echo "🔴 ③ protected path no longer raises the alarm"; fail=1; }

  # ④ Specificity: an ordinary file stays silent under a healthy config.
  [ -z "$(run "$tmp" "$edit_ordinary")" ] \
    || { echo "🔴 ④ ordinary file produced output"; fail=1; }

  # ⑤ The config is found next to the hook when nothing overrides it — the
  #    lookup every plugin and vendored install relies on. probe always passes
  #    NC_CONFIG_DIR, so until this control the default path went unwatched:
  #    blind.mjs broke it and every control stayed green (2026-12-11).
  mkdir -p "$tmp/install/hooks" "$tmp/install/config"
  cp "$0" "$tmp/install/hooks/critical-path-guard.sh"
  cp "$tmp/critical-paths.json" "$tmp/install/config/critical-paths.json"
  printf '%s' "$edit_protected" | env -u NC_CONFIG_DIR bash "$tmp/install/hooks/critical-path-guard.sh" \
    | grep -q "attempted change to a protected path" \
    || { echo "🔴 ⑤ the config next to the hook was not found"; fail=1; }

  [ $fail -eq 0 ] \
    && echo "✅ critical-path-guard — 5/5 controls pass" \
    || echo "❌ critical-path-guard UNSOUND — do not trust its silence"
  exit $fail
fi
# blind:on

[ -f "$CONF" ] || exit 0
command -v jq >/dev/null 2>&1 || exit 0

input="$(cat 2>/dev/null)"
fp="$(printf '%s' "$input" | jq -r '.tool_input.file_path // empty' 2>/dev/null)"
cmd="$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)"
[ -z "$fp" ] && [ -z "$cmd" ] && exit 0

# A positive sign that this command WRITES. Everything downstream keys off it.
WRITE_SIGN="(sed[[:space:]]+-i|tee[[:space:]]|>>?[[:space:]]*[^[:space:]|]|python3?[[:space:]]|node[[:space:]]|<<[[:space:]]*'?[A-Z]|mv[[:space:]]|cp[[:space:]]|rm[[:space:]])"

# Git plumbing is excluded unconditionally: commit messages and diffs name paths
# by construction, and an alarm on those desensitises as fast as one that never
# fires. This is how the original version of this hook first embarrassed itself.
if [ -n "$cmd" ] && printf '%s' "$cmd" \
   | grep -qE 'git[[:space:]]+(commit|log|diff|show|status|add|blame)|commit[[:space:]]+-[mF]' 2>/dev/null; then
  exit 0
fi

# No amnesty for "reading" commands. Until 0.8.0 a block here let through any
# command that opened with cat/grep/ls… and carried no write sign. It could not
# change one outcome — the Bash branch below needs a write sign too — and
# blind.mjs showed it: every blinding of that block went unnoticed. Its history
# is still the lesson: an earlier version excused any command *starting with*
# cat, so `cat <<EOT > protected.ts`, a full overwrite, passed in silence. Found
# by this repository's own probe, on its first run, before the hook had shipped.

# Build one ERE from the configured paths. Globs collapse to a coarse substring:
# a false positive costs a line of text, a miss costs trust.
names="$(jq -r '.paths[]?' "$CONF" 2>/dev/null \
  | sed 's#\*\*/##g; s#\*##g; s#[.]#\\.#g' \
  | grep -v '^$' | paste -sd'|' -)"

# 🔴 ARMED BUT BLIND — the one state this hook must never keep to itself.
#
# The config exists and jq works, yet the parse produced nothing to match on.
# Every check below would then compare against an empty pattern and pass, and
# the resulting silence is byte-identical to "no protected path was touched".
# That is the exact failure this repository is about, occurring inside the
# repository's own guard.
#
# Missing config or missing jq stay silent by design (documented above): those
# mean "not installed here". This is different — installed, running, and unable
# to see. Added 2026-08-16, after an audit tool elsewhere printed a green
# verdict for two days while its own self-test said it was unsound: the controls
# existed, but only in a mode nobody runs.
#
# Deliberately NOT throttled. A repeated alarm desensitises — but this one stops
# the moment the config is fixed, so its noise has an off switch that a false
# alarm does not.
if [ -z "$names" ]; then
  jq -n --arg c "$CONF" '{
    systemMessage: ("🔴 critical-path-guard UNSOUND — " + $c + " parsed to zero paths. The guard is armed but blind: it will stay silent on every protected path. Fix the config or remove the hook.")
  }' 2>/dev/null
  exit 0
fi

reason="$(jq -r '.reason // "This path is protected by critical-path-guard."' "$CONF" 2>/dev/null)"

hit=""
if [ -n "$fp" ] && printf '%s' "$fp" | grep -qE "($names)" 2>/dev/null; then
  hit="$fp"
# Bash branch: the path must appear AND a positive write-sign must appear.
elif [ -n "$cmd" ] \
   && printf '%s' "$cmd" | grep -qE "($names)" 2>/dev/null \
   && printf '%s' "$cmd" | grep -qE "$WRITE_SIGN" 2>/dev/null; then
  hit="bash → $cmd"
fi

[ -z "$hit" ] && exit 0

msg="🚨 critical-path-guard: you are touching a protected path — $hit

$reason

Before changing it: (1) read the comments in the file and whatever rule document
explains why it is protected; (2) diff it against the last known-good tag;
(3) the guarding tests must stay green WITHOUT editing the tests themselves;
(4) if the change is genuinely needed, say out loud what you are changing and why
BEFORE making it."

jq -n --arg r "$msg" --arg f "$hit" '{
  systemMessage: ("critical-path-guard: attempted change to a protected path — " + $f),
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "ask",
    permissionDecisionReason: $r,
    additionalContext: $r
  }
}' 2>/dev/null || exit 0  # blind:skip — unreachable: jq -n fails only if jq is broken; a missing jq exits at the top
