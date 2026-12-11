#!/usr/bin/env bash
# negative-control · https://github.com/VolodymyrKubiria/negative-control
# Copyright 2026 Volodymyr Kubiria
# SPDX-License-Identifier: Apache-2.0
# gate — no verdict without proof of sight, for ANY checker.
#
# WHY THIS EXISTS
#   probe.sh proves hooks. Everything else a project checks with — a linter, a
#   link checker, the 60-line audit script an agent wrote on Tuesday — still
#   reports straight to you, and its "0 problems" reads the same whether it
#   looked or not.
#
#   The rule this repository enforces on its own tools — controls first, and if
#   a control fails, no verdict at all — used to be written into each tool by
#   hand, and each hand-written copy could forget a branch. gate makes it a
#   wrapper instead: the checker is not modified, it is surrounded.
#
# WHAT IT DOES, IN ORDER
#   1. Runs every --controls command. Any non-zero exit: the checker is NOT run,
#      nothing it would have said is printed, exit 2.
#   2. Runs the checker and holds its output back.
#   3. --floor: a number the checker prints about how much it looked at
#      ("files: 32", "1274 links checked") must be at least <min>. No match, or
#      less: exit 2, and the held-back verdict is not printed. Most silent
#      blindness is not a logic error — it is a path that moved, and the checker
#      honestly counted zero problems in zero files.
#   4. --expect: a line the checker must print (its own control line, a header).
#      Missing: exit 2, verdict withheld.
#   5. Only then is the checker's output printed and its exit passed through.
#
# EXIT
#   0 — the checker said clean, and every control says it could see
#   1 — the checker found something (its own exit 1, passed through)
#   2 — no verdict: a control failed, the checker looked at too little, or the
#       checker could not run at all (any exit other than 0 or 1)
#
# USAGE
#   bash scripts/gate.sh [--controls '<cmd>']... [--floor '<regex>' <min>]... \
#                        [--expect '<regex>']... -- <checker> [args...]
#   bash scripts/gate.sh --self-test
#
#   <regex> is a bash ERE matched against each output line, CR stripped. For
#   --floor it needs one capture group holding the number; anything that is not
#   a digit inside the group is dropped, so "1 274" and "1,274" both read 1274.
#   gate's own messages go to stderr; stdout carries only the checker's output.
#
# EXAMPLE
#   bash scripts/gate.sh --controls 'ruby tools/check_links.rb --self-test' \
#        --floor 'links checked: ([0-9][0-9 ,]*)' 100 -- ruby tools/check_links.rb

set -uo pipefail

say() { printf '%s\n' "$*" >&2; }

