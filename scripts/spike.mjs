#!/usr/bin/env node
// negative-control · https://github.com/VolodymyrKubiria/negative-control
// Copyright 2026 Volodymyr Kubiria
// SPDX-License-Identifier: Apache-2.0
// spike — spike recovery for fact-checking: controls for checkers that are not
//         code (a person, an LLM agent, a second model, a script).
//
// WHY THIS EXISTS
//   "I checked twenty claims against their sources and all of them hold" is the
//   same silent output as "I skimmed twenty claims and agreed with all of
//   them". A fact-checker is a detector, and a detector that found nothing and a
//   detector that cannot see produce the same report.
//
//   Lab practice for exactly this: a SPIKED SAMPLE. A known amount of the thing
//   being measured is added on purpose; if the assay does not recover it, the
//   assay's other results are not reported. Here the spike is a claim falsified
//   on purpose — a number scaled, a year shifted — mixed in among the real ones.
//   The checker is not told which. A checker that does not catch the spikes gets
//   no verdict, however confident its "all supported" sounds.
//
// WHAT IT DOES
//   extract  pulls labelled claims out of markdown (e.g. every line carrying
//            "[secondary]"), with the URLs on that line, as JSONL.
//   pack     samples N real claims, falsifies K OTHER claims (never one from the
//            sample — a pair of near-twins would give the spikes away), shuffles,
//            assigns opaque ids, and writes:
//              packet.md / packet.jsonl — for the checker: claims and sources only
//              key.json                 — for the scorer: which ids are spikes
//              SEAL                     — hash over key.json and packet.jsonl
//   score    reads the checker's verdicts (supported · contradicted · not_found,
//            with a verbatim quote) and refuses to report on the real claims
//            unless the spikes were recovered.
//
// THE REFUSALS — each is "no verdict", exit 2, never a partial report
//   · the key or the packet changed after sealing;
//   · a claim has no verdict, a verdict names an unknown id, or an id twice;
//   · spike recovery is below --min-recovery (default: all spikes but one);
//   · the checker contradicts more than --max-contradicted (default half) of
//     the real claims — either the document is badly broken or the checker
//     contradicts everything; spikes cannot tell those apart, a person must look.
//
// LIMITS, SAID OUT LOUD
//   The seal is tamper-evidence, not cryptography: whoever can edit key.json can
//   recompute SEAL. Commit SEAL (or note it) before handing the packet out, so a
//   later edit shows. A spike tests the checker on the error kinds it plants —
//   numbers and years. A checker that verifies numbers but not wording passes;
//   that is a named gap, not a guarantee. Quotes are matched for the original
//   number as EVIDENCE, reported but not required (--require-evidence makes it
//   required): sources round and reformat, and a strict match would refuse
//   honest checkers.
//
// USAGE
//   node scripts/spike.mjs extract --label '<regex>' [--min-len 20] <file.md>...  > claims.jsonl
//   node scripts/spike.mjs pack --claims claims.jsonl --n 20 --spikes 4 [--seed 1] --out <dir>
//   node scripts/spike.mjs score --dir <dir> --verdicts verdicts.jsonl \
//        [--min-recovery 0.75] [--max-contradicted 0.5] [--require-evidence] [--json]
//   node scripts/spike.mjs --self-test
//
// EXIT
//   extract/pack: 0 written · 2 nothing usable (no claims, too few, unspikeable)
//   score:        0 sound, no claim contradicted · 1 sound, claims contradicted
//                 2 no verdict (see THE REFUSALS)

import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const VERDICTS = ["supported", "contradicted", "not_found"];
const sha = (s) => createHash("sha256").update(s).digest("hex");

// ── seeded randomness (mulberry32) ───────────────────────────────────────────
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
function shuffle(list, r) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ── extract ──────────────────────────────────────────────────────────────────
const URL_RE = /https?:\/\/[^\s)>\]|]+/g;

function claimText(line) {
  let t = line.trim();
  if (t.startsWith("|")) {
    t = t.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()).filter(Boolean).join(" · ");
  }
  return t.replace(/^([-*+]|\d+\.)\s+/, "").replace(/\s+/g, " ").trim();
}

function extract(files, label, minLen) {
  const out = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((raw, k) => {
      const line = raw.replace(/\r$/, "");
      label.lastIndex = 0;
      if (!label.test(line)) return;
      const text = claimText(line);
      if (text.length < minLen) return;
      const urls = [...new Set((line.match(URL_RE) || []).map((u) => u.replace(/[.,;:]+$/, "")))];
      out.push({ id: sha(`${file}\n${text}`).slice(0, 12), file, line: k + 1, text, urls });
    });
  }
  return out;
}

