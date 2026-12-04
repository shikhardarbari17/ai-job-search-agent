import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planSameBasisRun,
  extractUserMsg,
  type PipelinePosting,
  type ReferenceSetItem,
  type InputBasis,
} from "../../netlify/functions/_lib/pipeline.js";

const RATER_A = "claude-haiku-5-5";
const RATER_B = "gpt-6-luna";

function makePosting(id: number, descLen = 100): PipelinePosting {
  return {
    id,
    title: `Job ${id}`,
    employer: `Employer ${id}`,
    location: "Toronto, ON",
    description_text: "a".repeat(descLen),
  };
}

function makeItem(
  id: number,
  state: "untouched" | "incomplete_a" | "incomplete_b" | "complete",
  opts: { descLen?: number; tgtTaskSetId?: number } = {},
): ReferenceSetItem {
  const posting = makePosting(id, opts.descLen ?? 100);
  if (state === "untouched") {
    return { posting, tgtTaskSetId: null, hasRaterA: false, hasRaterB: false };
  }
  const tgtTaskSetId = opts.tgtTaskSetId ?? id + 1000;
  if (state === "complete") {
    return { posting, tgtTaskSetId, hasRaterA: true, hasRaterB: true };
  }
  if (state === "incomplete_a") {
    return { posting, tgtTaskSetId, hasRaterA: false, hasRaterB: true };
  }
  return { posting, tgtTaskSetId, hasRaterA: true, hasRaterB: false };
}

// ── planSameBasisRun ──────────────────────────────────────────────────────────

test("planSameBasisRun: returns exactly the reference postings across buckets", () => {
  const items: ReferenceSetItem[] = [
    makeItem(1, "untouched"),
    makeItem(2, "incomplete_a"),
    makeItem(3, "complete"),
    makeItem(4, "untouched"),
  ];
  const plan = planSameBasisRun(items, "title_500", RATER_A, RATER_B, 60000);

  const allIds = [
    ...plan.incomplete.map(p => p.posting.id),
    ...plan.untouched.map(p => p.id),
    ...plan.complete.map(p => p.id),
    ...plan.skippedTooLong.map(p => p.id),
  ].sort((a, b) => a - b);
  assert.deepEqual(allIds, [1, 2, 3, 4]);
});

test("planSameBasisRun: completed postings go to complete bucket (not processed)", () => {
  const items: ReferenceSetItem[] = [
    makeItem(1, "complete"),
    makeItem(2, "complete"),
    makeItem(3, "incomplete_a"),
  ];
  const plan = planSameBasisRun(items, "title", RATER_A, RATER_B, 60000);
  assert.equal(plan.complete.length, 2);
  assert.deepEqual(plan.complete.map(p => p.id).sort(), [1, 2]);
  assert.equal(plan.incomplete.length, 1);
  assert.equal(plan.untouched.length, 0);
});

test("planSameBasisRun: incomplete postings processed before untouched (order preserved)", () => {
  const items: ReferenceSetItem[] = [
    makeItem(1, "untouched"),
    makeItem(2, "incomplete_a"),
    makeItem(3, "untouched"),
    makeItem(4, "incomplete_b"),
  ];
  const plan = planSameBasisRun(items, "title_500", RATER_A, RATER_B, 60000);
  assert.deepEqual(plan.incomplete.map(p => p.posting.id), [2, 4]);
  assert.deepEqual(plan.untouched.map(p => p.id), [1, 3]);
});

test("planSameBasisRun: incomplete missing raters are correctly identified", () => {
  const items: ReferenceSetItem[] = [
    makeItem(1, "incomplete_a"),
    makeItem(2, "incomplete_b"),
  ];
  const plan = planSameBasisRun(items, "title_500", RATER_A, RATER_B, 60000);
  const byId = new Map(plan.incomplete.map(p => [p.posting.id, p.missingRaters]));
  assert.deepEqual(byId.get(1), [RATER_A]);
  assert.deepEqual(byId.get(2), [RATER_B]);
});

