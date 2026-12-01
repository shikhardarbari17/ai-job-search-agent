import { test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { buildWorkbook } from "../../netlify/functions/_lib/export.ts";
import type { DbLike } from "../../netlify/functions/_lib/llm.ts";

// ── mock DB ──────────────────────────────────────────────────────────────────

interface MockDbOpts {
  ratingsRows?: unknown[];
  fitRows?: unknown[];
  postingRows?: unknown[];
  callLogRows?: unknown[];
  extractPromptVersions?: unknown[];
  ratePromptVersions?: unknown[];
}

const TASK_JSON_6 = ["task1","task2","task3","task4","task5","task6"];
const RATING_6_CLAUDE = ["DO","HELP","NONE","DO","HELP","NONE"];    // 2+1+0+2+1+0 = 6
const RATING_6_GPT    = ["DO","DO","NONE","HELP","NONE","HELP"];    // 2+2+0+1+0+1 = 6
// Second set: claude=9, gpt=6 (differ)
const RATING_9_CLAUDE = ["DO","DO","DO","DO","HELP","DO"];          // 2+2+2+2+1+2 = 11 ... let me recalculate
// DO=2, so ["DO","DO","DO","DO","HELP","NONE"] = 2+2+2+2+1+0 = 9
const RATING_9_CLAUDE2 = ["DO","DO","DO","DO","HELP","NONE"];       // 9

function makeMockDb(opts: MockDbOpts = {}): DbLike {
  const ratingsRows = opts.ratingsRows ?? [
    {
      posting_id: 1,
      task_set_id: 10,
      title: "Software Engineer",
      employer: "Acme",
      location: "Ottawa, ON",
      employer_industry: "Tech",
      source_key: "research_import",
      input_basis: "title",
      extract_model: "claude-haiku-5-5",
      extract_prompt_version: "aabbccdd",
      task_set_created_at: new Date("2026-11-20T12:00:00Z"),
      tasks_json: TASK_JSON_6,
      rate_prompt_version: "11223344",
      score_claude: 6,
      ratings_json: RATING_6_CLAUDE,
      score_gpt: 6,
      ratings_gpt: RATING_6_GPT,
    },
  ];

  const fitRows = opts.fitRows ?? [
    {
      posting_id: 1,
      title: "Software Engineer",
      employer: "Acme",
      score: 8,
      category: "AI Builder",
      fit: "Strong match",
      red_flag: "None",
      model: "claude-haiku-5-5",
      profile_label: "owner",
      prompt_version: "fitprompt1",
      created_at: new Date("2026-11-20T13:00:00Z"),
    },
  ];

  const postingRows = opts.postingRows ?? [
    {
      id: 1,
      source_key: "research_import",
      source_job_id: "https://example.com/job/1",
      title: "Software Engineer",
      employer: "Acme",
      location: "Ottawa, ON",
      country: "CA",
      url: "https://example.com/job/1",
      posted_at: new Date("2026-11-01"),
      employer_industry: "Tech",
      description_is_full: true,
      description_text: "Build great things.",
      first_seen_at: new Date("2026-11-20T10:00:00Z"),
    },
  ];

  const callLogRows = opts.callLogRows ?? [
    {
      id: 100,
      created_at: new Date("2026-11-20T12:01:00Z"),
      purpose: "extract",
      provider: "anthropic",
      model_sent: "claude-haiku-5-5",
      model_returned: "claude-haiku-5-5-20260101",
      prompt_version: "aabbccdd",
      input_tokens: 200,
      output_tokens: 80,
      cost_usd: "0.000060",
      ok: true,
      error: null,
      run_id: null,
    },
  ];

  return {
    sql: async (strings: TemplateStringsArray, ...params: unknown[]) => {
      // Join with § separator — note: SQL spans multiple lines so use separate
      // checks rather than .* which doesn't match newlines.
      const raw = strings.join("§");
      void params;

      // Ratings: main query joins task_sets ts to postings via LATERAL
      if (/FROM task_sets ts/i.test(raw) && /JOIN postings/i.test(raw)) {
        return ratingsRows;
      }
      // Fit scores: joins fit_scores to postings and profiles
      if (/FROM fit_scores fs/i.test(raw)) {
        return fitRows;
      }
      // Postings raw: direct FROM postings with id = ANY(...)
      if (/FROM postings/i.test(raw) && /WHERE id = ANY/i.test(raw)) {
        return postingRows;
      }
      // Call log
      if (/FROM llm_calls/i.test(raw)) {
        return callLogRows;
      }
      // Extract prompt versions: DISTINCT input_basis FROM task_sets
      if (/DISTINCT input_basis/i.test(raw) && /FROM task_sets/i.test(raw)) {
        return opts.extractPromptVersions ?? [
          { input_basis: "title", prompt_version: "aabbccdd" },
        ];
      }
      // Rate prompt versions: DISTINCT prompt_version FROM exposure_ratings
      if (/DISTINCT prompt_version/i.test(raw) && /FROM exposure_ratings/i.test(raw)) {
        return opts.ratePromptVersions ?? [
          { prompt_version: "11223344" },
        ];
      }
      return [];
    },
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────

async function readWorkbook(buf: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  return wb;
}

function sheetNames(wb: ExcelJS.Workbook): string[] {
  return wb.worksheets.map((ws) => ws.name);
}

function cellVal(ws: ExcelJS.Worksheet, row: number, col: number): unknown {
  const cell = ws.getRow(row).getCell(col);
  if (cell.type === ExcelJS.ValueType.Formula) {
    return (cell.value as ExcelJS.CellFormulaValue).result;
  }
  return cell.value;
}

function headerRow(ws: ExcelJS.Worksheet): string[] {
  const row = ws.getRow(1);
  const vals: string[] = [];
  row.eachCell({ includeEmpty: false }, (cell) => {
    vals.push(String(cell.value ?? ""));
  });
  return vals;
}

// Returns the 1-based column index of a header name (throws if not found).
function colIndexOf(ws: ExcelJS.Worksheet, name: string): number {
  const idx = headerRow(ws).indexOf(name);
  if (idx === -1) throw new Error(`Header "${name}" not found in ${ws.name}`);
  return idx + 1; // ExcelJS columns are 1-based
}

// Converts a 1-based column index to an Excel letter (A, B, ..., Z, AA, ...).
function colLetter(n: number): string {
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

// Returns the formula string for a cell, or throws if it's not a formula cell.
function formulaOf(ws: ExcelJS.Worksheet, row: number, col: number): string {
  const cell = ws.getRow(row).getCell(col);
  if (cell.type !== ExcelJS.ValueType.Formula) {
    throw new Error(
      `${ws.name}!${colLetter(col)}${row} is not a formula cell (type=${cell.type})`
    );
  }
  return (cell.value as ExcelJS.CellFormulaValue).formula;
}

// ── tests ────────────────────────────────────────────────────────────────────

test("buildWorkbook returns a Buffer", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  assert.ok(Buffer.isBuffer(buf), "result should be a Buffer");
  assert.ok(buf.length > 0, "buffer should not be empty");
});

test("sheet names and order are correct", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  assert.deepEqual(sheetNames(wb), [
    "README",
    "Ratings",
    "Task_Labels",
    "Fit_Scores",
    "Postings_Raw",
    "Summary",
    "Call_Log",
  ]);
});

test("Ratings sheet has correct header and one data row", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Ratings")!;
  assert.ok(ws, "Ratings sheet must exist");

  const headers = headerRow(ws);
  assert.equal(headers[0], "posting_id");
  assert.equal(headers[1], "task_set_id");
  assert.equal(headers[14], "abs_diff");
  assert.equal(headers[15], "score_claude_recomputed");
  assert.equal(headers[16], "score_gpt_recomputed");
  assert.equal(headers[17], "scores_ok");

  assert.equal(ws.rowCount, 2, "1 header + 1 data row");
  assert.equal(cellVal(ws, 2, 1), 1, "posting_id");
  assert.equal(cellVal(ws, 2, 2), 10, "task_set_id");
});

// ── exact formula string tests (use header-name lookup, not hardcoded letters) ──

test("Ratings abs_diff formula is =ABS(score_claude_col - score_gpt_col)", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Ratings")!;

  const mCol = colLetter(colIndexOf(ws, "score_claude"));
  const nCol = colLetter(colIndexOf(ws, "score_gpt"));
  const oIdx = colIndexOf(ws, "abs_diff");

  const formula = formulaOf(ws, 2, oIdx);
  assert.equal(formula, `=ABS(${mCol}2-${nCol}2)`,
    "abs_diff formula must reference score_claude and score_gpt columns");
});

