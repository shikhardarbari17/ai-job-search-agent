// Pure data + metric functions for the replay-only demo page (scripts/local/build_demo.ts).
// No DB, no fs, no network. Input = plain row arrays as read from Postgres.
//
// Scope (ticket 7 spec):
//   - postings with a current-version task set at title, title_500 AND full;
//   - the title_500 task set id must be >= minTitle500TaskSetId (12 excludes the 11 pilot task sets);
//   - both raters (repeat_index 1, current rate prompt version) rated all three;
//   - anything else is dropped and counted.
// Score = 2 x DO + HELP (0-12), the same rule as pipeline.ts.

import { cleanDesc, type InputBasis } from "./pipeline.js";

export const BASES: readonly InputBasis[] = ["title", "title_500", "full"];
export const LABELS = ["DO", "HELP", "NONE"] as const;
export type Label = (typeof LABELS)[number];
export const TEXT_CHARS = 500;
export const MIN_INDUSTRY_N = 5;
export const NOT_CODED = "Not coded";

// ── input rows (as returned by the DB; ids may arrive as strings for BIGINT) ──

export interface DemoPostingRow {
  id: number | string;
  title: string;
  employer: string;
  employer_industry: string | null;
  description_text: string;
  source_key: string;
}
export interface DemoTaskSetRow {
  id: number | string;
  posting_id: number | string;
  input_basis: string;
  tasks_json: unknown;
  llm_call_id: number | string | null;
}
export interface DemoRatingRow {
  task_set_id: number | string;
  rater_model: string;
  ratings_json: unknown;
  score: number | string;
  llm_call_id: number | string | null;
}
export interface DemoCallRow {
  id: number | string;
  purpose: string;
  provider: string;
  model_sent: string;
  model_returned: string | null;
  ok: boolean;
  cost_usd: number | string | null;
  created_at: string | Date;
}

export interface RaterInfo { model: string; label: string }
export interface DemoOptions {
  raterA: RaterInfo;
  raterB: RaterInfo;
  minTitle500TaskSetId: number;
  promptVersions: { title: string; title_500: string; full: string; rate: string };
  builtAt: string;
}

// ── output shapes ─────────────────────────────────────────────────────────────

export interface BasisRatings {
  taskSetId: number;
  tasks: string[];
  a: Label[];
  b: Label[];
  scoreA: number;
  scoreB: number;
}
export interface DemoPosting {
  id: number;
  title: string;
  employer: string;
  industry: string | null;
  sourceKey: string;
  text500: string;
  bases: Record<InputBasis, BasisRatings>;
}
export interface DroppedPosting { id: number; reason: string }
export interface Selection {
  postings: DemoPosting[];
  dropped: DroppedPosting[];
  excludedPilot: number;
  callLinks: Map<number, { postingId: number; basis: InputBasis }>;
}

export interface Shares { DO: number; HELP: number; NONE: number }
export interface BasisMetrics {
  n: number;
  total: number;          // pooled task pairs (6 x n)
  agree: number;
  pctSame: number | null;
  kappa: number | null;
  pearson: number | null;
  meanA: number | null;
  meanB: number | null;
  equalTotals: number;
  sharesA: Shares;
  sharesB: Shares;
}
export interface CrossBasisRow {
  rater: "a" | "b";
  from: InputBasis;
  to: InputBasis;
  pctIdentical: number | null;
  meanAbsDiff: number | null;
}
export interface IndustryRow {
  industry: string;
  n: number;
  tooFew: boolean;
  meanGap: number | null;     // mean of (score A - score B)
  meanAbsGap: number | null;  // mean of |score A - score B|
}
export interface DemoMetrics {
  perBasis: Record<InputBasis, BasisMetrics>;
  cross: CrossBasisRow[];
  industries: IndustryRow[];  // at title_500
  biggestId: number | null;   // at title_500
  medianId: number | null;    // at title_500
}
export interface DemoCall {
  id: number;
  t: string;
  purpose: string;
  provider: string;
  model: string;
  basis: InputBasis;
  ok: boolean;
}
export interface DemoCost {
  callsLinked: number;      // distinct llm_call_id values on the included task sets and ratings
  callsFound: number;       // of those, rows found in llm_calls
  callsWithCost: number;    // of those, rows with a non-null cost_usd
  sumUsd: number;           // sum of the non-null cost_usd values
}
export interface DemoData {
  meta: {
    builtAt: string;
    raters: { a: RaterInfo; b: RaterInfo };
    promptVersions: DemoOptions["promptVersions"];
    minTitle500TaskSetId: number;
    n: number;
    droppedIncomplete: number;
    excludedPilot: number;
    reasonsStored: false;
  };
  postings: DemoPosting[];
  calls: DemoCall[];
  cost: DemoCost;
  metrics: DemoMetrics;
  check: Record<string, number | null>;
}

