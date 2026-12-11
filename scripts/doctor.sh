#!/usr/bin/env bash
# negative-control · https://github.com/VolodymyrKubiria/negative-control
# Copyright 2026 Volodymyr Kubiria
# SPDX-License-Identifier: Apache-2.0
# doctor — checks that this installation can actually do anything.
#
# WHY THIS EXISTS
#   Every guard here fails quiet and open: a missing dependency makes it silent
#   rather than broken. That is the right default for a hook — but it produces
#   exactly the silence this repository exists to distinguish from a clean result.
#
#   And there is a worse case. The shipped configs are EXAMPLES. They protect
#   `src/core/Ledger.ts`, a file that does not exist in your project. Install and
#   forget to edit them, and the guards run perfectly while guarding fiction.
#   Nothing complains. You get a green pipeline and zero protection.
#
#   Both failures look identical to a working install. So: check once, explicitly.
#
# USAGE
#   bash scripts/doctor.sh              check this installation
#   bash scripts/doctor.sh --self-test  prove the doctor can still see
#
# EXIT
#   0 — usable   ·   1 — something is broken or still guarding fiction

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_DIR="${NC_CONFIG_DIR:-$ROOT/config}"

# Strings that appear ONLY in the shipped example configs. If one of these is
# still present, the config has not been adapted.
#
# 🔴 These must stay in step with config/. A control in --self-test asserts that
#    every marker below really does appear in the shipped examples — so if an
#    example is reworded and this list is not, the doctor goes red instead of
#    silently losing the ability to detect an unedited install.
PLACEHOLDERS=(
  "src/core/Ledger.ts"
  "SecurityRules.kt"
  "docs/ARCHITECTURE.md"
  "session-b"
)

ok=0; bad=0; warn=0
say_ok()   { echo "   ✅ $1"; ok=$((ok+1)); }
say_bad()  { echo "   ❌ $1"; bad=$((bad+1)); }
say_warn() { echo "   🟡 $1"; warn=$((warn+1)); }

# ── the two checks worth testing, written as functions so they can be ─────────
# ── exercised against fixtures rather than only against the real tree ─────────

# has_placeholder <config-dir> -> prints the first marker found, exit 0 if found
has_placeholder() {
  local dir="$1" m
  for m in "${PLACEHOLDERS[@]}"; do
    if grep -rqF "$m" "$dir" 2>/dev/null; then printf '%s' "$m"; return 0; fi
  done
  return 1
}

# dep_present <command> -> exit 0 if runnable
dep_present() { command -v "$1" >/dev/null 2>&1; }