test("Ratings score_claude_recomputed formula counts label_claude from Task_Labels", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Ratings")!;
  const pIdx = colIndexOf(ws, "score_claude_recomputed");

  const formula = formulaOf(ws, 2, pIdx);
  assert.match(formula, /Task_Labels!B:B/,
    "score_claude_recomputed must reference Task_Labels task_set_id column B");
  assert.match(formula, /Task_Labels!F:F/,
    "score_claude_recomputed must reference Task_Labels label_claude column F");
  assert.match(formula, /COUNTIFS/i, "must use COUNTIFS");
});

test("Ratings score_gpt_recomputed formula counts label_gpt from Task_Labels col G", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Ratings")!;
  const qIdx = colIndexOf(ws, "score_gpt_recomputed");

  const formula = formulaOf(ws, 2, qIdx);
  assert.match(formula, /Task_Labels!G:G/,
    "score_gpt_recomputed must reference Task_Labels label_gpt column G");
});

test("Ratings scores_ok formula is AND(recomputed==stored) for both raters", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Ratings")!;

  const mCol = colLetter(colIndexOf(ws, "score_claude"));
  const nCol = colLetter(colIndexOf(ws, "score_gpt"));
  const pCol = colLetter(colIndexOf(ws, "score_claude_recomputed"));
  const qCol = colLetter(colIndexOf(ws, "score_gpt_recomputed"));
  const rIdx = colIndexOf(ws, "scores_ok");

  const formula = formulaOf(ws, 2, rIdx);
  assert.equal(formula, `=AND(${pCol}2=${mCol}2,${qCol}2=${nCol}2)`,
    "scores_ok formula must check both recomputed == stored");
});

