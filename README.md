# negative-control

[![controls](https://github.com/VolodymyrKubiria/negative-control/actions/workflows/controls.yml/badge.svg)](https://github.com/VolodymyrKubiria/negative-control/actions/workflows/controls.yml)

**A detector that found nothing and a detector that cannot see produce byte-identical output.**

Your linter says *clean*. Your link checker says *0 broken*. Your AI reviewer says *all 20 claims
supported*. Each of those is also exactly what a checker prints after it has gone blind — a path
that moved, a condition that flipped, an agent that agreed without opening a single source.

negative-control makes a checker prove it can still see before its silence counts:

| | For | What it does |
|---|---|---|
| 🔬 **`blind`** | any checker in Ruby, Python, JavaScript or Bash | Mutation testing for the checker itself. Blinds it one place at a time in a sandbox copy and names every line its own controls did not notice. No config, no framework; a typical checker takes minutes. |
| 🧪 **`spike`** | fact-checkers that are not code: a person, an LLM agent, a second model | Plants falsified claims among the real ones under a sealed key. No verdict unless the planted ones are caught — a rubber stamp gets nothing, however confident it sounds. |
| 🚧 **`gate`** | any command that reports | No verdict without proof of sight: controls first, a floor on how much was read, exit 0 / 1 / 2 never folded together. |
| 🪝 **hooks** | Claude Code | Three guardrail hooks with paired controls. Each one checks at run time that its own config still parses, so a broken config cannot pass for a quiet day. |

**Every tool here passes its own test.** Before release each one was blinded against its own
controls, and every blinding was caught: `blind` 396 of 396, `spike` 130 of 130, `gate` 57 of 57, the three hooks 40 of 40, `probe` 63 of 63, `doctor` 34 of 34, `receipt` 7 of 7 (measured 2026-12-11). The first runs were
not that clean — [what they found](#what-the-new-tools-found-in-this-repository) is the most
useful part of this page.

📄 **The practice, written up:** [A Detector That Only Ever Says "Clean" Proves Nothing](https://dev.to/volodymyrkubiria/a-detector-that-only-ever-says-clean-proves-nothing-mii)
— why silence is the least trustworthy output a checker can produce, and the ten-minute fix
borrowed from lab science.

---

## Try it in 60 seconds

No install, no config, no account. Clone and run:

```bash
git clone https://github.com/VolodymyrKubiria/negative-control
cd negative-control

bash scripts/doctor.sh        # can this machine run any of it?
bash scripts/probe.sh --all   # do the guards actually fire?
```

Then the part that matters — blind a guard on purpose and watch its controls
catch it:

```bash
bash scripts/probe.sh critical-path-guard --mutate
```

```
🧪 critical-path-guard — controls  (MUTATED: hook deliberately blinded)
   ✅ went silent · Edit of a protected file
   ✅ went silent · Bash: heredoc overwriting a protected file
   …
sensitivity: 0 of 5 EXPECT cases still fired while blinded (want 0)
✅ every EXPECT went silent — these controls can actually fail
```

If that last line said `5 of 5 still fired`, the controls would be decorative and
you would know it. That is the whole product.

Only `bash` and `jq` are needed to get this far.

**One more minute, with `node`: let the machine choose the blindings.** No `MUTATE` line to
write — every comparison, every `&&`, every recorded finding, one at a time:

```bash
node scripts/blind.mjs --target hooks/claim-guard.sh \
  --control 'bash scripts/probe.sh claim-guard && bash hooks/claim-guard.sh --self-test'
```

```
🔬 blind — hooks/claim-guard.sh (bash), controls: bash scripts/probe.sh claim-guard && bash hooks/claim-guard.sh --self-test
   sandbox: 26 file(s) copied · baseline controls: exit 0 (1.06 s)
   mutants: 20 generated · 0 unparseable, excluded · 20 run · 63 line(s) excluded by blind:off/skip
   ✅ killed 20 · 💥 crashed 0 · ⏱ timed out 0 · 🔴 survived 0

✅ all 20 blinded variant(s) were caught — these controls can fail where it matters
```

Before 0.8.0 this printed `🔴 survived 5` and named the lines. One was the loop's early exit:
the example board holds a single claim, so nothing could tell a hook that checks every row from
one that checks only the first. That is control ⑤ in `claim-guard` now.

> ℹ️ In a fresh clone `doctor` ends with **one ❌**, and that is the point, not a
> defect: `config/` still holds the shipped examples, so the guards would run
> perfectly while protecting `src/core/Ledger.ts` — a file your project does not
> have. The check turns green when you replace them. A tool that stayed quiet
> about that would be demonstrating the exact failure this repository is about.

---

## The problem

If you work with a coding agent you are accumulating detectors far faster than you notice.
Not tests — *detectors*. Pre-commit hooks. Custom lint rules. Audit scripts. "Check that no
doc references a deleted file." "Check that the test count in this commit message is real."

They cost one sentence to request, so you request them constantly. They run on every commit.
They almost always print nothing, which is exactly what you want them to print.

Silence is the success state. Silence is also the total-failure state. You cannot tell them
apart by looking — and the longer a detector stays quiet, the more you trust it, which is
precisely backwards: **a broken detector is silent more reliably than a working one.**

Mutation testing solves this for *test suites*. Nobody applies it to the 200-line script
their agent wrote on Tuesday. And LLM guardrail tooling watches whether the *model* does
something dangerous — not whether your own checker has gone blind.

## The fix, borrowed from lab science

Every assay ships with controls. A [negative control](https://www.nist.gov/glossary-term/36651)
is the assay run with everything *except* the sample: no signal is expected, and a signal
means the run is contaminated. A positive control must fire — if it doesn't, the instrument
is dead and every clean reading it gave you today means nothing.

So every hook here carries paired controls, and a mutation mode that blinds the hook on
purpose to check the controls can fail at all:

```console
$ bash scripts/probe.sh critical-path-guard

🧪 critical-path-guard — controls

   ✅ EXPECT · Edit of a protected file
   ✅ EXPECT · Bash: sed -i on a protected file
   ✅ EXPECT · Bash: heredoc overwriting a protected file
   ✅ SILENT · Bash: grep of a protected file
   ✅ SILENT · Bash: commit message naming a protected file
   ✅ SILENT · empty input

passed 11 · failed 0
✅ controls pass — hook may be trusted for this run
```

Note what that last line does **not** say. It does not say your codebase is clean. It says
that *for this run*, this tool's verdict is worth reading. If any control fails it prints
`❌ HOOK UNSOUND — do not trust its silence` and emits no verdict at all. Not a partial one.

### The part almost nobody does

A green suite that has never once been red may simply be incapable of failing. So:

```console
$ bash scripts/probe.sh critical-path-guard --mutate

🧪 critical-path-guard — controls  (MUTATED: hook deliberately blinded)

   ✅ went silent · Edit of a protected file
   ✅ went silent · Bash: heredoc overwriting a protected file
   ...
sensitivity: 0 of 5 EXPECT cases still fired while blinded (want 0)
✅ every EXPECT went silent — these controls can actually fail
```

The harness also controls *itself*, on two separate questions that are easy to confuse:

- **Did the mutation change anything?** A mutation that changed nothing looks exactly like
  one that worked.
- **Does the mutant still run?** A mutation that broke the syntax also makes every `EXPECT`
  go silent — and prints a flawless sensitivity score for a hook that never started. This
  one shipped here undetected until 2026-08-16; see defect 3 below.

Both refuse the run outright rather than grading it.

And each guard carries a cheap run-time control of its own: if its config file is present
but parses to nothing, it says so instead of going quiet. A guard reading an empty pattern
matches nothing and passes everything, which is silence that means the opposite of what
silence usually means here.

## This is not a hypothetical

Two defects were found by this repository's own probe, on its first run, before anything
had ever shipped:

| # | Defect | Why it survived review |
|---|---|---|
| 1 | `cat <<EOT > protected.ts` did not trip `critical-path-guard` | The read-command amnesty list started with `cat`, so a heredoc **write** was filtered out as a read |
| 2 | `probe.sh` silently could not find its own `MUTATE` line | It used `\+`, a GNU sed extension. On BSD sed (macOS) it matched nothing — so the instrument for measuring sensitivity was itself broken, and reported "no MUTATE line" for files that had one |
| 3 | 🔴 **The headline demo above measured nothing at all** — for two of the three hooks | The `MUTATE` expression replaced the *first* line of a multi-line pipeline and orphaned its continuations. The mutant no longer parsed, so bash never started the hook. Every `EXPECT` went silent — and the run printed **`✅ every EXPECT went silent — these controls can actually fail`**. A perfect score, produced by a hook that never ran |

Both of the first two look like working code when you read them. Only a control catches them.

Defect 3 is the one worth sitting with, because it is this repository's own thesis
turned against it. The harness already refused a mutation that changed *nothing* —
that control existed and passed. **Changed and still executable are two different
questions**, and only the second one makes the silence mean what the report says.
Found 2026-08-16, by asking a question nobody had asked the harness: run `bash -n`
on the mutant. `probe.sh` now does exactly that before it will grade anything, and
control ⑨ keeps that honest in both directions — an unparseable mutant must be
refused, a valid one must still be run.

## What's in here

| Tool | Kind | What it does | Controls |
|---|---|---|:---:|
| `attention-anchor` | UserPromptSubmit | Gates *reasoning*, not actions: injects a reminder that an unconditional word or a named number must be measured before it is asserted. The only hook here that fires when **no tool call happens at all**. | ✅ 6 + 8 |
| `critical-path-guard` | PreToolUse | Escalates edits to configured load-bearing paths into a permission prompt. Watches `file_path` **and** the text of Bash commands. Refuses to stay quiet when its own config parses to zero paths. | ✅ 13 + 5 |
| `claim-guard` | PreToolUse | Two agent sessions in one repo coordinate through a claims board instead of discovering the collision at commit time. Advisory, never blocking. Tells the difference between *no active claims* — normal — and *a board no row of which parses*, which is blindness. | ✅ 12 + 6 |
| `doctor.sh` | harness | Answers the one question a silent guard cannot: is this install able to do anything at all — deps, permissions, and whether `config/` is still the shipped example. | ✅ 10 |
| `probe.sh` | harness | Runs the paired controls. `--mutate` blinds a hook and requires every EXPECT to go silent — and carries controls of its own, because the instrument that grades everyone else was the one thing here nobody graded. Since 0.6.0 it refuses a mutant that no longer parses; since 0.8.0, a case file it did not parse in full. | ✅ 16 |
| `lib/receipt.mjs` | library | A run leaves a trace, so "I ran the self-test" stops being an unverifiable claim. The control that matters: a **non-zero** exit is recorded as non-zero — a log that flattens red runs to green cannot answer the only question it exists for. | ✅ 7 |
| `blind.mjs` | harness | Mutation testing for any checker's own controls — Ruby, Python, JavaScript or Bash. Blinds the checker one site at a time in a sandbox copy and names every line its controls did not notice. Refuses when its own reading of the file loses sync. | ✅ 36 |
| `spike.mjs` | harness | Controls for checkers that are not code. Plants falsified claims among real ones under a sealed key and withholds the verdict unless the checker — a person, an agent, a second model — catches them. | ✅ 29 |
| `gate.sh` | harness | Puts any checker behind proof of sight: controls first, floors on how much it read, expected lines; exit 0 / 1 / 2 kept apart. | ✅ 22 |

Everything is standalone: bash scripts and three `.mjs` files, nothing to install. Take one tool, take all of them.

**Requirements, measured rather than asserted:**

| Tool | Needs | Without it |
|---|---|---|
| `critical-path-guard`, `claim-guard` | `bash`, `jq` | exits 0 silently — verified on a PATH with `jq` removed |
| `attention-anchor` | `bash`; `python3` **optional** | still prints the base anchor; only trigger-word escalation stops working |
| `probe.sh` | `bash`, `sed`, `grep`, `cmp`, `mktemp` | — |
| `lib/receipt.mjs` | **`node`** | not used by the hooks; the guards work without it |
| `blind.mjs` | **`node`**, `git`; the target's interpreter for the parse check (`ruby`, `python3`, `node` or `bash`) | without `git` it copies the tree by walking it |
| `spike.mjs` | **`node`** | — |
| `gate.sh` | `bash`, `grep` | — |

Every guard fails *quiet and open*: a missing dependency makes it silent, never broken.
That is the correct default for a hook — but it also means an absent `jq` gives you exactly
the silence this whole repository is about. Check it once at install time.

## Install

**Vendor it** — the path with evidence behind it. Verified end to end on a scratch project:
files copied per these instructions, `settings.json` taken verbatim from the block below,
and the hook invoked exactly as the harness invokes it. It fired on a protected path and
stayed silent on an ordinary one.

Clone a release tag rather than `main`, so that what you vendor is a version that passed its
own controls in CI. `v0.8.0` is the first.

```bash
git clone --branch v0.8.0 https://github.com/VolodymyrKubiria/negative-control
cp -r negative-control/hooks   your-project/.claude/
cp -r negative-control/config  your-project/.claude/
cp -r negative-control/scripts your-project/.claude/
cp -r negative-control/probes  your-project/.claude/
chmod +x your-project/.claude/hooks/*.sh your-project/.claude/scripts/*.sh
```

Then paste this into `your-project/.claude/settings.json`. If the file already has
a `hooks` key, merge the arrays rather than replacing them:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [
        { "type": "command",
          "command": "bash \"${CLAUDE_PROJECT_DIR}/.claude/hooks/attention-anchor.sh\"" }
      ]}
    ],
    "PreToolUse": [
      { "matcher": "Edit|Write|Bash",
        "hooks": [
          { "type": "command",
            "command": "bash \"${CLAUDE_PROJECT_DIR}/.claude/hooks/critical-path-guard.sh\"" },
          { "type": "command",
            "command": "bash \"${CLAUDE_PROJECT_DIR}/.claude/hooks/claim-guard.sh\"" }
        ]}
    ]
  }
}
```

> ⚠️ **Do not copy `hooks/hooks.json` into `settings.json` as-is.** They are two
> different dialects and the difference is silent: the plugin file uses
> `${CLAUDE_PLUGIN_ROOT}` and invokes the script directly, while a project needs
> `${CLAUDE_PROJECT_DIR}` and — in practice — an explicit `bash` prefix. Paste the
> wrong one and the hooks never fire, which looks exactly like hooks that found
> nothing. Run `bash scripts/probe.sh --all` afterwards to confirm they are alive.

Finally — **edit `config/`**. The shipped files are examples; they protect
`src/core/Ledger.ts`, which does not exist in your project. `doctor` fails loudly
while any example value is still in place, precisely so that a guard defending
fiction cannot pass for a guard finding nothing.

**As a Claude Code plugin** — manifests are included:

```
/plugin marketplace add VolodymyrKubiria/negative-control
/plugin install negative-control
```

> ✅ **Verified**, not asserted: the plugin reports `✔ loaded` with `Hooks (2)` registered,
> checked on a fresh clone of the published repository. It did **not** load before — see
> CHANGELOG 0.4.0, where `validate --strict` reported "passed" on a plugin whose hooks
> never loaded at all.
>
> 🔴 Still untested: the `/plugin marketplace add` + `/plugin install` route specifically.
> The load was exercised through `--plugin-dir`.

## Configure

Nothing is hardcoded. Each tool reads `config/`, and `NC_CONFIG_DIR` overrides the location.

| File | Used by | What it holds |
|---|---|---|
| `config/anchor.md` | attention-anchor | text injected on every prompt — keep it **short** |
| `config/anchor-full.md` | attention-anchor | extra text, injected only on trigger words |
| `config/anchor.triggers` | attention-anchor | one ERE per line, matched case-insensitively |
| `config/critical-paths.json` | critical-path-guard | `{ "reason": "...", "paths": [...] }` |
| `config/claims.md` | claim-guard | markdown table; `🔒` = held, `🔓` = released |

The shipped configs are examples. Replace them with yours.

## Adding controls to your own tools

1. Add a `--self-test` flag that runs before anything else and exits non-zero on failure.
2. For every rule the detector enforces, write **two** fixtures: one that must trip it, one
   that looks similar and must not.
3. Add at least one **input-parse** control — assert the thing you're reading is non-empty
   and shaped as expected. Most silent blindness is not subtle logic error; it's a path that
   moved, and now you're matching against an empty string.
4. Anchor positive controls to the most redundant, least removable fact available. If the
   anchor is marginal, its absence is ambiguous, and an ambiguous control is not a control.
5. On any control failure, print **"unsound — do not trust this report"** and refuse to emit
   a verdict.
6. Every time the detector is wrong in real use, don't just fix it — turn that exact case
   into control #N+1.

Step 6 is where it compounds. The control lists in here read like a diary of every way each
tool has previously been wrong. **That diary is the asset; the tool is the thing it's
attached to.**

## Controls you do not have to write by hand

The six steps above have one weakness, and it is the one *What this is not* used to concede:
controls are written once and then age with the code. A rule added next month has no fixture
unless someone remembers. A refactor can route a control around the very logic it was meant to
watch, and the control stays green. Since 0.8.0 three tools take the hand out of it.

### `blind.mjs` — find the lines nobody watches

```bash
node scripts/blind.mjs --target tools/check_links.rb --control 'ruby tools/check_links.rb --self-test'
```

1. Copies the project into a sandbox (`git ls-files`) and runs the controls once. A red baseline
   is refused, not graded.
2. Finds blinding sites in the target — comparisons, boolean literals, `&&` / `||`, `!`, whole
   conditions, recorded findings (`errors << x`, `.push(`, `+= 1`), exit codes — and never inside
   strings, comments, regex literals or heredocs. A file it cannot follow to the end is refused.
3. Applies one blinding at a time and parse-checks it (`ruby -c`, the Python AST, `node --check`,
   `bash -n`). An unparseable mutant is excluded, never counted as caught.
4. Runs the controls against each. A blinding they did not notice **survived**: that line is
   unwatched, and `blind` prints it with its line number. Each run gets a process group and a
   temp folder of its own, both ended with it, so a hung mutant leaves nothing behind (process
   groups: Linux and macOS).

Lines that are not detection logic — the controls themselves, usage text — are fenced with
`blind:off` / `blind:on`, or marked one at a time with `blind:skip` and a reason. A marker counts
only as the first word of a comment; in a string it is just text. Fences live in the source and
every report counts them, so nothing is excluded quietly.

Exit 0 every blinding caught · 1 survivors · 2 no verdict. `--json` for machines, `--max` and
`--seed` to sample a large file reproducibly, `--list-ops` for the full operator table.

### `spike.mjs` — controls for checkers that are not code

When the checker is a person, an LLM agent or a second model verifying claims against their
sources, there is nothing to mutate. So the input is spiked instead:

```bash
node scripts/spike.mjs extract --label '\[source\]' docs/*.md > claims.jsonl
node scripts/spike.mjs pack --claims claims.jsonl --n 20 --spikes 4 --out audit/
#   hand audit/packet.md to the checker; collect one JSON line per claim:
#   {"id": "3f9a-01", "verdict": "supported | contradicted | not_found", "quote": "…"}
node scripts/spike.mjs score --dir audit/ --verdicts verdicts.jsonl
```

Borrowed from the analytical lab's *spike recovery*: add a known amount of what is being measured,
and if the assay does not recover it, do not report its other results. Here the spike is a claim
falsified on purpose — a number ×2, ×3 or ×0.5 in its own format, a year moved by 2–4 — mixed in
unmarked. The packet carries claims and sources only; which ones are planted lives in a sealed key.

`score` withholds the verdict (exit 2) when the key or packet changed after sealing, when any
claim has no verdict, when fewer than all-but-one planted claims were caught — and when the checker
contradicts more than half of the real claims, because a broken document and a checker that
contradicts everything look identical from here, and only a person can tell them apart.
Otherwise: exit 0 nothing contradicted, exit 1 with the contradicted claims and the source's own
words, plus a 95 % interval on the error rate.

### `gate.sh` — no verdict without proof of sight, for any command

```bash
bash scripts/gate.sh \
  --controls 'ruby tools/check_links.rb --self-test' \
  --floor 'files: ([0-9]+)' 20 \
  --expect '^links checked' \
  -- ruby tools/check_links.rb
```

Controls run first; if one fails, the checker never runs. The checker's output is then held back
until it has shown it read enough (`--floor`) and printed what it must (`--expect`). Exit 0 clean,
1 findings, 2 no verdict. A call with no controls, floors or expects is refused — a gate that
checks nothing is decoration.

## What the new tools found in this repository

Each tool was run against its own controls before release, the way it asks you to run it against
yours. Measured 2026-12-11:

| Tool | Blindings | Caught on the first run | Caught now |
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

- **`blind` — the instrument that grades everyone else.** It measured a 655-line file as 17
  blindable sites and said nothing: its masker read a backtick inside a regex literal as the start
  of a template string and treated most of the file as text. Later it blinded the words *"if the
  change is needed"* inside a hook's multi-line message as if they were a condition. Blinded
  against its own controls, its usage exit could become exit 0 unnoticed — a typo in a CI step
  would have read as "every blinding caught" — and three lines that copy the project into the
  sandbox and remove it afterwards were unwatched. Its first full run against itself never
  finished: a timeout killed only the control's shell, so hung mutants had left their loops
  running — 255 processes at once, a load average near 700, where a slow but working control could
  time out and count as caught. And the first real Ruby checkers it met hung it: `"#{$1}"` sent
  the masker into an endless loop. Each of these is fixed and has a control now. A masker that
  stops making progress refuses instead of hanging, and every control runs in a process group and
  a temp folder of its own, both ended with it.
- **A `spike` control that compared the report with the letter `x`.** It looked the contradicted
  claim up through a property that did not exist, fell back to `"x"`, and every report contains an
  `x`. The lines that print the claim and its source quote survived every blinding; reading the
  control showed why.
- **`gate`: eight malformed calls** that could have exited 0 with nobody noticing.
- **The hooks: four blind spots, all in the hand-written suites.** The default config lookup — the
  path every install uses — was never exercised, because `probe` always overrides it. `claim-guard`
  was never shown a board with two held claims, so checking only the first row would have passed.
  No control wrote to an *unrelated* file, so a Bash branch needing only one of its two conditions
  would have passed. And a ten-line "reading commands" amnesty in `critical-path-guard` turned out
  to be unreachable — every blinding of it changed nothing, because the branch after it already
  required a write. It is gone.
- **`probe` and `doctor` — the harness itself.** `probe` left 16 of 62 blindings unnoticed, among them the
  lines that print its `--mutate` verdict — the very line this page opens with — its handling of
  a case file without a final newline, and `--all` over an empty directory. It now also counts the
  cases it parsed against the headers in the file and refuses on any difference. `doctor` left
  33 of 36: its six controls tested two helpers, and nothing tested the report built on them.
  Four controls now run the whole report against throwaway installs — healthy, broken, degraded,
  without config — with a stub `claude` first on `PATH`.

## What this is not

Not a replacement for tests. Since 0.8.0 `blind` *is* mutation testing — but of the checker,
graded by the checker's own controls: the narrow, cheap end of the idea. Mutation-testing
frameworks (Stryker, PIT, mutmut, mutant) grade an application's test suite against its source;
`blind` grades the forty-line script that decides whether your build is clean, the one nobody
writes tests for. The rest of the repository still perturbs nothing: it refuses to let a checker
report until it has shown, on fixed fixtures, that it can still tell signal from noise.

It does not escape the regress either. Who controls the controls? `blind` now checks that they
can fail, and `blind` has controls of its own — and nothing controls those. It knows only the
blindings in its table: a checker can go blind in a way the table has no operator for, and that
stays unmeasured. A blinding that changes nothing observable (an equivalent mutant) still needs a
person to say so, with `blind:skip` and a reason. `spike` plants numbers and years only, so a
checker that verifies figures but not wording passes it. On Windows a hung control's children
can outlive it, and keep files in its temp folder: there are no process groups for `blind` to end. What all of this buys is still a
**floor**: a detector without controls can be blind from birth and never say so; a detector whose
controls survived `blind` has shown, line by line, where it is watched and where it is not.

## Origin

Extracted from the tooling of a production Android application — 74,388 lines of Kotlin and
1,744 unit tests **as measured on 2026-08-22**, built solo. The date is part of the claim on
purpose: an undated number is a number that has already started drifting, and a repository
that asks you for measured figures cannot ship unmeasured ones.

Two re-measurements in, the drift is no longer a hypothetical: 11 tests in the three days
before 2026-08-16, then 61 more in the six days after it. The line count moved by 977 over
the same six days. Nothing here was rewritten to make those numbers move — they moved
because the original project kept being worked on, which is exactly why a figure quoted
without a date is worth less than no figure at all.

Both numbers are reproducible against the source tree: lines are
`app/src/main/**/*.kt`, tests are the unit suite. Applying that method to the 2026-08-16
state returns 73,485 against the 73,411 published then — a 74-line gap, which is what
"measured on a day" honestly means.

The scripts here are generalized copies: the original project keeps its own, because a hook
that has been moved away is a hook that has gone quiet, and a hook that has gone quiet does
not announce it.

## License

Apache-2.0 — see [LICENSE](LICENSE).

Chosen over MIT deliberately, for two clauses that matter to a small tool travelling
alone: **§4(b)** — anyone who modifies these files must say so, so a degraded fork is
not mistaken for the original; and **§6** — the licence grants no right to use the
author's name to endorse anything derived from it. Every file also carries an
`SPDX-License-Identifier` header, because a vendored script leaves the LICENSE file
behind and arrives with no provenance at all.