# blind:off — the controls themselves are not detection logic (see blind.mjs)
# ── controls for gate itself ─────────────────────────────────────────────────
# A wrapper that refuses verdicts is a detector too: if its refusal path were
# broken it would pass everything through, and from outside that looks exactly
# like a run where every control passed. Each control below drives the real
# script against a fixture checker and requires one specific outcome.
if [ "${1:-}" = "--self-test" ]; then
  SELF="${BASH_SOURCE[0]}"
  T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
  f=0; n=0

  printf '#!/usr/bin/env bash\nexit 0\n' > "$T/ok.sh"
  printf '#!/usr/bin/env bash\necho "control X failed"\nexit 1\n' > "$T/bad.sh"
  printf '#!/usr/bin/env bash\ntouch "%s/ran"\necho "files: 12"\necho "CONTROL-LINE ok"\necho "VERDICT clean"\nexit 0\n' "$T" > "$T/clean.sh"
  printf '#!/usr/bin/env bash\necho "files: 12"\necho "VERDICT 1 problem"\nexit 1\n' > "$T/finds.sh"
  printf '#!/usr/bin/env bash\necho "files: 0"\necho "VERDICT clean"\nexit 0\n' > "$T/blind.sh"
  printf '#!/usr/bin/env bash\necho "boom"\nexit 3\n' > "$T/crash.sh"
  printf '#!/usr/bin/env bash\nprintf "files: 12\\r\\nVERDICT clean\\r\\n"\nexit 0\n' > "$T/crlf.sh"
  printf '#!/usr/bin/env bash\necho "files: 1 274"\necho "VERDICT clean"\nexit 0\n' > "$T/grouped.sh"

  # run <expected-exit> <label> <must-contain|-> <must-not-contain|-> -- gate args...
  run() {
    local want="$1" label="$2" has="$3" hasnt="$4"; shift 5
    n=$((n + 1))
    rm -f "$T/ran"
    bash "$SELF" "$@" > "$T/out" 2> "$T/err"; local rc=$?
    local ok=1
    [ "$rc" -eq "$want" ] || ok=0
    if [ "$has" != "-" ] && ! grep -q -- "$has" "$T/out" "$T/err"; then ok=0; fi
    if [ "$hasnt" != "-" ] && grep -q -- "$hasnt" "$T/out"; then ok=0; fi
    if [ $ok -eq 1 ]; then
      printf '   ✅ %s\n' "$label"
    else
      printf '   🔴 %s — exit %s (want %s)\n' "$label" "$rc" "$want"
      sed 's/^/        /' "$T/out" "$T/err" | head -8
      f=1
    fi
  }

  echo "🧪 gate — controls"
  echo ""
  run 0 "① controls pass, checker clean → its verdict is shown, exit 0" \
      "VERDICT clean" - -- --controls "bash '$T/ok.sh'" -- bash "$T/clean.sh"
  run 2 "② a control fails → exit 2 and no verdict" \
      "UNSOUND" "VERDICT" -- --controls "bash '$T/bad.sh'" -- bash "$T/clean.sh"
  [ -e "$T/ran" ] && { echo "   🔴 ②b the checker ran although a control failed"; f=1; } \
                  || echo "   ✅ ②b the checker was not even started"
  run 1 "③ the checker finds something → its exit 1 passes through" \
      "VERDICT 1 problem" - -- --controls "bash '$T/ok.sh'" -- bash "$T/finds.sh"
  run 2 "④ the checker looked at 0 files → floor refuses, verdict withheld" \
      "looked at 0" "VERDICT clean" -- --floor 'files: ([0-9]+)' 1 -- bash "$T/blind.sh"
  run 2 "⑤ the floor regex matches nothing → refused, not passed" \
      "matched no line" "VERDICT" -- --floor 'scanned: ([0-9]+)' 1 -- bash "$T/clean.sh"
  run 2 "⑥ an expected line is missing → refused" \
      "missing" "VERDICT" -- --expect '^CONTROL-LINE' -- bash "$T/finds.sh"
  run 0 "⑦ the expected line is present → passed" \
      "VERDICT clean" - -- --expect '^CONTROL-LINE' -- bash "$T/clean.sh"
  run 2 "⑧ the checker crashes (exit 3) → no verdict" \
      "exited 3" - -- --controls "bash '$T/ok.sh'" -- bash "$T/crash.sh"
  run 2 "⑨ the checker does not exist → no verdict" \
      "could not run" - -- --controls "bash '$T/ok.sh'" -- "$T/no-such-checker-zz9"
  run 2 "⑩ nothing to check with → refused as decoration" \
      "decoration" "VERDICT" -- -- bash "$T/clean.sh"
  run 2 "⑪ no -- and no checker → usage refused" \
      "usage" - -- --controls "bash '$T/ok.sh'"
  run 0 "⑫ CRLF output still parses (Windows checkouts)" \
      "VERDICT clean" - -- --floor 'files: ([0-9]+)' 12 -- bash "$T/crlf.sh"
  run 0 "⑬ grouped digits read as one number (1 274 ≥ 1000)" \
      "VERDICT clean" - -- --floor 'files: ([0-9][0-9 ,]*)' 1000 -- bash "$T/grouped.sh"
  run 2 "⑭ an invalid regex is refused, not treated as no-match-means-fine" \
      "invalid" "VERDICT" -- --expect '(' -- bash "$T/clean.sh"
  # ⑮–㉒ were added after blind.mjs ran these controls against blinded copies
  # of this script: eight blindings survived. A malformed call that exits 0 is
  # a misconfigured gate that reads as a green one.
  run 2 "⑮ an unknown argument is refused" \
      "unknown argument" "VERDICT" -- --contrls "bash '$T/ok.sh'" -- bash "$T/clean.sh"
  run 2 "⑯ --floor without its minimum is refused" \
      "needs <regex> <min>" "VERDICT" -- --floor 'files: ([0-9]+)'
  run 2 "⑰ --floor with a minimum that is not a number is refused" \
      "whole number" "VERDICT" -- --floor 'files: ([0-9]+)' ten -- bash "$T/clean.sh"
  run 2 "⑱ --controls without a command is refused" "needs a command" - -- --controls
  run 2 "⑲ --expect without a regex is refused" "needs a regex" - -- --expect
  run 2 "⑳ -- with nothing after it is refused, not run as an empty command" \
      "usage" - -- --controls "bash '$T/ok.sh'" --
  run 2 "㉑ the second of two controls fails → the report names control 2" \
      "control 2 failed" "VERDICT" -- --controls "bash '$T/ok.sh'" --controls "bash '$T/bad.sh'" -- bash "$T/clean.sh"
  run 2 "㉒ two floors: each is judged by its own minimum" \
      "floor is 100" "VERDICT" -- --floor 'files: ([0-9]+)' 1 --floor 'files: ([0-9]+)' 100 -- bash "$T/clean.sh"

  echo ""
  if [ $f -eq 0 ]; then
    echo "✅ $n controls pass — gate may be trusted for this run"
    exit 0
  fi
  echo "❌ GATE UNSOUND — do not trust what it lets through"
  exit 2
fi

# blind:on

