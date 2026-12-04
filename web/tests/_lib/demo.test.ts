import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BASES,
  buildDemoData,
  cohenKappa,
  computeMetrics,
  crossBasis,
  escapeJsonForScript,
  industryGroups,
  labelShares,
  pctSame,
  pearson,
  pickBiggestDisagreement,
  pickMedianGap,
  scoreOf,
  selectPostings,
  type DemoCallRow,
  type DemoData,
  type DemoOptions,
  type DemoPosting,
  type DemoPostingRow,
  type DemoRatingRow,
  type DemoTaskSetRow,
  type Label,
} from "../../netlify/functions/_lib/demo_data.js";
import { PAGE_JS, PAGE_TEXT_JS, assertSafePage, renderDemoHtml } from "../../scripts/local/build_demo.js";
import type { InputBasis } from "../../netlify/functions/_lib/pipeline.js";

// ── fixtures ──────────────────────────────────────────────────────────────────

const RA = { model: "claude-haiku-5-5", label: "Claude" };
const RB = { model: "gpt-6-luna", label: "OpenAI" };
const OPTS: DemoOptions = {
  raterA: RA,
  raterB: RB,
  minTitle500TaskSetId: 12,
  promptVersions: { title: "aaaa1111", title_500: "bbbb2222", full: "cccc3333", rate: "dddd4444" },
  builtAt: "2026-12-03T12:00:00.000Z",
};

// Labels whose score (2 x DO + HELP) equals `score`.
function labelsFor(score: number): Label[] {
  const d = Math.floor(score / 2);
  const h = score % 2;
  return [
    ...Array<Label>(d).fill("DO"),
    ...Array<Label>(h).fill("HELP"),
    ...Array<Label>(6 - d - h).fill("NONE"),
  ];
}

interface PSpec {
  id: number;
  industry?: string | null;
  title?: string;
  desc?: string;
  scores?: Partial<Record<InputBasis, [number, number]>>;
  labels?: Partial<Record<InputBasis, [Label[], Label[]]>>;
  t500Id?: number;
  source?: string;
  omitBasis?: InputBasis;
  omitRaterB?: InputBasis;
  badScore?: InputBasis;
}

function makeRows(specs: PSpec[]) {
  let tsId = 100;
  let callId = 1000;
  const postings: DemoPostingRow[] = [];
  const taskSets: DemoTaskSetRow[] = [];
  const ratings: DemoRatingRow[] = [];
  const calls: DemoCallRow[] = [];
  const addCall = (purpose: string, rater: typeof RA): number => {
    const id = callId++;
    calls.push({
      id, purpose, provider: rater === RA ? "anthropic" : "openai",
      model_sent: rater.model, model_returned: rater.model, ok: true, cost_usd: "0.000100",
      created_at: new Date(Date.UTC(2026, 10, 28, 10, Math.floor(id / 60) % 60, id % 60)),
    });
    return id;
  };
  for (const s of specs) {
    postings.push({
      id: s.id,
      title: s.title ?? `Job ${s.id}`,
      employer: `Employer ${s.id}`,
      employer_industry: s.industry === undefined ? "Retail" : s.industry,
      description_text: s.desc ?? `Description for job ${s.id}.`,
      source_key: s.source ?? "research_import",
    });
    for (const b of BASES) {
      if (b === s.omitBasis) continue;
      const id = b === "title_500" && s.t500Id !== undefined ? s.t500Id : tsId++;
      taskSets.push({
        id, posting_id: s.id, input_basis: b,
        tasks_json: [1, 2, 3, 4, 5, 6].map(i => `Task ${i} for ${s.id} at ${b}`),
        llm_call_id: addCall("extract", RA),
      });
      const given = s.labels?.[b];
      const [sa, sb] = s.scores?.[b] ?? [6, 6];
      const la = given ? given[0] : labelsFor(sa);
      const lb = given ? given[1] : labelsFor(sb);
      for (const [rater, labels] of [[RA, la], [RB, lb]] as const) {
        if (rater === RB && s.omitRaterB === b) continue;
        let score = scoreOf(labels);
        if (s.badScore === b && rater === RA) score += 1;
        ratings.push({ task_set_id: id, rater_model: rater.model, ratings_json: labels, score, llm_call_id: addCall("rate", rater) });
      }
    }
  }
  return { postings, taskSets, ratings, calls };
}

// Postings with given title_500 scores (other bases 6/6), for the pick/industry tests.
function postingsWithGaps(list: Array<{ id: number; a: number; b: number; industry?: string | null }>): DemoPosting[] {
  const rows = makeRows(list.map(x => ({ id: x.id, industry: x.industry, scores: { title_500: [x.a, x.b] as [number, number] } })));
  return selectPostings(rows, OPTS).postings;
}

// ── metric functions (hand-computed) ──────────────────────────────────────────

