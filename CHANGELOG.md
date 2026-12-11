# Changelog

## 0.8.0 — 2026-12-11

**Controls you do not have to write by hand — `blind`, `spike` and `gate` — and every tool in
this repository blinded against its own controls before release.**

### Why

Up to 0.7.1 every control here was written by a person, once. *What this is not* conceded the
cost: hand-written fixtures rot alongside the code. On 2026-12-11 that stopped being theoretical.
A documentation repository that already followed the six steps had four checkers with controls,
and a deliberately blinded copy of each one still passed. One computed its control on a separate
path from the check it was meant to watch. One ran its self-test only in a mode nobody invoked.
Two printed their full report even when the control failed. The six steps were right; they had
been followed by hand, and the hand drifted.

Two needs had no tool at all. A checker that is not code — a person, an LLM agent, a second
model verifying claims against their sources — has nothing to mutate. And a checker you did not
write still needs its verdict withheld when its controls fail.

### What changed

- **New: `scripts/blind.mjs`.** Generated blindings for checkers in Ruby, Python, JavaScript or
  Bash, graded by the checker's own controls in a sandbox copy; survivors are reported with line
  numbers. It refuses — exit 2, no verdict — when the baseline is red, when the real file would
  change, or when its masker loses track of strings, regex literals or heredocs. An unparseable
  mutant is excluded, never counted as caught. Each control run gets a process group and a temp
  folder of its own, both ended with it, so a hung mutant leaves nothing behind (process groups:
  Linux and macOS). 36 controls.
- **New: `scripts/spike.mjs`.** Spike recovery for fact-checking. It extracts labelled claims,
  plants falsified copies (a number ×2, ×3 or ×0.5 in its own format, a year moved by 2–4) under
  a sealed key, and scores the checker's verdicts. There is no verdict on the real claims unless
  all planted claims but one were caught, and none for a checker that contradicts more than half
  of the real ones. 29 controls.
- **New: `scripts/gate.sh`.** Wraps any checker: controls first, then floors on what it read,
  then expected lines. Exit 0, 1 and 2 are kept apart, and a call that checks nothing is refused
  as decoration. 22 controls.
- **`probe.sh`** now counts the cases it parsed against the headers in the file and refuses on any
  difference. Six controls were added, 16 in all, and the `--mutate` verdict is checked as text,
  not only as an exit code.
- **`doctor.sh`** gained four controls that run the whole report against throwaway installs:
  healthy, broken, degraded and without config. Until now its six controls tested two helpers,
  and nothing tested the report built on them. A stub `claude` is put first on `PATH`, so the
  self-test never starts a real CLI. Under Git Bash on Windows a file that starts with `#!` stays
  executable whatever `chmod` says, and the first CI run went red on exactly that: control ⑨ now
  measures whether the bit can be cleared before it expects a "not executable" warning.
- **Hooks.** Nothing they guard has changed.
  - `critical-path-guard` lost a block that could not change any outcome.
  - In `critical-path-guard` and `claim-guard`, the two branches are now one `if … elif`.
  - Five self-test controls and three probe cases were added.
- **Fences.** Every self-test block is fenced `blind:off` / `blind:on`. Eight lines whose blinding
  cannot change anything observable, because they are equivalent or unreachable, carry `blind:skip`
  with the reason. A marker counts only as the first word of a comment, and every report counts
  the lines it left out.
- **README.** The first screen now leads with the problem and the four tools. Install clones a
  release tag rather than `main`; `v0.8.0` is the first tag this repository has had.
- **CI.**
  - The three new self-tests run on Linux, macOS and Windows.
  - `blind` runs against `gate`, the three hooks and `receipt` on all three, and against `spike`,
    `probe` and `doctor` on Linux.
  - A push to `release/**` runs the full matrix before `main` moves.
  - On a red build every failing control line becomes an annotation. Like step names, and unlike
    job logs, annotations can be read from the public API without a token.

### What improved — measured 2026-12-11

| Tool | Blindings | Caught by its own controls, first run | Caught now |
|---|---:|---:|---:|
| `blind.mjs` | 396 | not completed — see below | 396 |
| `spike.mjs` | 137 → 130 | 96 | 130 |
| `gate.sh` | 57 | 49 | 57 |
| `attention-anchor` | 9 → 6 | 4 | 6 |
| `critical-path-guard` | 20 → 14 | 12 | 14 |
| `claim-guard` | 22 → 20 | 17 | 20 |
| `probe.sh` | 62 → 63 | 46 | 63 |
| `doctor.sh` | 36 → 34 | 3 | 34 |
| `lib/receipt.mjs` | 7 | 7 | 7 |

