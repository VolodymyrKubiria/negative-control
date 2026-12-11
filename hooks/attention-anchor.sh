#!/usr/bin/env bash
# negative-control · https://github.com/VolodymyrKubiria/negative-control
# Copyright 2026 Volodymyr Kubiria
# SPDX-License-Identifier: Apache-2.0
# attention-anchor — a gate on the axis no other hook watches.
#
# THE FAILURE MODE IT EXISTS FOR
#   The model states a verdict in prose ("never happened", "eight defects", "the
#   code drifted from the comment") or picks a next step without checking it
#   against anything. No tool call happens. So every PreToolUse hook you have is
#   silent BY CONSTRUCTION — they all sit on Edit|Write|Bash and judge the
#   content of an EDIT. Nothing judges a SENTENCE.
#
# WHY UserPromptSubmit
#   It is the only event that precedes REASONING rather than action. The anchor
#   lands in context before the first sentence of a verdict is composed.
#
# CONTRACT
#   Never blocks, never fails the turn. stdout only, always exit 0.
#
# CONFIGURATION
#   config/anchor.md         the text injected on every prompt (keep it SHORT)
#   config/anchor-full.md    extra text injected only on trigger words (optional)
#   config/anchor.triggers   ERE regex, one per line, matched case-insensitively
#                            against the user's prompt (optional)
#   Override the directory with NC_CONFIG_DIR.
#
# A NOTE ON HONESTY
#   This hook is a NOTE-level control, not a proven one. The probes below show it
#   is ALIVE and that escalation is CONDITIONAL. They do not show that it changes
#   behaviour on the hundredth turn. An alarm that fires every single time
#   desensitises exactly as thoroughly as one that never fires. If you adopt this,
#   measure two numbers periodically: how often it fired, and how often it
#   actually changed a step. A second number of zero, twice running, means it has
#   become wallpaper — narrow the triggers or drop it.
#
# CONTROLS
#   bash hooks/attention-anchor.sh --self-test

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="${NC_CONFIG_DIR:-$HERE/../config}"

ANCHOR_FILE="$CONFIG_DIR/anchor.md"
FULL_FILE="$CONFIG_DIR/anchor-full.md"
TRIGGER_FILE="$CONFIG_DIR/anchor.triggers"