test("scoreOf: 2 x DO + HELP", () => {
  assert.equal(scoreOf(["DO", "DO", "HELP", "NONE", "NONE", "NONE"]), 5);
  assert.equal(scoreOf(labelsFor(9)), 9);
  assert.equal(scoreOf(labelsFor(12)), 12);
});

test("pctSame and Cohen's kappa on a small example", () => {
  // a = DO DO HELP NONE ; b = DO HELP HELP NONE
  // agree = 3 of 4 -> 75%.
  // marginals a: DO 2, HELP 1, NONE 1 ; b: DO 1, HELP 2, NONE 1
  // pe = (2/4)(1/4) + (1/4)(2/4) + (1/4)(1/4) = 5/16 ; po = 3/4
  // kappa = (3/4 - 5/16) / (1 - 5/16) = (7/16) / (11/16) = 7/11 = 0.63636...
  const a: Label[] = ["DO", "DO", "HELP", "NONE"];
  const b: Label[] = ["DO", "HELP", "HELP", "NONE"];
  assert.deepEqual(pctSame(a, b), { agree: 3, total: 4, pct: 75 });
  assert.ok(Math.abs(cohenKappa(a, b)! - 7 / 11) < 1e-12);
});

test("kappa: perfect agreement with mixed labels is 1; one-category data is undefined (null)", () => {
  assert.equal(cohenKappa(["DO", "NONE"], ["DO", "NONE"]), 1);   // po = 1, pe = 1/2
  assert.equal(cohenKappa(["DO", "DO"], ["DO", "DO"]), null);     // pe = 1
  assert.equal(cohenKappa([], []), null);
});

test("Pearson r on a small example; zero variance gives null", () => {
  // x = 1 2 3, y = 2 4 7 ; sxy = 5, sxx = 2, syy = 114/9 ; r = 5 / sqrt(2 * 114/9) = 15 / sqrt(228) = 0.99340
  assert.ok(Math.abs(pearson([1, 2, 3], [2, 4, 7])! - 15 / Math.sqrt(228)) < 1e-12);
  assert.ok(Math.abs(pearson([1, 2, 3], [3, 2, 1])! - -1) < 1e-12);
  assert.equal(pearson([4, 4, 4], [1, 2, 3]), null);
  assert.equal(pearson([1], [1]), null);
});

test("label shares", () => {
  // DO HELP HELP NONE -> 0.25 / 0.5 / 0.25
  assert.deepEqual(labelShares(["DO", "HELP", "HELP", "NONE"]), { DO: 0.25, HELP: 0.5, NONE: 0.25 });
});

test("per-basis metrics: pooled by task position, equal totals counted", () => {
  // Posting 1 at title: A = 6 DO (12), B = 6 DO (12) -> 6 agree, equal totals.
  // Posting 2 at title: A = 3 DO + 3 NONE (6), B = 3 NONE + 3 DO (6) -> 0 agree by position, but equal totals.
  const rows = makeRows([
    { id: 1, scores: { title: [12, 12] } },
    { id: 2, labels: { title: [["DO", "DO", "DO", "NONE", "NONE", "NONE"], ["NONE", "NONE", "NONE", "DO", "DO", "DO"]] } },
  ]);
  const m = computeMetrics(selectPostings(rows, OPTS).postings).perBasis.title;
  assert.equal(m.total, 12);
  assert.equal(m.agree, 6);
  assert.equal(m.pctSame, 50);
  assert.equal(m.equalTotals, 2);
  assert.equal(m.meanA, 9);   // (12 + 6) / 2
  assert.equal(m.meanB, 9);
  // pooled A: DO 9, NONE 3 ; pooled B: DO 9, NONE 3 ; pe = (9/12)^2 + (3/12)^2 = 0.625 ; po = 0.5
  // kappa = (0.5 - 0.625) / (1 - 0.625) = -1/3
  assert.ok(Math.abs(m.kappa! - -1 / 3) < 1e-12);
  assert.deepEqual(m.sharesA, { DO: 0.75, HELP: 0, NONE: 0.25 });
});

test("cross-basis: same definition as --compare-bases", () => {
  // Rater A: posting 1 scores 4 (title) and 4 (title_500); posting 2 scores 6 and 9.
  // identical = 1 of 2 = 50% ; mean |diff| = (0 + 3) / 2 = 1.5
  const rows = makeRows([
    { id: 1, scores: { title: [4, 0], title_500: [4, 0] } },
    { id: 2, scores: { title: [6, 0], title_500: [9, 0] } },
  ]);
  const ps = selectPostings(rows, OPTS).postings;
  assert.deepEqual(crossBasis(ps, "a", "title", "title_500"), { pctIdentical: 50, meanAbsDiff: 1.5 });
  // Rater B is 0 at both bases for both postings -> 100%, 0
  assert.deepEqual(crossBasis(ps, "b", "title", "title_500"), { pctIdentical: 100, meanAbsDiff: 0 });
  assert.deepEqual(crossBasis([], "a", "title", "full"), { pctIdentical: null, meanAbsDiff: null });
});

