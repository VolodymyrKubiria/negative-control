#!/usr/bin/env node
// negative-control · https://github.com/VolodymyrKubiria/negative-control
// Copyright 2026 Volodymyr Kubiria
// SPDX-License-Identifier: Apache-2.0
// blind — blind ANY checker on purpose, automatically, and see whether its own
//         controls notice.
//
// WHY THIS EXISTS
//   `probe.sh --mutate` blinds a hook with one hand-written MUTATE line. That
//   proves one blinding of one hook. Every other checker — and every other way
//   the same hook can go blind — stays unmeasured, and a hand-written mutation
//   ages exactly like the controls it is meant to grade.
//
//   blind generates the blindings itself. It reads the checker, finds every
//   place where a small edit makes it see less — a comparison flipped, a
//   condition negated, a finding dropped on the floor, an exit code zeroed — and
//   for each one runs the checker's OWN controls against the blinded copy. A
//   blinded copy that still passes its controls is a SURVIVOR: a line of the
//   checker that nothing watches. The controls would stay green while that line
//   went blind.
//
//   The hand-work is no longer per checker. One operator set serves every
//   checker in every repository, and it re-measures the controls on every run,
//   so a control that has quietly stopped biting turns into a survivor instead
//   of a green tick.
//
// THE DEFECT THAT MOTIVATED IT (2026-12-11, a documentation repository)
//   A cross-reference checker carried a built-in positive control: a fake
//   reference to a section that does not exist had to be seen as missing. A
//   blinded copy — the line that records broken references neutralised — still
//   printed "control: works" and "broken: 0", exit 0, while a planted broken
//   reference sat in the tree. The control asserted the section list directly;
//   it never went through the code path that counts. A content checker in the
//   same repository did catch its blinding — in a --self-test mode that the
//   commit gate never ran. Both looked like working code. Neither was visible
//   without blinding them.
//
// WHAT IT DOES, IN ORDER
//   1. Copies the repository (git-visible files, or --copy paths) into a
//      sandbox. The real files are never written; a hash before and after
//      proves it.
//   2. Runs the controls on the untouched copy. They must pass — a baseline
//      that is already red cannot show anything going red. Otherwise: exit 2.
//   3. Generates mutants: one operator at one site, strings and comments masked
//      so that text is never mutated as if it were code.
//   4. Each mutant must still parse (ruby -c · python ast · node --check ·
//      bash -n). One that does not is excluded and counted: a broken mutant
//      "fails" every control and would fake a perfect score.
//   5. Runs the controls on each valid mutant, with a timeout:
//        killed   — controls went red (and matched --red, when given)
//        crashed  — non-zero, but not the controls' red signal (--red only)
//        timeout  — hung; loud, so not silent, but reported apart
//        SURVIVED — controls stayed green: the blinding went unnoticed
//      On Linux and macOS a control runs in a process group of its own, and
//      the whole group is ended when it finishes or times out: nothing it
//      started outlives its turn. On Windows its children can. Every control
//      run also gets a temp folder of its own (TMPDIR, TMP, TEMP), removed
//      after it, so a killed control leaves no files behind either.
//   6. No valid mutant at all: exit 2 — nothing was measured, and saying
//      "0 survivors" about nothing is the exact silence this repo is about.
//
// MARKING WHAT IS NOT DETECTION LOGIC
//   Mutating the controls themselves asks a different question (who controls
//   the controls) and only produces noise here: a weakened control still passes
//   when the detector works. Fence control code off:
//       # blind:off   …   # blind:on      (any comment syntax)
//   and single lines with `blind:skip`, or pass --skip '<regex>'. A marker counts
//   only as the first word of a comment (after #, //, --, ; or /*): in a string
//   it is text. Every exclusion is counted in the report, so an exclusion
//   cannot hide quietly.
//
// USAGE
//   node scripts/blind.mjs --target <file> --control '<shell cmd>' [options]
//     --root <dir>      repository root (default: git top-level of the target;
//                       paths are compared by their real location)
//     --copy <path>     copy only these paths into the sandbox (repeatable)
//     --include <path>  also copy these paths, even if git ignores them
//     --lang <l>        ruby | python | js | bash (default: from extension/shebang)
//     --red '<regex>'   output that proves the CONTROLS failed; without it any
//                       non-zero exit counts as killed
//     --skip '<regex>'  never mutate lines matching this (repeatable)
//     --only <ops>      comma list of operators (see --list-ops)
//     --max <n>         measure at most n mutants, sampled with --seed
//     --seed <n>        sampling seed (default 1)
//     --timeout <s>     per-mutant limit (default: 10 × baseline + 2 s, ≥ 10 s)
//     --json            machine-readable report
//     --keep            keep the sandbox for inspection
//     --accept-mask-drift  run even when the masker ends inside a literal
//                       (it lost sync with the file; normally refused)
//   node scripts/blind.mjs --list-ops
//   node scripts/blind.mjs --self-test
//
// EXIT
//   0 — every valid blinding was caught by the controls
//   1 — at least one blinding SURVIVED: those lines are unwatched
//   2 — no verdict: bad arguments, baseline already red, nothing measurable,
//       or the sandbox could not be built

import { spawnSync } from "node:child_process";
import {
  readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync,
  existsSync, statSync, readdirSync, symlinkSync, realpathSync,
} from "node:fs";
import { join, dirname, basename, relative, resolve, isAbsolute, extname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);