test("Ratings scores_ok cached result is TRUE when recomputed equals stored", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Ratings")!;
  const rIdx = colIndexOf(ws, "scores_ok");
  const result = (ws.getRow(2).getCell(rIdx).value as ExcelJS.CellFormulaValue).result;
  assert.equal(result, true,
    "scores_ok cached result should be TRUE when RATING_6_CLAUDE sums to 6 == score_claude");
});

test("Summary pct_exact_match formula references Ratings abs_diff column O with criteria 0", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const wsSummary = wb.getWorksheet("Summary")!;
  const wsRatings = wb.getWorksheet("Ratings")!;

  const oCol = colLetter(colIndexOf(wsRatings, "abs_diff"));
  const hCol = colLetter(colIndexOf(wsRatings, "input_basis"));
  const eIdx = colIndexOf(wsSummary, "pct_exact_match");

  const formula = formulaOf(wsSummary, 2, eIdx);
  // Must reference Ratings abs_diff column with criteria 0
  assert.match(formula, new RegExp(`Ratings!${oCol}:${oCol},0`),
    `pct_exact_match must use Ratings!${oCol}:${oCol},0 (abs_diff=0), not scores_ok`);
  // Must also filter by input_basis
  assert.match(formula, new RegExp(`Ratings!${hCol}:${hCol}`),
    "pct_exact_match must filter by input_basis");
});