// ── picks ─────────────────────────────────────────────────────────────────────

test("biggest disagreement: max |A - B| at title_500, tie goes to the lowest id", () => {
  // gaps: id 5 -> 3, id 9 -> 5, id 3 -> 5  => ids 3 and 9 tie at 5; pick 3.
  const ps = postingsWithGaps([{ id: 5, a: 6, b: 3 }, { id: 9, a: 10, b: 5 }, { id: 3, a: 1, b: 6 }]);
  assert.equal(pickBiggestDisagreement(ps, "title_500"), 3);
  assert.equal(pickBiggestDisagreement(ps.slice().reverse(), "title_500"), 3);
  assert.equal(pickBiggestDisagreement([], "title_500"), null);
});

test("median-gap posting: sort by (|gap|, id), lower median", () => {
  // |gaps|: id1 0, id2 2, id3 1, id4 3 -> order id1, id3, id2, id4 -> index floor(3/2) = 1 -> id 3
  const ps = postingsWithGaps([{ id: 1, a: 6, b: 6 }, { id: 2, a: 8, b: 6 }, { id: 3, a: 5, b: 6 }, { id: 4, a: 9, b: 6 }]);
  assert.equal(pickMedianGap(ps, "title_500"), 3);
});

// ── selection ─────────────────────────────────────────────────────────────────

test("selection: pilot task sets (title_500 id < 12) excluded; incomplete postings dropped and counted", () => {
  const rows = makeRows([
    { id: 1, t500Id: 5 },                 // pilot -> excluded, not "dropped"
    { id: 2 },                            // complete
    { id: 3, omitBasis: "full" },         // no full task set -> dropped
    { id: 4, omitRaterB: "title" },       // OpenAI missing at title -> dropped
    { id: 5, badScore: "title_500" },     // stored score != labels -> dropped
    { id: 6, omitBasis: "title_500" },    // no title_500 task set -> out of scope, not counted
    { id: 7, t500Id: 12 },                // id 12 is the first non-pilot task set -> kept
  ]);
  const sel = selectPostings(rows, OPTS);
  assert.deepEqual(sel.postings.map(p => p.id), [2, 7]);
  assert.equal(sel.excludedPilot, 1);
  assert.deepEqual(sel.dropped.map(d => d.id), [3, 4, 5]);
  assert.match(sel.dropped[0].reason, /full/);
  assert.match(sel.dropped[1].reason, /OpenAI/);
  assert.match(sel.dropped[2].reason, /does not match/);

  const { data } = buildDemoData(rows, OPTS);
  assert.equal(data.meta.n, 2);
  assert.equal(data.meta.droppedIncomplete, 3);
  assert.equal(data.meta.excludedPilot, 1);
  // 2 postings x (3 extractions + 6 ratings) linked calls, each 0.0001
  assert.equal(data.cost.callsLinked, 18);
  assert.equal(data.cost.callsFound, 18);
  assert.equal(data.cost.callsWithCost, 18);
  assert.ok(Math.abs(data.cost.sumUsd - 0.0018) < 1e-12);
  assert.ok(data.calls.every(c => c.basis === "title" || c.basis === "title_500" || c.basis === "full"));
});

test("selection: BIGINT ids that arrive as strings still work", () => {
  const rows = makeRows([{ id: 2 }, { id: 1, t500Id: 3 }]);
  const str = {
    postings: rows.postings.map(r => ({ ...r, id: String(r.id) })),
    taskSets: rows.taskSets.map(r => ({ ...r, id: String(r.id), posting_id: String(r.posting_id), llm_call_id: String(r.llm_call_id) })),
    ratings: rows.ratings.map(r => ({ ...r, task_set_id: String(r.task_set_id), llm_call_id: String(r.llm_call_id) })),
    calls: rows.calls.map(r => ({ ...r, id: String(r.id) })),
  };
  const { data } = buildDemoData(str, OPTS);
  assert.deepEqual(data.postings.map(p => p.id), [2]);
  assert.equal(data.meta.excludedPilot, 1);
  assert.equal(data.cost.callsFound, 9);
});

test("selection: text is cleaned and cut to 500 characters; empty industry becomes null", () => {
  const rows = makeRows([{ id: 1, industry: "  ", desc: "<p>Hello&nbsp;world</p>" + "x".repeat(2000) }]);
  const p = selectPostings(rows, OPTS).postings[0];
  assert.equal(p.text500.length, 500);
  assert.ok(p.text500.startsWith("Hello world"));
  assert.equal(p.industry, null);
});

// ── industries ───────────────────────────────────────────────────────────────