# blind:off — the controls themselves are not detection logic (scripts/blind.mjs)
# ── controls ────────────────────────────────────────────────────────────────
if [[ "${1:-}" == "--self-test" ]]; then
  fail=0
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

  # ① coupling: every marker must really exist in the shipped examples.
  #    Without this the list silently rots and the doctor stops detecting.
  for m in "${PLACEHOLDERS[@]}"; do
    grep -rqF "$m" "$ROOT/config" 2>/dev/null \
      || { echo "🔴 ① marker «${m}» is not in config/ — the list has rotted"; fail=1; }
  done

  # ② positive: a config that still holds an example must be detected
  mkdir -p "$tmp/dirty"; printf 'paths: src/core/Ledger.ts\n' > "$tmp/dirty/x.json"
  has_placeholder "$tmp/dirty" >/dev/null \
    || { echo "🔴 ② unedited config not detected"; fail=1; }

  # ③ VACUUM: an adapted config must NOT be flagged. Without this, a detector
  #    that always reports "unedited" would pass ② and be useless.
  mkdir -p "$tmp/clean"; printf 'paths: app/billing/Invoice.kt\n' > "$tmp/clean/x.json"
  has_placeholder "$tmp/clean" >/dev/null \
    && { echo "🔴 ③ adapted config wrongly flagged as unedited"; fail=1; }

  # ④ VACUUM: an empty directory must not be flagged either
  mkdir -p "$tmp/empty"
  has_placeholder "$tmp/empty" >/dev/null \
    && { echo "🔴 ④ empty config dir wrongly flagged"; fail=1; }

  # ⑤ positive: a dependency that certainly exists is seen
  dep_present bash || { echo "🔴 ⑤ dep_present cannot see bash"; fail=1; }

  # ⑥ VACUUM: an invented dependency is not seen. Without this, a checker that
  #    always answers "present" would pass ⑤.
  dep_present zzz-no-such-command-15082026 \
    && { echo "🔴 ⑥ dep_present claims an invented command exists"; fail=1; }

  # ⑦–⑩ were added in 0.8.0. blind.mjs blinded this script against ①–⑥ and 33
  # of 36 blindings went unnoticed: those six test the two helpers, and nothing
  # tested the report built on them. These run the WHOLE report against
  # throwaway installs. The `claude` they meet is a stub placed first on PATH,
  # so the self-test never starts a real CLI, on any machine.
  mkinstall() {
    local d="$1" h
    mkdir -p "$d/hooks" "$d/scripts/lib" "$d/config" "$d/bin"
    cp "$0" "$d/scripts/doctor.sh"
    for h in attention-anchor critical-path-guard claim-guard; do
      printf '#!/usr/bin/env bash\nexit 0\n' > "$d/hooks/$h.sh"
    done
    printf '#!/usr/bin/env bash\n[ "${1:-}" = "--all" ] && [ -n "${FAKE_PROBE_FAILS:-}" ] && exit 1\nexit 0\n' > "$d/scripts/probe.sh"
    printf 'process.exit(0)\n' > "$d/scripts/lib/receipt.mjs"
    chmod +x "$d/hooks/"*.sh "$d/scripts/probe.sh"
    printf 'adapted anchor\n' > "$d/config/anchor.md"
    printf '{"reason":"r","paths":["app/billing/Invoice.kt"]}\n' > "$d/config/critical-paths.json"
    printf '| `app/billing/Invoice.kt` | me | 🔒 |\n' > "$d/config/claims.md"
    printf '#!/usr/bin/env bash\nprintf "%%s\\n" "${FAKE_PLUGIN_LIST:-}"\n' > "$d/bin/claude"
    chmod +x "$d/bin/claude"
  }
  report() { env -u NC_CONFIG_DIR PATH="$1/bin:$PATH" FAKE_PLUGIN_LIST="$2" FAKE_PROBE_FAILS="${3:-}" bash "$1/scripts/doctor.sh" 2>&1; }
  # The summary must count exactly the lines the report shows.
  counts_agree() {
    printf '%s' "$1" | grep -q "passed $(printf '%s\n' "$1" | grep -c '^   ✅') · warnings $(printf '%s\n' "$1" | grep -c '^   🟡') · problems $(printf '%s\n' "$1" | grep -c '^   ❌')"
  }
  has() { printf '%s' "$1" | grep -qF "$2"; }
  # What this machine lacks is a fact about the machine, not about the doctor.
  missing_bad=0; dep_present jq || missing_bad=1
  missing_warn=0; dep_present python3 || missing_warn=$((missing_warn+1)); dep_present node || missing_warn=$((missing_warn+1))

  # ⑦ a healthy install: usable, every section green, the counts honest
  mkinstall "$tmp/ok"
  out="$(report "$tmp/ok" "negative-control ✔ loaded")"; rc=$?
  { [[ $rc -eq $missing_bad ]] && counts_agree "$out" && has "$out" "problems $missing_bad" \
      && has "$out" "warnings $missing_warn" && has "$out" "✅ bash (" \
      && has "$out" "✅ hooks/claim-guard.sh" && has "$out" "✅ scripts/probe.sh" \
      && has "$out" "✅ config/claims.md" && has "$out" "✅ config has been adapted" \
      && has "$out" "✅ probe.sh --all passes" && has "$out" "✅ loads as a plugin"; } \
    || { echo "🔴 ⑦ a healthy install was not reported as healthy (exit $rc)"; fail=1; }
  if [[ $missing_bad -eq 0 ]]; then
    has "$out" "✅ installation is usable" || { echo "🔴 ⑦ verdict line missing"; fail=1; }
  fi
  if dep_present node; then
    has "$out" "✅ receipt.mjs --self-test passes" || { echo "🔴 ⑦ the receipt check did not run although node is here"; fail=1; }
  fi

  # ⑧ a broken install: each break named, the verdict NOT usable, exit 1
  mkinstall "$tmp/broken"
  rm "$tmp/broken/hooks/claim-guard.sh"
  printf '{"paths":["src/core/Ledger.ts"]}\n' > "$tmp/broken/config/critical-paths.json"
  out="$(report "$tmp/broken" "$(printf 'negative-control loaded with errors\nERR: duplicate hooks file')" 1)"; rc=$?
  { [[ $rc -eq 1 ]] && counts_agree "$out" && has "$out" "problems $((4 + missing_bad))" \
      && has "$out" "❌ hooks/claim-guard.sh missing" \
      && has "$out" "❌ config still contains the shipped EXAMPLE «src/core/Ledger.ts»" \
      && has "$out" "❌ probe.sh --all FAILS" && has "$out" "ERR: duplicate hooks file" \
      && has "$out" "❌ installation is NOT usable" && ! has "$out" "✅ installation is usable"; } \
    || { echo "🔴 ⑧ a broken install was not reported as broken (exit $rc)"; fail=1; }

  # ⑨ a degraded install: warnings only — named, counted, and still usable.
  #    Whether this file system can clear an executable bit at all is MEASURED
  #    first: under Git Bash on Windows a file that starts with #! stays
  #    executable whatever chmod says, so there the two "not executable"
  #    warnings cannot occur — and must not be invented either.
  mkinstall "$tmp/warn"
  chmod -x "$tmp/warn/hooks/critical-path-guard.sh" "$tmp/warn/scripts/probe.sh"
  xbit=1; [[ -x "$tmp/warn/scripts/probe.sh" ]] && xbit=0
  rm "$tmp/warn/config/claims.md"
  out="$(report "$tmp/warn" "some output this check does not recognise")"; rc=$?
  if [[ $xbit -eq 1 ]]; then
    { [[ $rc -eq $missing_bad ]] && counts_agree "$out" && has "$out" "warnings $((4 + missing_warn))" \
        && has "$out" "🟡 hooks/critical-path-guard.sh is not executable" \
        && has "$out" "🟡 scripts/probe.sh is not executable" && has "$out" "🟡 config/claims.md missing" \
        && has "$out" "🟡 could not determine plugin load status"; } \
      || { echo "🔴 ⑨ a degraded install was not reported as degraded (exit $rc)"; fail=1; }
  else
    echo "   ℹ️  ⑨ this file system cannot clear an executable bit: the two \"not executable\" warnings are not expected here"
    { [[ $rc -eq $missing_bad ]] && counts_agree "$out" && has "$out" "warnings $((2 + missing_warn))" \
        && ! has "$out" "is not executable" && has "$out" "🟡 config/claims.md missing" \
        && has "$out" "🟡 could not determine plugin load status"; } \
      || { echo "🔴 ⑨ a degraded install was not reported as degraded (exit $rc)"; fail=1; }
  fi

  # ⑩ no config directory at all is a problem, not a warning
  mkinstall "$tmp/noconf"
  rm -rf "$tmp/noconf/config"
  out="$(report "$tmp/noconf" "✔ loaded")"; rc=$?
  { [[ $rc -eq 1 ]] && has "$out" "❌ no config directory"; } \
    || { echo "🔴 ⑩ a missing config directory was not reported (exit $rc)"; fail=1; }

  if [[ $fail -eq 0 ]]; then
    echo "✅ doctor — 10/10 controls pass, its report may be trusted"
  else
    echo "❌ doctor UNSOUND — do not trust its report"
  fi
  exit $fail