Counts move because lines were rewritten, or fenced as not being detection logic. What the
survivors were:

- **`blind` itself.**
  - It measured a 655-line file as 17 blindable sites and said nothing. Its masker had read a
    backtick inside a regex literal as the start of a template string and treated most of the
    file as text.
  - Later it blinded the words *"if the change is needed"* inside a hook's multi-line message as
    if they were a condition. Both are fixed: a file the masker cannot follow to its end is now
    refused.
  - Blinded against its own controls, the line that ends a malformed call with exit 2 could become
    exit 0 unnoticed: a typo in a CI step would have read as "every blinding caught". Seven
    malformed calls are now a control.
  - Its first full run against itself never finished. A timeout killed only the control's shell,
    so hung mutants had left their loops running: 255 processes at once, about 14 of 16 cores, a
    load average near 700. Under that load a slow but working control could time out and count
    as caught. Each control now runs in a process group of its own that is ended as a whole, and
    a new control shows that nothing a control starts outlives it.
  - The first real Ruby checkers it met hung it: `"#{$1}"` sent the masker into an endless loop,
    and `$'` would have opened a string. Ruby globals are now code, and a masker step that makes no
    progress ends in a refusal, not a hang.
  - Blinding it showed three more unwatched lines: walking a tree without git, keeping the target
    when `--copy` leaves it out, and removing the sandbox afterwards. Each now has a control, and
    every control run also gets a temp folder of its own, removed after it, so a killed control
    leaves no files behind either.
  - The second full run against itself showed that a string could close its fences. A marker
    counted anywhere on a line, and the label of one of its own controls contained one. 157 lines
    of controls had been blinded as if they were detection logic, and 24 lines of detection logic
    went unwatched: the fence parser itself and most of the report for people. A marker now counts
    only as the first word of a comment.
  - The same run left 88 blindings uncaught on 57 lines of code. They were in:
    - the masker and language detection;
    - the order of sites and sampling;
    - the report for people;
    - the grace period before a hung control is killed;
    - several refusals.

    Twelve new controls cover them. One of them checks the masker's expected output on 58 hard
    lines in four languages.
  - A new control found a real defect on its first run. In a git repository reached through a
    symlink, such as macOS's `/var`, the target was refused as "outside the root", because git
    names the real path. Paths are now compared by their real location.
  - A regex literal that starts with `=`, like `/===/`, was read as code, so the operator table
    blinded its own patterns. It is masked now.
  - Code that no blinding could reach is gone:
    - handling for empty matches, which no rule can make;
    - a duplicate filter that never filtered;
    - a counter nobody read.
- **A `spike` control that compared the report with the letter `x`.** It looked the contradicted
  claim up through a property that did not exist and fell back to `"x"`. Every report contains
  an `x`.
- **`gate`.** Eight malformed calls could have exited 0 with nobody noticing.
- **`probe`.** These lines were unwatched:
  - the lines that print its `--mutate` verdict — the line this repository's front page shows;
  - its handling of a case file without a final newline;
  - `--all` over an empty directory.
- **`doctor`.** Its whole report was unwatched.
- **The hooks.**
  - The default config lookup, the path every install uses, was never exercised.
  - `claim-guard` never saw a board with two held claims.
  - No control wrote to an unrelated file.
  - A ten-line "reading commands" amnesty was unreachable, and it is gone.

### Limits, said out loud

- `blind` knows only the blindings in its table: comparisons, booleans, `&&` / `||`, `!`, whole
  conditions, recorded findings and exit codes. A checker can go blind in a way the table has no
  operator for, and that stays unmeasured.
- A blinding that changes nothing observable, an equivalent mutant, still needs a person to say
  so with `blind:skip` and a reason. Eight lines here carry one.
- `spike` plants numbers and years only, so a checker that verifies figures but not wording
  passes.
- The `spike` seal is tamper-evidence, not cryptography. Commit or note it before handing out a
  packet.
- On Windows a hung control's children can outlive it, and keep files in its temp folder: Windows
  has no process groups for `blind` to end. On Linux and macOS the whole group is ended.
- `blind` runs against `spike`, `probe` and `doctor` on Linux only. On the Windows runner `spike`
  alone would take the better part of an hour.

## 0.7.1 — 2026-08-22

**The origin figures were re-measured, and the method is now stated.**

`74,388` lines of Kotlin and `1,744` unit tests, measured 2026-08-22 — up `977` lines and
`61` tests from the 2026-08-16 figures. Six days. Nothing was rewritten to move them; the
original project simply kept being worked on.