test("industry groups: n < 5 is too few to read, no number", () => {
  // Retail (5): gaps A-B = 2, 0, -1, 3, 1 -> mean 1.0, mean |gap| = 7/5 = 1.4
  // Banking (4): too few. null industry (1): "Not coded", too few.
  const ps = postingsWithGaps([
    { id: 1, a: 8, b: 6, industry: "Retail" }, { id: 2, a: 6, b: 6, industry: "Retail" },
    { id: 3, a: 5, b: 6, industry: "Retail" }, { id: 4, a: 9, b: 6, industry: "Retail" },
    { id: 5, a: 7, b: 6, industry: "Retail" },
    { id: 6, a: 12, b: 0, industry: "Banking" }, { id: 7, a: 12, b: 0, industry: "Banking" },
    { id: 8, a: 12, b: 0, industry: "Banking" }, { id: 9, a: 12, b: 0, industry: "Banking" },
    { id: 10, a: 3, b: 3, industry: null },
  ]);
  const rows = industryGroups(ps, "title_500");
  assert.deepEqual(rows.map(r => [r.industry, r.n, r.tooFew]), [["Retail", 5, false], ["Banking", 4, true], ["Not coded", 1, true]]);
  assert.ok(Math.abs(rows[0].meanGap! - 1) < 1e-12);
  assert.ok(Math.abs(rows[0].meanAbsGap! - 1.4) < 1e-12);
  assert.equal(rows[1].meanGap, null);
  assert.equal(rows[1].meanAbsGap, null);
});

// ── escaping and page safety ──────────────────────────────────────────────────

test("JSON escaping: '<', '</script>', U+2028/2029 and URLs cannot break out", () => {
  const value = { s: "</script><script>alert(1)</script>", t: "a\u2028b\u2029c", u: "see https://x.example and HTTP://y", amp: "a & b > c" };
  const out = escapeJsonForScript(value);
  assert.ok(!out.includes("<"));
  assert.ok(!out.toLowerCase().includes("</script"));
  assert.ok(!out.includes("\u2028") && !out.includes("\u2029"));
  assert.ok(!/https?:\/\//i.test(out));
  assert.ok(out.includes("\\u003c/script\\u003e"));
  assert.deepEqual(JSON.parse(out), value);   // text is unchanged after parsing
});

function trickyData(): DemoData {
  const rows = makeRows([
    { id: 1, title: "Analyst </script><script>alert(1)</script>", desc: "Line\u2028sep https://evil.example/x " + "y".repeat(900) },
    { id: 2, title: "Clerk <b>", desc: "Visit http://example.org now" },
  ]);
  return buildDemoData(rows, OPTS).data;
}

test("page: no http:// or https:// anywhere (allowed list: none), CSP present, posting text capped", () => {
  const data = trickyData();
  const html = renderDemoHtml(data);
  assert.ok(!/https?:\/\//i.test(html), "page must not contain http:// or https://");
  assert.ok(html.includes(`content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:"`));
  assert.equal(html.split("</script>").length - 1, 2, "only the two real closing script tags");
  assert.ok(!html.includes("<b>"));
  assert.ok(html.includes("Pilot data. Rules not locked."));
  assert.ok(html.includes("<noscript>"));
  assert.ok(data.postings.every(p => p.text500.length <= 500));
  assert.doesNotThrow(() => assertSafePage(html, data));
});

test("page script: no innerHTML/eval/network APIs, no template leaks", () => {
  for (const bad of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "fetch(", "XMLHttpRequest", "WebSocket", "import(", "sendBeacon", "${"]) {
    assert.ok(!PAGE_JS.includes(bad), `page script must not contain ${bad}`);
  }
  const html = renderDemoHtml(trickyData());
  assert.ok(!/\ssrc=/i.test(html), "no src= attributes");
  assert.ok(!/<link(?![^>]*href="data:,")/i.test(html), "only the data: favicon link");
});

// ── run the page script against a minimal DOM ─────────────────────────────────

type Listener = (ev: Record<string, unknown>) => void;

class FakeEl {
  tagName: string;
  id = "";
  children: FakeEl[] = [];
  className = "";
  style: Record<string, string> = {};
  hidden = false;
  disabled = false;
  type = "";
  title = "";
  colSpan = 1;
  private _text = "";
  private attrs = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get textContent(): string { return this._text + this.children.map(c => c.textContent).join(""); }
  set textContent(v: string) { this.children = []; this._text = String(v); }
  appendChild(c: FakeEl): FakeEl { this.children.push(c); return c; }
  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
  removeAttribute(k: string) { this.attrs.delete(k); }
  addEventListener(t: string, f: Listener) { const l = this.listeners.get(t) ?? []; l.push(f); this.listeners.set(t, l); }
  fire(t: string, ev: Record<string, unknown> = {}) { for (const f of this.listeners.get(t) ?? []) f({ preventDefault() {}, ...ev }); }
  classList = {
    contains: (c: string) => this.className.split(/\s+/).includes(c),
    add: (c: string) => { if (!this.classList.contains(c)) this.className = (this.className + " " + c).trim(); },
    remove: (c: string) => { this.className = this.className.split(/\s+/).filter(x => x && x !== c).join(" "); },
    toggle: (c: string, force?: boolean) => {
      const on = force === undefined ? !this.classList.contains(c) : force;
      if (on) this.classList.add(c); else this.classList.remove(c);
      return on;
    },
  };
}

function runPage(html: string) {
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]));
  const byId = new Map<string, FakeEl>();
  const json = /<script type="application\/json" id="demo-data">([\s\S]*?)<\/script>/.exec(html)![1];
  const code = /<script>([\s\S]*?)<\/script>/.exec(html)![1];
  const docListeners = new Map<string, Listener[]>();
  const body = new FakeEl("body");
  const document = {
    body,
    getElementById(id: string) {
      if (!ids.has(id)) return null;
      let e = byId.get(id);
      if (!e) {
        e = new FakeEl("div");
        e.id = id;
        if (id === "demo-data") e.textContent = json;
        if (id === "app") e.hidden = true;
        byId.set(id, e);
      }
      return e;
    },
    createElement: (tag: string) => new FakeEl(tag),
    addEventListener(t: string, f: Listener) { const l = docListeners.get(t) ?? []; l.push(f); docListeners.set(t, l); },
  };
  const intervals: Array<() => void> = [];
  const errors: unknown[] = [];
  const fakeConsole = { error: (...a: unknown[]) => errors.push(a), warn: (...a: unknown[]) => errors.push(a), log: () => {} };
  // Test-only: execute the inline page script with stubbed globals.
  const fn = new Function("document", "setInterval", "setTimeout", "console", code);
  fn(document, (f: () => void) => { intervals.push(f); return intervals.length; }, () => 0, fakeConsole);
  const el = (id: string) => document.getElementById(id)!;
  const key = (k: string) => { for (const f of docListeners.get("keydown") ?? []) f({ key: k, preventDefault() {} }); };
  const tick = (n: number) => { for (let i = 0; i < n; i++) intervals.forEach(f => f()); };
  const onScreen = () => ["scr-1", "scr-2", "scr-3", "scr-4", "scr-5", "scr-6"].find(s => el(s).classList.contains("on"));
  return { el, key, tick, onScreen, errors, intervals };
}