test("pct_exact_match cached result = 0.5 when one of two rows is an exact score match", async () => {
  // Row 1: score_claude=6, score_gpt=6 → exact match (abs_diff=0)
  // Row 2: score_claude=9, score_gpt=6 → no match  (abs_diff=3)
  // pct_exact_match = 1/2 = 0.5
  const db = makeMockDb({
    ratingsRows: [
      {
        posting_id: 1, task_set_id: 10, title: "Job A", employer: "Acme",
        location: "Ottawa", employer_industry: null, source_key: "research_import",
        input_basis: "title", extract_model: "claude-haiku-5-5",
        extract_prompt_version: "aabbccdd",
        task_set_created_at: new Date("2026-11-20T12:00:00Z"),
        tasks_json: TASK_JSON_6, rate_prompt_version: "11223344",
        score_claude: 6, ratings_json: RATING_6_CLAUDE,
        score_gpt: 6,   ratings_gpt: RATING_6_GPT,
      },
      {
        posting_id: 2, task_set_id: 11, title: "Job B", employer: "Corp",
        location: "Toronto", employer_industry: null, source_key: "research_import",
        input_basis: "title", extract_model: "claude-haiku-5-5",
        extract_prompt_version: "aabbccdd",
        task_set_created_at: new Date("2026-11-20T12:00:00Z"),
        tasks_json: TASK_JSON_6, rate_prompt_version: "11223344",
        score_claude: 9, ratings_json: RATING_9_CLAUDE2,
        score_gpt: 6,   ratings_gpt: RATING_6_GPT,
      },
    ],
    postingRows: [
      {
        id: 1, source_key: "research_import", source_job_id: "u1",
        title: "Job A", employer: "Acme", location: "Ottawa",
        country: null, url: "u1", posted_at: null,
        employer_industry: null, description_is_full: true,
        description_text: "desc a", first_seen_at: null,
      },
      {
        id: 2, source_key: "research_import", source_job_id: "u2",
        title: "Job B", employer: "Corp", location: "Toronto",
        country: null, url: "u2", posted_at: null,
        employer_industry: null, description_is_full: true,
        description_text: "desc b", first_seen_at: null,
      },
    ],
  });

  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const wsSummary = wb.getWorksheet("Summary")!;
  const eIdx = colIndexOf(wsSummary, "pct_exact_match");
  const cached = (wsSummary.getRow(2).getCell(eIdx).value as ExcelJS.CellFormulaValue).result;
  assert.equal(cached, 0.5,
    "pct_exact_match cached result should be 0.5 (1 exact match out of 2 rows)");
});

test("Task_Labels sheet has 6 data rows for 1 task_set", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Task_Labels")!;
  assert.ok(ws, "Task_Labels sheet must exist");
  assert.equal(ws.rowCount, 7, "1 header + 6 task rows");
});

test("Task_Labels has correct headers", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Task_Labels")!;
  const headers = headerRow(ws);
  assert.equal(headers[0], "posting_id");
  assert.equal(headers[2], "input_basis");
  assert.equal(headers[3], "task_no");
  assert.equal(headers[7], "labels_agree");
});

test("Task_Labels labels_agree is a plain boolean value (not a formula)", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Task_Labels")!;
  const hIdx = colIndexOf(ws, "labels_agree");
  const cell = ws.getRow(2).getCell(hIdx);
  assert.notEqual(cell.type, ExcelJS.ValueType.Formula,
    "labels_agree must be a plain boolean value, not a formula — formula cached-false is unreliable");
  // RATING_6_CLAUDE[0]="DO", RATING_6_GPT[0]="DO" → agree=true
  assert.equal(cell.value, true, "task 1: both raters said DO so labels_agree should be true");
});

test("Postings_Raw description_truncated is a plain boolean false for short text", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Postings_Raw")!;
  const mIdx = colIndexOf(ws, "description_truncated");
  const cell = ws.getRow(2).getCell(mIdx);
  assert.notEqual(cell.type, ExcelJS.ValueType.Formula,
    "description_truncated must be a plain value, not a formula — LEN(L2)<N2 is unreliable across JS/Excel char-count differences");
  // "Build great things." is 20 chars, well under 32000
  assert.equal(cell.value, false, "short description should not be truncated");
});

test("Postings_Raw description_truncated is true when description >32000 chars", async () => {
  const longDesc = "x".repeat(33000);
  const db = makeMockDb({
    postingRows: [
      {
        id: 1,
        source_key: "research_import",
        source_job_id: "https://example.com/job/1",
        title: "Job",
        employer: "Acme",
        location: "Ottawa",
        country: null,
        url: "https://example.com/job/1",
        posted_at: null,
        employer_industry: null,
        description_is_full: true,
        description_text: longDesc,
        first_seen_at: null,
      },
    ],
  });
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Postings_Raw")!;
  const mIdx = colIndexOf(ws, "description_truncated");
  const nIdx = colIndexOf(ws, "original_length");
  assert.equal(ws.getRow(2).getCell(mIdx).value, true,
    "long description should be marked as truncated");
  assert.equal(ws.getRow(2).getCell(nIdx).value, 33000, "original_length should be 33000");
});