This is the second re-measurement, and the first one where the drift can be compared
against itself: `11` tests in the three days before 2026-08-16, `61` in the six days after.
A single dated number proves the author looked once. Two of them show the rate.

**The method is published with the numbers.** Lines are `app/src/main/**/*.kt`; tests are
the unit suite. Previously the figures were quoted without saying how they were taken —
which is the same defect this repository exists to complain about, one level up: a number
whose derivation is invisible cannot be checked, and an unchecked number is indistinguishable
from a confident guess.

Applying the stated method to the 2026-08-16 tree returns `73,485` against the `73,411`
published that day. The 74-line gap is not corrected and not hidden: it is what "measured
on a day" costs, and burying it would have been the dishonest option.

No script, hook, probe or licence changed in this release.

## 0.7.0 — 2026-08-16

**Apache-2.0 instead of MIT, and provenance that travels with the file.**

MIT let anyone take these scripts, change them badly and ship the result without a
word — with the author's name still in a LICENSE file the copy left behind. Two
Apache clauses close exactly that:

- **§4(b)** — modified files must carry prominent notice of the change, so a degraded
  fork cannot be mistaken for the original;
- **§6** — no right is granted to use the author's name to endorse anything derived.

The patent grant is beside the point for shell scripts; these two clauses are not.

**Provenance in every file.** A vendored hook arrives without the LICENSE file, so
all six now carry a three-line header — repository URL, copyright, and an
`SPDX-License-Identifier`. Measured before the change: 0 of 6 files said where they
came from.

No `NOTICE` file. Apache requires propagating one only if the work already has it,
and its content would duplicate the headers — a root-level artifact earning nothing.

Nothing else changed: 12 control runs green, including all three mutation runs.

## 0.6.0 — 2026-08-16

**The headline demo was measuring nothing, for two of the three hooks.**

`probe.sh <hook> --mutate` is the thing this repository is *for*: blind a guard on
purpose, and require every `EXPECT` to go silent. Run it against `critical-path-guard`
or `claim-guard` in 0.5.0 and it printed a flawless score. It was theatre.

Both `MUTATE` expressions targeted the first line of a multi-line pipeline:

```
MUTATE s/^names="\$(jq.*$/names=""/
```

That left the continuation lines orphaned, so the mutant did not parse and bash never
started the hook. Every `EXPECT` "went silent" — for a reason that has nothing to do
with blindness — and the run concluded **`✅ every EXPECT went silent — these controls
can actually fail`**.

🔑 **The existing control could not see it, and the reason generalises.** The harness
already refused a mutation that changed *nothing*, and that check passed here: the file
*did* change. **Changed and still executable are two different questions.** Only the
second one makes the silence mean what the report says it means.

**What changed**

- `probe.sh` runs `bash -n` on the mutant and refuses to grade anything if it does not
  parse, printing `MUTANT DOES NOT PARSE` with the syntax error attached.
- Controls ⑨ and ⑨b hold that honest in both directions: an unparseable mutant must be
  refused, and a valid one must still be run — a parse check that rejected everything
  would have passed ⑨ alone.
- Both `MUTATE` lines rewritten to blind the *matching* instead of truncating an
  assignment. Verified the way it should have been the first time: the mutant is
  executable, and it still speaks when handed a blind config — proof it runs at all.
- `probe.sh` now **counts its own controls from its own source** instead of printing a
  hand-typed `8/8`. That number had already drifted the moment two controls were added.

**Guards now carry a run-time control, not only a bench one**

Controls that live in a mode nobody runs are controls in name only. Each guard now checks,
on every invocation, that its own config still parses — and says so when it does not:

- `critical-path-guard`: a `critical-paths.json` that parses to zero paths means the guard
  is armed and matching against an empty pattern. It announces that instead of exiting 0.
- `claim-guard`: the finer case. **No active claims is normal**; a board no row of which
  parses is blindness. Those two produce identical silence, so they are separated by a
  parse-health signal rather than by the claim count.
- Both hooks gained `--self-test` (4 controls each), including the negative control that
  matters most: a healthy config must never report itself blind.

**MATCH-based cases, closing a loop 0.5.0 opened**

The 0.5.0 entry ended by arguing for `MATCH` wherever output carries meaning — the Windows
CRLF corruption went past both guards precisely because their cases compared empty against
non-empty. Every `EXPECT` in `critical-path-guard.cases` and `claim-guard.cases` is now
anchored to the alarm text. Verified load-bearing by swapping the marker for one that never
appears: the suite goes red, then green again when restored.