// Eight postings with varied labels so every metric is non-trivial.
function variedData(): DemoData {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (): Label => (["DO", "HELP", "NONE"] as const)[Math.floor(rnd() * 3)];
  const six = () => [pick(), pick(), pick(), pick(), pick(), pick()];
  const specs: PSpec[] = [];
  for (let id = 20; id < 28; id++) {
    specs.push({
      id,
      industry: id < 26 ? "Finance" : null,
      labels: { title: [six(), six()], title_500: [six(), six()], full: [six(), six()] },
    });
  }
  return buildDemoData(makeRows(specs), OPTS).data;
}

test("page script: loads, self-check passes, auto-play walks all six screens without errors", () => {
  const page = runPage(renderDemoHtml(variedData()));
  assert.equal(page.el("app").hidden, false);
  assert.equal(page.el("badge").textContent, "Data check passed");
  assert.equal(page.el("checkdetail").hidden, true);
  assert.equal(page.onScreen(), "scr-1");
  assert.equal(page.intervals.length, 1);
  const seen = new Set<string>();
  for (let i = 0; i < 1000; i++) { page.tick(1); seen.add(page.onScreen()!); }
  assert.deepEqual([...seen].sort(), ["scr-1", "scr-2", "scr-3", "scr-4", "scr-5", "scr-6"]);
  assert.equal(page.onScreen(), "scr-6");
  assert.equal(page.el("btn-play").textContent, "Play");      // auto-play stops at the end
  assert.ok(page.el("s4-ind").children.length > 0);
  assert.ok(page.el("s6-ticker").children.length > 0);
  assert.equal(page.errors.length, 0);
});