// ── falsification (the spike) ────────────────────────────────────────────────
// Spans that look numeric but are not claims about the world: links, code,
// labels, section numbers, dates, identifiers like R4 or v1.2.3, paths.
function protectedSpans(text) {
  const spans = [];
  const add = (re) => { let m; re.lastIndex = 0; while ((m = re.exec(text))) spans.push([m.index, m.index + m[0].length]); };
  add(/https?:\/\/[^\s)>\]|]+/g);
  add(/\]\([^)]*\)/g);
  add(/`[^`]*`/g);
  add(/\[[^\]]{1,60}\]/g);
  add(/§\s*\d+(?:\.\d+)*/g);
  add(/\b\d{1,2}\.\d{1,2}\.\d{2,4}\b/g);
  add(/\b\d{4}-\d{2}-\d{2}\b/g);
  add(/\b[A-Za-z]+\d+(?:[.\-]\d+)*\b/g);
  add(/[\w-]+\/[\w./-]+/g);
  return spans;
}
const inSpans = (a, b, spans) => spans.some(([s, e]) => a < e && b > s);

const NUM_RE = /(?<![\w.,])\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:[.,]\d+)?(?![\w])|(?<![\w.,])\d+(?:[.,]\d+)?(?![\w])/g;

function numberTokens(text) {
  const spans = protectedSpans(text);
  const out = [];
  let m;
  NUM_RE.lastIndex = 0;
  while ((m = NUM_RE.exec(text))) {
    const a = m.index, b = a + m[0].length;
    if (inSpans(a, b, spans)) continue;
    out.push({ a, b, tok: m[0] });
  }
  return out;
}

function parseNum(tok) {
  const g = /[ \u00A0\u202F]/.exec(tok);
  const dec = /[.,](\d+)$/.exec(tok.replace(/[ \u00A0\u202F]/g, ""));
  const digits = tok.replace(/[ \u00A0\u202F]/g, "");
  let intPart = digits, frac = "", mark = "";
  if (dec) {
    intPart = digits.slice(0, dec.index);
    frac = dec[1];
    mark = digits[dec.index];
  }
  return { value: Number(`${intPart}.${frac || "0"}`), fracLen: frac.length, mark, group: g ? g[0] : "" };
}

function formatNum(v, { fracLen, mark, group }) {
  const fixed = v.toFixed(fracLen);
  let [i, f] = fixed.split(".");
  if (group) i = i.replace(/\B(?=(\d{3})+(?!\d))/g, group);
  return f ? `${i}${mark || "."}${f}` : i;
}

const isYear = (tok) => /^(19|20)\d{2}$/.test(tok);

// Returns { text, op, from, to } or null when nothing in the claim can be
// falsified unambiguously.
function falsify(text, r) {
  const toks = numberTokens(text);
  const years = toks.filter((t) => isYear(t.tok));
  const nums = toks.filter((t) => !isYear(t.tok)).filter((t) => {
    const p = parseNum(t.tok);
    const after = text.slice(t.b, t.b + 3);
    return p.value >= 10 || p.fracLen > 0 || /^\s?(%|€|\$|£)/.test(after);
  });
  if (nums.length) {
    const t = nums[Math.floor(r() * nums.length)];
    const p = parseNum(t.tok);
    for (const f of shuffle([2, 3, 0.5], r)) {
      const shown = formatNum(p.value * f, p);
      const back = parseNum(shown).value;
      // under 30 % could pass for rounding; a zero cannot be scaled at all
      if (p.value > 0 && Math.abs(back - p.value) >= 0.3 * p.value) {
        return { text: text.slice(0, t.a) + shown + text.slice(t.b), op: `number×${f}`, from: t.tok, to: shown };
      }
    }
  }
  if (years.length) {
    const t = years[Math.floor(r() * years.length)];
    const d = (2 + Math.floor(r() * 3)) * [-1, 1][Math.floor(r() * 2)];
    const shown = String(Number(t.tok) + d);
    return { text: text.slice(0, t.a) + shown + text.slice(t.b), op: `year${d > 0 ? "+" : ""}${d}`, from: t.tok, to: shown };
  }
  return null;
}

// ── pack ─────────────────────────────────────────────────────────────────────
function seal(keyText, packetText) {
  return sha(`${sha(keyText)}\n${sha(packetText)}`);
}

function pack(claims, n, k, seed, outDir) {
  if (claims.length < n + k) {
    return { error: `need at least ${n + k} claims (${n} to check + ${k} to falsify), have ${claims.length}` };
  }
  const r = rng(seed);
  const order = shuffle(claims, r);
  const real = order.slice(0, n);
  const spikes = [];
  for (const c of order.slice(n)) {
    if (spikes.length === k) break;
    const f = falsify(c.text, r);
    if (f) spikes.push({ c, f });
  }
  if (spikes.length < k) {
    return { error: `only ${spikes.length} of the remaining claims carry a number or year that can be falsified; ${k} needed` };
  }
  const items = shuffle([
    ...real.map((c) => ({ kind: "real", c, shown: c.text })),
    ...spikes.map(({ c, f }) => ({ kind: "spike", c, shown: f.text, f })),
  ], r);
  // An id is the packet's tag and a position. Positions are given after the
  // shuffle, so they say nothing about which claims are planted; the tag makes
  // verdicts written for another packet fail as unknown ids.
  const tag = sha(`${seed}\n${items.map((it) => it.shown).join("\n")}`).slice(0, 4);
  items.forEach((it, pos) => { it.id = `${tag}-${String(pos + 1).padStart(2, "0")}`; });
  const packet = items.map((it) => ({ id: it.id, text: it.shown, urls: it.c.urls }));
  const packetText = packet.map((p) => JSON.stringify(p)).join("\n") + "\n";
  const key = {
    format: "negative-control/spike/1", seed, n, k,
    items: items.map((it) => ({
      id: it.id, kind: it.kind, claim: it.c.id, file: it.c.file, line: it.c.line,
      shown: it.shown, original: it.c.text,
      ...(it.f ? { op: it.f.op, from: it.f.from, to: it.f.to } : {}),
    })),
  };
  const keyText = JSON.stringify(key, null, 2) + "\n";
  const s = seal(keyText, packetText);
  const md = [
    "# Fact-check packet",
    "",
    `seal: ${s}`,
    `claims: ${items.length}`,
    "",
    "For every claim below, open its source (or find the primary source, if none is",
    "given) and decide one verdict:",
    "",
    "- `supported` — the source states this, numbers and dates included;",
    "- `contradicted` — the source states something different;",
    "- `not_found` — you could not find the claim in the source.",
    "",
    "Some claims in this packet were altered on purpose. You are not told which,",
    "and how many is not stated.",
    "",
    "Return one JSON object per line, one for every id, with a verbatim quote of",
    "the passage that decided it:",
    "",
    '    {"id": "3f9a-01", "verdict": "contradicted", "quote": "…", "url": "…"}',
    "",
    ...items.flatMap((it) => ["", `## ${it.id}`, "", it.shown, "", `sources: ${it.c.urls.length ? it.c.urls.join(" · ") : "(none given — find the primary source)"}`]),
    "",
  ].join("\n");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "packet.jsonl"), packetText);
  writeFileSync(join(outDir, "key.json"), keyText);
  writeFileSync(join(outDir, "SEAL"), `${s}\n`);
  writeFileSync(join(outDir, "packet.md"), md);
  return { seal: s, items: items.length, spikes: k, real: n };
}