# blind:off — the controls themselves are not detection logic (scripts/blind.mjs)
# ── controls ────────────────────────────────────────────────────────────────
if [[ "${1:-}" == "--self-test" ]]; then
  fail=0
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  printf 'ANCHOR-MARKER base line\n' > "$tmp/anchor.md"
  printf 'FULL-MARKER escalated block\n'  > "$tmp/anchor-full.md"
  printf 'audit|prove\n' > "$tmp/anchor.triggers"
  run() { printf '%s' "$1" | NC_CONFIG_DIR="$tmp" bash "$0"; }

  # ① the base anchor prints on any input
  out="$(run '{"prompt":"do something"}')"
  grep -q "ANCHOR-MARKER" <<<"$out" || { echo "🔴 ① base anchor did not print"; fail=1; }

  # ② escalation fires on a trigger word
  esc="$(run '{"prompt":"please audit this"}')"
  grep -q "FULL-MARKER" <<<"$esc" || { echo "🔴 ② escalation did not fire on a trigger"; fail=1; }

  # ③ NEGATIVE CONTROL: without a trigger the escalated block must NOT appear.
  #    Without this, a hook that always prints everything would pass ① and ②.
  #    Anchor the grep to a marker UNIQUE to the escalated block — an earlier
  #    version of this control grepped for a string the base anchor also carried,
  #    so the control could not fail even in principle.
  grep -q "FULL-MARKER" <<<"$out" && { echo "🔴 ③ escalated block printed with no trigger"; fail=1; }

  # ④ NEGATIVE CONTROL: a trigger-shaped word that is not in the trigger list
  #    must stay silent — proves matching is by list, not by "any long word".
  noesc="$(run '{"prompt":"refactor the parser"}')"
  grep -q "FULL-MARKER" <<<"$noesc" && { echo "🔴 ④ escalation fired on a non-trigger"; fail=1; }

  # ⑤ malformed and empty input must not kill the turn
  printf 'not json' | NC_CONFIG_DIR="$tmp" bash "$0" >/dev/null 2>&1 \
    || { echo "🔴 ⑤ hook died on non-JSON"; fail=1; }
  printf '' | NC_CONFIG_DIR="$tmp" bash "$0" >/dev/null 2>&1 \
    || { echo "🔴 ⑤ hook died on empty input"; fail=1; }

  # ⑥ VACUUM CONTROL: with no config present at all the hook prints nothing and
  #    still exits 0. A hook that invented output from an absent config would be
  #    reporting on a corpus it never read.
  empty="$(mktemp -d)"
  vac="$(printf '%s' '{"prompt":"audit"}' | NC_CONFIG_DIR="$empty" bash "$0")"
  [[ -z "$vac" ]] || { echo "🔴 ⑥ produced output with no config: $vac"; fail=1; }
  rm -rf "$empty"

  # ⑦ A trigger list without the escalation file: the base anchor prints and
  #    nothing else — not on stdout, not as an error on stderr. Blinding the
  #    check for that file went unnoticed until this control (blind.mjs,
  #    2026-12-11).
  part="$(mktemp -d)"
  cp "$tmp/anchor.md" "$tmp/anchor.triggers" "$part/"
  err="$(printf '%s' '{"prompt":"please audit this"}' | NC_CONFIG_DIR="$part" bash "$0" 2>&1 >/dev/null)"
  outp="$(printf '%s' '{"prompt":"please audit this"}' | NC_CONFIG_DIR="$part" bash "$0" 2>/dev/null)"
  [[ -z "$err" && "$outp" == "ANCHOR-MARKER base line" ]] \
    || { echo "🔴 ⑦ a missing escalation file leaked: ${err:-$outp}"; fail=1; }
  rm -rf "$part"

  # ⑧ The config is found next to the hook when nothing overrides it — the
  #    lookup every plugin and vendored install relies on.
  mkdir -p "$tmp/install/hooks" "$tmp/install/config"
  cp "$0" "$tmp/install/hooks/attention-anchor.sh"
  cp "$tmp/anchor.md" "$tmp/install/config/anchor.md"
  dflt="$(printf '%s' '{"prompt":"x"}' | env -u NC_CONFIG_DIR bash "$tmp/install/hooks/attention-anchor.sh")"
  grep -q "ANCHOR-MARKER" <<<"$dflt" || { echo "🔴 ⑧ the config next to the hook was not found"; fail=1; }

  if [[ $fail -eq 0 ]]; then
    echo "✅ attention-anchor — 8/8 controls pass, hook may be trusted for this run"
  else
    echo "❌ attention-anchor UNSOUND — do not trust it"
  fi
  exit $fail
fi
# blind:on

# ── runtime ─────────────────────────────────────────────────────────────────
[[ -f "$ANCHOR_FILE" ]] || exit 0

payload="$(cat 2>/dev/null || true)"  # blind:skip — equivalent: reading stdin does not fail in a hook; the fallback only guards a closed stdin
prompt="$(printf '%s' "$payload" | python3 -c \
  'import sys,json
try:
    print((json.load(sys.stdin) or {}).get("prompt","") or "")
except Exception:
    print("")' 2>/dev/null || printf '')"  # blind:skip — equivalent: without python3 both forms leave the prompt empty

cat "$ANCHOR_FILE"

if [[ -f "$FULL_FILE" && -f "$TRIGGER_FILE" ]]; then
  # Triggers are one ERE per line; blank lines and # comments ignored.
  pattern="$(grep -vE '^\s*(#|$)' "$TRIGGER_FILE" 2>/dev/null | paste -sd'|' -)"
  if [[ -n "$pattern" ]] && printf '%s' "$prompt" | grep -qiE "$pattern" 2>/dev/null; then
    cat "$FULL_FILE"
  fi
fi

exit 0