test("page script: manual controls, inspector, basis toggle, captions and recording mode", () => {
  const page = runPage(renderDemoHtml(variedData()));
  page.key("ArrowRight");
  assert.equal(page.onScreen(), "scr-2");
  // click task 3 -> inspector shows "Task 3 of 6"
  const row = page.el("s2-rows").children[2];
  (row.children[1].children[0] as FakeEl).fire("click");
  assert.match(page.el("s2-insp").textContent, /Task 3 of 6/);
  assert.match(page.el("s2-insp").textContent, /No written reasons were stored/);
  page.key("ArrowRight"); page.key("ArrowRight"); page.key("ArrowRight");
  assert.equal(page.onScreen(), "scr-5");
  page.el("s5-btn-full").fire("click");
  assert.equal(page.el("s5-btn-full").getAttribute("aria-pressed"), "true");
  assert.match(page.el("s5-h").textContent, /Full text/);
  page.el("btn-cap").fire("click");
  assert.equal(page.el("btn-cap").textContent, "Captions: off");
  page.el("btn-rec").fire("click");
  assert.equal(page.el("btn-play").disabled, true);
  page.tick(400);                                          // no auto-advance in recording mode
  assert.equal(page.onScreen(), "scr-5");
  page.el("btn-next").fire("click");
  assert.equal(page.onScreen(), "scr-6");
  assert.match(page.el("s6-count").textContent, /ticker paused/);
  page.key("ArrowLeft");
  assert.equal(page.onScreen(), "scr-5");
  assert.equal(page.errors.length, 0);
});

test("page script: tampered labels or numbers show the red FAILED badge", () => {
  const d1 = variedData();
  const x = d1.postings[0].bases.title_500;
  x.a[0] = x.a[0] === "DO" ? "NONE" : "DO";               // label no longer matches stored score
  assert.equal(runPage(renderDemoHtml(d1)).el("badge").textContent, "Data check FAILED, numbers may be wrong");

  const d2 = variedData();
  d2.check["title_500.kappa"] = (d2.check["title_500.kappa"] ?? 0) + 0.1;
  const p2 = runPage(renderDemoHtml(d2));
  assert.equal(p2.el("badge").textContent, "Data check FAILED, numbers may be wrong");
  assert.equal(p2.el("checkdetail").hidden, false);

  const d3 = variedData();
  d3.metrics.perBasis.full.pctSame = 99;                   // displayed number drifts from the labels
  assert.equal(runPage(renderDemoHtml(d3)).el("badge").textContent, "Data check FAILED, numbers may be wrong");
});

test("page script: empty data shows screen 1 only, no errors", () => {
  const { data } = buildDemoData({ postings: [], taskSets: [], ratings: [], calls: [] }, OPTS);
  const page = runPage(renderDemoHtml(data));
  assert.equal(page.el("badge").textContent, "Data check passed");
  assert.match(page.el("s1-headline").textContent, /No complete postings/);
  assert.equal(page.el("scr-2").hidden, true);
  assert.equal(page.errors.length, 0);
});

// ── ticket 7b: source line, takeaways, screen 5 cycle ────────────────────────

// Evaluate the page's pure text helpers on their own (test-only).
function textHelpers() {
  return new Function(PAGE_TEXT_JS + "\nreturn { sourceText: sourceText, takeawayS2: takeawayS2, takeawayS3: takeawayS3, takeawayS4: takeawayS4, takeawayS5: takeawayS5, takeawayS6: takeawayS6, s5BasisAt: s5BasisAt };")() as {
    sourceText: (p: Array<{ sourceKey: string }>) => string;
    takeawayS2: (x: { a: Label[]; b: Label[] }, ra: { label: string }, rb: { label: string }) => string;
    takeawayS3: (x: { a: Label[]; b: Label[] }) => string;
    takeawayS4: (r: Record<string, number | null>) => string;
    takeawayS5: (r: Record<string, number | null>) => string;
    takeawayS6: (n: number) => string;
    s5BasisAt: (t: number, dur: number) => string;
  };
}

test("source line: counts by source_key, known keys first, unknown key shown raw", () => {
  const h = textHelpers();
  const ps = [
    ...Array(55).fill({ sourceKey: "research_import" }),
    ...Array(5).fill({ sourceKey: "workday_import" }),
  ];
  assert.equal(h.sourceText(ps),
    "60 job postings from employer career pages: 55 from a hand-collected set of company career pages (source research_import), " +
    "5 from Workday job boards (source workday_import).");
  // unknown key, given first, still listed after the known ones; zero-count known keys are left out
  assert.equal(h.sourceText([{ sourceKey: "mystery_feed" }, { sourceKey: "workday_import" }, { sourceKey: "mystery_feed" }]),
    "3 job postings from employer career pages: 1 from Workday job boards (source workday_import), 2 from source mystery_feed.");
  assert.equal(h.sourceText([]), "0 job postings from employer career pages.");
});

test("source_key is read into the embedded data", () => {
  const rows = makeRows([{ id: 1 }, { id: 2, source: "workday_import" }]);
  const { data } = buildDemoData(rows, OPTS);
  assert.deepEqual(data.postings.map(p => p.sourceKey), ["research_import", "workday_import"]);
});