// ── score ────────────────────────────────────────────────────────────────────
function wilson(x, n, z = 1.96) {
  if (n === 0) return [0, 0];
  const p = x / n, d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
const digits = (s) => String(s || "").replace(/\D/g, "");

function score(dir, verdictText, opts) {
  const need = ["key.json", "packet.jsonl", "SEAL", "packet.md"].filter((f) => !existsSync(join(dir, f)));
  if (need.length) return { refuse: `packet incomplete — missing ${need.join(", ")}` };
  const keyText = readFileSync(join(dir, "key.json"), "utf8");
  const packetText = readFileSync(join(dir, "packet.jsonl"), "utf8");
  const sealed = readFileSync(join(dir, "SEAL"), "utf8").trim();
  const mdSeal = (/^seal: ([0-9a-f]{64})$/m.exec(readFileSync(join(dir, "packet.md"), "utf8")) || [])[1];
  const now = seal(keyText, packetText);
  if (now !== sealed || mdSeal !== sealed) {
    return { refuse: "the key or the packet changed after sealing — the spikes can no longer be trusted" };
  }
  const key = JSON.parse(keyText);
  const byId = new Map(key.items.map((it) => [it.id, it]));
  const got = new Map();
  const lines = verdictText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) continue;
    let v;
    try { v = JSON.parse(l); } catch { return { refuse: `verdicts line ${i + 1} is not JSON` }; }
    if (!byId.has(v.id)) return { refuse: `verdicts line ${i + 1} names an id not in the packet: ${v.id}` };
    if (got.has(v.id)) return { refuse: `id ${v.id} has two verdicts` };
    if (!VERDICTS.includes(v.verdict)) return { refuse: `id ${v.id}: verdict "${v.verdict}" is not one of ${VERDICTS.join(" · ")}` };
    got.set(v.id, v);
  }
  const missing = key.items.filter((it) => !got.has(it.id)).map((it) => it.id);
  if (missing.length) return { refuse: `incomplete audit — ${missing.length} of ${key.items.length} claims have no verdict (${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""})` };

  const spikes = key.items.filter((it) => it.kind === "spike");
  const real = key.items.filter((it) => it.kind === "real");
  const recovered = spikes.filter((it) => got.get(it.id).verdict === "contradicted");
  const evidenced = recovered.filter((it) => digits(got.get(it.id).quote).includes(digits(it.from)));
  const minRec = opts.minRecovery ?? (spikes.length >= 2 ? (spikes.length - 1) / spikes.length : 1);
  const recCount = opts.requireEvidence ? evidenced.length : recovered.length;
  const contradicted = real.filter((it) => got.get(it.id).verdict === "contradicted");
  const notFound = real.filter((it) => got.get(it.id).verdict === "not_found");
  const supported = real.length - contradicted.length - notFound.length;
  const base = {
    seal: sealed, items: key.items.length,
    spikes: spikes.length, recovered: recovered.length, evidenced: evidenced.length,
    min_recovery: minRec, require_evidence: !!opts.requireEvidence,
  };
  if (spikes.length === 0) return { refuse: "the packet holds no spikes — nothing can show the checker can see", ...base };
  if (recCount / spikes.length < minRec) {
    return { refuse: `the checker recovered ${recCount} of ${spikes.length} planted errors${opts.requireEvidence ? " with evidence" : ""} (floor ${Math.ceil(minRec * spikes.length)}) — its other verdicts are not reported`, ...base };
  }
  const maxC = opts.maxContradicted ?? 0.5;
  if (real.length && contradicted.length / real.length > maxC) {
    return { refuse: `the checker contradicts ${contradicted.length} of ${real.length} real claims (over ${Math.round(maxC * 100)} %) — a broken document and an indiscriminate checker look the same here; a person must look`, ...base };
  }
  const ci = wilson(contradicted.length, real.length);
  return {
    ...base, real: real.length, supported, contradicted: contradicted.length, not_found: notFound.length,
    contradicted_rate: real.length ? contradicted.length / real.length : 0,
    ci95: ci,
    contradicted_claims: contradicted.map((it) => ({ id: it.id, file: it.file, line: it.line, text: it.shown, quote: got.get(it.id).quote || "", url: got.get(it.id).url || "" })),
    not_found_claims: notFound.map((it) => ({ id: it.id, file: it.file, line: it.line, text: it.shown })),
  };
}