// ── small helpers ─────────────────────────────────────────────────────────────

function parseArray(raw: unknown): unknown[] | null {
  try {
    const v = Array.isArray(raw) ? raw : typeof raw === "string" ? JSON.parse(raw) : null;
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function toLabels(raw: unknown): Label[] | null {
  const arr = parseArray(raw);
  if (!arr || arr.length !== 6) return null;
  const out: Label[] = [];
  for (const x of arr) {
    if (x !== "DO" && x !== "HELP" && x !== "NONE") return null;
    out.push(x);
  }
  return out;
}

export function toTasks(raw: unknown): string[] | null {
  const arr = parseArray(raw);
  if (!arr || arr.length !== 6) return null;
  return arr.map(String);
}

export function scoreOf(labels: readonly Label[]): number {
  let s = 0;
  for (const l of labels) s += l === "DO" ? 2 : l === "HELP" ? 1 : 0;
  return s;
}

export function mean(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

// ── metrics ───────────────────────────────────────────────────────────────────

export function pctSame(a: readonly Label[], b: readonly Label[]): { agree: number; total: number; pct: number | null } {
  if (a.length !== b.length) throw new Error("pctSame: label arrays differ in length");
  let agree = 0;
  for (let i = 0; i < a.length; i++) if (a[i] === b[i]) agree++;
  return { agree, total: a.length, pct: a.length === 0 ? null : (agree / a.length) * 100 };
}

// Unweighted Cohen's kappa over paired labels. null when undefined (no pairs, or chance agreement = 1).
export function cohenKappa(a: readonly Label[], b: readonly Label[]): number | null {
  if (a.length !== b.length) throw new Error("cohenKappa: label arrays differ in length");
  const n = a.length;
  if (n === 0) return null;
  const ca: Shares = { DO: 0, HELP: 0, NONE: 0 };
  const cb: Shares = { DO: 0, HELP: 0, NONE: 0 };
  let agree = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) agree++;
    ca[a[i]]++;
    cb[b[i]]++;
  }
  const po = agree / n;
  let pe = 0;
  for (const k of LABELS) pe += (ca[k] / n) * (cb[k] / n);
  if (pe === 1) return null;
  return (po - pe) / (1 - pe);
}

// Pearson r. null when fewer than 2 points or either side has zero variance.
export function pearson(x: readonly number[], y: readonly number[]): number | null {
  if (x.length !== y.length) throw new Error("pearson: arrays differ in length");
  const n = x.length;
  if (n < 2) return null;
  const mx = mean(x)!;
  const my = mean(y)!;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

export function labelShares(labels: readonly Label[]): Shares {
  const c: Shares = { DO: 0, HELP: 0, NONE: 0 };
  for (const l of labels) c[l]++;
  const n = labels.length;
  return n === 0 ? c : { DO: c.DO / n, HELP: c.HELP / n, NONE: c.NONE / n };
}

export function basisMetrics(postings: readonly DemoPosting[], basis: InputBasis): BasisMetrics {
  const a: Label[] = [];
  const b: Label[] = [];
  const sa: number[] = [];
  const sb: number[] = [];
  let equalTotals = 0;
  for (const p of postings) {
    const r = p.bases[basis];
    a.push(...r.a);
    b.push(...r.b);
    sa.push(r.scoreA);
    sb.push(r.scoreB);
    if (r.scoreA === r.scoreB) equalTotals++;
  }
  const same = pctSame(a, b);
  return {
    n: postings.length,
    total: same.total,
    agree: same.agree,
    pctSame: same.pct,
    kappa: cohenKappa(a, b),
    pearson: pearson(sa, sb),
    meanA: mean(sa),
    meanB: mean(sb),
    equalTotals,
    sharesA: labelShares(a),
    sharesB: labelShares(b),
  };
}

// Same definition as `npm run local-run -- --compare-bases` (scripts/local/run.ts):
// identical = share of postings whose score is equal at both bases (x100);
// mean_abs_diff = mean of |score at b1 - score at b2| over the same postings.
export function crossBasis(
  postings: readonly DemoPosting[],
  rater: "a" | "b",
  b1: InputBasis,
  b2: InputBasis,
): { pctIdentical: number | null; meanAbsDiff: number | null } {
  if (postings.length === 0) return { pctIdentical: null, meanAbsDiff: null };
  let identical = 0;
  let sumAbsDiff = 0;
  for (const p of postings) {
    const s1 = rater === "a" ? p.bases[b1].scoreA : p.bases[b1].scoreB;
    const s2 = rater === "a" ? p.bases[b2].scoreA : p.bases[b2].scoreB;
    if (s1 === s2) identical++;
    sumAbsDiff += Math.abs(s1 - s2);
  }
  return {
    pctIdentical: (identical / postings.length) * 100,
    meanAbsDiff: sumAbsDiff / postings.length,
  };
}

export const BASIS_PAIRS: ReadonlyArray<[InputBasis, InputBasis]> = [
  ["title", "title_500"],
  ["title", "full"],
  ["title_500", "full"],
];

export function industryGroups(
  postings: readonly DemoPosting[],
  basis: InputBasis,
  minN = MIN_INDUSTRY_N,
): IndustryRow[] {
  const groups = new Map<string, number[]>();
  for (const p of postings) {
    const key = p.industry ?? NOT_CODED;
    const gap = p.bases[basis].scoreA - p.bases[basis].scoreB;
    const g = groups.get(key);
    if (g) g.push(gap); else groups.set(key, [gap]);
  }
  const rows: IndustryRow[] = [];
  for (const [industry, gaps] of groups) {
    const tooFew = gaps.length < minN;
    rows.push({
      industry,
      n: gaps.length,
      tooFew,
      meanGap: tooFew ? null : mean(gaps),
      meanAbsGap: tooFew ? null : mean(gaps.map(Math.abs)),
    });
  }
  rows.sort((x, y) => y.n - x.n || (x.industry < y.industry ? -1 : x.industry > y.industry ? 1 : 0));
  return rows;
}

function absGap(p: DemoPosting, basis: InputBasis): number {
  return Math.abs(p.bases[basis].scoreA - p.bases[basis].scoreB);
}

// Largest |score A - score B|; ties go to the lowest posting id.
export function pickBiggestDisagreement(postings: readonly DemoPosting[], basis: InputBasis): number | null {
  let best: DemoPosting | null = null;
  for (const p of postings) {
    if (!best) { best = p; continue; }
    const g = absGap(p, basis);
    const bg = absGap(best, basis);
    if (g > bg || (g === bg && p.id < best.id)) best = p;
  }
  return best ? best.id : null;
}

// Posting with the median |score A - score B|: sort by (gap, id), take index floor((n-1)/2)
// (the lower median when n is even).
export function pickMedianGap(postings: readonly DemoPosting[], basis: InputBasis): number | null {
  if (postings.length === 0) return null;
  const sorted = postings.slice().sort((x, y) => absGap(x, basis) - absGap(y, basis) || x.id - y.id);
  return sorted[Math.floor((sorted.length - 1) / 2)].id;
}

export function computeMetrics(postings: readonly DemoPosting[]): DemoMetrics {
  const perBasis = {} as Record<InputBasis, BasisMetrics>;
  for (const b of BASES) perBasis[b] = basisMetrics(postings, b);
  const cross: CrossBasisRow[] = [];
  for (const rater of ["a", "b"] as const) {
    for (const [from, to] of BASIS_PAIRS) {
      cross.push({ rater, from, to, ...crossBasis(postings, rater, from, to) });
    }
  }
  return {
    perBasis,
    cross,
    industries: industryGroups(postings, "title_500"),
    biggestId: pickBiggestDisagreement(postings, "title_500"),
    medianId: pickMedianGap(postings, "title_500"),
  };
}

// Flat key -> number map. The page recomputes the same keys from the embedded
// labels with its own JS and compares (tolerance 1e-9).
export function selfCheckBlock(metrics: DemoMetrics, n: number): Record<string, number | null> {
  const out: Record<string, number | null> = { n };
  for (const b of BASES) {
    const m = metrics.perBasis[b];
    out[`${b}.agree`] = m.agree;
    out[`${b}.total`] = m.total;
    out[`${b}.pctSame`] = m.pctSame;
    out[`${b}.kappa`] = m.kappa;
    out[`${b}.pearson`] = m.pearson;
    out[`${b}.meanA`] = m.meanA;
    out[`${b}.meanB`] = m.meanB;
    out[`${b}.equalTotals`] = m.equalTotals;
    for (const l of LABELS) {
      out[`${b}.a.${l}`] = m.sharesA[l];
      out[`${b}.b.${l}`] = m.sharesB[l];
    }
  }
  for (const c of metrics.cross) {
    out[`cross.${c.rater}.${c.from}.${c.to}.pctIdentical`] = c.pctIdentical;
    out[`cross.${c.rater}.${c.from}.${c.to}.meanAbsDiff`] = c.meanAbsDiff;
  }
  for (const r of metrics.industries) {
    out[`ind.${r.industry}.n`] = r.n;
    out[`ind.${r.industry}.meanGap`] = r.meanGap;
    out[`ind.${r.industry}.meanAbsGap`] = r.meanAbsGap;
  }
  out.biggestId = metrics.biggestId;
  out.medianId = metrics.medianId;
  return out;
}

// ── selection ─────────────────────────────────────────────────────────────────

export function selectPostings(
  rows: { postings: DemoPostingRow[]; taskSets: DemoTaskSetRow[]; ratings: DemoRatingRow[] },
  opts: Pick<DemoOptions, "raterA" | "raterB" | "minTitle500TaskSetId">,
): Selection {
  const tsByPosting = new Map<number, DemoTaskSetRow[]>();
  for (const ts of rows.taskSets) {
    const pid = Number(ts.posting_id);
    const list = tsByPosting.get(pid);
    if (list) list.push(ts); else tsByPosting.set(pid, [ts]);
  }
  const ratingsByTs = new Map<number, DemoRatingRow[]>();
  for (const r of rows.ratings) {
    const tid = Number(r.task_set_id);
    const list = ratingsByTs.get(tid);
    if (list) list.push(r); else ratingsByTs.set(tid, [r]);
  }

  const postings: DemoPosting[] = [];
  const dropped: DroppedPosting[] = [];
  const callLinks = new Map<number, { postingId: number; basis: InputBasis }>();
  let excludedPilot = 0;

  const sortedPostings = rows.postings.slice().sort((x, y) => Number(x.id) - Number(y.id));
  for (const prow of sortedPostings) {
    const id = Number(prow.id);
    const sets = tsByPosting.get(id) ?? [];
    const t500 = sets.filter(s => s.input_basis === "title_500");
    if (t500.length === 0) continue; // not in scope at all
    if (t500.some(s => Number(s.id) < opts.minTitle500TaskSetId)) {
      excludedPilot++;
      continue;
    }

    const bases = {} as Record<InputBasis, BasisRatings>;
    const links: Array<[number, InputBasis]> = [];
    let reason: string | null = null;

    for (const basis of BASES) {
      const forBasis = sets.filter(s => s.input_basis === basis);
      if (forBasis.length === 0) { reason = `no task set at ${basis}`; break; }
      if (forBasis.length > 1) { reason = `more than one task set at ${basis}`; break; }
      const ts = forBasis[0];
      const tasks = toTasks(ts.tasks_json);
      if (!tasks) { reason = `task list at ${basis} is not 6 items`; break; }

      const rs = ratingsByTs.get(Number(ts.id)) ?? [];
      const perRater: Array<{ labels: Label[]; score: number; callId: number | string | null }> = [];
      for (const rater of [opts.raterA, opts.raterB]) {
        const mine = rs.filter(r => r.rater_model === rater.model);
        if (mine.length === 0) { reason = `no ${rater.label} rating at ${basis}`; break; }
        if (mine.length > 1) { reason = `more than one ${rater.label} rating at ${basis}`; break; }
        const labels = toLabels(mine[0].ratings_json);
        if (!labels) { reason = `${rater.label} rating at ${basis} is not 6 valid labels`; break; }
        const stored = Number(mine[0].score);
        if (stored !== scoreOf(labels)) { reason = `${rater.label} stored score at ${basis} does not match its labels`; break; }
        perRater.push({ labels, score: stored, callId: mine[0].llm_call_id });
      }
      if (reason) break;

      bases[basis] = {
        taskSetId: Number(ts.id),
        tasks,
        a: perRater[0].labels,
        b: perRater[1].labels,
        scoreA: perRater[0].score,
        scoreB: perRater[1].score,
      };
      if (ts.llm_call_id != null) links.push([Number(ts.llm_call_id), basis]);
      for (const pr of perRater) if (pr.callId != null) links.push([Number(pr.callId), basis]);
    }

    if (reason) {
      dropped.push({ id, reason });
      continue;
    }

    const industry = (prow.employer_industry ?? "").trim();
    postings.push({
      id,
      title: String(prow.title ?? ""),
      employer: String(prow.employer ?? ""),
      industry: industry === "" ? null : industry,
      sourceKey: String(prow.source_key ?? ""),
      text500: cleanDesc(String(prow.description_text ?? "")).slice(0, TEXT_CHARS),
      bases,
    });
    for (const [callId, basis] of links) callLinks.set(callId, { postingId: id, basis });
  }

  return { postings, dropped, excludedPilot, callLinks };
}

// ── calls + cost ──────────────────────────────────────────────────────────────

export function buildCalls(
  callRows: readonly DemoCallRow[],
  links: Map<number, { postingId: number; basis: InputBasis }>,
): { calls: DemoCall[]; cost: DemoCost } {
  const calls: DemoCall[] = [];
  let callsWithCost = 0;
  let sumUsd = 0;
  const seen = new Set<number>();
  for (const c of callRows) {
    const id = Number(c.id);
    const link = links.get(id);
    if (!link || seen.has(id)) continue;
    seen.add(id);
    const t = c.created_at instanceof Date ? c.created_at.toISOString() : String(c.created_at);
    calls.push({
      id,
      t,
      purpose: String(c.purpose),
      provider: String(c.provider),
      model: String(c.model_returned ?? c.model_sent),
      basis: link.basis,
      ok: Boolean(c.ok),
    });
    if (c.cost_usd !== null && c.cost_usd !== undefined && c.cost_usd !== "") {
      const v = Number(c.cost_usd);
      if (Number.isFinite(v)) { callsWithCost++; sumUsd += v; }
    }
  }
  calls.sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : x.id - y.id));
  return {
    calls,
    cost: { callsLinked: links.size, callsFound: calls.length, callsWithCost, sumUsd },
  };
}