test("planSameBasisRun: 60k-char cap skips long postings for target=full", () => {
  const items: ReferenceSetItem[] = [
    makeItem(1, "untouched", { descLen: 60001 }),
    makeItem(2, "untouched", { descLen: 59999 }),
    makeItem(3, "incomplete_a", { descLen: 100000 }),
  ];
  const plan = planSameBasisRun(items, "full", RATER_A, RATER_B, 60000);
  assert.deepEqual(plan.skippedTooLong.map(p => p.id).sort(), [1, 3]);
  assert.deepEqual(plan.untouched.map(p => p.id), [2]);
  assert.equal(plan.incomplete.length, 0);
});

test("planSameBasisRun: 60k-char cap does NOT skip for target=title (text never sent)", () => {
  const items: ReferenceSetItem[] = [
    makeItem(1, "untouched", { descLen: 100000 }),
  ];
  const plan = planSameBasisRun(items, "title", RATER_A, RATER_B, 60000);
  assert.equal(plan.skippedTooLong.length, 0);
  assert.equal(plan.untouched.length, 1);
});

test("planSameBasisRun: 60k-char cap does NOT skip for target=title_500 (capped before send)", () => {
  const items: ReferenceSetItem[] = [
    makeItem(1, "untouched", { descLen: 100000 }),
  ];
  const plan = planSameBasisRun(items, "title_500", RATER_A, RATER_B, 60000);
  assert.equal(plan.skippedTooLong.length, 0);
  assert.equal(plan.untouched.length, 1);
});

test("planSameBasisRun: limit caps total work, incomplete taken first", () => {
  const items: ReferenceSetItem[] = [
    makeItem(1, "untouched"),
    makeItem(2, "incomplete_a"),
    makeItem(3, "untouched"),
    makeItem(4, "incomplete_b"),
    makeItem(5, "untouched"),
  ];
  const plan = planSameBasisRun(items, "title_500", RATER_A, RATER_B, 60000, 3);
  const totalWork = plan.incomplete.length + plan.untouched.length;
  assert.equal(totalWork, 3);
  assert.equal(plan.incomplete.length, 2, "both incomplete items should be taken");
  assert.equal(plan.untouched.length, 1);
});

test("planSameBasisRun: no limit means no cap", () => {
  const items: ReferenceSetItem[] = Array.from({ length: 50 }, (_, i) =>
    makeItem(i + 1, "untouched"),
  );
  const plan = planSameBasisRun(items, "title_500", RATER_A, RATER_B, 60000);
  assert.equal(plan.untouched.length, 50);
});

test("planSameBasisRun: completed item does NOT get skipped by text cap", () => {
  // Completed items are already done — size check is irrelevant.
  const items: ReferenceSetItem[] = [
    makeItem(1, "complete", { descLen: 100000 }),
  ];
  const plan = planSameBasisRun(items, "full", RATER_A, RATER_B, 60000);
  assert.equal(plan.complete.length, 1);
  assert.equal(plan.skippedTooLong.length, 0);
});

// ── cost estimate per basis (extractUserMsg length) ───────────────────────────

test("extractUserMsg length: full > title_500 > title for the same posting", () => {
  const posting = makePosting(1, 10000);
  const titleLen = extractUserMsg(posting, "title").length;
  const title500Len = extractUserMsg(posting, "title_500").length;
  const fullLen = extractUserMsg(posting, "full").length;
  assert.ok(titleLen < title500Len, `title(${titleLen}) should be < title_500(${title500Len})`);
  assert.ok(title500Len < fullLen, `title_500(${title500Len}) should be < full(${fullLen})`);
});

test("extractUserMsg length: title is just the title line", () => {
  const posting = makePosting(1, 10000);
  const expected = `Title: ${posting.title}`;
  assert.equal(extractUserMsg(posting, "title"), expected);
});

test("extractUserMsg length: title_500 caps description at 500 cleaned chars", () => {
  const posting = makePosting(1, 10000);
  const msg = extractUserMsg(posting, "title_500");
  // title line + newline + "Description: " + 500 chars
  const descPart = msg.split("\nDescription: ")[1];
  assert.equal(descPart.length, 500);
});