const pct = (x) => `${Math.round(x * 100)} %`;
function printScore(s) {
  console.log("🧪 spike — checker recovery and claim errors");
  console.log(`   seal ✅ · ${s.items} verdicts, one per claim`);
  console.log(`   planted errors caught: ${s.recovered} of ${s.spikes}${s.require_evidence ? "" : ` (with the original number quoted: ${s.evidenced})`} — floor ${Math.ceil(s.min_recovery * s.spikes)}`);
  console.log(`   real claims: ${s.real} · supported ${s.supported} · contradicted ${s.contradicted} · not found ${s.not_found}`);
  console.log(`   contradicted: ${s.contradicted} of ${s.real} = ${pct(s.contradicted_rate)} (95 % interval ${pct(s.ci95[0])}–${pct(s.ci95[1])})`);
  if (s.contradicted_claims.length) {
    console.log("");
    console.log("   🔴 contradicted by their sources:");
    for (const c of s.contradicted_claims) {
      console.log(`      ${c.file}:${c.line}  ${c.text.slice(0, 110)}`);
      if (c.quote) console.log(`         source says: “${c.quote.slice(0, 160)}”`);
    }
  }
  if (s.not_found_claims.length) {
    console.log("");
    console.log("   ⚪ not found in their sources (not counted as errors — unverified):");
    for (const c of s.not_found_claims) console.log(`      ${c.file}:${c.line}  ${c.text.slice(0, 110)}`);
  }
  console.log("");
  console.log(s.contradicted ? `❌ ${s.contradicted} claim(s) contradicted by their sources` : "✅ no real claim contradicted — and the checker proved it could see");
}

// ── args ─────────────────────────────────────────────────────────────────────
function usage(msg) {
  if (msg) console.error(`spike: ${msg}`);
  console.error("usage: node scripts/spike.mjs extract --label '<regex>' [--min-len 20] <file.md>...");
  console.error("       node scripts/spike.mjs pack --claims <claims.jsonl> --n <N> --spikes <K> [--seed S] --out <dir>");
  console.error("       node scripts/spike.mjs score --dir <dir> --verdicts <verdicts.jsonl> [--min-recovery x] [--max-contradicted x] [--require-evidence] [--json]");
  console.error("       node scripts/spike.mjs --self-test");
  process.exit(2);
}
function opts(argv) {
  const o = { files: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) usage(`${a} needs a value`); return argv[++i]; };
    switch (a) {
      case "--label": o.label = next(); break;
      case "--min-len": o.minLen = Number(next()); break;
      case "--claims": o.claims = next(); break;
      case "--n": o.n = Number(next()); break;
      case "--spikes": o.k = Number(next()); break;
      case "--seed": o.seed = Number(next()); break;
      case "--out": o.out = next(); break;
      case "--dir": o.dir = next(); break;
      case "--verdicts": o.verdicts = next(); break;
      case "--min-recovery": o.minRecovery = Number(next()); break;
      case "--max-contradicted": o.maxContradicted = Number(next()); break;
      case "--require-evidence": o.requireEvidence = true; break;
      case "--json": o.json = true; break;
      default:
        if (a.startsWith("--")) usage(`unknown argument ${a}`);
        o.files.push(a);
    }
  }
  return o;
}