**Origin figures are now dated.** `73,411` lines of Kotlin and `1,683` unit tests, measured
2026-08-16 — up 11 tests from the undated figure three days earlier. A repository that asks
for measured numbers should not ship unmeasured ones.

## 0.5.0 — 2026-08-15

**Three operating systems, and the Windows runner earned its keep on the first run.**

A CI matrix now runs every control suite on `ubuntu-latest`, `macos-latest` and
`windows-latest`. No `continue-on-error` anywhere: a badge kept green by ignoring
a failing platform is the thing this repository argues against.

**What Windows caught**

`probe.sh --all` failed there while all four dependency gates passed — jq, bash,
python3 and node are all present on that runner. Git for Windows checks out CRLF
by default, so `MATCH some string\r` stopped matching hook output, and every
EXPECT in `attention-anchor.cases` failed.

🔑 **Which suites survived is the instructive part.** Both guards passed under the
identical corruption, because their cases only compare empty versus non-empty
output and never examine a string. A control that never looks at content cannot
notice content being wrong. Only the suite asserting on text could see it — an
argument for MATCH-based cases wherever the output carries meaning.

**Fixed, in two layers**

- `.gitattributes` forces LF for `sh`/`cases`/`mjs`/`json`/`md`/`yml`.
- `probe.sh` strips a trailing `\r` when parsing, so a case file that arrives with
  CRLF anyway still works instead of reporting "the hook stayed silent" about a
  hook that was never asked.
- Control ⑧, per this repository's own rule that a real failure becomes the next
  control: a fixture written with explicit `\r\n` must still pass. Inverted —
  removing the strip turns exactly that one control red.

**Now verified on real machines**

| Platform | Status |
|---|---|
| Linux (`ubuntu-latest`) | ✅ all suites, all inversions |
| macOS (`macos-latest`) | ✅ all suites, all inversions |
| Windows (`windows-latest`, Git Bash) | ✅ all suites, all inversions |

The workflow's first step measures the environment rather than assuming it —
bash version, which tools exist, and which `sed` dialect, decided by feeding
`\+` to sed and looking.

**Still not verified**

- The `/plugin marketplace add` + `/plugin install` route. The plugin load was
  exercised through `--plugin-dir` on macOS only.
- Any machine without `jq`. The guards exit 0 silently there; `doctor` says so,
  but only if it is run.

## 0.4.0 — 2026-08-15

**The plugin never loaded. Nothing said so.**

`plugin.json` declared `"hooks": "./hooks/hooks.json"`. That file is loaded
automatically by convention, so the explicit declaration was a duplicate — and a
duplicate hooks file aborts hook loading for the whole plugin:

```
Status: ✘ loaded with errors
Error: Duplicate hooks file detected … The standard hooks/hooks.json is loaded
       automatically, so manifest.hooks should only reference ADDITIONAL files.
```

🔴 **`claude plugin validate --strict` returned "Validation passed" on both
manifests while this was true.** A validator reporting clean on a broken artifact
is precisely the failure this repository exists to name, encountered from the
other side. Two lessons, both now mechanised rather than written down:

- **Validation is not loading.** `doctor` now runs `claude --plugin-dir . plugin
  list` when the CLI is present and fails on `loaded with errors`. Inverted:
  restoring the defect turns the line red, removing it turns it green.
- **"Unverified" was the correct label**, not excess caution. Had this shipped as
  "verified" on the strength of a passing validator, the first person to install
  it would have got silent, dead hooks.

**Fixed**

- `plugin.json` no longer declares `hooks` — the standard path is auto-discovered.
- `marketplace.json` gained the `description` that `validate --strict` required.

**Verified on a fresh clone from GitHub** (not the working copy): manifests pass
`--strict`; `probe --self-test`, `doctor --self-test` and `probe --all` all exit 0;
executable bits survive the clone; the plugin reports `✔ loaded` with
`Hooks (2) UserPromptSubmit, PreToolUse` registered.

**Still not verified** — stated precisely rather than rounded off:

- Only macOS, only CLI 2.1.232, only via `--plugin-dir`. Installation through
  `/plugin marketplace add` + `/plugin install` has not been exercised.
- No Linux or Windows run. No run on a machine without `jq`.

## 0.3.0 — 2026-08-15

The repository now meets its own standard. It did not before.

**The gap, stated plainly**

`probe.sh` demanded paired controls of every hook and had none of its own. It
could have been unable to parse a case file and would still have printed
`controls pass` — the precise silence this project exists to expose, in the one
tool everything else depends on. `lib/receipt.mjs` had no controls either, and
nothing in the repository called it.

**Added**

