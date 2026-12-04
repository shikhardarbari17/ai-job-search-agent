import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyLocationFilter,
  selectSample,
  type SampleablePosting,
  type LocationFilterMode,
} from "../../netlify/functions/_lib/pipeline.js";

function makePosting(
  id: number,
  employer: string,
  industry: string | null,
  location = "Toronto, ON",
  sourceKey = "research_import",
): SampleablePosting {
  return {
    id,
    title: `Job ${id}`,
    employer,
    location,
    description_text: "",
    employer_industry: industry,
    source_key: sourceKey,
  };
}

// ── location filter ───────────────────────────────────────────────────────────

test("applyLocationFilter: canada includes province abbreviation (Toronto, ON)", () => {
  const p = makePosting(1, "Acme", null, "Toronto, ON");
  const { included, excludedCount } = applyLocationFilter([p], "canada");
  assert.equal(included.length, 1);
  assert.equal(excludedCount, 0);
});

test("applyLocationFilter: canada excludes Remote (United States | Canada)", () => {
  const p = makePosting(1, "Acme", null, "Remote (United States | Canada)");
  const { included, excludedCount } = applyLocationFilter([p], "canada");
  assert.equal(included.length, 0);
  assert.equal(excludedCount, 1);
});

test("applyLocationFilter: canada_or_remote includes Remote (United States | Canada)", () => {
  const p = makePosting(1, "Acme", null, "Remote (United States | Canada)");
  const { included } = applyLocationFilter([p], "canada_or_remote");
  assert.equal(included.length, 1);
});

test("applyLocationFilter: both modes exclude San Francisco, CA", () => {
  const p = makePosting(1, "Acme", null, "San Francisco, CA");
  for (const mode of ["canada", "canada_or_remote"] as LocationFilterMode[]) {
    const { included } = applyLocationFilter([p], mode);
    assert.equal(included.length, 0, `mode=${mode}`);
  }
});

test("applyLocationFilter: both modes exclude bare Remote", () => {
  const p = makePosting(1, "Acme", null, "Remote");
  for (const mode of ["canada", "canada_or_remote"] as LocationFilterMode[]) {
    const { included } = applyLocationFilter([p], mode);
    assert.equal(included.length, 0, `mode=${mode}`);
  }
});

test("applyLocationFilter: both modes exclude empty location", () => {
  const p = makePosting(1, "Acme", null, "");
  for (const mode of ["canada", "canada_or_remote"] as LocationFilterMode[]) {
    const { included } = applyLocationFilter([p], mode);
    assert.equal(included.length, 0, `mode=${mode}`);
  }
});

test("applyLocationFilter: any mode passes all through", () => {
  const posts = [
    makePosting(1, "A", null, "San Francisco, CA"),
    makePosting(2, "B", null, "Remote"),
    makePosting(3, "C", null, ""),
    makePosting(4, "D", null, "Toronto, ON"),
  ];
  const { included, excludedCount } = applyLocationFilter(posts, "any");
  assert.equal(included.length, 4);
  assert.equal(excludedCount, 0);
});

test("applyLocationFilter: canada includes Vancouver, BC", () => {
  const p = makePosting(1, "Acme", null, "Vancouver, BC");
  const { included } = applyLocationFilter([p], "canada");
  assert.equal(included.length, 1);
});

test("applyLocationFilter: canada includes Remote, Canada", () => {
  const p = makePosting(1, "Acme", null, "Remote, Canada");
  const { included } = applyLocationFilter([p], "canada");
  assert.equal(included.length, 1);
});

// ── selectSample ──────────────────────────────────────────────────────────────

function makeCandidates(): SampleablePosting[] {
  const result: SampleablePosting[] = [];
  let id = 1;
  for (let i = 0; i < 10; i++) result.push(makePosting(id++, `TechCo${i}`, "tech"));
  for (let i = 0; i < 8;  i++) result.push(makePosting(id++, `HealthCo${i}`, "health"));
  for (let i = 0; i < 6;  i++) result.push(makePosting(id++, `FinCo${i}`, "finance"));
  return result;
}

test("selectSample: same seed produces same IDs", () => {
  const candidates = makeCandidates();
  const a = selectSample(candidates, { limit: 12, seed: 42 });
  const b = selectSample(candidates, { limit: 12, seed: 42 });
  assert.deepEqual(
    a.map(p => p.id),
    b.map(p => p.id),
  );
});

test("selectSample: different seed produces different IDs", () => {
  const candidates = makeCandidates();
  const a = selectSample(candidates, { limit: 12, seed: 42 }).map(p => p.id).sort((x, y) => x - y);
  const b = selectSample(candidates, { limit: 12, seed: 99 }).map(p => p.id).sort((x, y) => x - y);
  assert.notDeepEqual(a, b);
});

test("selectSample: employer cap holds (max 3 per employer)", () => {
  const posts: SampleablePosting[] = [];
  // One dominant employer with 10 postings in one industry
  for (let i = 0; i < 10; i++) posts.push(makePosting(i + 1, "BigCorp", "tech"));
  posts.push(makePosting(11, "OtherA", "tech"));
  posts.push(makePosting(12, "OtherB", "tech"));
  for (let i = 0; i < 6; i++) posts.push(makePosting(i + 13, `Firm${i}`, "health"));

  const sample = selectSample(posts, { limit: 10, seed: 42, maxPerEmployer: 3 });
  const bigCorpCount = sample.filter(p => p.employer === "BigCorp").length;
  assert.ok(bigCorpCount <= 3, `BigCorp has ${bigCorpCount} postings, expected ≤ 3`);
});

test("selectSample: every eligible group gets >=2", () => {
  const posts: SampleablePosting[] = [];
  let id = 1;
  for (let i = 0; i < 5; i++) posts.push(makePosting(id++, `A${i}`, "tech"));
  for (let i = 0; i < 3; i++) posts.push(makePosting(id++, `B${i}`, "health"));
  for (let i = 0; i < 2; i++) posts.push(makePosting(id++, `C${i}`, "finance"));

  // limit=14 covers all 10 postings; every group has >=2 candidates
  const sample = selectSample(posts, { limit: 14, seed: 42 });
  const counts = new Map<string, number>();
  for (const p of sample) {
    const key = p.employer_industry ?? "unclassified";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of counts) {
    assert.ok(count >= 2, `industry "${key}" got ${count}, expected ≥ 2`);
  }
});

test("selectSample: returns empty for empty input", () => {
  assert.deepEqual(selectSample([], { limit: 10, seed: 42 }), []);
});

test("selectSample: returns empty when limit=0", () => {
  const candidates = makeCandidates();
  assert.deepEqual(selectSample(candidates, { limit: 0, seed: 42 }), []);
});

test("selectSample: null employer_industry goes to unclassified group", () => {
  const posts: SampleablePosting[] = [];
  for (let i = 0; i < 5; i++) posts.push(makePosting(i + 1, `Co${i}`, null));
  for (let i = 0; i < 5; i++) posts.push(makePosting(i + 6, `Firm${i}`, "tech"));

  const sample = selectSample(posts, { limit: 6, seed: 42 });
  // Both groups have 5 candidates each; both should contribute
  const unclassified = sample.filter(p => p.employer_industry === null).length;
  const tech = sample.filter(p => p.employer_industry === "tech").length;
  assert.ok(unclassified >= 2, `unclassified group got ${unclassified}, expected ≥ 2`);
  assert.ok(tech >= 2, `tech group got ${tech}, expected ≥ 2`);
});
