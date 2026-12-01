// export.ts — builds an Excel workbook from job-agent pilot data.
// Never prints keys, connection strings, profile text, description text or fit text.

import ExcelJS from "exceljs";
import type { DbLike } from "./llm.js";
import type { InputBasis } from "./pipeline.js";
import { ANTHROPIC_THINKING, OPENAI_REASONING_EFFORT } from "./models.js";

// ── helpers ───────────────────────────────────────────────────────────────────

function parseJsonArr(raw: unknown): string[] {
  if (Array.isArray(raw)) return (raw as unknown[]).map(String);
  try {
    const a = JSON.parse(String(raw));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

function computeScore(labels: string[]): number {
  return labels.reduce((s, l) => s + (l === "DO" ? 2 : l === "HELP" ? 1 : 0), 0);
}

function colLetter(n: number): string {
  // 1-based: 1=A, 2=B, ... 26=Z, 27=AA, etc.
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function setHeaderRow(ws: ExcelJS.Worksheet, headers: string[], widths: number[]): void {
  const row = ws.getRow(1);
  headers.forEach((h, i) => {
    const cell = row.getCell(i + 1);
    cell.value = h;
    cell.font = { bold: true };
  });
  row.commit();
  widths.forEach((w, i) => {
    ws.getColumn(i + 1).width = w;
  });
  ws.views = [{ state: "frozen", ySplit: 1, activeCell: "A2" }];
  ws.autoFilter = `A1:${colLetter(headers.length)}1`;
}

// ── row types ─────────────────────────────────────────────────────────────────

interface RatingsRow {
  posting_id: number;
  task_set_id: number;
  title: string;
  employer: string;
  location: string;
  employer_industry: string | null;
  source_key: string;
  input_basis: string;
  extract_model: string;
  extract_prompt_version: string;
  task_set_created_at: string | Date;
  tasks_json: unknown;
  rate_prompt_version: string | null;
  score_claude: number | null;
  ratings_json: unknown;        // ratings_claude
  score_gpt: number | null;
  ratings_gpt: unknown;         // ratings_gpt
}

interface FitScoreRow {
  posting_id: number;
  title: string;
  employer: string;
  score: number;
  category: string;
  fit: string;
  red_flag: string;
  model: string;
  profile_label: string;
  prompt_version: string;
  created_at: string | Date;
}

interface PostingRow {
  id: number;
  source_key: string;
  source_job_id: string;
  title: string;
  employer: string;
  location: string;
  country: string | null;
  url: string;
  posted_at: string | Date | null;
  employer_industry: string | null;
  description_is_full: boolean | null;
  description_text: string | null;
  first_seen_at: string | Date | null;
}

interface CallLogRow {
  id: number;
  created_at: string | Date;
  purpose: string;
  provider: string;
  model_sent: string;
  model_returned: string | null;
  prompt_version: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: string | number | null;
  ok: boolean;
  error: string | null;
  run_id: number | null;
}

interface ExtractPromptVersionRow {
  input_basis: string;
  prompt_version: string;
}

interface RatePromptVersionRow {
  prompt_version: string;
}

// ── main export ───────────────────────────────────────────────────────────────

export async function buildWorkbook(
  db: DbLike,
  opts?: { basis?: InputBasis }
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.calcProperties.fullCalcOnLoad = true;

  // ── 1. Fetch all data ─────────────────────────────────────────────────────

  // Ratings query — two paths depending on whether a basis filter is requested
  let ratingsRows: RatingsRow[];
  if (opts?.basis != null) {
    const basis = opts.basis;
    ratingsRows = (await db.sql`
      SELECT
        ts.posting_id,
        ts.id AS task_set_id,
        p.title,
        p.employer,
        p.location,
        p.employer_industry,
        p.source_key,
        ts.input_basis,
        ts.model AS extract_model,
        ts.prompt_version AS extract_prompt_version,
        ts.created_at AS task_set_created_at,
        ts.tasks_json,
        COALESCE(er_a.prompt_version, er_b.prompt_version) AS rate_prompt_version,
        er_a.score AS score_claude,
        er_a.ratings_json AS ratings_json,
        er_b.score AS score_gpt,
        er_b.ratings_json AS ratings_gpt
      FROM task_sets ts
      JOIN postings p ON p.id = ts.posting_id
      LEFT JOIN LATERAL (
        SELECT prompt_version, score, ratings_json
        FROM exposure_ratings
        WHERE task_set_id = ts.id AND rater_model = 'claude-haiku-5-5' AND repeat_index = 1
        ORDER BY id DESC LIMIT 1
      ) er_a ON TRUE
      LEFT JOIN LATERAL (
        SELECT prompt_version, score, ratings_json
        FROM exposure_ratings
        WHERE task_set_id = ts.id AND rater_model = 'gpt-6-luna' AND repeat_index = 1
        ORDER BY id DESC LIMIT 1
      ) er_b ON TRUE
      WHERE ts.input_basis = ${basis}
      ORDER BY ts.id
    `) as RatingsRow[];
  } else {
    ratingsRows = (await db.sql`
      SELECT
        ts.posting_id,
        ts.id AS task_set_id,
        p.title,
        p.employer,
        p.location,
        p.employer_industry,
        p.source_key,
        ts.input_basis,
        ts.model AS extract_model,
        ts.prompt_version AS extract_prompt_version,
        ts.created_at AS task_set_created_at,
        ts.tasks_json,
        COALESCE(er_a.prompt_version, er_b.prompt_version) AS rate_prompt_version,
        er_a.score AS score_claude,
        er_a.ratings_json AS ratings_json,
        er_b.score AS score_gpt,
        er_b.ratings_json AS ratings_gpt
      FROM task_sets ts
      JOIN postings p ON p.id = ts.posting_id
      LEFT JOIN LATERAL (
        SELECT prompt_version, score, ratings_json
        FROM exposure_ratings
        WHERE task_set_id = ts.id AND rater_model = 'claude-haiku-5-5' AND repeat_index = 1
        ORDER BY id DESC LIMIT 1
      ) er_a ON TRUE
      LEFT JOIN LATERAL (
        SELECT prompt_version, score, ratings_json
        FROM exposure_ratings
        WHERE task_set_id = ts.id AND rater_model = 'gpt-6-luna' AND repeat_index = 1
        ORDER BY id DESC LIMIT 1
      ) er_b ON TRUE
      ORDER BY ts.id
    `) as RatingsRow[];
  }

  // Fit scores query
  const fitRows = (await db.sql`
    SELECT fs.posting_id, p.title, p.employer, fs.score, fs.category, fs.fit, fs.red_flag,
      fs.model, pr.label AS profile_label, fs.prompt_version, fs.created_at
    FROM fit_scores fs
    JOIN postings p ON p.id = fs.posting_id
    JOIN profiles pr ON pr.id = fs.profile_id
    ORDER BY fs.posting_id
  `) as FitScoreRow[];

  // Collect unique posting_ids
  const postingIdSet = new Set<number>();
  for (const r of ratingsRows) postingIdSet.add(r.posting_id);
  for (const r of fitRows) postingIdSet.add(r.posting_id);
  const ids = Array.from(postingIdSet).sort((a, b) => a - b);

  // Postings_Raw query
  let postingRows: PostingRow[] = [];
  if (ids.length > 0) {
    postingRows = (await db.sql`
      SELECT id, source_key, source_job_id, title, employer, location, country, url,
        posted_at, employer_industry, description_is_full,
        description_text, first_seen_at
      FROM postings
      WHERE id = ANY(
        SELECT value::bigint FROM jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS jsonb))
      )
      ORDER BY id
    `) as PostingRow[];
  }

  // Call_Log query
  const callLogRows = (await db.sql`
    SELECT id, created_at, purpose, provider, model_sent, model_returned, prompt_version,
      input_tokens, output_tokens, cost_usd, ok,
      LEFT(error, 200) AS error, run_id
    FROM llm_calls
    ORDER BY id
  `) as CallLogRow[];

  // Prompt version metadata
  const extractPromptVersions = (await db.sql`
    SELECT DISTINCT input_basis, prompt_version FROM task_sets ORDER BY input_basis, prompt_version
  `) as ExtractPromptVersionRow[];

  const ratePromptVersions = (await db.sql`
    SELECT DISTINCT prompt_version FROM exposure_ratings ORDER BY prompt_version
  `) as RatePromptVersionRow[];

  // ── 2. Pre-compute task labels (for Sheet 3 and Summary caching) ──────────

  interface TaskLabelRow {
    posting_id: number;
    task_set_id: number;
    input_basis: string;
    task_no: number;
    task_text: string;
    label_claude: string | null;
    label_gpt: string | null;
    labels_agree: boolean | null;
  }

  const taskLabelRows: TaskLabelRow[] = [];
  for (const r of ratingsRows) {
    const tasks = parseJsonArr(r.tasks_json);
    const labelsClaude = r.ratings_json != null ? parseJsonArr(r.ratings_json) : null;
    const labelsGpt = r.ratings_gpt != null ? parseJsonArr(r.ratings_gpt) : null;
    for (let t = 0; t < 6; t++) {
      const lc = labelsClaude ? (labelsClaude[t] ?? null) : null;
      const lg = labelsGpt ? (labelsGpt[t] ?? null) : null;
      taskLabelRows.push({
        posting_id: r.posting_id,
        task_set_id: r.task_set_id,
        input_basis: r.input_basis,
        task_no: t + 1,
        task_text: (tasks[t] ?? "").slice(0, 500),
        label_claude: lc,
        label_gpt: lg,
        labels_agree: lc != null && lg != null ? lc === lg : null,
      });
    }
  }

  // ── 3. Compute Summary rows ───────────────────────────────────────────────

  interface SummaryRow {
    input_basis: string;
    n_task_sets: number;
    mean_score_claude: number | "";
    mean_score_gpt: number | "";
    pct_exact_match: number | "";
    mean_abs_diff: number | "";
    pct_task_label_agree: number | "";
  }

  // Collect distinct bases
  const basesInData = Array.from(new Set(ratingsRows.map((r) => r.input_basis))).sort();

  const summaryRows: SummaryRow[] = basesInData.map((basis) => {
    const basisRatings = ratingsRows.filter((r) => r.input_basis === basis);
    const nTaskSets = basisRatings.length;

    const claudeScores = basisRatings
      .map((r) => r.score_claude)
      .filter((s): s is number => s != null);
    const gptScores = basisRatings
      .map((r) => r.score_gpt)
      .filter((s): s is number => s != null);

    const meanScoreClaude =
      claudeScores.length > 0
        ? claudeScores.reduce((a, b) => a + b, 0) / claudeScores.length
        : "";
    const meanScoreGpt =
      gptScores.length > 0
        ? gptScores.reduce((a, b) => a + b, 0) / gptScores.length
        : "";

    // pct_exact_match: fraction of task sets where score_claude === score_gpt (abs_diff = 0)
    const bothScored = basisRatings.filter(
      (r) => r.score_claude != null && r.score_gpt != null
    );
    const exactMatches = bothScored.filter(
      (r) => r.score_claude === r.score_gpt
    ).length;
    const pctExactMatch = bothScored.length > 0 ? exactMatches / bothScored.length : "";

    // mean abs diff
    const absDiffs = basisRatings
      .filter((r) => r.score_claude != null || r.score_gpt != null)
      .map((r) => Math.abs((r.score_claude ?? 0) - (r.score_gpt ?? 0)));
    const meanAbsDiff =
      absDiffs.length > 0 ? absDiffs.reduce((a, b) => a + b, 0) / absDiffs.length : "";

    // pct_task_label_agree
    const basisLabels = taskLabelRows.filter(
      (tl) => tl.input_basis === basis && tl.label_claude != null && tl.label_gpt != null
    );
    const agreeing = basisLabels.filter((tl) => tl.labels_agree === true).length;
    const pctTaskLabelAgree =
      basisLabels.length > 0 ? agreeing / basisLabels.length : "";

    return {
      input_basis: basis,
      n_task_sets: nTaskSets,
      mean_score_claude: meanScoreClaude,
      mean_score_gpt: meanScoreGpt,
      pct_exact_match: pctExactMatch,
      mean_abs_diff: meanAbsDiff,
      pct_task_label_agree: pctTaskLabelAgree,
    };
  });

  // ── 4. Sheet row counts (for README) ──────────────────────────────────────

  const nRatings = ratingsRows.length;
  const nTaskLabels = taskLabelRows.length;
  const nFitScores = fitRows.length;
  const nPostingsRaw = postingRows.length;
  const nSummary = summaryRows.length;
  const nCallLog = callLogRows.length;

  // ── 5. Build sheets ───────────────────────────────────────────────────────

  // Sheet 1 — README
  const wsReadme = wb.addWorksheet("README");
  wsReadme.getColumn(1).width = 40;
  wsReadme.getColumn(2).width = 50;

  const generatedAt =
    new Date().toLocaleString("en-CA", {
      timeZone: "America/Toronto",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).replace(",", "") + " ET";

  const thinkingStr =
    ANTHROPIC_THINKING.type === "disabled" ? "disabled" : ANTHROPIC_THINKING.type;
  const reasoningStr: string = OPENAI_REASONING_EFFORT;

  const readmeData: Array<[string, string] | []> = [
    ["Job Agent Pilot Export", ""],
    [],
    ["Generated at", generatedAt],
    [],
    ["Sheet row counts", ""],
    ["Sheet", "Rows (excl. header)"],
    ["README", "—"],
    ["Ratings", String(nRatings)],
    ["Task_Labels", String(nTaskLabels)],
    ["Fit_Scores", String(nFitScores)],
    ["Postings_Raw", String(nPostingsRaw)],
    ["Summary", String(nSummary)],
    ["Call_Log", String(nCallLog)],
    [],
    ["Models", ""],
    ["Extractor (extract)", "claude-haiku-5-5"],
    ["Rater A", "claude-haiku-5-5"],
    ["Rater B", "gpt-6-luna"],
    [],
    ["Extract prompt versions in data", ""],
    ...extractPromptVersions.map(
      (v): [string, string] => [`  ${v.input_basis}`, v.prompt_version]
    ),
    [],
    ["Rate prompt version(s) in data", ""],
    ...ratePromptVersions.map((v): [string, string] => [`  ${v.prompt_version}`, ""]),
    [],
    ["Reasoning settings", ""],
    ["Anthropic thinking", thinkingStr],
    ["OpenAI reasoning", reasoningStr],
    [],
    ["Score definition", ""],
    ["Labels per task", "DO / HELP / NONE"],
    ["Tasks per posting", "6"],
    ["Score formula", "2×DO + HELP"],
    ["Score range", "0 – 12"],
    [],
    [
      "PILOT DATA. Rubric and level cut-offs are NOT locked, so no exposure levels are shown.",
      "",
    ],
    ["Extractor and Rater A are the same model.", ""],
  ];

  for (const rowData of readmeData) {
    if (rowData.length === 0) {
      wsReadme.addRow([]);
    } else {
      wsReadme.addRow(rowData as [string, string]);
    }
  }

  // Sheet 2 — Ratings
  const wsRatings = wb.addWorksheet("Ratings");
  setHeaderRow(
    wsRatings,
    [
      "posting_id",
      "task_set_id",
      "title",
      "employer",
      "location",
      "employer_industry",
      "source_key",
      "input_basis",
      "extract_model",
      "extract_prompt_version",
      "task_set_created_at",
      "rate_prompt_version",
      "score_claude",
      "score_gpt",
      "abs_diff",
      "score_claude_recomputed",
      "score_gpt_recomputed",
      "scores_ok",
    ],
    [12, 12, 35, 28, 22, 20, 18, 12, 22, 22, 22, 18, 14, 12, 10, 22, 20, 10]
  );

  for (let i = 0; i < ratingsRows.length; i++) {
    const r = ratingsRows[i];
    const rowNum = i + 2;
    const row = wsRatings.getRow(rowNum);

    const labelsClaude = r.ratings_json != null ? parseJsonArr(r.ratings_json) : [];
    const labelsGpt = r.ratings_gpt != null ? parseJsonArr(r.ratings_gpt) : [];
    const scoreClaudeRecomputed = computeScore(labelsClaude);
    const scoreGptRecomputed = computeScore(labelsGpt);

    const absDiffCached =
      r.score_claude == null && r.score_gpt == null
        ? null
        : Math.abs((r.score_claude ?? 0) - (r.score_gpt ?? 0));

    const scoresOkCached =
      r.score_claude == null || r.score_gpt == null
        ? false
        : scoreClaudeRecomputed === r.score_claude &&
          scoreGptRecomputed === r.score_gpt;

    const createdAtDate =
      r.task_set_created_at instanceof Date
        ? r.task_set_created_at
        : new Date(r.task_set_created_at as string);

    row.getCell(1).value = r.posting_id;
    row.getCell(2).value = r.task_set_id;
    row.getCell(3).value = r.title;
    row.getCell(4).value = r.employer;
    row.getCell(5).value = r.location;
    row.getCell(6).value = r.employer_industry ?? null;
    row.getCell(7).value = r.source_key;
    row.getCell(8).value = r.input_basis;
    row.getCell(9).value = r.extract_model;
    row.getCell(10).value = r.extract_prompt_version;
    row.getCell(11).value = createdAtDate;
    row.getCell(11).numFmt = "yyyy-mm-dd hh:mm";
    row.getCell(12).value = r.rate_prompt_version ?? null;
    row.getCell(13).value = r.score_claude ?? null;
    row.getCell(14).value = r.score_gpt ?? null;
    row.getCell(15).value = {
      formula: `=ABS(M${rowNum}-N${rowNum})`,
      result: absDiffCached,
    } as ExcelJS.CellFormulaValue;
    row.getCell(16).value = {
      formula: `=2*COUNTIFS(Task_Labels!B:B,B${rowNum},Task_Labels!F:F,"DO")+COUNTIFS(Task_Labels!B:B,B${rowNum},Task_Labels!F:F,"HELP")`,
      result: scoreClaudeRecomputed,
    } as ExcelJS.CellFormulaValue;
    row.getCell(17).value = {
      formula: `=2*COUNTIFS(Task_Labels!B:B,B${rowNum},Task_Labels!G:G,"DO")+COUNTIFS(Task_Labels!B:B,B${rowNum},Task_Labels!G:G,"HELP")`,
      result: scoreGptRecomputed,
    } as ExcelJS.CellFormulaValue;
    row.getCell(18).value = {
      formula: `=AND(P${rowNum}=M${rowNum},Q${rowNum}=N${rowNum})`,
      result: scoresOkCached,
    } as ExcelJS.CellFormulaValue;

    row.commit();
  }

  // Sheet 3 — Task_Labels
  const wsTaskLabels = wb.addWorksheet("Task_Labels");
  setHeaderRow(
    wsTaskLabels,
    [
      "posting_id",
      "task_set_id",
      "input_basis",
      "task_no",
      "task_text",
      "label_claude",
      "label_gpt",
      "labels_agree",
    ],
    [12, 12, 12, 10, 60, 14, 12, 14]
  );

  for (let i = 0; i < taskLabelRows.length; i++) {
    const tl = taskLabelRows[i];
    const rowNum = i + 2;
    const row = wsTaskLabels.getRow(rowNum);

    row.getCell(1).value = tl.posting_id;
    row.getCell(2).value = tl.task_set_id;
    row.getCell(3).value = tl.input_basis;
    row.getCell(4).value = tl.task_no;
    row.getCell(5).value = tl.task_text;
    row.getCell(6).value = tl.label_claude ?? null;
    row.getCell(7).value = tl.label_gpt ?? null;
    // Plain boolean so COUNTIFS on this column is reliable (formula cached
    // results for FALSE are dropped by ExcelJS on write-back).
    row.getCell(8).value = tl.labels_agree ?? null;

    row.commit();
  }

  // Sheet 4 — Fit_Scores
  const wsFitScores = wb.addWorksheet("Fit_Scores");
  setHeaderRow(
    wsFitScores,
    [
      "posting_id",
      "title",
      "employer",
      "score",
      "category",
      "fit",
      "red_flag",
      "model",
      "profile_label",
      "prompt_version",
      "created_at",
    ],
    [12, 35, 28, 8, 20, 50, 40, 22, 20, 18, 22]
  );

  for (let i = 0; i < fitRows.length; i++) {
    const f = fitRows[i];
    const rowNum = i + 2;
    const row = wsFitScores.getRow(rowNum);
    const createdAt =
      f.created_at instanceof Date ? f.created_at : new Date(f.created_at as string);

    row.getCell(1).value = f.posting_id;
    row.getCell(2).value = f.title;
    row.getCell(3).value = f.employer;
    row.getCell(4).value = f.score;
    row.getCell(5).value = f.category;
    row.getCell(6).value = f.fit;
    row.getCell(7).value = f.red_flag;
    row.getCell(8).value = f.model;
    row.getCell(9).value = f.profile_label;
    row.getCell(10).value = f.prompt_version;
    row.getCell(11).value = createdAt;
    row.getCell(11).numFmt = "yyyy-mm-dd hh:mm";

    row.commit();
  }

  // Sheet 5 — Postings_Raw
  // Columns: A=id, B=source_key, C=source_job_id, D=title, E=employer, F=location,
  //          G=country, H=url, I=posted_at, J=employer_industry, K=description_is_full,
  //          L=description_text, M=description_truncated, N=original_length
  const wsPostings = wb.addWorksheet("Postings_Raw");
  setHeaderRow(
    wsPostings,
    [
      "id",
      "source_key",
      "source_job_id",
      "title",
      "employer",
      "location",
      "country",
      "url",
      "posted_at",
      "employer_industry",
      "description_is_full",
      "description_text",
      "description_truncated",
      "original_length",
    ],
    [10, 18, 40, 35, 28, 22, 10, 50, 12, 20, 18, 60, 20, 14]
  );

  for (let i = 0; i < postingRows.length; i++) {
    const p = postingRows[i];
    const rowNum = i + 2;
    const row = wsPostings.getRow(rowNum);

    const rawText = p.description_text ?? "";
    const rawLen = rawText.length;
    const truncatedText = rawText.slice(0, 32000);
    const isTruncated = rawLen > 32000;

    const postedAt =
      p.posted_at != null
        ? p.posted_at instanceof Date
          ? p.posted_at
          : new Date(p.posted_at as string)
        : null;

    row.getCell(1).value = p.id;
    row.getCell(2).value = p.source_key;
    row.getCell(3).value = p.source_job_id;
    row.getCell(4).value = p.title;
    row.getCell(5).value = p.employer;
    row.getCell(6).value = p.location;
    row.getCell(7).value = p.country ?? null;
    row.getCell(8).value = p.url;
    row.getCell(9).value = postedAt;
    if (postedAt != null) row.getCell(9).numFmt = "yyyy-mm-dd";
    row.getCell(10).value = p.employer_industry ?? null;
    row.getCell(11).value = p.description_is_full ?? null;
    row.getCell(12).value = truncatedText;
    // Plain boolean — formula would be unreliable because Excel's LEN counts
    // code units differently from JS's String.length (e.g. CRLF, surrogates).
    row.getCell(13).value = isTruncated;
    row.getCell(14).value = rawLen;

    row.commit();
  }

  // Sheet 6 — Summary
  const wsSummary = wb.addWorksheet("Summary");
  setHeaderRow(
    wsSummary,
    [
      "input_basis",
      "n_task_sets",
      "mean_score_claude",
      "mean_score_gpt",
      "pct_exact_match",
      "mean_abs_diff",
      "pct_task_label_agree",
    ],
    [14, 12, 18, 14, 16, 14, 22]
  );

  for (let i = 0; i < summaryRows.length; i++) {
    const s = summaryRows[i];
    const rowNum = i + 2;
    const row = wsSummary.getRow(rowNum);

    row.getCell(1).value = s.input_basis;
    row.getCell(2).value = {
      formula: `=COUNTIFS(Ratings!H:H,A${rowNum})`,
      result: s.n_task_sets,
    } as ExcelJS.CellFormulaValue;
    row.getCell(3).value = {
      formula: `=IFERROR(AVERAGEIFS(Ratings!M:M,Ratings!H:H,A${rowNum}),"")`,
      result: s.mean_score_claude === "" ? "" : s.mean_score_claude,
    } as ExcelJS.CellFormulaValue;
    row.getCell(4).value = {
      formula: `=IFERROR(AVERAGEIFS(Ratings!N:N,Ratings!H:H,A${rowNum}),"")`,
      result: s.mean_score_gpt === "" ? "" : s.mean_score_gpt,
    } as ExcelJS.CellFormulaValue;
    row.getCell(5).value = {
      formula: `=IFERROR(COUNTIFS(Ratings!H:H,A${rowNum},Ratings!O:O,0)/COUNTIFS(Ratings!H:H,A${rowNum}),"")`,
      result: s.pct_exact_match === "" ? "" : s.pct_exact_match,
    } as ExcelJS.CellFormulaValue;
    row.getCell(6).value = {
      formula: `=IFERROR(AVERAGEIFS(Ratings!O:O,Ratings!H:H,A${rowNum}),"")`,
      result: s.mean_abs_diff === "" ? "" : s.mean_abs_diff,
    } as ExcelJS.CellFormulaValue;
    row.getCell(7).value = {
      formula: `=IFERROR(COUNTIFS(Task_Labels!C:C,A${rowNum},Task_Labels!H:H,TRUE)/COUNTIFS(Task_Labels!C:C,A${rowNum}),"")`,
      result: s.pct_task_label_agree === "" ? "" : s.pct_task_label_agree,
    } as ExcelJS.CellFormulaValue;

    row.commit();
  }

  // Blank row + note
  const noteRowNum = summaryRows.length + 3;
  wsSummary.getRow(noteRowNum).getCell(1).value =
    "Note: Kappa and Pearson are computed in Python for the report, not here.";
  wsSummary.getRow(noteRowNum).commit();

  // Sheet 7 — Call_Log
  const wsCallLog = wb.addWorksheet("Call_Log");
  setHeaderRow(
    wsCallLog,
    [
      "id",
      "created_at",
      "purpose",
      "provider",
      "model_sent",
      "model_returned",
      "prompt_version",
      "input_tokens",
      "output_tokens",
      "cost_usd",
      "ok",
      "error",
      "run_id",
    ],
    [10, 22, 10, 12, 22, 22, 18, 12, 14, 12, 8, 50, 10]
  );

  for (let i = 0; i < callLogRows.length; i++) {
    const c = callLogRows[i];
    const rowNum = i + 2;
    const row = wsCallLog.getRow(rowNum);

    const createdAt =
      c.created_at instanceof Date
        ? c.created_at
        : new Date(c.created_at as string);

    const costUsd =
      c.cost_usd != null ? Number(c.cost_usd) : null;

    const truncError =
      c.error != null ? c.error.slice(0, 200) : null;

    row.getCell(1).value = c.id;
    row.getCell(2).value = createdAt;
    row.getCell(2).numFmt = "yyyy-mm-dd hh:mm";
    row.getCell(3).value = c.purpose;
    row.getCell(4).value = c.provider;
    row.getCell(5).value = c.model_sent;
    row.getCell(6).value = c.model_returned ?? null;
    row.getCell(7).value = c.prompt_version;
    row.getCell(8).value = c.input_tokens ?? null;
    row.getCell(9).value = c.output_tokens ?? null;
    row.getCell(10).value = costUsd;
    row.getCell(11).value = c.ok;
    row.getCell(12).value = truncError;
    row.getCell(13).value = c.run_id ?? null;

    row.commit();
  }

  // ── 6. Serialise ──────────────────────────────────────────────────────────

  return Buffer.from(await wb.xlsx.writeBuffer());
}