fi
# blind:on

# ── the actual check ────────────────────────────────────────────────────────
echo "🩺 negative-control — install check"
echo

echo "── dependencies ──"
if dep_present bash; then say_ok "bash ($(bash --version | head -1 | sed 's/.*version //;s/ .*//'))"
else say_bad "bash not found"; fi

if dep_present jq; then say_ok "jq — required by critical-path-guard and claim-guard"
else say_bad "jq NOT FOUND — both guards will exit silently, which is indistinguishable from finding nothing. Install it: brew install jq"; fi

if dep_present python3; then say_ok "python3 — attention-anchor trigger words"
else say_warn "python3 missing — attention-anchor still prints its base text, but trigger-word escalation stops working"; fi

if dep_present node; then say_ok "node — needed only by scripts/lib/receipt.mjs"
else say_warn "node missing — the guards do not need it; only the receipt library does"; fi

echo
echo "── files ──"
for h in attention-anchor critical-path-guard claim-guard; do
  f="$ROOT/hooks/$h.sh"
  if [[ ! -f "$f" ]]; then say_bad "hooks/$h.sh missing"
  elif [[ ! -x "$f" ]]; then say_warn "hooks/$h.sh is not executable — run: chmod +x hooks/*.sh"
  else say_ok "hooks/$h.sh"; fi