test("takeaway strings: plain sentences built from the numbers", () => {
  const h = textHelpers();
  const x = { a: ["DO", "DO", "HELP", "NONE", "NONE", "DO"] as Label[], b: ["DO", "HELP", "HELP", "NONE", "DO", "NONE"] as Label[] };
  // same on tasks 1, 3, 4 -> 3 of 6 ; A = 2+2+1+0+0+2 = 7, B = 2+1+1+0+2+0 = 6
  assert.equal(h.takeawayS2(x, RA, RB),
    "On this posting the two models gave the same label to 3 of 6 tasks. Score gap: 1 point out of 12 (Claude 7, OpenAI 6).");
  assert.equal(h.takeawayS3(x), "Score gap: 1 point out of 12. The two models gave different labels on 3 of 6 tasks.");
  const R = {
    n: 60, "title_500.agree": 250, "title_500.total": 360, "title_500.pctSame": 250 / 360 * 100, "title_500.equalTotals": 12,
    "title.pctSame": 50, "title.kappa": 0.25, "full.pctSame": 75, "full.kappa": null,
    "title_500.kappa": 0.5,
  };
  assert.equal(h.takeawayS4(R),
    "At title + first 500 characters, the two models gave the same label to 250 of 360 tasks (69.4%) and the same total score to 12 of 60 postings.");
  assert.equal(h.takeawayS5(R),
    "Same label, by setting: title only 50.0% (Cohen's kappa 0.25); title + first 500 characters 69.4% (Cohen's kappa 0.50); full text 75.0% (Cohen's kappa n/a).");
  assert.equal(h.takeawayS3({ a: ["DO", "DO", "DO", "DO", "DO", "DO"], b: ["NONE", "NONE", "NONE", "NONE", "NONE", "NONE"] }),
    "Score gap: 12 points out of 12. The two models gave different labels on 6 of 6 tasks.");
  assert.equal(h.takeawayS6(540), "540 stored call records are linked to the ratings on this page.");
  assert.equal(h.takeawayS6(1), "1 stored call record is linked to the ratings on this page.");
});

test("screen 5 cycle: three equal parts of the screen time", () => {
  const h = textHelpers();
  const d = 40;
  assert.equal(h.s5BasisAt(0, d), "title");
  assert.equal(h.s5BasisAt(13.25, d), "title");
  assert.equal(h.s5BasisAt(13.5, d), "title_500");
  assert.equal(h.s5BasisAt(26.5, d), "title_500");
  assert.equal(h.s5BasisAt(26.75, d), "full");
  assert.equal(h.s5BasisAt(40, d), "full");
  assert.equal(h.s5BasisAt(-1, d), "title");
});

function pressed(page: ReturnType<typeof runPage>): string | undefined {
  return ["title", "title_500", "full"].find(b => page.el("s5-btn-" + b).getAttribute("aria-pressed") === "true");
}

test("page script: screen 5 cycles during auto-play; click, pause and recording mode stop it", () => {
  // Auto-play: screen 5 starts at 25+45+35+45 = 150 s = 600 ticks of 0.25 s.
  let page = runPage(renderDemoHtml(variedData()));
  page.tick(600);
  assert.equal(page.onScreen(), "scr-5");
  assert.equal(pressed(page), "title");
  page.tick(56);                                        // 14 s in
  assert.equal(pressed(page), "title_500");
  page.tick(56);                                        // 28 s in
  assert.equal(pressed(page), "full");

  // A click stops the cycling.
  page = runPage(renderDemoHtml(variedData()));
  page.tick(600);
  page.el("s5-btn-full").fire("click");
  page.tick(100);                                       // 25 s in, still on screen 5
  assert.equal(page.onScreen(), "scr-5");
  assert.equal(pressed(page), "full");

  // Paused: no cycling.
  page = runPage(renderDemoHtml(variedData()));
  page.tick(600);
  page.el("btn-play").fire("click");
  assert.equal(page.el("btn-play").textContent, "Play");
  page.tick(200);
  assert.equal(page.onScreen(), "scr-5");
  assert.equal(pressed(page), "title");

  // Recording mode: no cycling (manual navigation to screen 5).
  page = runPage(renderDemoHtml(variedData()));
  page.el("btn-rec").fire("click");
  for (let i = 0; i < 4; i++) page.key("ArrowRight");
  assert.equal(page.onScreen(), "scr-5");
  page.tick(200);
  assert.equal(pressed(page), "title");
  assert.equal(page.errors.length, 0);
});