- **`probe.sh --self-test`** — 7 controls, run against a fixture tree rather than
  this repository, so a green result means the harness works and not that this
  repo happens to be tidy. Includes the control that would have caught the
  BSD/GNU sed bug shipped in 0.1.0, and a vacuum control for a mutation that
  changes no bytes.
- **`NC_ROOT`** — lets the harness be aimed at a fixture tree. Without it the
  harness could only ever be exercised against the real repo.
- **`receipt.mjs --self-test`** — 7 controls. The load-bearing one: a **non-zero**
  exit must be recorded as non-zero. A log that flattens red runs to green cannot
  answer the only question it exists for — *was this detector ever actually red?*
  Also vacuum controls for an empty log, a corrupt line, and an unwritable path.
- **`probes/attention-anchor.cases`** — all three hooks are now covered the same
  way by `probe.sh --all`, instead of two through the harness and one apart from
  it. This hook prints on every prompt, so "no output" cannot be its quiet state;
  every case pins a MATCH instead.
- `doctor` now runs the `probe` and `receipt` control suites too.

**Changed**

- `receipt.mjs` resolves its path per call instead of once at import. A module
  that can only run against one hard-coded location has behaviour that is
  asserted, not measured.
- In a fresh clone `doctor` ends with one ❌ — and now says so, explicitly, as a
  demonstration rather than a defect: `config/` holds examples, so the guards
  would defend a file your project does not have.

**Control coverage, measured**

| Tool | Controls |
|---|---|
| `attention-anchor` | 6 self-test + 6 probe cases |
| `claim-guard` | 11 |
| `critical-path-guard` | 11 |
| `doctor` | 6 |
| `probe` | 7 |
| `receipt.mjs` | 7 |

Every suite was inverted with a deliberate mutation, and the count of failures
predicted before the run.

## 0.1.0 — 2026-08-15

First release. Three hooks, one probe harness, one library.

**Found by the probe on its own first run, before anything shipped:**

- `critical-path-guard` stayed silent on `cat <<EOT > protected-file`. The read-command
  amnesty list began with `cat`, so a heredoc **write** was filtered out as a read.
- `probe.sh` could not find its own `MUTATE` line on macOS. It used `\+`, a GNU sed
  extension that BSD sed does not implement, so the harness reported "no MUTATE line" for
  case files that had one — the instrument for measuring sensitivity was itself blind.

## 0.2.0 — 2026-08-15

Adoption pass. Nothing about the guards changed; everything about getting them running did.

- **`scripts/doctor.sh`** — answers the question a silent guard cannot: can this install do
  anything at all. Checks deps, permissions, and — the one that matters — whether `config/`
  still holds the shipped examples. A guard defending `src/core/Ledger.ts` in a project that
  has no such file runs perfectly, stays green, and protects nothing. `doctor` fails loudly
  on that. Six controls of its own, two of them vacuum controls, plus a coupling control that
  goes red if the example configs are reworded without updating the marker list.
- **Quickstart at the top of the README** — clone, two commands, visible result, no install.
- **A ready-to-paste `settings.json` block**, because the previous instruction (*"wire the
  hooks — see hooks/hooks.json"*) quietly handed the user a translation job. The two files
  are different dialects: `${CLAUDE_PLUGIN_ROOT}` versus `${CLAUDE_PROJECT_DIR}`, and a
  project needs an explicit `bash` prefix. Paste the wrong one and the hooks never fire —
  which looks exactly like hooks that found nothing.

**Fixed**

- `doctor.sh` mis-parsed `«$var»` on bash 3.2 (still the system bash on macOS): the
  multibyte guillemet was absorbed into the identifier, giving `unbound variable`. Braces
  fix it. Worth knowing if you write user-facing messages with typographic quotes.

**Now verified**

- The **vendoring path is measured end to end**: a scratch project, files copied per the
  README, `settings.json` extracted verbatim from the README, and the hook invoked exactly
  as the harness would invoke it. Positive control fires from the vendored location; vacuum
  control stays silent; `doctor` correctly reports the fresh install as *not usable* because
  the config is still the example.

**Known limits**

- The Claude Code plugin install path is **still unverified against a live install**.
  Manifests validate as JSON and follow the documented layout; that is not the same as
  working. The vendoring path above is the one with evidence behind it.
- `attention-anchor` is proven to be *alive* and to escalate *conditionally*. It is not
  proven to change behaviour on the hundredth turn. An alarm that fires every time
  desensitises as thoroughly as one that never fires — measure it if you adopt it.
- Controls are hand-written fixtures. They can rot alongside the code they guard.