# ── arguments ────────────────────────────────────────────────────────────────
CONTROLS=(); FLOOR_RE=(); FLOOR_MIN=(); EXPECT_RE=()
seen_dashes=0
while [ $# -gt 0 ]; do
  case "$1" in
    --controls) [ $# -ge 2 ] || { say "gate: usage: --controls needs a command"; exit 2; }
                CONTROLS+=("$2"); shift 2;;
    --floor)    [ $# -ge 3 ] || { say "gate: usage: --floor needs <regex> <min>"; exit 2; }
                case "$3" in ''|*[!0-9]*) say "gate: usage: --floor min must be a whole number, got '$3'"; exit 2;; esac
                FLOOR_RE+=("$2"); FLOOR_MIN+=("$3"); shift 3;;
    --expect)   [ $# -ge 2 ] || { say "gate: usage: --expect needs a regex"; exit 2; }
                EXPECT_RE+=("$2"); shift 2;;
    --)         seen_dashes=1; shift; break;;
    *)          say "gate: usage: unknown argument '$1' (the checker goes after --)"; exit 2;;
  esac
done

if [ $seen_dashes -eq 0 ] || [ $# -eq 0 ]; then
  say "gate: usage: gate.sh [--controls '<cmd>']... [--floor '<regex>' <min>]... [--expect '<regex>']... -- <checker> [args...]"
  exit 2
fi
if [ ${#CONTROLS[@]} -eq 0 ] && [ ${#FLOOR_RE[@]} -eq 0 ] && [ ${#EXPECT_RE[@]} -eq 0 ]; then
  say "❌ gate UNSOUND — no --controls, --floor or --expect given."
  say "   A gate with nothing to check with is decoration: it would pass every verdict through."
  exit 2
fi

# An invalid ERE makes [[ =~ ]] return 2, which a plain `if` reads as "no match".
# For --expect that would refuse (safe); but checked up front it says WHY.
for re in ${FLOOR_RE[@]+"${FLOOR_RE[@]}"} ${EXPECT_RE[@]+"${EXPECT_RE[@]}"}; do
  [[ "" =~ $re ]]; if [ $? -eq 2 ]; then
    say "❌ gate UNSOUND — invalid regex: $re"
    exit 2
  fi
done

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# ── 1. controls first ────────────────────────────────────────────────────────
i=0
for c in ${CONTROLS[@]+"${CONTROLS[@]}"}; do
  i=$((i + 1))
  bash -c "$c" > "$TMP/ctl.$i" 2>&1; rc=$?
  if [ $rc -ne 0 ]; then
    say "❌ gate UNSOUND — control $i failed (exit $rc): $c"
    tail -n 15 "$TMP/ctl.$i" | sed 's/^/   │ /' >&2
    say "   The checker was not run. No verdict — not a partial one."
    exit 2
  fi
done

# ── 2. the checker, output held back ─────────────────────────────────────────
"$@" > "$TMP/out" 2>&1; crc=$?
tr -d '\r' < "$TMP/out" > "$TMP/clean"

if [ $crc -eq 126 ] || [ $crc -eq 127 ]; then
  say "❌ gate UNSOUND — the checker could not run (exit $crc): $*"
  tail -n 5 "$TMP/clean" | sed 's/^/   │ /' >&2
  exit 2
fi

reasons=()

# ── 3. floors: how much did it look at? ──────────────────────────────────────
k=0
for re in ${FLOOR_RE[@]+"${FLOOR_RE[@]}"}; do
  min="${FLOOR_MIN[$k]}"; k=$((k + 1))
  val=""; matched=0
  while IFS= read -r line; do
    if [[ "$line" =~ $re ]]; then
      matched=1; val="$(printf '%s' "${BASH_REMATCH[1]:-}" | tr -cd '0-9')"; break
    fi
  done < "$TMP/clean"
  if [ $matched -eq 0 ]; then
    reasons+=("floor /$re/ matched no line of the checker's output")
  elif [ -z "$val" ]; then
    reasons+=("floor /$re/ matched, but its capture group held no digits")
  elif [ "$val" -lt "$min" ]; then
    reasons+=("the checker looked at $val, floor is $min (/$re/)")
  fi
done

# ── 4. expected lines ────────────────────────────────────────────────────────
for re in ${EXPECT_RE[@]+"${EXPECT_RE[@]}"}; do
  found=0
  while IFS= read -r line; do
    if [[ "$line" =~ $re ]]; then found=1; break; fi
  done < "$TMP/clean"
  [ $found -eq 1 ] || reasons+=("expected line /$re/ is missing from the checker's output")
done

if [ ${#reasons[@]} -gt 0 ]; then
  say "❌ gate UNSOUND — the checker ran, but its verdict is withheld:"
  for r in "${reasons[@]}"; do say "   • $r"; done
  exit 2
fi

# ── 5. sound: the verdict may be read ────────────────────────────────────────
cat "$TMP/clean"
case $crc in
  0) say "gate: ✅ ${#CONTROLS[@]} control(s) passed, ${#FLOOR_RE[@]} floor(s) met, ${#EXPECT_RE[@]} expected line(s) present"; exit 0;;
  1) say "gate: controls sound — the checker's finding stands (exit 1)"; exit 1;;
  *) say "❌ gate UNSOUND — the checker exited $crc: neither clean (0) nor a finding (1). No verdict."
     exit 2;;
esac