test("page script: source line, why-paragraph, takeaways and industry caption on the page", () => {
  const data = variedData();
  data.postings[0].sourceKey = "workday_import";
  data.postings[1].sourceKey = "other_feed";
  const html = renderDemoHtml(data);
  assert.ok(html.includes("A job-search tool can ask an AI how much of a job's day-to-day tasks AI could do. Before trusting that number, we check whether two different AI models give the same answer when shown the same job. This page replays stored answers; nothing here calls an AI."));
  assert.ok(html.includes("Groups are small and no significance test was run, so these differences should not be read as real effects."));
  assert.ok(!html.includes("company career pages."), "old screen 1 text is gone");
  const page = runPage(html);
  assert.equal(page.el("badge").textContent, "Data check passed");
  assert.equal(page.el("s1-setup").children[0].textContent,
    "8 job postings from employer career pages: 6 from a hand-collected set of company career pages (source research_import), " +
    "1 from Workday job boards (source workday_import), 1 from source other_feed.");
  const med = data.postings.find(p => p.id === data.metrics.medianId)!.bases.title_500;
  const big = data.postings.find(p => p.id === data.metrics.biggestId)!.bases.title_500;
  const h = textHelpers();
  assert.equal(page.el("s2-take").textContent, h.takeawayS2(med, RA, RB));
  assert.equal(page.el("s3-take").textContent, h.takeawayS3(big));
  const m = data.metrics.perBasis;
  assert.match(page.el("s4-take").textContent, new RegExp(`same label to ${m.title_500.agree} of ${m.title_500.total} tasks .* same total score to ${m.title_500.equalTotals} of 8 postings\\.$`));
  for (const b of ["title", "title_500", "full"] as const) {
    assert.ok(page.el("s5-take").textContent.includes(`${m[b].pctSame!.toFixed(1)}% (Cohen's kappa ${m[b].kappa!.toFixed(2)})`));
  }
  assert.equal(page.el("s6-take").textContent, `${data.calls.length} stored call records are linked to the ratings on this page.`);
  assert.equal(page.errors.length, 0);
});

// ── ticket 7d: screen 6 order and bar labels ─────────────────────────────────

test("screen 6 markup: Limits, then call log, then prompt-version note, then takeaway; no two-column grid", () => {
  const html = renderDemoHtml(variedData());
  const sec = /<section class="screen" id="scr-6"[\s\S]*?<\/section>/.exec(html)![0];
  const at = (s: string) => { const i = sec.indexOf(s); assert.ok(i >= 0, `missing ${s}`); return i; };
  const limits = at('id="s6-limits-block"'), log = at('id="s6-log-block"'), ver = at('id="s6-versions"'), take = at('id="s6-take"');
  assert.ok(limits < log && log < ver && ver < take, "order: limits, call log, versions, takeaway");
  // the limits list is inside the limits block; the ticker and cost are inside the log block
  assert.ok(limits < at('id="s6-limits"') && at('id="s6-limits"') < log);
  for (const id of ["s6-sum", "s6-ticker", "s6-count", "s6-cost"]) assert.ok(log < at(`id="${id}"`) && at(`id="${id}"`) < ver, id);
  assert.ok(!sec.includes('class="cols"'), "screen 6 is a single column");
  // the version note is outside both panels: it closes after the log panel's </div>
  assert.ok(sec.slice(log, sec.lastIndexOf("<p", ver)).trimEnd().endsWith("</div>"));
  // grid columns may shrink below their contents' no-wrap width (the original cause)
  assert.ok(html.includes(".cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)"));
  assert.ok(html.includes(".cols>*{min-width:0}"));
});

test("page script: screen 6 still fills all three blocks", () => {
  const page = runPage(renderDemoHtml(variedData()));
  for (let i = 0; i < 5; i++) page.key("ArrowRight");
  assert.equal(page.onScreen(), "scr-6");
  assert.equal(page.el("s6-limits").children.length, 9);
  assert.ok(page.el("s6-ticker").children.length > 0);
  assert.match(page.el("s6-versions").textContent, /^Prompt versions/);
  assert.equal(page.errors.length, 0);
});

test("page script: a bar label that does not fit its segment is hidden, one that fits stays", () => {
  const page = runPage(renderDemoHtml(variedData()));
  const segs: FakeEl[] = [];
  for (const row of page.el("s4-bars").children) for (const seg of row.children[1].children) segs.push(seg);
  const labelled = segs.filter(s => s.children.length === 1);
  assert.ok(labelled.length >= 2, "fixture has at least two labelled segments");
  const [tight, roomy] = labelled;
  Object.assign(tight, { clientWidth: 40 }); Object.assign(tight.children[0], { offsetWidth: 60 });
  Object.assign(roomy, { clientWidth: 200 }); Object.assign(roomy.children[0], { offsetWidth: 60 });
  for (let i = 0; i < 3; i++) page.key("ArrowRight");
  assert.equal(page.onScreen(), "scr-4");
  assert.equal(tight.children[0].hidden, true);
  assert.equal(roomy.children[0].hidden, false);
  // the percentages stay in the text line under each bar
  for (const row of page.el("s4-bars").children) assert.match(row.children[2].textContent, /^DO [\d.]+% +· +HELP [\d.]+% +· +NONE [\d.]+%$/);
  assert.equal(page.errors.length, 0);
});