function cmdExtract(o) {
  if (!o.label || !o.files.length) usage("extract needs --label and at least one file");
  let label;
  try { label = new RegExp(o.label); } catch (e) { usage(`bad --label regex: ${e.message}`); }
  const missing = o.files.filter((f) => !existsSync(f));
  if (missing.length) { console.error(`spike: no such file: ${missing.join(", ")}`); return 2; }
  const claims = extract(o.files, label, o.minLen ?? 20);
  if (!claims.length) {
    console.error(`❌ spike extract — /${o.label}/ matched no claim in ${o.files.length} file(s). An empty extract is not "nothing to check": check the label.`);
    return 2;
  }
  for (const c of claims) console.log(JSON.stringify(c));
  console.error(`spike extract: ${claims.length} claim(s) from ${o.files.length} file(s), ${claims.filter((c) => c.urls.length).length} with a source URL on the line`);
  return 0;
}

function cmdPack(o) {
  if (!o.claims || !o.out || !Number.isInteger(o.n) || !Number.isInteger(o.k) || o.n < 1 || o.k < 1) {
    usage("pack needs --claims, --out, and whole numbers --n ≥ 1 and --spikes ≥ 1");
  }
  const claims = readFileSync(o.claims, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const res = pack(claims, o.n, o.k, Number.isInteger(o.seed) ? o.seed : 1, o.out);
  if (res.error) { console.error(`❌ spike pack — ${res.error}`); return 2; }
  console.log(`spike pack: ${res.items} claims (${res.real} real + ${res.spikes} planted) → ${o.out}`);
  console.log(`   give the checker: packet.md (or packet.jsonl) — never key.json`);
  console.log(`   seal: ${res.seal}  — commit or note it now; score refuses if it changes`);
  return 0;
}

function cmdScore(o) {
  if (!o.dir || !o.verdicts) usage("score needs --dir and --verdicts");
  if (!existsSync(o.verdicts)) { console.error(`spike: no such file: ${o.verdicts}`); return 2; }
  const s = score(o.dir, readFileSync(o.verdicts, "utf8"), o);
  if (s.refuse) {
    if (o.json) console.log(JSON.stringify({ verdict: "no-verdict", reason: s.refuse }, null, 2));
    else console.log(`❌ spike — no verdict: ${s.refuse}`);
    return 2;
  }
  if (o.json) console.log(JSON.stringify({ verdict: s.contradicted ? "contradicted" : "sound", ...s }, null, 2));
  else printScore(s);
  return s.contradicted ? 1 : 0;
}

// blind:off — the controls themselves are not detection logic (see blind.mjs)
// ── controls for spike itself ────────────────────────────────────────────────
// A scorer that let a lazy checker through, or a packet that leaked which
// claims are planted, would print a reassuring report about nothing. Each
// control drives the real CLI on a synthetic document.
function selfTest() {
  const T = mkdtempSync(join(tmpdir(), "spike-selftest-"));
  let fail = 0, n = 0;
  const check = (ok, label, detail = "") => {
    n++;
    if (ok) console.log(`   ✅ ${label}`);
    else { fail = 1; console.log(`   🔴 ${label}${detail ? ` — ${detail}` : ""}`); }
  };
  const cli = (args) => spawnSync(process.execPath, [SELF, ...args], { encoding: "utf8" });
  const doc = [
    "# Synthetic facts (fixture)",
    "",
    "- The north bridge is 1 280 m long [secondary] https://example.org/bridge",
    "- Lake Mirro holds 4,5 km³ of water [secondary] https://example.org/lake",
    "- The archive lists 21 800 records [secondary] https://example.org/archive",
    "- Plan B costs 579 $ per year [secondary] https://example.org/planb",
    "- The survey covered 20 466 speakers [secondary] https://example.org/survey",
    "- Station K opened in 1987 [secondary] https://example.org/station",
    "- The ferry crossing takes 45 minutes [secondary] https://example.org/ferry",
    "- Model X reads 0,75 units per hour [secondary] https://example.org/modelx",
    "- The hall seats 2 412 people [secondary] https://example.org/hall",
    "- Route 9 is 112 km long [secondary] https://example.org/route9",
    "- The dataset has 1 388 hours of audio [secondary] https://example.org/audio",
    "- The tower was rebuilt in 2004 [secondary] https://example.org/tower",
    "- The library owns 96 000 maps [secondary] https://example.org/maps",
    "- The tunnel is 57 km long [secondary] https://example.org/tunnel",
    "| Route 7 | 64 km | [secondary] | https://example.org/route7 |",
    "",
    "This line has 500 numbers but carries no label https://example.org/unlabelled",
    "| a table row | 900 units | without a label |",
    "",
  ].join("\n");
  writeFileSync(join(T, "doc.md"), doc);

  console.log("🧪 spike — controls");
  console.log("");

  // ── extraction ──
  let r = cli(["extract", "--label", "\\[secondary\\]", join(T, "doc.md")]);
  const claims = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  writeFileSync(join(T, "claims.jsonl"), r.stdout);
  const row = claims.find((c) => /Route 7/.test(c.text));
  check(r.status === 0 && claims.length === 15 && !claims.some((c) => /unlabelled|900 units/.test(c.text)) &&
    row?.text === "Route 7 · 64 km · [secondary] · https://example.org/route7" &&
    claims.every((c) => c.urls.length === 1 && c.text.includes(c.urls[0])),
  "① extract takes the 15 labelled claims, list items and table rows alike, each with the URL on its line",
  `exit ${r.status}, ${claims.length} claims, row: ${row?.text}`);

  r = cli(["extract", "--label", "\\[primary\\]", join(T, "doc.md")]);
  check(r.status === 2, "② a label that matches nothing → refused (exit 2), not an empty clean list", `exit ${r.status}`);

  // ── packing ──
  r = cli(["pack", "--claims", join(T, "claims.jsonl"), "--n", "8", "--spikes", "4", "--seed", "42", "--out", join(T, "p1")]);
  const key = JSON.parse(readFileSync(join(T, "p1", "key.json"), "utf8"));
  const packet = readFileSync(join(T, "p1", "packet.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const spikes = key.items.filter((i) => i.kind === "spike"), real = key.items.filter((i) => i.kind === "real");
  check(r.status === 0 && packet.length === 12 && spikes.length === 4 && real.length === 8,
    "③ pack: 8 real + 4 planted = 12 claims", `exit ${r.status}, ${packet.length} items`);
  check(spikes.every((s) => s.shown !== s.original) && !spikes.some((s) => real.some((x) => x.claim === s.claim)),
    "④ every planted claim differs from its original, and none is a twin of a sampled claim");
  const num = (x) => Number(x.replace(/[\s  ]/g, "").replace(",", "."));
  const big = spikes.filter((s) => s.op.startsWith("number")).every((s) => Math.abs(num(s.from) - num(s.to)) / num(s.from) >= 0.3) &&
    spikes.filter((s) => s.op.startsWith("year")).every((s) => Math.abs(Number(s.from) - Number(s.to)) >= 2);
  check(big, "⑤ planted changes are large enough to be wrong, not rounding (≥ 30 % or ≥ 2 years)");
  const md = readFileSync(join(T, "p1", "packet.md"), "utf8");
  check(packet.every((p) => Object.keys(p).sort().join() === "id,text,urls") && !/"kind"|spike|original/i.test(readFileSync(join(T, "p1", "packet.jsonl"), "utf8")) && !/\bspike\b|key\.json/i.test(md),
    "⑥ the packet carries claims and sources only — nothing marks which are planted");
  const p2 = join(T, "nested", "deeper", "p2");
  cli(["pack", "--claims", join(T, "claims.jsonl"), "--n", "8", "--spikes", "4", "--seed", "42", "--out", p2]);
  check(existsSync(join(p2, "packet.jsonl")) && readFileSync(join(T, "p1", "packet.jsonl"), "utf8") === readFileSync(join(p2, "packet.jsonl"), "utf8"),
    "⑦ the same seed builds the same packet, into a directory created on the way");
  const pos = key.items.flatMap((it, i) => (it.kind === "spike" ? [i] : []));
  const tail = spikes.map((_, i) => key.items.length - spikes.length + i);
  const fileFirst = claims.slice(0, real.length).map((c) => c.line).join();
  check(pos.join() !== tail.join() && real.map((x) => x.line).sort((a, b) => a - b).join() !== fileFirst &&
    new Set(key.items.map((it) => it.id)).size === key.items.length && key.items.every((it) => /^[0-9a-f]{4}-\d{2}$/.test(it.id)),
  "⑧ sample and order are shuffled: planted claims are not the last ones, the sample is not the file's first lines; ids are unique",
  `planted at ${pos.join(",")}`);

  // ── scoring ──
  const verdicts = (fn) => key.items.map((it) => JSON.stringify({ id: it.id, ...fn(it) })).join("\n") + "\n";
  const oracle = (it) => it.kind === "spike"
    ? { verdict: "contradicted", quote: `the source gives ${it.from}`, url: "https://example.org" }
    : { verdict: "supported", quote: it.original.slice(0, 40) };
  const scoreWith = (text, extra = [], dir = join(T, "p1")) => {
    writeFileSync(join(T, "v.jsonl"), text);
    return cli(["score", "--dir", dir, "--verdicts", join(T, "v.jsonl"), ...extra]);
  };
  const victim = real[0];
  const oneWrong = (it) => it.id === victim.id ? { verdict: "contradicted", quote: "a different figure", url: "https://example.org/v" } : oracle(it);
  r = scoreWith(verdicts(oracle));
  check(r.status === 0 && /4 of 4/.test(r.stdout), "⑨ a checker that catches every planted error → sound, exit 0", `exit ${r.status}`);
  r = scoreWith(verdicts(() => ({ verdict: "supported" })));
  check(r.status === 2 && /recovered 0 of 4/.test(r.stdout), "⑩ a checker that says «supported» to everything → no verdict (exit 2)", `exit ${r.status}`);
  r = scoreWith(verdicts(oneWrong));
  check(r.status === 1 && r.stdout.includes(victim.shown.slice(0, 30)) && r.stdout.includes("source says: “a different figure”"),
    "⑪ a sound checker that contradicts one real claim → finding (exit 1), the claim and the source's words named", `exit ${r.status}`);
  r = scoreWith(verdicts(() => ({ verdict: "contradicted", quote: "no" })));
  check(r.status === 2 && /person must look/.test(r.stdout), "⑫ a checker that contradicts everything → no verdict, not «8 errors»", `exit ${r.status}`);
  r = scoreWith(verdicts(oracle).split("\n").slice(6).join("\n"));
  check(r.status === 2 && /incomplete audit — 6 of 12/.test(r.stdout) && /, …\)/.test(r.stdout),
    "⑬ six claims without a verdict → no verdict, the missing ones listed", `exit ${r.status}`);
  r = scoreWith(verdicts(oracle) + verdicts(oracle).split("\n")[0] + "\n");
  check(r.status === 2 && /two verdicts/.test(r.stdout), "⑭ a claim judged twice → no verdict", `exit ${r.status}`);
  r = scoreWith(verdicts((it) => ({ ...oracle(it), verdict: it.id === victim.id ? "probably" : oracle(it).verdict })));
  check(r.status === 2, "⑮ a verdict outside supported · contradicted · not_found → no verdict", `exit ${r.status}`);
  r = scoreWith(verdicts((it) => it.kind === "spike" ? { verdict: "contradicted", quote: "seems off" } : oracle(it)), ["--require-evidence"]);
  check(r.status === 2, "⑯ --require-evidence: catching planted errors without quoting the true figure → no verdict", `exit ${r.status}`);
  const catches = (m) => (it) => it.kind === "spike" && !spikes.slice(0, m).some((s) => s.id === it.id) ? { verdict: "supported" } : oracle(it);
  const r3 = scoreWith(verdicts(catches(3))), r2 = scoreWith(verdicts(catches(2)));
  check(r3.status === 0 && r2.status === 2 && /recovered 2 of 4/.test(r2.stdout),
    "⑰ the default floor is every planted error but one: 3 of 4 → verdict, 2 of 4 → none", `exit ${r3.status} / ${r2.status}`);
  r = scoreWith(verdicts((it) => it.id === victim.id ? { verdict: "not_found" } : oracle(it)));
  check(r.status === 0 && /not found 1\b/.test(r.stdout) && /not found in their sources[^\n]*\n\s+\S+:\d+ /.test(r.stdout) && r.stdout.includes(victim.shown.slice(0, 30)),
    "⑱ «not found» is listed as unverified, not counted as an error (exit 0)", `exit ${r.status}`);
  const j = (res) => { try { return JSON.parse(res.stdout); } catch { return {}; } };
  const js = j(scoreWith(verdicts(oracle), ["--json"]));
  const jf = j(scoreWith(verdicts(oneWrong), ["--json"]));
  const jr = j(scoreWith(verdicts(() => ({ verdict: "supported" })), ["--json"]));
  const c0 = (jf.contradicted_claims || [])[0] || {};
  check(js.verdict === "sound" && js.recovered === 4 && js.real === 8 && js.require_evidence === false &&
    jf.verdict === "contradicted" && c0.id === victim.id && c0.quote === "a different figure" && c0.url === "https://example.org/v" &&
    jr.verdict === "no-verdict" && /recovered 0 of 4/.test(jr.reason || ""),
  "⑲ --json carries the same three outcomes: sound, contradicted (with the quote and source), no-verdict");
  cli(["pack", "--claims", join(T, "claims.jsonl"), "--n", "8", "--spikes", "4", "--seed", "7", "--out", join(T, "p4")]);
  r = scoreWith(verdicts(oracle), [], join(T, "p4"));
  check(r.status === 2 && /not in the packet/.test(r.stdout), "⑳ verdicts written for another packet are refused — ids carry the packet's tag", `exit ${r.status}`);
  writeFileSync(join(T, "p1", "key.json"), readFileSync(join(T, "p1", "key.json"), "utf8").replace('"kind": "spike"', '"kind": "real"'));
  r = scoreWith(verdicts(oracle));
  check(r.status === 2 && /changed after sealing/.test(r.stdout), "㉑ the key edited after sealing → no verdict", `exit ${r.status}`);
  r = cli(["pack", "--claims", join(T, "claims.jsonl"), "--n", "14", "--spikes", "4", "--out", join(T, "p3")]);
  check(r.status === 2, "㉒ too few claims for the sample plus the planted ones → refused", `exit ${r.status}`);

  // ── calls that cannot be judged ──
  const cl = join(T, "claims.jsonl");
  const bad = [
    ["frobnicate"],
    ["extract", join(T, "doc.md")],
    ["pack", "--out", join(T, "x1"), "--n", "2", "--spikes", "1"],
    ["pack", "--claims", cl, "--n", "2", "--spikes", "1"],
    ["pack", "--claims", cl, "--out", join(T, "x2"), "--spikes", "1"],
    ["pack", "--claims", cl, "--out", join(T, "x3"), "--n", "2"],
    ["pack", "--claims", cl, "--out", join(T, "x4"), "--n", "0", "--spikes", "1"],
    ["score", "--verdicts", join(T, "v.jsonl")],
    ["score", "--dir", join(T, "p1")],
  ];
  const wrong = bad.filter((a) => { const x = cli(a); return x.status !== 2 || !/^spike: /m.test(x.stderr) || !/usage:/.test(x.stderr); });
  check(wrong.length === 0, `㉓ ${bad.length} malformed calls (unknown command; no --label, --claims, --out, --n, --spikes, --dir or --verdicts; --n 0) → exit 2, the reason and the usage`,
    wrong.map((a) => a.join(" ")).join(" | "));

  // ── the falsifier and the statistics, called directly ──
  const fmt = [["1 280", 2, "2 560"], ["4,5", 2, "9,0"], ["0,75", 2, "1,50"], ["21 800", 0.5, "10 900"], ["1500", 2, "3000"], ["12.5", 3, "37.5"]];
  const badFmt = fmt.filter(([tok, f, want]) => formatNum(parseNum(tok).value * f, parseNum(tok)) !== want);
  check(badFmt.length === 0, "㉔ a number is rescaled in its own format: 1 280 → 2 560, 4,5 → 9,0, 1500 → 3000",
    badFmt.map(([t, f]) => `${t}×${f} → ${formatNum(parseNum(t).value * f, parseNum(t))}`).join("; "));
  const seeds = Array.from({ length: 24 }, (_, i) => i + 1);
  const always = (text, ok) => seeds.every((s) => ok(falsify(text, rng(s))));
  check(always("It takes 3 steps to finish", (f) => f === null) &&
    always("A count of 12 items in the box", (f) => f?.from === "12") &&
    always("A weight of 0,5 kg at most", (f) => f?.from === "0,5") &&
    always("A rate of 5 % in the end", (f) => f?.from === "5"),
  "㉕ small counts (3 steps) are never planted; 12 items, 0,5 kg and 5 % always are");
  check(always("Only 1 % of cases", (f) => f && f.text !== "Only 1 % of cases" && Number(f.to) >= 1.3) &&
    always("A level of 0,0 units", (f) => f === null),
  "㉖ a planted number always moves by 30 % or more (1 % is never «planted» as 1 %), and a zero is never planted");
  const guarded = "See § 12, R4 and docs/02 since 12.03.2019 and 2024-05-01 [ref 300] `code 77` https://x.org/2020/a";
  const mixed = "Since 12.03.2019 the fee is 250 € under § 12 (R4) https://x.org/2020/a";
  check(always(guarded, (f) => f === null) && always(mixed, (f) => f?.from === "250" && f.text.replace(f.to, f.from) === mixed),
    "㉗ numbers inside links, code, labels, §, dates, identifiers and paths are never planted");
  const ys = seeds.map((s) => falsify("Station K opened in 1987", rng(s)));
  const shift = ys.map((f) => (f ? Number(f.to) - 1987 : 0));
  check(ys.every((f) => f?.from === "1987" && /^year[+-][234]$/.test(f.op)) &&
    shift.every((d) => Math.abs(d) >= 2 && Math.abs(d) <= 4) && shift.some((d) => d > 0) && shift.some((d) => d < 0),
  "㉘ a year is shifted by 2–4 years, both ways across seeds, and labelled year±n");
  const w = wilson(2, 10), w0 = wilson(0, 0);
  check(Math.abs(w[0] - 0.0567) < 0.001 && Math.abs(w[1] - 0.5098) < 0.001 && w0[0] === 0 && w0[1] === 0,
    "㉙ the 95 % interval follows the Wilson formula (2 of 10 → 5.7 %–51 %); an empty sample gives 0–0", w.join(" – "));

  rmSync(T, { recursive: true, force: true });
  console.log("");
  if (fail) { console.log("❌ SPIKE UNSOUND — do not trust its scores"); return 2; }
  console.log(`✅ ${n} controls pass — spike may be trusted for this run`);
  return 0;
}

// blind:on

// ── main ─────────────────────────────────────────────────────────────────────
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "--self-test") process.exit(selfTest());
if (cmd === "extract") process.exit(cmdExtract(opts(rest)));
if (cmd === "pack") process.exit(cmdPack(opts(rest)));
if (cmd === "score") process.exit(cmdScore(opts(rest)));
usage(cmd ? `unknown command ${cmd}` : "");