test("empty database produces a valid workbook with headers only", async () => {
  const db = makeMockDb({
    ratingsRows: [],
    fitRows: [],
    postingRows: [],
    callLogRows: [],
    extractPromptVersions: [],
    ratePromptVersions: [],
  });
  const buf = await buildWorkbook(db);
  assert.ok(Buffer.isBuffer(buf) && buf.length > 0, "should still produce a buffer");
  const wb = await readWorkbook(buf);
  assert.deepEqual(sheetNames(wb), [
    "README",
    "Ratings",
    "Task_Labels",
    "Fit_Scores",
    "Postings_Raw",
    "Summary",
    "Call_Log",
  ]);
  for (const name of ["Ratings", "Task_Labels", "Fit_Scores", "Postings_Raw", "Call_Log"]) {
    const ws = wb.getWorksheet(name)!;
    assert.equal(ws.rowCount, 1, `${name} should have header only`);
  }
});

test("Summary mean_score_claude and mean_abs_diff use AVERAGEIFS on Ratings", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const wsSummary = wb.getWorksheet("Summary")!;
  const wsRatings = wb.getWorksheet("Ratings")!;

  const hCol = colLetter(colIndexOf(wsRatings, "input_basis"));
  const mCol = colLetter(colIndexOf(wsRatings, "score_claude"));
  const oCol = colLetter(colIndexOf(wsRatings, "abs_diff"));
  const cIdx = colIndexOf(wsSummary, "mean_score_claude");
  const fIdx = colIndexOf(wsSummary, "mean_abs_diff");

  const fMeanClaude = formulaOf(wsSummary, 2, cIdx);
  assert.match(fMeanClaude, new RegExp(`Ratings!${mCol}:${mCol}`),
    "mean_score_claude must AVERAGEIFS on score_claude column");
  assert.match(fMeanClaude, new RegExp(`Ratings!${hCol}:${hCol}`),
    "mean_score_claude must filter by input_basis");

  const fMeanAbsDiff = formulaOf(wsSummary, 2, fIdx);
  assert.match(fMeanAbsDiff, new RegExp(`Ratings!${oCol}:${oCol}`),
    "mean_abs_diff must AVERAGEIFS on abs_diff column");
});

test("Summary pct_task_label_agree references Task_Labels input_basis and labels_agree", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const wsSummary = wb.getWorksheet("Summary")!;
  const wsTL = wb.getWorksheet("Task_Labels")!;

  const cIdx = colLetter(colIndexOf(wsTL, "input_basis"));
  const hIdx = colLetter(colIndexOf(wsTL, "labels_agree"));
  const gIdx = colIndexOf(wsSummary, "pct_task_label_agree");

  const formula = formulaOf(wsSummary, 2, gIdx);
  assert.match(formula, new RegExp(`Task_Labels!${cIdx}:${cIdx}`),
    "pct_task_label_agree must filter Task_Labels by input_basis");
  assert.match(formula, new RegExp(`Task_Labels!${hIdx}:${hIdx},TRUE`),
    "pct_task_label_agree must count Task_Labels labels_agree=TRUE");
});

test("Call_Log sheet has correct columns (excludes raw_response)", async () => {
  const db = makeMockDb();
  const buf = await buildWorkbook(db);
  const wb = await readWorkbook(buf);
  const ws = wb.getWorksheet("Call_Log")!;
  const headers = headerRow(ws);
  assert.ok(!headers.includes("raw_response"), "raw_response must be excluded from Call_Log");
  assert.ok(headers.includes("id"), "id should be present");
  assert.ok(headers.includes("cost_usd"), "cost_usd should be present");
  assert.ok(headers.includes("ok"), "ok should be present");
  assert.equal(headers.length, 13, "Call_Log should have 13 columns");
});