// ── operators ────────────────────────────────────────────────────────────────
// Each rule matches on the MASKED line (string and comment characters replaced
// by NUL), so indices map 1:1 onto the original and text is never mutated.
// Lookbehinds keep each rule off neighbouring tokens (`<<`, `=>`, `->`, `<=>`).
const R = (op, langs, re, repl) => ({ op, langs, re, repl });
const ALL = ["ruby", "python", "js", "bash"];
const RULES = [
  // eq-flip — equality tests inverted
  R("eq-flip", ["ruby", "python"], /(?<![=!<>])==(?![=~])/g, "!="),
  R("eq-flip", ["ruby", "python"], /(?<![=!<>])!=(?!=)/g, "=="),
  R("eq-flip", ["ruby"], /(?<![=!])=~/g, "!~"),
  R("eq-flip", ["ruby"], /!~/g, "=~"),
  R("eq-flip", ["js"], /===/g, "!=="),
  R("eq-flip", ["js"], /!==/g, "==="),
  R("eq-flip", ["js"], /(?<![=!<>])==(?!=)/g, "!="),
  R("eq-flip", ["js"], /(?<![=!<>])!=(?!=)/g, "=="),
  R("eq-flip", ["bash"], /(?<=\s)==(?=\s)/g, "!="),
  R("eq-flip", ["bash"], /(?<=\s)!=(?=\s)/g, "=="),
  R("eq-flip", ["bash"], /(?<=\s)-eq(?=\s)/g, "-ne"),
  R("eq-flip", ["bash"], /(?<=\s)-ne(?=\s)/g, "-eq"),
  // rel-flip — orderings inverted
  R("rel-flip", ["ruby", "python", "js"], /(?<![<=!>])<=(?![=>])/g, ">"),
  R("rel-flip", ["ruby", "python", "js"], /(?<![>=<-])>=(?!=)/g, "<"),
  R("rel-flip", ["ruby", "python", "js"], /(?<![<=-])<(?![<=>-])/g, ">="),
  R("rel-flip", ["ruby", "python", "js"], /(?<![>=-])>(?![>=])/g, "<="),
  R("rel-flip", ["bash"], /(?<=\s)-lt(?=\s)/g, "-ge"),
  R("rel-flip", ["bash"], /(?<=\s)-le(?=\s)/g, "-gt"),
  R("rel-flip", ["bash"], /(?<=\s)-gt(?=\s)/g, "-le"),
  R("rel-flip", ["bash"], /(?<=\s)-ge(?=\s)/g, "-lt"),
  // bool-flip
  R("bool-flip", ["ruby", "js", "bash"], /\btrue\b/g, "false"),
  R("bool-flip", ["ruby", "js", "bash"], /\bfalse\b/g, "true"),
  R("bool-flip", ["python"], /\bTrue\b/g, "False"),
  R("bool-flip", ["python"], /\bFalse\b/g, "True"),
  // and-or
  R("and-or", ["ruby", "js", "bash"], /&&/g, "||"),
  R("and-or", ["ruby", "js", "bash"], /\|\|/g, "&&"),
  R("and-or", ["ruby", "python"], /\band\b/g, "or"),
  R("and-or", ["ruby", "python"], /\bor\b/g, "and"),
  // not-drop — a negation removed
  R("not-drop", ["ruby", "js"], /(?<![\w)\]}!=])!(?=[\w(@$[!])/g, ""),
  R("not-drop", ["python"], /\bnot\s+/g, ""),
  R("not-drop", ["bash"], /(?<=^|[\s;(\[])!(?=\s)/g, ""),
  // cond-flip — a whole condition negated (python and js: see conditionSites)
  R("cond-flip", ["ruby"], /(?<![\w.:])unless\b/g, "if"),
  R("cond-flip", ["ruby"], /(?<![\w.:])if\b/g, "unless"),
  R("cond-flip", ["bash"], /(?<![\w-])(?:if|elif|while)\s+(?![!\s])/g, (m) => `${m}! `),
  // drop-finding — the finding is recorded into a throwaway, or a counter stalls
  R("drop-finding", ["ruby"], /(?<![\w@.:$])[a-z_@][\w@]*(?=\s*<<\s*(?![~-]?['"`]?[A-Z_]{2,}))/g, "[]"),
  R("drop-finding", ["ruby"], /(?<![\w@.:$])[a-z_@][\w@]*(?=\.(?:push|append|unshift)\()/g, "[]"),
  R("drop-finding", ["python"], /(?<![\w.])[A-Za-z_]\w*(?=\.(?:append|extend|insert)\()/g, "[]"),
  R("drop-finding", ["python"], /(?<![\w.])[A-Za-z_]\w*(?=\.add\()/g, "set()"),
  R("drop-finding", ["js"], /(?<![\w$.])[A-Za-z_$][\w$]*(?=\.(?:push|unshift)\()/g, "[]"),
  R("drop-finding", ["js"], /(?<![\w$.])[A-Za-z_$][\w$]*(?=\.add\()/g, "new Set()"),
  R("drop-finding", ["ruby", "python", "js"], /(?<=\+=\s*)1\b/g, "0"),
  R("drop-finding", ["js"], /(?<=[\w\]])\+\+/g, "+=0"),
  R("drop-finding", ["bash"], /(?<=\$\(\(\s*[A-Za-z_][A-Za-z0-9_]*\s*\+\s*)1(?=\s*\)\))/g, "0"),
  R("drop-finding", ["bash"], /(?<=\(\(\s*[A-Za-z_][A-Za-z0-9_]*)\+\+(?=\s*\)\))/g, "+=0"),
  R("drop-finding", ["bash"], /(?<=(?:^|[\s;])[A-Za-z_][A-Za-z0-9_]*=)1(?=$|[\s;])/g, "0"),
  // exit-zero — the verdict itself silenced
  R("exit-zero", ["ruby"], /(?<=\bexit!?\s*\(?\s*)[12]\b/g, "0"),
  R("exit-zero", ["ruby", "js"], /(?<=\?\s*0\s*:\s*)[12]\b/g, "0"),
  R("exit-zero", ["ruby", "js"], /(?<=\?\s*)[12](?=\s*:\s*0\b)/g, "0"),
  R("exit-zero", ["ruby"], /\babort\b/g, "warn"),
  R("exit-zero", ["ruby"], /(?<![\w.])raise\b/g, "warn"),
  R("exit-zero", ["python"], /(?<=\b(?:sys\.)?exit\(\s*)[12](?=\s*\))/g, "0"),
  R("exit-zero", ["python"], /(?<![\w.])raise\s+(?=\S)/g, "_ = "),
  R("exit-zero", ["js"], /(?<=\bprocess\.exit\(\s*)[12](?=\s*\))/g, "0"),
  R("exit-zero", ["js"], /(?<=\bexitCode\s*=\s*)[12]\b/g, "0"),
  R("exit-zero", ["js"], /(?<![\w$.])throw\s+(?=\S)/g, "void "),
  R("exit-zero", ["bash"], /(?<=\b(?:exit|return)\s+)[12]\b/g, "0"),
];
const OP_DOC = {
  "eq-flip": "an equality test inverted (== ↔ !=, -eq ↔ -ne, =~ ↔ !~)",
  "rel-flip": "an ordering inverted (< ↔ >=, > ↔ <=, -lt ↔ -ge …)",
  "bool-flip": "a boolean literal flipped",
  "and-or": "a conjunction turned into a disjunction and back",
  "not-drop": "a negation removed",
  "cond-flip": "a whole condition negated (if ↔ unless, if ! …, if not (…))",
  "drop-finding": "a finding recorded into a throwaway, or a counter that stops counting",
  "exit-zero": "the verdict silenced: exit/abort/raise/throw turned harmless",
};

// ── masking ──────────────────────────────────────────────────────────────────
// Returns one masked string per line, same length, string, regex-literal and
// comment chars replaced by NUL; code inside ${…} (js) and #{…} (ruby) stays
// code. The array carries `.neutral`: whether the file ended outside every
// literal. A masker that lost sync either mutates text or swallows code, and
// both look like an ordinary report — so a file that does not end neutral is
// refused (2026-12-11: a regex literal holding a backtick swallowed most of a
// 600-line file, and blind reported 17 mutants without a word).
const REGEX_PREV = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KW = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw",
  "instanceof", "yield", "await", "when", "if", "elsif", "unless", "and", "or", "not", "then", "while", "until"]);
const CLOSE = { "(": ")", "[": "]", "{": "}", "<": ">" };
// Which quotes open a string, per language: can it span lines, do backslashes
// escape, and what opens code inside it. A bash or ruby string may run over
// many lines; reading it one line at a time turns its text into "code"
// (2026-12-11: the words "if the change is needed" inside a hook's multi-line
// message were blinded as if they were a condition).
const STRINGS = {
  js: { "`": { interp: "${", multi: true, esc: true }, '"': { esc: true }, "'": { esc: true } },
  python: { '"': { esc: true }, "'": { esc: true } },
  ruby: { '"': { interp: "#{", multi: true, esc: true }, "'": { multi: true, esc: true } },
  bash: { '"': { interp: "$(", multi: true, esc: true }, "'": { multi: true, esc: false } },
};

function maskLines(lines, lang, st = { block: false, triple: null, heredoc: null, rbBegin: false, stack: [], openedAt: 0 }) {
  const out = lines.map((raw, k) => maskLine(raw.replace(/\r$/, ""), lang, st, k + 1));
  out.neutral = !st.block && !st.triple && !st.heredoc && !st.rbBegin && st.stack.length === 0 && !st.stuck;
  out.openedAt = st.stack.length ? st.stack[0].line : st.openedAt;
  out.stuck = st.stuck || 0;
  return out;
}

// End of a regex literal starting at i, or -1 when it is not one.
function scanRegex(line, i) {
  let j = i + 1, cls = false;
  // No regex starts with a space here: in `i++ / 2` the slash divides. One may start with `=`:
  // a division-assignment never follows an operator, so it never reaches this point.
  if (line[j] === " ") return -1;
  while (j < line.length) {
    const c = line[j];
    if (c === "\\") { j += 2; continue; }
    if (cls) { if (c === "]") cls = false; j++; continue; }
    if (c === "[") { cls = true; continue; } // the class branch takes the [ on the next turn
    if (c === "/") { j++; while (j < line.length && /[a-z]/i.test(line[j])) j++; return j; }
    j++;
  }
  return -1;
}

function maskLine(line, lang, st, lineNo) {
  const ch = line.split("");
  const n = line.length;
  const mask = (a, b) => { for (let k = Math.max(0, a); k < Math.min(b, n); k++) ch[k] = "\0"; };
  const open = () => { st.openedAt = lineNo; };
  if (st.heredoc) {
    const body = st.heredocDash ? line.replace(/^\t+/, "") : line;
    mask(0, n);
    if ((lang === "ruby" ? line.trim() : body) === st.heredoc) st.heredoc = null;
    return ch.join("");
  }
  if (st.rbBegin) { mask(0, n); if (/^=end\b/.test(line)) st.rbBegin = false; return ch.join(""); }
  if (lang === "ruby" && /^=begin\b/.test(line)) { st.rbBegin = true; open(); mask(0, n); return ch.join(""); }
  let i = 0, prev = "", word = "", last = -1;
  while (i < n) {
    // Every step must move on. One that does not is a bug in this masker (2026-12-11: a ruby
    // global inside #{…} looped forever); it ends in a refusal, not in a hang.
    if (i === last) { st.stuck = st.stuck || lineNo; mask(i, n); break; }
    last = i;
    if (st.block) {
      const e = line.indexOf("*/", i);
      if (e < 0) { mask(i, n); break; }
      mask(i, e + 2); i = e + 2; st.block = false; continue;
    }
    if (st.triple) {
      const e = line.indexOf(st.triple, i);
      if (e < 0) { mask(i, n); break; }
      mask(i, e + 3); i = e + 3; st.triple = null; continue;
    }
    const top = st.stack[st.stack.length - 1];
    if (top && top.t === "str") {
      let j = i;
      while (j < n) {
        const d = line[j];
        if (top.esc && d === "\\") { j += 2; continue; }
        if (top.open && d === top.open) { top.depth++; j++; continue; }
        if (d === top.q && (!top.open || --top.depth === 0)) break;
        if (top.interp && line.startsWith(top.interp, j)) break;
        j++;
      }
      mask(i, Math.min(j, n));
      if (j >= n) { if (!top.multi) st.stack.pop(); break; }
      if (line[j] === top.q) { mask(j, j + 1); st.stack.pop(); i = j + 1; prev = "x"; word = ""; continue; }
      const o = top.interp.slice(-1);
      mask(j, j + top.interp.length);
      st.stack.push({ t: "code", open: o, close: CLOSE[o], depth: 1, line: lineNo });
      i = j + top.interp.length; prev = "("; word = ""; continue;
    }
    const c = line[i], two = line.slice(i, i + 2), three = line.slice(i, i + 3);
    if (top && top.t === "code") {
      if (c === top.open) top.depth++;
      else if (c === top.close && --top.depth === 0) { mask(i, i + 1); st.stack.pop(); i++; prev = "x"; continue; }
    }
    if (lang === "bash" && c === "\\") { i += 2; prev = "x"; word = ""; continue; }
    if (lang === "js" && two === "//") { mask(i, n); break; }
    if (lang === "js" && two === "/*") { st.block = true; open(); mask(i, i + 2); i += 2; continue; }
    if ((lang === "ruby" || lang === "python") && c === "#") { mask(i, n); break; }
    if (lang === "bash" && c === "#" && (i === 0 || /\s/.test(line[i - 1]))) { mask(i, n); break; }
    if (lang === "ruby" && c === "$") {
      // A global is code: $stderr, $1, $-w, or one punctuation character. $' $" and $` must not
      // open a string.
      const g = /^\$(?:[A-Za-z_]\w*|\d+|-\w|[!@&\x60\x27\x22+~=\/\\,;.<>*$?:])/.exec(line.slice(i));
      i += g ? g[0].length : 1; prev = "x"; word = ""; continue;
    }
    if (lang === "python" && (three === '"""' || three === "'''")) {
      st.triple = three; open(); mask(i, i + 3); i += 3; continue;
    }
    if (lang === "ruby") {
      const h = /^<<([~-]?)(['"`]?)([A-Z_][A-Z0-9_]*)\2/.exec(line.slice(i));
      if (h) { st.heredoc = h[3]; open(); mask(i, i + h[0].length); i += h[0].length; continue; }
      const p = /^%[qQwWiIrsx]?([([{<|!/])/.exec(line.slice(i));
      if (p && (i === 0 || /[\s(=,[]/.test(line[i - 1])) && line[i + p[0].length] !== " ") {
        const o = p[1], cl = CLOSE[o] || o;
        mask(i, i + p[0].length);
        st.stack.push({ t: "str", q: cl, open: cl !== o ? o : null, depth: 1, multi: true, esc: true, line: lineNo });
        i += p[0].length; continue;
      }
    }
    if (lang === "bash") {
      const h = /^<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(line.slice(i));
      if (h) { st.heredoc = h[3]; st.heredocDash = h[1] === "-"; open(); mask(i, i + h[0].length); i += h[0].length; continue; }
    }
    if ((lang === "js" || lang === "ruby") && c === "/" && two !== "//" && two !== "/*") {
      const ok = REGEX_PREV.has(prev) || REGEX_KW.has(word) ||
        (lang === "ruby" && prev === "w" && i > 0 && line[i - 1] === " " && i + 1 < n && !/[\s=]/.test(line[i + 1]));
      if (ok) {
        const e = scanRegex(line, i);
        if (e > 0) { mask(i, e); i = e; prev = "x"; word = ""; continue; }
      }
    }
    const spec = STRINGS[lang][c];
    if (spec) { mask(i, i + 1); st.stack.push({ t: "str", q: c, ...spec, line: lineNo }); i++; continue; }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && (lang === "ruby" ? /[\w?!]/ : /[\w$]/).test(line[j])) j++;
      word = line.slice(i, j).replace(/[?!]$/, ""); prev = "w"; i = j; continue;
    }
    if (/\d/.test(c)) { while (i < n && /[\w.]/.test(line[i])) i++; prev = "x"; word = ""; continue; }
    if (!/\s/.test(c)) { prev = c; word = ""; }
    i++;
  }
  return ch.join("");
}

// ── sites ────────────────────────────────────────────────────────────────────
// A marker counts only as the first word of a comment: right after #, //, --, ; or /*. Inside a
// string, or further on in a comment, it is an ordinary word. Until 2026-12-11 it counted anywhere:
// the description of one of this file's own controls closed its fence half-way, so 157 lines of
// controls were blinded as detection logic, while 24 lines of detection logic (this parser and
// most of the human report) were silently left out.
const marker = (w) => new RegExp(`(?:#|//|--|;|/\\*)\\s*blind:${w}\\b`);
const FENCE_OFF = marker("off"), FENCE_ON = marker("on"), FENCE_SKIP = marker("skip");
function excludedLines(lines, skips) {
  const out = new Set();
  let off = false;
  lines.forEach((l, k) => {
    if (FENCE_OFF.test(l)) off = true;
    if (off || FENCE_SKIP.test(l) || skips.some((re) => re.test(l))) out.add(k);
    if (FENCE_ON.test(l)) off = false;
  });
  return out;
}

// Whole-condition negation for python and js needs the condition's extent.
function conditionSites(masked, lang, k) {
  const sites = [];
  if (lang === "python") {
    const m = /\b(?:if|elif|while)\s+(.+?):[\s\0]*$/d.exec(masked);
    if (m && !/^not\b/.test(m[1])) {
      const [a, b] = m.indices[1];
      sites.push({ line: k, col: a, len: b - a, op: "cond-flip", wrap: ["not (", ")"] });
    }
  }
  if (lang === "js") {
    const re = /\b(?:if|while)\s*\(/g;
    let m;
    while ((m = re.exec(masked))) {
      let depth = 1, j = m.index + m[0].length;
      const start = j;
      for (; j < masked.length && depth > 0; j++) {
        if (masked[j] === "(") depth++;
        else if (masked[j] === ")") depth--;
      }
      if (depth === 0) sites.push({ line: k, col: start, len: j - 1 - start, op: "cond-flip", wrap: ["!(", ")"] });
    }
  }
  return sites;
}

function findSites(lines, lang, skips, only) {
  const masked = maskLines(lines, lang);
  const excluded = excludedLines(lines, skips);
  const sites = [];
  masked.forEach((ml, k) => {
    if (excluded.has(k)) return;
    for (const rule of RULES) {
      if (!rule.langs.includes(lang)) continue;
      if (only && !only.includes(rule.op)) continue;
      rule.re.lastIndex = 0; // matchAll starts where the last test() on this shared regex stopped
      for (const m of ml.matchAll(rule.re)) {
        const repl = typeof rule.repl === "function" ? rule.repl(m[0]) : rule.repl;
        sites.push({ line: k, col: m.index, len: m[0].length, op: rule.op, repl });
      }
    }
    if (!only || only.includes("cond-flip")) sites.push(...conditionSites(ml, lang, k));
  });
  // Deterministic order and ids. No two rules make the same edit at one spot (control ㉖), so
  // each site is one mutant.
  return sites
    .sort((a, b) => a.line - b.line || a.col - b.col || a.op.localeCompare(b.op))
    .map((s) => ({ ...s, id: `L${s.line + 1}:${s.col + 1}:${s.op}` }));
}

function applySite(lines, s) {
  const out = lines.slice();
  const raw = out[s.line];
  const cr = raw.endsWith("\r") ? "\r" : "";
  const line = cr ? raw.slice(0, -1) : raw;
  const mid = line.slice(s.col, s.col + s.len);
  const repl = s.wrap ? `${s.wrap[0]}${mid}${s.wrap[1]}` : s.repl;
  out[s.line] = line.slice(0, s.col) + repl + line.slice(s.col + s.len) + cr;
  return { lines: out, before: line, after: line.slice(0, s.col) + repl + line.slice(s.col + s.len) };
}

// ── helpers ──────────────────────────────────────────────────────────────────
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function detectLang(path, text) {
  const ext = extname(path).toLowerCase();
  if (ext === ".rb") return "ruby";
  if (ext === ".py") return "python";
  if ([".js", ".mjs", ".cjs"].includes(ext)) return "js";
  if ([".sh", ".bash"].includes(ext)) return "bash";
  const first = text.split("\n", 1)[0];
  if (/^#!.*\bruby\b/.test(first)) return "ruby";
  if (/^#!.*\bpython/.test(first)) return "python";
  if (/^#!.*\bnode\b/.test(first)) return "js";
  if (/^#!.*\b(ba|z)?sh\b/.test(first)) return "bash";
  return null;
}

function syntaxCheck(lang, cwd, rel) {
  const cmd = {
    ruby: ["ruby", ["-c", rel]],
    python: ["python3", ["-c", "import ast,sys; ast.parse(open(sys.argv[1], encoding='utf-8').read())", rel]],
    js: [process.execPath, ["--check", rel]],
    bash: ["bash", ["-n", rel]],
  }[lang];
  const r = spawnSync(cmd[0], cmd[1], { cwd, encoding: "utf8" });
  if (r.error && r.error.code === "ENOENT") return "unmeasured";
  return r.status === 0 ? "ok" : "invalid";
}

// A control that hangs, or leaves a process behind, must not outlive its turn. A plain spawnSync
// timeout kills only the shell, and its children run on: while this release was measured, hung
// mutants left 255 processes behind, about 14 of 16 cores busy and a load average near 700. Every
// later timing was then a guess, and a slow but working control could pass for "timed out".
//
// On Linux and macOS each control therefore runs under this supervisor, in a node process of its
// own. The control gets a process group; when it ends, when its time is up, or when blind itself
// is stopped, the whole group is ended: TERM first, so that a supervisor nested inside (blind run
// by blind) can end its own group, then KILL. The supervisor is code, not a string, so that blind
// blinds it too. Windows has no process groups to kill: there a plain timeout stays, with its limit.
function supervise() {
  const { spawn } = require("node:child_process");
  const { writeSync } = require("node:fs");
  const { constants } = require("node:os");
  const [control, ms] = [process.argv[1], Number(process.argv[2])];
  const parent = process.ppid;
  // fd 3 reports a timeout to blind. The control gets a pipe of its own there, so that nothing it
  // starts can hold blind's pipe open, or write to it.
  const c = spawn("bash", ["-c", control], { stdio: ["inherit", "inherit", "inherit", "pipe"], detached: true });
  c.stdio[3].on("error", () => {}).resume();
  const alive = () => { try { process.kill(-c.pid, 0); return true; } catch { return false; } };
  const nap = (t) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, t);
  const end = () => {
    try { process.kill(-c.pid, "SIGTERM"); } catch { return; }
    for (let i = 0; i < 50 && alive(); i++) nap(20);
    try { process.kill(-c.pid, "SIGKILL"); } catch { /* the group is gone */ }
  };
  let late = false;
  const timer = setTimeout(() => { late = true; end(); }, ms);
  const gone = () => { end(); process.exit(1); }; // blind:skip — equivalent: runs only when blind is gone or being stopped, so nobody reads this exit code
  const orphan = setInterval(() => { if (process.ppid !== parent) gone(); }, 250);
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, gone);
  c.on("error", (e) => { process.stderr.write(`blind: the control did not start: ${e.message}\n`); process.exit(127); });
  c.on("exit", (code, signal) => {
    clearTimeout(timer);
    clearInterval(orphan);
    end();
    if (late) writeSync(3, "timeout");
    process.exit(code === null ? 128 + (constants.signals[signal] || 0) : code);
  });
}

function removeTree(p) {
  rmSync(p, {
    recursive: true,
    force: true, // blind:skip — equivalent: force matters only for a path already gone, and only blind removes the sandbox and the temp folders
  });
}

function runControl(control, cwd, timeoutMs) {
  const t0 = Date.now();
  // A temp folder of its own, removed afterwards: a control that is killed cannot clean up after
  // itself, and a self-test that copies fixtures into a temp folder would leave one per timeout.
  const tmp = mkdtempSync(join(tmpdir(), "blind-tmp-"));
  const env = { ...process.env, BLIND_SANDBOX: cwd, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  const opts = { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env };
  let r;
  try {
    r = process.platform === "win32"
      ? spawnSync("bash", ["-c", control], { ...opts, timeout: timeoutMs })
      : spawnSync(process.execPath, ["-e", `(${supervise})()`, "--", control, String(timeoutMs)],
        { ...opts, stdio: ["pipe", "pipe", "pipe", "pipe"], timeout: timeoutMs + 15000, killSignal: "SIGKILL" });
  } finally {
    try { removeTree(tmp); } catch { /* on Windows a child the control left may hold it */ }
  }
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  const secs = (Date.now() - t0) / 1000;
  const late = (r.error && r.error.code === "ETIMEDOUT") || String((r.output && r.output[3]) || "").includes("timeout");
  if (late) return { kind: "timeout", out, secs };
  if (r.error) return { kind: "error", out: String(r.error), secs };
  return { kind: "exit", status: r.status, signal: r.signal, out, secs };
}

function gitTop(dir) {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

function gitFiles(root) {
  const r = spawnSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return null;
  return r.stdout.toString("utf8").split("\0").filter(Boolean);
}

function walk(root, rel, acc, cap) {
  const abs = join(root, rel);
  let st;
  try { st = statSync(abs); } catch { return; }
  if (st.isFile()) { acc.push(rel); return; }
  if (!st.isDirectory()) return;
  for (const name of readdirSync(abs)) {
    if (name === ".git" || name === "node_modules") continue;
    if (acc.length > cap) return;
    walk(root, rel ? `${rel}/${name}` : name, acc, cap);
  }
}

function copyInto(root, sandbox, rels) {
  let copied = 0;
  for (const rel of rels) {
    const src = join(root, rel), dst = join(sandbox, rel);
    try {
      if (!statSync(src).isFile()) continue;
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      copied++;
    } catch { /* listed, then gone or unreadable: not copied */ }
  }
  return { copied };
}

// Seeded PRNG (mulberry32) so --max samples the same mutants every run.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sample(list, max, seed) {
  if (!max || list.length <= max) return list;
  const r = rng(seed), idx = list.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return idx.slice(0, max).sort((a, b) => a - b).map((i) => list[i]);
}

function usage(msg) {
  if (msg) console.error(`blind: ${msg}`);
  console.error("usage: node scripts/blind.mjs --target <file> --control '<shell cmd>' [--root d] [--copy p]... [--include p]... [--lang l] [--red re] [--skip re]... [--only ops] [--max n] [--seed n] [--timeout s] [--json] [--keep] [--accept-mask-drift]");
  console.error("       node scripts/blind.mjs --list-ops | --self-test");
  process.exit(2);
}

function parseArgs(argv) {
  const o = { copy: [], include: [], skip: [], only: null, max: 0, seed: 1, timeout: 0, json: false, keep: false, acceptMaskDrift: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) usage(`${a} needs a value`); return argv[++i]; };
    switch (a) {
      case "--target": o.target = next(); break;
      case "--control": o.control = next(); break;
      case "--root": o.root = next(); break;
      case "--copy": o.copy.push(next()); break;
      case "--include": o.include.push(next()); break;
      case "--lang": o.lang = next(); break;
      case "--red": o.red = next(); break;
      case "--skip": o.skip.push(next()); break;
      case "--only": o.only = next().split(",").map((s) => s.trim()).filter(Boolean); break;
      case "--max": o.max = Number.parseInt(next(), 10); break;
      case "--seed": o.seed = Number.parseInt(next(), 10); break;
      case "--timeout": o.timeout = Number.parseFloat(next()); break;
      case "--json": o.json = true; break;
      case "--keep": o.keep = true; break;
      case "--accept-mask-drift": o.acceptMaskDrift = true; break;
      case "--self-test": o.selfTest = true; break;
      case "--list-ops": o.listOps = true; break;
      case "-h": case "--help": usage(); break;
      default: usage(`unknown argument ${a}`);
    }
  }
  return o;
}

// ── the run ──────────────────────────────────────────────────────────────────
function refuse(o, why, extra = {}) {
  if (o.json) console.log(JSON.stringify({ verdict: "no-verdict", reason: why, ...extra }, null, 2));
  else console.log(`❌ blind — no verdict: ${why}`);
  return 2;
}

function run(o) {
  if (!o.target || !o.control) usage("--target and --control are required");
  if (o.only) {
    const unknown = o.only.filter((op) => !OP_DOC[op]);
    if (unknown.length) usage(`unknown operator(s): ${unknown.join(", ")} — see --list-ops`);
  }
  let skips;
  try { skips = o.skip.map((s) => new RegExp(s)); } catch (e) { usage(`bad --skip regex: ${e.message}`); }
  let red = null;
  if (o.red) { try { red = new RegExp(o.red); } catch (e) { usage(`bad --red regex: ${e.message}`); } }

  const target = resolve(o.target);
  if (!existsSync(target) || !statSync(target).isFile()) return refuse(o, `target not found: ${o.target}`);
  const original = readFileSync(target);
  const before = sha(original);
  const text = original.toString("utf8");
  const lang = o.lang || detectLang(target, text);
  if (!["ruby", "python", "js", "bash"].includes(lang)) {
    return refuse(o, `cannot tell the language of ${o.target} — pass --lang ruby|python|js|bash`);
  }
  // One folder can have several names (on macOS /var is /private/var; on Windows C:\Users\RUNNER~1
  // is a short name), and git gives the real one: compare real paths. The target's own name is
  // kept, so a target that is a link stays itself.
  const real = (p) => { try { return realpathSync.native(p); } catch { return p; } };
  const root = real(resolve(o.root || gitTop(dirname(target)) || dirname(target)));
  const rel = relative(root, join(real(dirname(target)), basename(target))).split("\\").join("/");
  if (rel.startsWith("..") || isAbsolute(rel)) return refuse(o, `target ${o.target} is outside the root ${root}`);

  // sites first: nothing to blind means nothing to copy
  const lines = text.split("\n");
  const ml = maskLines(lines, lang);
  if (!ml.neutral && !o.acceptMaskDrift) {
    if (ml.stuck) return refuse(o, `the masker made no progress on line ${ml.stuck} of this ${lang} file — a bug in blind, not in the file. The rest of that line would go unmeasured. Report the line; --accept-mask-drift overrides`);
    return refuse(o, `the masker ended inside a literal or comment opened near line ${ml.openedAt} — it lost sync with this ${lang} file, so mutants would come from text or code would be skipped. Report the line; --accept-mask-drift overrides`);
  }
  const all = findSites(lines, lang, skips, o.only);
  const excluded = excludedLines(lines, skips).size;
  const sites = sample(all, o.max, o.seed);

  const sandbox = mkdtempSync(join(tmpdir(), "blind-"));
  const cleanup = () => { if (!o.keep) removeTree(sandbox); };
  try {
    let rels;
    if (o.copy.length) {
      rels = [];
      for (const p of o.copy) walk(root, p.split("\\").join("/").replace(/\/$/, ""), rels, 200000);
    } else {
      rels = gitFiles(root);
      if (!rels) { rels = []; walk(root, "", rels, 200000); }
    }
    for (const p of o.include) walk(root, p.split("\\").join("/").replace(/\/$/, ""), rels, 200000);
    if (!rels.includes(rel)) rels.push(rel);
    const { copied } = copyInto(root, sandbox, [...new Set(rels)]);
    if (!existsSync(join(sandbox, rel))) return refuse(o, "the target did not reach the sandbox");

    const base = runControl(o.control, sandbox, 600000);
    if (base.kind !== "exit" || base.status !== 0) {
      const tail = base.out.trim().split("\n").slice(-12).join("\n   │ ");
      return refuse(o, `the controls are already red on the untouched copy (${base.kind === "exit" ? `exit ${base.status}` : base.kind}) — nothing can be seen going red\n   │ ${tail}`, { files_copied: copied });
    }
    if (red && red.test(base.out)) {
      return refuse(o, `--red /${o.red}/ already matches the passing baseline output — it cannot tell red from green`);
    }
    const timeoutMs = Math.round(1000 * (o.timeout || Math.max(10, base.secs * 10 + 2)));

    const results = [];
    const sbTarget = join(sandbox, rel);
    for (const s of sites) {
      const m = applySite(lines, s);
      writeFileSync(sbTarget, m.lines.join("\n"));
      const syn = syntaxCheck(lang, sandbox, rel);
      let status;
      if (syn === "invalid") status = "invalid";
      else {
        const r = runControl(o.control, sandbox, timeoutMs);
        if (r.kind === "timeout") status = "timeout";
        else if (r.kind === "error") status = "crashed";
        else if (r.status === 0) status = "survived";
        else if (red) status = red.test(r.out) ? "killed" : "crashed";
        else status = "killed";
      }
      results.push({ id: s.id, op: s.op, line: s.line + 1, before: m.before.trim(), after: m.after.trim(), syntax: syn, status });
    }
    writeFileSync(sbTarget, original);

    // The real target must be byte-identical: this tool reads, it never writes.
    const after = sha(readFileSync(target));
    if (after !== before) return refuse(o, `the real target changed during the run (${o.target}) — someone else is writing it; no verdict`);

    const count = (k) => results.filter((r) => r.status === k).length;
    const survived = results.filter((r) => r.status === "survived");
    const measured = results.length - count("invalid");
    const unmeasuredSyntax = results.filter((r) => r.syntax === "unmeasured").length;
    const verdict = measured === 0 ? "no-verdict" : survived.length ? "survivors" : "all-caught";
    const report = {
      target: rel, lang, control: o.control, root, files_copied: copied,
      baseline: { exit: 0, secs: Number(base.secs.toFixed(2)) },
      excluded_lines: excluded, generated: all.length, sampled: sites.length,
      invalid: count("invalid"), measured, killed: count("killed"), crashed: count("crashed"),
      timeout: count("timeout"), survived: survived.length, syntax_unmeasured: unmeasuredSyntax,
      survivors: survived.map(({ id, op, line, before, after }) => ({ id, op, line, before, after })),
      mutants: results.map(({ id, status }) => ({ id, status })),
      verdict,
    };
    if (o.json) console.log(JSON.stringify(report, null, 2));
    else printReport(report, o);
    return verdict === "all-caught" ? 0 : verdict === "survivors" ? 1 : 2;
  } finally {
    cleanup();
  }
}

function printReport(r, o) {
  console.log(`🔬 blind — ${r.target} (${r.lang}), controls: ${r.control}`);
  console.log(`   sandbox: ${r.files_copied} file(s) copied · baseline controls: exit 0 (${r.baseline.secs} s)`);
  console.log(`   mutants: ${r.generated} generated${r.sampled < r.generated ? `, ${r.sampled} sampled (--max ${o.max}, --seed ${o.seed})` : ""} · ${r.invalid} unparseable, excluded · ${r.measured} run · ${r.excluded_lines} line(s) excluded by blind:off/skip`);
  if (r.syntax_unmeasured) console.log(`   ⚠️  parse check unavailable for ${r.syntax_unmeasured} mutant(s): the ${r.lang} interpreter is missing — crashes below may be parse errors`);
  console.log(`   ✅ killed ${r.killed} · 💥 crashed ${r.crashed} · ⏱ timed out ${r.timeout} · 🔴 survived ${r.survived}`);
  if (r.survivors.length) {
    console.log("");
    console.log("   🔴 survived — the controls stayed green while the checker went blind here:");
    for (const s of r.survivors) {
      console.log(`      L${s.line}  ${s.op.padEnd(12)} ${s.before.slice(0, 90)}`);
      console.log(`      ${" ".repeat(String(s.line).length + 1)}  ${"".padEnd(12)} → ${s.after.slice(0, 90)}`);
    }
  }
  console.log("");
  if (r.verdict === "no-verdict") {
    console.log("❌ blind — no verdict: no valid mutant was run, so nothing was measured");
  } else if (r.verdict === "survivors") {
    console.log(`❌ ${r.survived} of ${r.measured} blinded variant(s) passed the controls — those lines are unwatched`);
  } else {
    console.log(`✅ all ${r.measured} blinded variant(s) were caught — these controls can fail where it matters`);
  }
}

// blind:off — the controls themselves are not detection logic (see header)
// ── controls for blind itself ────────────────────────────────────────────────
// The instrument that grades everyone's controls needs its own: a broken
// sandbox, a mask that lets text through, a refusal path that does not refuse —
// each would print a perfect score. Every control drives the real CLI against
// fixture checkers in a temporary tree.
function selfTest() {
  const T = mkdtempSync(join(tmpdir(), "blind-selftest-"));
  let fail = 0, n = 0;
  const check = (ok, label, detail = "") => {
    n++;
    if (ok) console.log(`   ✅ ${label}`);
    else { fail = 1; console.log(`   🔴 ${label}${detail ? ` — ${detail}` : ""}`); }
  };
  const fixture = (dir, file, body) => {
    mkdirSync(join(T, dir), { recursive: true });
    writeFileSync(join(T, dir, file), body);
    return join(T, dir, file);
  };
  const cli = (args) => {
    const r = spawnSync(process.execPath, [SELF, ...args, "--json"], { encoding: "utf8" });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* reported below */ }
    return { status: r.status, j, raw: `${r.stdout}${r.stderr}` };
  };

  const detect = [
    "detect() {",
    "  local n=0",
    "  while IFS= read -r line; do",
    "    if [[ \"$line\" == *TRIP* ]]; then n=$((n+1)); fi",
    "  done",
    "  echo \"found: $n\"",
    "  if [ \"$n\" -gt 0 ]; then return 1; fi",
    "  return 0",
    "}",
  ].join("\n");
  // Markers assembled, so that this file's own fence is not closed by a string.
  const OFF = "blind" + ":off", ON = "blind" + ":on";
  const fence = (body) => `# ${OFF}\n${body}\n# ${ON}`;
  const both = fence([
    'if [ "${1:-}" = "--self-test" ]; then',
    "  printf 'a\\nTRIP\\n' | detect >/dev/null; [ $? -eq 1 ] || { echo 'control: positive missed'; exit 3; }",
    "  printf 'a\\nb\\n' | detect >/dev/null; [ $? -eq 0 ] || { echo 'control: negative fired'; exit 3; }",
    "  echo 'controls ok'; exit 0",
    "fi",
  ].join("\n"));
  const negOnly = fence([
    'if [ "${1:-}" = "--self-test" ]; then',
    "  printf 'a\\nb\\n' | detect >/dev/null; [ $? -eq 0 ] || { echo 'control: negative fired'; exit 3; }",
    "  echo 'controls ok'; exit 0",
    "fi",
  ].join("\n"));
  const ctl = "bash det.sh --self-test";

  console.log("🧪 blind — controls");
  console.log("");

  // ① good controls: every blinding of the detection logic is caught
  const good = fixture("good", "det.sh", `#!/usr/bin/env bash\n${detect}\n${both}\ndetect\n`);
  const goodHash = sha(readFileSync(good));
  let r = cli(["--target", good, "--root", join(T, "good"), "--control", ctl]);
  check(r.status === 0 && r.j && r.j.measured >= 4 && r.j.survived === 0,
    "① controls that test both directions catch every blinding (exit 0, ≥ 4 measured)",
    `exit ${r.status}, measured ${r.j?.measured}, survived ${r.j?.survived}`);
  check(sha(readFileSync(good)) === goodHash, "①b the real file is byte-identical afterwards — the sandbox took every write");

  // ② decorative controls: only the negative case — blinding survives
  const deco = fixture("deco", "det.sh", `#!/usr/bin/env bash\n${detect}\n${negOnly}\ndetect\n`);
  r = cli(["--target", deco, "--root", join(T, "deco"), "--control", ctl]);
  check(r.status === 1 && r.j && r.j.survivors.some((s) => s.op === "drop-finding"),
    "② controls that never test firing → survivors, among them the dropped finding (exit 1)",
    `exit ${r.status}, survivors ${JSON.stringify(r.j?.survivors?.map((s) => s.id))}`);

  // ③ the 2026-12-11 defect: the control asserts the data, not the path that uses it
  const bypass = fixture("bypass", "det.sh", [
    "#!/usr/bin/env bash",
    "PATTERN=TRIP",
    "detect() {",
    "  local n=0",
    "  while IFS= read -r line; do",
    "    if [[ \"$line\" == *\"$PATTERN\"* ]]; then n=$((n+1)); fi",
    "  done",
    "  echo \"found: $n\"",
    "  if [ \"$n\" -gt 0 ]; then return 1; fi",
    "  return 0",
    "}",
    fence(['if [ "${1:-}" = "--self-test" ]; then', '  [ "$PATTERN" = "TRIP" ] || { echo "control: pattern lost"; exit 3; }', "  echo 'controls ok'; exit 0", "fi"].join("\n")),
    "detect",
    "",
  ].join("\n"));
  r = cli(["--target", bypass, "--root", join(T, "bypass"), "--control", ctl]);
  check(r.status === 1 && r.j && r.j.survived >= 3,
    "③ a control that asserts the data instead of running the detection path → survivors (exit 1)",
    `exit ${r.status}, survived ${r.j?.survived}`);

  // ④ baseline already red → refused; the reason gives the exit code and the controls' own last
  //    words, stderr included (a word like "timeout" in them does not make it a timeout)
  const red = fixture("red", "det.sh", `#!/usr/bin/env bash\n${detect}\n${fence('[ "${1:-}" = "--self-test" ] && { echo "control: broken, not a timeout" >&2; exit 3; }')}\ndetect\n`);
  r = cli(["--target", red, "--root", join(T, "red"), "--control", ctl]);
  check(r.status === 2 && r.j && /already red/.test(r.j.reason || "") && /\(exit 3\)/.test(r.j.reason) &&
    /control: broken, not a timeout/.test(r.j.reason),
  "④ controls already red before any blinding → refused, not graded (exit 2), with their exit code and own words",
  `exit ${r.status}, reason ${JSON.stringify(r.j?.reason)}`);
  // ④b a control ended by a signal reads as 128 + its number, the way a shell reports it; one
  //    that floods the output past 64 MiB is an error, never a timeout
  const how = [["kill -KILL $$", /\(exit 137\)/], ["head -c 70000000 /dev/zero", /\(error\)[\s\S]*ENOBUFS/]]
    .filter(([cmd]) => process.platform !== "win32" || !cmd.startsWith("kill"));
  const misread = how.filter(([cmd, re]) => {
    const x = cli(["--target", good, "--root", join(T, "good"), "--control", cmd]);
    return !(x.status === 2 && re.test(x.j?.reason || ""));
  }).map(([cmd]) => cmd);
  check(misread.length === 0, "④b a control killed by a signal reads as exit 128 + its number; a flood of output is an error, not a timeout",
    misread.join(" | "));

  // ⑤ nothing to blind → refused, never "0 survivors"
  const none = fixture("none", "det.sh", "#!/usr/bin/env bash\necho hello\nexit 0\n");
  r = cli(["--target", none, "--root", join(T, "none"), "--control", "bash det.sh"]);
  check(r.status === 2 && r.j && r.j.verdict === "no-verdict",
    "⑤ no mutable site → no verdict (exit 2), not a clean bill", `exit ${r.status}`);

  // ⑥ masking: operators inside strings and comments are not code
  const masked = fixture("masked", "det.sh", [
    "#!/usr/bin/env bash",
    "echo \"a == b && c -eq d || e\"  # x == y && z -gt 1",
    "printf '%s\\n' 'n=$((n+1)) && true'",
    "cat <<'EOF'",
    "if [ \"$x\" -lt 3 ] && true; then exit 1; fi",
    "EOF",
    "exit 0",
    "",
  ].join("\n"));
  r = cli(["--target", masked, "--root", join(T, "masked"), "--control", "bash det.sh"]);
  check(r.j && r.j.generated === 0, "⑥ strings, comments and heredocs are masked — 0 mutants from text",
    `generated ${r.j?.generated}`);

  // ⑦ an unparseable mutant is excluded and counted, never scored as killed
  const fragile = fixture("fragile", "det.mjs", [
    "class A {}",
    "class B extends A {}",
    "if (process.argv[2] === '--self-test') { const ok = 1 < 2; if (!ok) process.exit(1); }",
    "",
  ].join("\n"));
  r = cli(["--target", fragile, "--root", join(T, "fragile"), "--control", "node det.mjs --self-test", "--only", "rel-flip,eq-flip,not-drop,exit-zero,cond-flip"]);
  check(r.j && r.j.measured >= 1 && r.status !== 2,
    "⑦ js path: masking, parse check and controls work on a second language", `exit ${r.status}, ${JSON.stringify(r.j && { g: r.j.generated, inv: r.j.invalid, m: r.j.measured })}`);

  // ⑧ a parse error introduced by a mutant is filtered out
  const parse = fixture("parse", "det.sh", "#!/usr/bin/env bash\nif [ \"${1:-}\" = \"--self-test\" ]; then exit 0; fi\n[[ \"x\" == \"x\" ]] && echo same\n");
  const sites = findSites(readFileSync(parse, "utf8").split("\n"), "bash", [], null);
  const broken = { line: 1, col: 0, len: 2, op: "probe", repl: "if [[ ((" };
  const m = applySite(readFileSync(parse, "utf8").split("\n"), broken);
  writeFileSync(join(T, "parse", "broken.sh"), m.lines.join("\n"));
  check(sites.length > 0 && syntaxCheck("bash", join(T, "parse"), "broken.sh") === "invalid",
    "⑧ a mutant that does not parse is recognised as invalid (bash -n), so it cannot fake a kill");

  // ⑨ timeout: a blinding that hangs is reported, and the run still ends
  const loop = fixture("loop", "det.sh", [
    "#!/usr/bin/env bash",
    "count() { local i=0; while [ \"$i\" -lt 3 ]; do i=$((i+1)); done; echo \"$i\"; }",
    fence(['if [ "${1:-}" = "--self-test" ]; then', '  [ "$(count)" = "3" ] || exit 3', "  exit 0", "fi"].join("\n")),
    "",
  ].join("\n"));
  const t0 = Date.now();
  r = cli(["--target", loop, "--root", join(T, "loop"), "--control", "bash det.sh --self-test", "--only", "drop-finding", "--timeout", "2"]);
  check(r.j && r.j.timeout >= 1 && Date.now() - t0 < 60000,
    "⑨ a mutant that hangs is cut off by the timeout and reported as such", `timeout ${r.j?.timeout}, ${Date.now() - t0} ms`);

  // ⑩ determinism: the same seed samples the same mutants
  const a = cli(["--target", good, "--root", join(T, "good"), "--control", ctl, "--max", "2", "--seed", "7"]);
  const b = cli(["--target", good, "--root", join(T, "good"), "--control", ctl, "--max", "2", "--seed", "7"]);
  const ids = (x) => JSON.stringify(x.j?.mutants?.map((mm) => mm.id));
  check(a.j && a.j.sampled === 2 && ids(a) === ids(b), "⑩ --max with a seed samples the same mutants every run");

  // ⑪ --red that already matches the green baseline cannot tell red from green
  r = cli(["--target", good, "--root", join(T, "good"), "--control", ctl, "--red", "controls ok"]);
  check(r.status === 2, "⑪ a --red signal present in the passing baseline is refused", `exit ${r.status}`);

  // ⑫ fences: blind:off/on keep the control code out of the mutant pool
  const fencedLines = `${detect}\n${both}`.split("\n");
  const ex = excludedLines(fencedLines, []);
  check(ex.size === both.split("\n").length, "⑫ a fence excludes exactly the fenced lines",
    `excluded ${ex.size}, fenced ${both.split("\n").length}`);

  // ⑬ the operator table itself: a rule that matches nothing is dead, and a
  //    dead rule looks exactly like a checker with nothing left to blind there.
  //    No interpreter is needed — this is string work, so it runs everywhere.
  const FIX = {
    ruby: ["a == b", "a != b", "s =~ /x/", "s !~ /x/", "a <= b", "a >= b", "a < b", "a > b",
      "x = true", "y = false", "a && b", "a || b", "a and b", "a or b", "ok = !bad",
      "x unless y", "x if y", "err << m", "err.push(1)", "n += 1",
      "exit 1", "c ? 0 : 1", "c ? 1 : 0", "abort(m)", "raise m"],
    python: ["a == b", "a != b", "a <= b", "a >= b", "a < b", "a > b", "x = True", "y = False",
      "a and b", "a or b", "ok = not bad", "out.append(1)", "seen.add(1)", "n += 1",
      "sys.exit(1)", "raise ValueError(m)", "if a:"],
    js: ["a === b", "a !== b", "a == b", "a != b", "a <= b", "a >= b", "a < b", "a > b",
      "x = true", "y = false", "a && b", "a || b", "ok = !bad", "out.push(1)", "seen.add(1)",
      "n += 1", "n++", "process.exit(1)", "process.exitCode = 1", "c ? 0 : 1", "c ? 1 : 0", "throw new Error(m)", "if (a) b();"],
    bash: ["[[ $a == b ]]", "[[ $a != b ]]", "[ $a -eq 1 ]", "[ $a -ne 1 ]", "[ $a -lt 1 ]", "[ $a -le 1 ]",
      "[ $a -gt 1 ]", "[ $a -ge 1 ]", "x=$(true)", "false", "a && b", "a || b",
      "if ! grep -q x f; then :; fi", "if grep -q x f; then :; fi", "n=$((n+1))", "((n++))", "fail=1",
      "exit 1", "return 2"],
  };
  const dead = [];
  RULES.forEach((rule, i) => {
    for (const lang of rule.langs) {
      const hit = maskLines(FIX[lang], lang).some((ml) => { rule.re.lastIndex = 0; return rule.re.test(ml); });
      if (!hit) dead.push(`${rule.op}#${i}/${lang}`);
    }
  });
  check(dead.length === 0, `⑬ every operator rule (${RULES.length}) fires on a fixture line in each language it claims`, dead.join(", "));

  // ⑭ masking in the other three languages: text is never mutated as code
  const quiet = {
    ruby: ['puts "a == b && c" # x != y || z', "s = 'n += 1 if a < b'", "=begin", "a == b", "=end"],
    python: ['print("a == b and c")  # x != y or z', '"""', "a == b", '"""'],
    js: ['console.log("a == b && c"); // x != y || z', "/* a == b", "c != d */", "const t = `a === b`;"],
  };
  const leaks = Object.entries(quiet).flatMap(([lang, ls]) => findSites(ls, lang, [], null).map((s) => `${lang}:${s.id}`));
  check(leaks.length === 0, "⑭ strings, comments, docstrings and block comments are masked in ruby, python and js", leaks.join(", "));

  // ⑮ whole-condition negation wraps exactly the condition
  const py = findSites(["if a == b:"], "python", [], ["cond-flip"]);
  const jsc = findSites(["if (a) { b(); }"], "js", [], ["cond-flip"]);
  check(py.length === 1 && jsc.length === 1 &&
    applySite(["if a == b:"], py[0]).after === "if not (a == b):" &&
    applySite(["if (a) { b(); }"], jsc[0]).after === "if (!(a)) { b(); }",
    "⑮ whole-condition negation wraps exactly the condition (python, js)");

  // ⑯ regex literals are text; code inside ${…} and #{…} is code
  const rx = [...findSites(["const R = /a == b|`x`|c<d/g;"], "js", [], null),
    ...findSites(["z = line.scan /a < b/", "w = %w[a == b]"], "ruby", [], null)];
  const interp = [...findSites(["const s = `${a || b}`;"], "js", [], ["and-or"]),
    ...findSites(['s = "#{a || b}"'], "ruby", [], ["and-or"])];
  check(rx.length === 0 && interp.length === 2,
    "⑯ regex literals are masked, while code inside ${…} and #{…} is still mutated",
    `regex sites ${rx.map((x) => x.id).join(",") || 0}, interpolation sites ${interp.length}`);

  // ⑰ a masker that loses sync refuses instead of measuring less
  const lost = maskLines(["const t = `open", "x"], "js"), kept = maskLines(["const t = `a", "b`;"], "js");
  const drift = fixture("drift", "det.mjs", [
    "const x = false; const s = \"a\";",
    "if (x) /`/.test(s);",
    "if (process.argv[2] === \"--self-test\") process.exit(0);",
    "",
  ].join("\n"));
  r = cli(["--target", drift, "--root", join(T, "drift"), "--control", "node det.mjs --self-test"]);
  check(!lost.neutral && kept.neutral && r.status === 2 && /lost sync/.test(r.j?.reason || ""),
    "⑰ a file the masker cannot follow is refused, not silently under-measured", `exit ${r.status}`);
  // ⑱ strings that span lines stay text to their end; code inside "$(…)" and "#{…}" stays code
  const sh = findSites(['msg="first line', "(4) if the change is needed && say so", 'last line"',
    'out="$( [ -n "$a" ] && echo y )"', "echo it\\'s && true"], "bash", [], null);
  const rb = findSites(["s = 'one", "a == b", "two'", "t = %w[x == y", "p != q]", 'u = "#{a || b}', 'c && d"'], "ruby", [], null);
  check(sh.length > 0 && sh.every((x) => x.line >= 3) && sh.some((x) => x.line === 3 && x.op === "and-or") &&
    sh.some((x) => x.line === 4) && rb.length === 1 && rb[0].line === 5 && rb[0].op === "and-or",
  "⑱ multi-line strings in bash and ruby stay text; code inside \"$(…)\" and \"#{…}\" is still blinded",
  `bash sites ${sh.map((x) => x.id).join(",")} · ruby sites ${rb.map((x) => x.id).join(",")}`);

  // ⑲ malformed calls are refused: exit 2, a `blind:` line and the usage — never 0. Added in
  //    0.8.0 after blind was blinded against these controls and the usage exit survived: a
  //    typo in a CI step would have read as "every blinding caught".
  const bad = [
    [[], "--target and --control are required"],
    [["--target", good], "--target and --control are required"],
    [["--target", good, "--control"], "--control needs a value"],
    [["--target", good, "--control", ctl, "--bogus"], "unknown argument --bogus"],
    [["--target", good, "--control", ctl, "--only", "no-such-op"], "unknown operator(s): no-such-op"],
    [["--target", good, "--control", ctl, "--skip", "("], "bad --skip regex"],
    [["--target", good, "--control", ctl, "--red", "("], "bad --red regex"],
  ];
  const wrong = bad.filter(([args, msg]) => {
    const x = spawnSync(process.execPath, [SELF, ...args], { encoding: "utf8" });
    return !(x.status === 2 && x.stderr.includes(`blind: ${msg}`) && x.stderr.includes("usage: node scripts/blind.mjs"));
  }).map(([args]) => args.join(" ") || "(no arguments)");
  check(wrong.length === 0, `⑲ ${bad.length} malformed calls are refused with exit 2 and the usage, never graded`, wrong.join(" | "));

  // ⑳ nothing a control starts outlives its turn: neither what a passing control leaves running
  //    nor what a hung one was waiting on. Added in 0.8.0 after a plain timeout, which killed only
  //    the shell, let hung mutants leave 255 processes behind. Each control run below starts a
  //    background sleep and writes its pid down; once blind returns, none of them may be alive.
  //    The hung one also traps TERM (it gets a grace period before KILL, so its handler finishes)
  //    and starts a child that ignores TERM (KILL still ends it). A passing control returns at
  //    once: blind waits out the grace period only while something is left.
  if (process.platform === "win32") {
    console.log("   ℹ️  ⑳ not measured on Windows: it has no process groups to end, so a hung control's children can outlive it there");
  } else {
    const pidFile = join(T, "left-behind.pids"), graceFile = join(T, "graceful");
    fixture("leak", "t.sh", "#!/usr/bin/env bash\nok=true\n");
    const bg = `sleep 300 >/dev/null 2>&1 </dev/null & echo $! >> '${pidFile}'`;
    const stubborn = `(trap '' TERM; exec sleep 300) >/dev/null 2>&1 </dev/null & echo $! >> '${pidFile}'`;
    const grace = `trap 'sleep 0.1; echo graceful >> "${graceFile}"; exit 9' TERM`;
    r = cli(["--target", join(T, "leak", "t.sh"), "--root", join(T, "leak"), "--timeout", "2",
      "--control", `. ./t.sh; ${bg}; if $ok; then exit 0; fi; ${grace}; ${bg}; ${stubborn}; wait`]);
    const pids = existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim().split("\n").map(Number) : [];
    const alive = pids.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
    for (const p of alive) { try { process.kill(p, "SIGKILL"); } catch { /* gone meanwhile */ } }
    const graceful = existsSync(graceFile) ? readFileSync(graceFile, "utf8").trim().split("\n").length : 0;
    check(r.status === 0 && r.j?.timeout === 1 && pids.length >= 4 && alive.length === 0 && graceful === 1 &&
      r.j?.baseline?.secs < 0.9,
    "⑳ a control that hangs, or leaves a process running, is ended with everything it started — TERM first, with time to clean up",
    `exit ${r.status}, timed out ${r.j?.timeout}, processes started ${pids.length}, still alive ${alive.length}, ` +
    `TERM handled ${graceful} time(s), passing control returned in ${r.j?.baseline?.secs} s`);
  }

  // ㉑ ruby globals are code. Added in 0.8.0: "#{$1}" made the masker loop forever, so blind hung
  //    on any ruby checker that printed a match, and $' would have opened a string.
  const rbg = ["m = /a(b)/.match(ARGV[0].to_s)", '$stderr.puts "match: #{$1}" if m && $1 == "b"',
    "puts $' == \"\" ? \"tail\" : \"none\"", 'exit 1 if $0 == ""'];
  const gm = maskLines(rbg, "ruby"), gs = findSites(rbg, "ruby", [], ["eq-flip"]);
  check(gm.neutral && [1, 2, 3].every((l) => gs.some((x) => x.line === l)),
    "㉑ ruby globals ($stderr, $1 inside #{…}, $', $0) are code: no hang, no string opened",
    `masker ${gm.neutral ? "in sync" : `stuck or lost at line ${gm.stuck || gm.openedAt}`} · eq-flip sites on lines ${gs.map((x) => x.line + 1).join(",") || "none"}`);

  // ㉒ without git, the whole tree reaches the sandbox (but not node_modules); with --copy, the
  //    target reaches it even when --copy leaves it out.
  fixture("walk", "det.sh", `#!/usr/bin/env bash\n${detect}\n${both}\ndetect\n`);
  fixture(join("walk", "lib"), "expect.txt", "the controls need this file\n");
  fixture(join("walk", "node_modules"), "skip.js", "not copied\n");
  const needs = "test -f lib/expect.txt && bash det.sh --self-test";
  const walked = cli(["--target", join(T, "walk", "det.sh"), "--root", join(T, "walk"), "--control", needs]);
  const copied = cli(["--target", join(T, "walk", "det.sh"), "--root", join(T, "walk"), "--copy", "lib", "--control", needs]);
  check(walked.status === 0 && walked.j?.files_copied === 2 && copied.status === 0 && copied.j?.files_copied === 2,
    "㉒ without git the tree is walked into the sandbox, and --copy never leaves the target out",
    `walked: exit ${walked.status}, ${walked.j?.files_copied} files · --copy lib: exit ${copied.status}, ${copied.j?.files_copied} files`);

  // ㉓ nothing is left in the temp folder: not the sandbox (unless --keep), and not what the
  //    controls wrote there — every control run gets a temp folder of its own, removed after it.
  const inTmp = (dir, extra) => {
    mkdirSync(dir, { recursive: true });
    return spawnSync(process.execPath, [SELF, "--target", good, "--root", join(T, "good"), "--json", ...extra,
      "--control", `: > "$TMPDIR/left-by-control"; ${ctl}`],
    { encoding: "utf8", env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir } });
  };
  const k1 = inTmp(join(T, "tmp-plain"), []), k2 = inTmp(join(T, "tmp-keep"), ["--keep"]);
  const leftPlain = readdirSync(join(T, "tmp-plain")), leftKeep = readdirSync(join(T, "tmp-keep"));
  check(k1.status === 0 && k2.status === 0 && leftPlain.length === 0 && leftKeep.length === 1 && /^blind-/.test(leftKeep[0]),
    "㉓ nothing is left in the temp folder — not the sandbox (unless --keep), not what the controls wrote there",
    `exit ${k1.status} / ${k2.status} · left without --keep: ${leftPlain.join(", ") || "nothing"} · with --keep: ${leftKeep.join(", ") || "nothing"}`);

  // ㉔ a fence or skip marker counts only as the first word of a comment. Added in 0.8.0: a
  //    marker inside a string (the label of control ⑫) closed this file's own fence half-way,
  //    so 157 lines of controls were blinded while the fence parser itself went unwatched.
  const SKIP = "blind" + ":skip";
  const fl = ["a = 1", `s = "${OFF}"`, `b = 2 // ${OFF} — controls`, `t = "${ON}"`, `c = 3 // ${ON}`,
    `d = 4 // see ${SKIP} in the header`, `e = 5 // ${SKIP} — equivalent`, `f = 6 # ${SKIP} — equivalent`, "g = 7"];
  const fx = [...excludedLines(fl, [])].sort((p, q) => p - q).join(",");
  check(fx === "2,3,4,6,7", "㉔ a fence or skip marker counts only as the first word of a comment, never inside a string",
    `excluded lines ${fx || "none"}, expected 2,3,4,6,7`);

  // ㉕ the masker on hard lines of each language: escapes in every kind of quote, strings and
  //    comments across lines, heredocs (<<-, <<~, an indented word that does not end one), =begin,
  //    %-literals with nesting, regexes with / in a class or = first, division after ++, code with
  //    braces inside interpolation. Each expected line was checked by hand; · is masked text.
  const GOLD = {
    js: [
      ["const a = \"x\\\"y\" + 'p\\'q' + `t\\`u` + z;", "const a = ······ + ······ + ······ + z;"],
      ["const t = `one ${a == b}", "const t = ·······a == b·"],
      ["two` + (c == d);", "···· + (c == d);"],
      ["const u = `v ${f({a: 1}) == b} w` == c;", "const u = ·····f({a: 1}) == b···· == c;"],
      ["const r = /[a/]x/.test(s) && y;", "const r = ·······.test(s) && y;"],
      ["const q = /==/.test(s) && t;", "const q = ····.test(s) && t;"],
      ["const m = i++ / 2 > j / 4;", "const m = i++ / 2 > j / 4;"],
      ["const k = ok?/a b/:c;", "const k = ok?·····:c;"],
      ["/* a == b */ c == d;", "············ c == d;"],
      ["/* start", "········"],
      ["a == b", "······"],
      ["end */ e == f;", "······ e == f;"],
    ],
    python: [
      ["s = \"a\\\"b\" == t", "s = ······ == t"],
      ["u = 'c\\'d' == v", "u = ······ == v"],
      ["w = \"\"\"x == y", "w = ·········"],
      ["z\"\"\" == q", "···· == q"],
      ["p = '''m == n", "p = ·········"],
      ["o''' == r", "···· == r"],
      ["x = a if b == c else d  # e == f", "x = a if b == c else d  ········"],
    ],
    ruby: [
      ["s = \"a\\\"b\" == t", "s = ······ == t"],
      ["u = 'c\\'d' == v", "u = ······ == v"],
      ["m = \"one", "m = ····"],
      ["two\" == x", "···· == x"],
      ["k = 'p", "k = ··"],
      ["q' == y", "·· == y"],
      ["x = %q(a\\)b) == z", "x = ········ == z"],
      ["y = %q(a (b) c) == z", "y = ··········· == z"],
      ["%w(a b).each { |v| v == w }", "·······.each { |v| v == w }"],
      ["h = \"x #{g({a: 1}) == b} y\" == c", "h = ·····g({a: 1}) == b···· == c"],
      ["r = a/2 + b/4 == c", "r = a/2 + b/4 == c"],
      ["t = <<~EOS", "t = ······"],
      ["  a == b", "········"],
      ["  EOS", "·····"],
      ["t == u", "t == u"],
      ["=begin", "······"],
      ["a == b", "······"],
      ["c == d", "······"],
      ["=end", "····"],
      ["e == f", "e == f"],
    ],
    bash: [
      ["echo \"a\\\"b\" && x", "echo ······ && x"],
      ["echo 'c\\' && y", "echo ···· && y"],
      ["echo 'p", "echo ··"],
      ["q' && z", "·· && z"],
      ["msg=\"one", "msg=····"],
      ["two\" && w", "···· && w"],
      ["cat <<-EOF", "cat ······"],
      ["\ta == b", "·······"],
      ["\tc == d", "·······"],
      ["\tEOF", "····"],
      ["[ \"$x\" == y ]", "[ ···· == y ]"],
      ["cat <<EOF", "cat ·····"],
      ["  EOF", "·····"],
      ["a == b", "······"],
      ["EOF", "···"],
      ["[ a == b ]", "[ a == b ]"],
      ["# a == b", "········"],
      ["n=${#a}; [ $n == 2 ]", "n=${#a}; [ $n == 2 ]"],
      ["out=\"x $(test a == b) y\" && z", "out=·····test a == b···· && z"],
    ],
  };
  const mdiff = [];
  for (const [lang, rows] of Object.entries(GOLD)) {
    const got = maskLines(rows.map(([line]) => line), lang);
    if (!got.neutral) mdiff.push(`${lang}: lost sync`);
    rows.forEach(([line, want], k) => {
      const g = got[k].replace(/\0/g, "·");
      if (g !== want) mdiff.push(`${lang} ${JSON.stringify(line)} → ${JSON.stringify(g)}`);
    });
  }
  // A masker that stops moving is a bug in blind. Injected here as a broken state, it must be
  // reported with its line number, never become a hang.
  const stalled = maskLines(["abc"], "js", { stack: [{ t: "str", q: "\u0001", interp: [], line: 1 }], openedAt: 0 });
  check(mdiff.length === 0 && stalled.stuck === 1 && !stalled.neutral,
    `㉕ the masker gives the expected text on ${Object.values(GOLD).flat().length} hard lines in four languages, and names the line where it stalls`,
    [...mdiff.slice(0, 4), `stalled state: line ${stalled.stuck}, in sync ${stalled.neutral}`].join(" | "));

  // ㉖ sites come in source order (line, column, then operator) with exact ids; a condition is
  //    wrapped whole, nested parentheses included; and no edit is made twice at one spot, so
  //    each site is one mutant
  const SL = ["if ((a || b) && !c) x = d === e;", "if (!ok) y = 1;"];
  const ss = findSites(SL, "js", [], null);
  const wraps = ss.filter((x) => x.op === "cond-flip").map((x) => applySite(SL, x).after);
  const edits = Object.entries(FIX).flatMap(([lang, ls]) => findSites(ls, lang, [], null)
    .map((x) => `${lang}:${x.line}:${x.col}:${x.len}:${x.op}:${x.repl ?? x.wrap.join("")}`));
  check(ss.map((x) => x.id).join(" ") === "L1:5:cond-flip L1:8:and-or L1:14:and-or L1:17:not-drop L1:27:eq-flip L2:5:cond-flip L2:5:not-drop" &&
    wraps.join(" | ") === "if (!((a || b) && !c)) x = d === e; | if (!(!ok)) y = 1;" && new Set(edits).size === edits.length,
  "㉖ sites come in source order with exact ids, a condition is wrapped whole, and no edit is made twice",
  `ids ${ss.map((x) => x.id).join(" ")} · wraps ${wraps.join(" | ")} · ${edits.length - new Set(edits).size} repeated edit(s)`);

  // ㉗ the language of a file: by its extension first, then by its #! line; unknown stays unknown
  const LANGS = [["a.rb", "", "ruby"], ["a.py", "", "python"], ["a.js", "", "js"], ["a.mjs", "", "js"],
    ["a.cjs", "", "js"], ["A.SH", "", "bash"], ["a.bash", "", "bash"], ["a.sh", "#!/usr/bin/env python3", "bash"],
    ["tool", "#!/usr/bin/env ruby", "ruby"], ["tool", "#!/usr/bin/python3", "python"], ["tool", "#!/usr/bin/env node", "js"],
    ["tool", "#!/bin/sh", "bash"], ["tool", "#!/bin/zsh", "bash"], ["tool", "#!/usr/bin/env bash", "bash"],
    ["a.txt", "#!/usr/bin/env ruby", "ruby"], ["tool", "echo hi", null]];
  const wrongLang = LANGS.filter(([p, first, want]) => detectLang(p, `${first}\nx\n`) !== want).map(([p, first]) => `${p} ${first}`.trim());
  check(wrongLang.length === 0, `㉗ the language of ${LANGS.length} files is told by the extension, then by the #! line`, wrongLang.join(" | "));

  // ㉘ every operator fires in all four languages, and --list-ops lists the eight and says so
  const gaps = Object.keys(OP_DOC).flatMap((op) => ALL.filter((lang) => findSites(FIX[lang], lang, [], [op]).length === 0)
    .map((lang) => `${op}/${lang}`));
  const lo = spawnSync(process.execPath, [SELF, "--list-ops"], { encoding: "utf8" });
  const loLines = (lo.stdout || "").trim().split("\n");
  check(gaps.length === 0 && lo.status === 0 && Object.keys(OP_DOC).every((op) => loLines.some((l) => l.startsWith(`${op} `))) &&
    loLines[loLines.length - 1] === `every operator applies to ${ALL.join(", ")}`,
  "㉘ every operator fires in all four languages, and --list-ops lists the eight and says so (exit 0)",
  `gaps ${gaps.join(", ") || "none"} · --list-ops exit ${lo.status}`);

  // ㉙ the report for people (no --json) says what the JSON says: every blinding caught, the
  //    survivors by line, how many were sampled — and nothing that did not happen
  const human = (target, root, extra = []) => spawnSync(process.execPath,
    [SELF, "--target", target, "--root", root, "--control", ctl, ...extra], { encoding: "utf8" });
  const hg = human(good, join(T, "good")), hd = human(deco, join(T, "deco")), hm = human(good, join(T, "good"), ["--max", "2", "--seed", "7"]);
  check(hg.status === 0 && /^🔬 blind — /.test(hg.stdout) && /✅ all \d+ blinded variant\(s\) were caught/.test(hg.stdout) &&
    !/sampled|⚠️|🔴 survived —/.test(hg.stdout) &&
    hd.status === 1 && /🔴 survived — the controls stayed green/.test(hd.stdout) &&
    /❌ \d+ of \d+ blinded variant\(s\) passed the controls/.test(hd.stdout) &&
    hm.status === 0 && /2 sampled \(--max 2, --seed 7\)/.test(hm.stdout),
  "㉙ the report for people says what the JSON says: all caught, survivors by line, how many sampled",
  `exits ${hg.status} / ${hd.status} / ${hm.status}`);

  // ㉚ --max draws a shuffled sample: two seeds differ, neither is just the first few, and the
  //    drawn mutants keep their source order
  const pool = findSites(["a == b && c < d || e === f", "x = !y && z > 1 || w != v"], "js", [], null);
  const draw = (seed) => sample(pool, 3, seed);
  const ids3 = (list) => list.map((x) => x.id).join(" ");
  check(pool.length === 10 && ids3(draw(1)) !== ids3(draw(2)) && ids3(draw(1)) !== ids3(pool.slice(0, 3)) &&
    ids3(draw(2)) !== ids3(pool.slice(0, 3)) && draw(1).every((x, k, d) => k === 0 || pool.indexOf(d[k - 1]) < pool.indexOf(x)),
  "㉚ --max draws a shuffled sample: two seeds differ, neither is the first few, source order is kept",
  `seed 1: ${ids3(draw(1))} · seed 2: ${ids3(draw(2))} · first: ${ids3(pool.slice(0, 3))}`);

  // ㉛ a target that is missing, a folder or outside the root is refused; one below the root is measured
  mkdirSync(join(T, "outside"), { recursive: true });
  fixture(join("below", "lib"), "det.sh", `#!/usr/bin/env bash\n${detect}\n${both}\ndetect\n`);
  const notRefused = [
    [join(T, "no-such-file.sh"), join(T, "good"), /target not found/],
    [join(T, "good"), T, /target not found/],
    [good, join(T, "outside"), /outside the root/],
  ].filter(([tg, rt, re]) => {
    const x = cli(["--target", tg, "--root", rt, "--control", ctl]);
    return !(x.status === 2 && re.test(x.j?.reason || ""));
  }).map(([tg]) => tg);
  const below = cli(["--target", join(T, "below", "lib", "det.sh"), "--root", join(T, "below"), "--control", "bash lib/det.sh --self-test"]);
  check(notRefused.length === 0 && below.status === 0 && below.j?.target === "lib/det.sh",
    "㉛ a target that is missing, a folder or outside the root is refused (exit 2); one below the root is measured",
    `not refused: ${notRefused.join(", ") || "none"} · below the root: exit ${below.status}, target ${below.j?.target}`);

  // ㉜ in a git repository the root is found without --root, and what git would commit reaches
  //    the sandbox: tracked and new files, never ignored ones. Added in 0.8.0; on its first run it
  //    found that a repository reached through a symlink (macOS /var) was refused as outside the root.
  const G = join(T, "repo");
  fixture(join("repo", "lib"), "det.sh", `#!/usr/bin/env bash\n${detect}\n${both}\ndetect\n`);
  fixture("repo", "data.txt", "the controls need this file\n");
  fixture("repo", ".gitignore", "ignored.txt\n");
  fixture("repo", "ignored.txt", "must not reach the sandbox\n");
  const gi = spawnSync("git", ["-C", G, "init", "-q"], { encoding: "utf8" });
  if (gi.error && gi.error.code === "ENOENT") {
    console.log("   ℹ️  ㉜ not measured: git is not installed, so blind walks the tree instead (㉒)");
  } else {
    const inRepo = cli(["--target", join(G, "lib", "det.sh"),
      "--control", "test -f data.txt && test ! -e ignored.txt && bash lib/det.sh --self-test"]);
    check(gi.status === 0 && inRepo.status === 0 && inRepo.j?.target === "lib/det.sh" && inRepo.j?.files_copied === 3,
      "㉜ in a git repository the root is found without --root; tracked and new files are copied, ignored ones are not",
      `git init exit ${gi.status} · blind exit ${inRepo.status}, target ${inRepo.j?.target}, ${inRepo.j?.files_copied} file(s)`);
  }

  // ㉝ --accept-mask-drift measures a file the masker cannot follow, instead of refusing it
  r = cli(["--target", drift, "--root", join(T, "drift"), "--control", "node det.mjs --self-test", "--accept-mask-drift"]);
  check(r.status !== 2 && r.j?.measured > 0, "㉝ --accept-mask-drift measures a file the masker cannot follow, instead of refusing it",
    `exit ${r.status}, measured ${r.j?.measured}`);

  // ㉞ without the interpreter for the parse check, mutants are counted as unmeasured, not thrown
  //    out as unparseable: here python is missing from PATH and the control is a plain grep
  if (process.platform === "win32") {
    console.log("   ℹ️  ㉞ not measured on Windows: it needs a PATH with bash and grep but no python");
  } else {
    const bin = join(T, "bin");
    mkdirSync(bin);
    for (const tool of ["bash", "grep"]) {
      const at = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      if (at) symlinkSync(at, join(bin, tool));
    }
    const nopy = fixture("nopy", "det.py", "ok = 1 == 1\n");
    const x = spawnSync(process.execPath, [SELF, "--target", nopy, "--root", join(T, "nopy"), "--json",
      "--control", "grep -q '1 == 1' det.py"], { encoding: "utf8", env: { ...process.env, PATH: bin } });
    let j = null;
    try { j = JSON.parse(x.stdout); } catch { /* reported below */ }
    check(x.status === 0 && j?.measured === 1 && j?.syntax_unmeasured === 1 && j?.invalid === 0,
      "㉞ without the interpreter for the parse check, mutants count as unmeasured, not as unparseable",
      `exit ${x.status}, measured ${j?.measured}, unmeasured ${j?.syntax_unmeasured}, invalid ${j?.invalid}`);
  }

  rmSync(T, { recursive: true, force: true });
  console.log("");
  if (fail) { console.log("❌ BLIND UNSOUND — do not trust its scores"); return 2; }
  console.log(`✅ ${n} controls pass — blind may be trusted for this run`);
  return 0;
}

// blind:on

// ── main ─────────────────────────────────────────────────────────────────────
const o = parseArgs(process.argv.slice(2));
if (o.selfTest) process.exit(selfTest());
if (o.listOps) {
  for (const [op, doc] of Object.entries(OP_DOC)) console.log(`${op.padEnd(13)} ${doc}`);
  console.log(`every operator applies to ${ALL.join(", ")}`);
  process.exit(0);
}
process.exit(run(o));