done
[[ -x "$ROOT/scripts/probe.sh" ]] && say_ok "scripts/probe.sh" || say_warn "scripts/probe.sh is not executable"

echo
echo "── configuration ──"
if [[ ! -d "$CONFIG_DIR" ]]; then
  say_bad "no config directory at $CONFIG_DIR"
else
  for c in anchor.md critical-paths.json claims.md; do
    [[ -f "$CONFIG_DIR/$c" ]] && say_ok "config/$c" || say_warn "config/$c missing — the tool that reads it will exit silently"
  done
  if found="$(has_placeholder "$CONFIG_DIR")"; then
    say_bad "config still contains the shipped EXAMPLE «${found}». In a fresh clone this ❌ is EXPECTED and is the tool demonstrating itself: the guards would run, stay green, and defend a file your project does not have. Edit config/ — this line turns green once no example values remain."
  else
    say_ok "config has been adapted (no shipped example values left)"
  fi
fi

echo
echo "── controls ──"
if bash "$ROOT/scripts/probe.sh" --all >/dev/null 2>&1; then say_ok "probe.sh --all passes"
else say_bad "probe.sh --all FAILS — run it directly to see which control broke"; fi
if bash "$ROOT/hooks/attention-anchor.sh" --self-test >/dev/null 2>&1; then say_ok "attention-anchor --self-test passes"
else say_bad "attention-anchor --self-test FAILS"; fi
if bash "$ROOT/scripts/probe.sh" --self-test >/dev/null 2>&1; then say_ok "probe.sh --self-test passes (the harness itself)"
else say_bad "probe.sh --self-test FAILS — every report it produces is suspect"; fi
if dep_present node; then
  if node "$ROOT/scripts/lib/receipt.mjs" --self-test >/dev/null 2>&1; then say_ok "receipt.mjs --self-test passes"
  else say_bad "receipt.mjs --self-test FAILS"; fi
fi

# The check that `validate` cannot make.
#
# 🔴 Measured 2026-08-15: `claude plugin validate --strict` returned "Validation
#    passed" on BOTH manifests while the plugin failed to load — plugin.json
#    declared ./hooks/hooks.json explicitly, which is loaded automatically, and
#    the duplicate killed hook loading entirely. A validator that says OK on a
#    broken artifact is the exact failure this repository is about, so the only
#    honest check is to actually load it.
if dep_present claude; then
  echo
  echo "── plugin loading ──"
  pl="$(claude --plugin-dir "$ROOT" plugin list 2>&1 || true)"  # blind:skip — equivalent: the text is read, the exit status is dropped on purpose
  if printf '%s' "$pl" | grep -q "loaded with errors"; then
    say_bad "the plugin loads WITH ERRORS: $(printf '%s' "$pl" | grep -A1 'loaded with errors' | tail -1 | cut -c1-160)"
  elif printf '%s' "$pl" | grep -q "✔ loaded"; then
    say_ok "loads as a plugin (validate alone cannot tell you this)"
  else
    say_warn "could not determine plugin load status from this CLI"
  fi
fi

echo
echo "passed $ok · warnings $warn · problems $bad"
if [[ $bad -eq 0 ]]; then
  echo "✅ installation is usable"
else
  echo "❌ installation is NOT usable as-is — see the ❌ lines above"
fi
[[ $bad -eq 0 ]] || exit 1
exit 0