// ── whole data object ─────────────────────────────────────────────────────────

export function buildDemoData(
  rows: { postings: DemoPostingRow[]; taskSets: DemoTaskSetRow[]; ratings: DemoRatingRow[]; calls: DemoCallRow[] },
  opts: DemoOptions,
): { data: DemoData; dropped: DroppedPosting[] } {
  const sel = selectPostings(rows, opts);
  const metrics = computeMetrics(sel.postings);
  const { calls, cost } = buildCalls(rows.calls, sel.callLinks);
  const data: DemoData = {
    meta: {
      builtAt: opts.builtAt,
      raters: { a: opts.raterA, b: opts.raterB },
      promptVersions: opts.promptVersions,
      minTitle500TaskSetId: opts.minTitle500TaskSetId,
      n: sel.postings.length,
      droppedIncomplete: sel.dropped.length,
      excludedPilot: sel.excludedPilot,
      reasonsStored: false,
    },
    postings: sel.postings,
    calls,
    cost,
    metrics,
    check: selfCheckBlock(metrics, sel.postings.length),
  };
  return { data, dropped: sel.dropped };
}

// ── safe embedding in <script type="application/json"> ───────────────────────
//
// "<" ">" "&" become < > & so no "</script>" or "<!--" can form;
// U+2028/2029 are escaped; the colon in "http://" / "https://" inside any string
// becomes : so the file holds no literal URL (JSON.parse restores the text).
export function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(/(https?):\/\//gi, "$1\\u003a//");
}
