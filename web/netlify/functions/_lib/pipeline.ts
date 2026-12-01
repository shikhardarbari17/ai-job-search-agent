import { call, type DbLike, type LlmDeps } from "./llm.js";
import { MODELS } from "./models.js";
import { loadPrompt, fillTemplate } from "./prompts.js";

// ── types ────────────────────────────────────────────────────────────────────

export type InputBasis = "title" | "title_500" | "full";

export interface PipelinePosting {
  id: number;
  title: string;
  employer: string;
  location: string;
  description_text: string;
}

export type ExtractResult =
  | { kind: "ok"; taskSetId: number; tasks: string[]; fromCache: boolean }
  | { kind: "stopped_cap"; todayCostUsd: number; dailyCapUsd: number }
  | { kind: "error"; error: string };

export interface RatingEntry {
  raterModel: string;
  ratingsJson: string[];
  score: number;
  ratingId: number;
  fromCache: boolean;
}

export type RateResult =
  | { kind: "ok"; ratings: RatingEntry[] }
  | { kind: "stopped_cap"; todayCostUsd: number; dailyCapUsd: number }
  | { kind: "error"; error: string };

export interface IncompleteExposurePosting {
  posting: PipelinePosting;
  taskSetId: number;
  missingRaters: string[];
}

export interface ExposureWorkPlan {
  incomplete: IncompleteExposurePosting[];
  untouched: PipelinePosting[];
  totalInDb: number;
}

export type FitResult =
  | {
      kind: "ok";
      fitScoreId: number;
      score: number;
      category: string;
      fit: string;
      redFlag: string;
      fromCache: boolean;
    }
  | { kind: "stopped_cap"; todayCostUsd: number; dailyCapUsd: number }
  | { kind: "error"; error: string };

// ── HTML cleaning ─────────────────────────────────────────────────────────────
//
// Applied defensively at pipeline time so the LLM never sees raw HTML tags
// or entities regardless of which import path stored the description.
// description_text may contain HTML when description_html was not fully
// stripped at import time (e.g. ca_postings_v2 descriptions).

const HTML_ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  ndash: "–", mdash: "—", lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"',
  middot: "·", bull: "•", hellip: "…", copy: "©", reg: "®", trade: "™",
  ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "",
};

export function cleanDesc(raw: string): string {
  return raw
    // Remove HTML comments first so their content can't confuse the tag pass.
    .replace(/<!--[\s\S]*?-->/g, " ")
    // Remove tags that start with a letter or / (closing) only.
    // This preserves literal "< N" or "> M" in plain text that is NOT an HTML tag.
    .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
    .replace(/&([a-zA-Z]+);/g, (_, name: string) => HTML_ENTITIES[name.toLowerCase()] ?? " ")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ── internal helpers ──────────────────────────────────────────────────────────

const PROMPT_FOR_BASIS: Record<InputBasis, string> = {
  title:     "extract_title.txt",
  title_500: "extract_title500.txt",
  full:      "extract_full.txt",
};

function extractUserMsg(posting: PipelinePosting, basis: InputBasis): string {
  if (basis === "title") return `Title: ${posting.title}`;
  const clean = cleanDesc(posting.description_text);
  // title_500: 500 chars of CLEANED text, not of raw HTML
  const desc = basis === "title_500" ? clean.slice(0, 500) : clean;
  return `Title: ${posting.title}\nDescription: ${desc}`;
}

function tasksFromJsonb(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : JSON.parse(String(raw));
  return (arr as unknown[]).map(String);
}

function ratingsFromJsonb(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : JSON.parse(String(raw));
  return (arr as unknown[]).map(String);
}

function computeExposureScore(ratings: string[]): number {
  return ratings.reduce((sum, r) => sum + (r === "DO" ? 2 : r === "HELP" ? 1 : 0), 0);
}

// ── extractTasks ──────────────────────────────────────────────────────────────

export async function extractTasks(
  db: DbLike,
  posting: PipelinePosting,
  basis: InputBasis,
  deps: LlmDeps = {}
): Promise<ExtractResult> {
  const prompt = loadPrompt(PROMPT_FOR_BASIS[basis]);

  const cached = (await db.sql`
    SELECT id, tasks_json FROM task_sets
    WHERE posting_id    = ${posting.id}
      AND input_basis   = ${basis}
      AND prompt_version = ${prompt.version}
    LIMIT 1
  `) as Array<{ id: number; tasks_json: unknown }>;

  if (cached.length > 0) {
    return {
      kind: "ok",
      taskSetId: cached[0].id,
      tasks: tasksFromJsonb(cached[0].tasks_json),
      fromCache: true,
    };
  }

  const result = await call(
    {
      purpose: "extract",
      provider: "anthropic",
      model: MODELS.fit,
      promptVersion: prompt.version,
      systemPrompt: prompt.text,
      userMessage: extractUserMsg(posting, basis),
      maxOutputTokens: 512,
    },
    { ...deps, db }
  );

  if (result.kind !== "ok") return result;

  const parsed = result.json as { tasks?: unknown[] };
  if (!Array.isArray(parsed?.tasks) || parsed.tasks.length !== 6) {
    return { kind: "error", error: "LLM did not return a tasks array of length 6" };
  }
  const tasks = parsed.tasks.map(String);

  const inserted = (await db.sql`
    INSERT INTO task_sets (posting_id, input_basis, model, prompt_version, tasks_json, llm_call_id)
    VALUES (
      ${posting.id}, ${basis}, ${MODELS.fit}, ${prompt.version},
      CAST(${JSON.stringify(tasks)} AS jsonb),
      ${result.llmCallId}
    )
    RETURNING id
  `) as Array<{ id: number }>;

  return { kind: "ok", taskSetId: inserted[0].id, tasks, fromCache: false };
}

// ── rateTasks ─────────────────────────────────────────────────────────────────

export async function rateTasks(
  db: DbLike,
  taskSetId: number,
  deps: LlmDeps = {}
): Promise<RateResult> {
  const rows = (await db.sql`
    SELECT tasks_json FROM task_sets WHERE id = ${taskSetId}
  `) as Array<{ tasks_json: unknown }>;

  if (rows.length === 0) {
    return { kind: "error", error: `task_set id=${taskSetId} not found` };
  }

  const tasks = tasksFromJsonb(rows[0].tasks_json);
  const ratePrompt = loadPrompt("rate.txt");
  const userMsg = tasks.map((t, i) => `${i + 1}. ${t}`).join("\n");

  const raters = [
    { model: MODELS.raterA, provider: "anthropic" as const },
    { model: MODELS.raterB, provider: "openai" as const },
  ];

  const ratings: RatingEntry[] = [];

  for (const rater of raters) {
    const cached = (await db.sql`
      SELECT id, ratings_json, score FROM exposure_ratings
      WHERE task_set_id  = ${taskSetId}
        AND rater_model  = ${rater.model}
        AND prompt_version = ${ratePrompt.version}
        AND repeat_index = 1
      LIMIT 1
    `) as Array<{ id: number; ratings_json: unknown; score: number }>;

    if (cached.length > 0) {
      const row = cached[0];
      ratings.push({
        raterModel: rater.model,
        ratingsJson: ratingsFromJsonb(row.ratings_json),
        score: row.score,
        ratingId: row.id,
        fromCache: true,
      });
      continue;
    }

    const result = await call(
      {
        purpose: "rate",
        provider: rater.provider,
        model: rater.model,
        promptVersion: ratePrompt.version,
        systemPrompt: ratePrompt.text,
        userMessage: userMsg,
        maxOutputTokens: 256,
      },
      { ...deps, db }
    );

    if (result.kind !== "ok") return result;

    const parsed = result.json as { ratings?: unknown[] };
    if (!Array.isArray(parsed?.ratings) || parsed.ratings.length !== 6) {
      return { kind: "error", error: `rater ${rater.model} did not return ratings array of length 6` };
    }
    const ratingsJson = parsed.ratings.map(String);
    const score = computeExposureScore(ratingsJson);

    const inserted = (await db.sql`
      INSERT INTO exposure_ratings
        (task_set_id, rater_model, prompt_version, repeat_index, ratings_json, score, llm_call_id)
      VALUES (
        ${taskSetId}, ${rater.model}, ${ratePrompt.version}, 1,
        CAST(${JSON.stringify(ratingsJson)} AS jsonb),
        ${score}, ${result.llmCallId}
      )
      RETURNING id
    `) as Array<{ id: number }>;

    ratings.push({
      raterModel: rater.model,
      ratingsJson,
      score,
      ratingId: inserted[0].id,
      fromCache: false,
    });
  }

  return { kind: "ok", ratings };
}

// ── scoreFit ──────────────────────────────────────────────────────────────────

export async function scoreFit(
  db: DbLike,
  posting: PipelinePosting,
  profileId: number,
  profileText: string,
  deps: LlmDeps = {}
): Promise<FitResult> {
  const fitPrompt = loadPrompt("fit.txt");
  const model = MODELS.fit;

  const cached = (await db.sql`
    SELECT id, score, category, fit, red_flag FROM fit_scores
    WHERE posting_id   = ${posting.id}
      AND profile_id   = ${profileId}
      AND model        = ${model}
      AND prompt_version = ${fitPrompt.version}
    LIMIT 1
  `) as Array<{ id: number; score: number; category: string; fit: string; red_flag: string }>;

  if (cached.length > 0) {
    const row = cached[0];
    return {
      kind: "ok",
      fitScoreId: row.id,
      score: row.score,
      category: row.category,
      fit: row.fit,
      redFlag: row.red_flag,
      fromCache: true,
    };
  }

  const filledSystem = fillTemplate(fitPrompt.text, { profile: profileText });
  const userMsg = [
    `Title: ${posting.title}`,
    `Company: ${posting.employer}`,
    `Location: ${posting.location}`,
    `Description: ${cleanDesc(posting.description_text)}`,
  ].join("\n");

  const result = await call(
    {
      purpose: "fit",
      provider: "anthropic",
      model,
      promptVersion: fitPrompt.version,
      systemPrompt: filledSystem,
      userMessage: userMsg,
      maxOutputTokens: 256,
    },
    { ...deps, db }
  );

  if (result.kind !== "ok") return result;

  const parsed = result.json as { score?: unknown; category?: unknown; fit?: unknown; red_flag?: unknown };
  const score = Number(parsed.score);
  if (!Number.isInteger(score) || score < 1 || score > 10) {
    return { kind: "error", error: `invalid score from LLM: ${JSON.stringify(parsed.score)}` };
  }
  const category = String(parsed.category ?? "");
  const fit = String(parsed.fit ?? "");
  const redFlag = String(parsed.red_flag ?? "");

  const inserted = (await db.sql`
    INSERT INTO fit_scores
      (posting_id, profile_id, model, prompt_version, score, category, fit, red_flag, llm_call_id)
    VALUES (
      ${posting.id}, ${profileId}, ${model}, ${fitPrompt.version},
      ${score}, ${category}, ${fit}, ${redFlag},
      ${result.llmCallId}
    )
    RETURNING id
  `) as Array<{ id: number }>;

  return {
    kind: "ok",
    fitScoreId: inserted[0].id,
    score,
    category,
    fit,
    redFlag,
    fromCache: false,
  };
}

// ── planExposureRun ───────────────────────────────────────────────────────────
//
// Returns the work needed for one exposure run, with incomplete postings
// (task_set exists, missing at least one rater) listed before untouched ones
// (no task_set yet).  Callers should process incomplete first to avoid
// re-extraction cost.  Complete postings (both raters present) are excluded.

export async function planExposureRun(
  db: DbLike,
  basis: InputBasis,
  extractPromptVersion: string,
  ratePromptVersion: string,
  limit: number
): Promise<ExposureWorkPlan> {
  const raterA = MODELS.raterA;
  const raterB = MODELS.raterB;

  const total = (await db.sql`
    SELECT COUNT(*)::int AS n FROM postings
  `) as Array<{ n: number }>;

  // Postings whose task_set is missing at least one rater rating.
  const incompleteRows = (await db.sql`
    SELECT
      p.id, p.title, p.employer, p.location, p.description_text,
      ts.id AS task_set_id,
      EXISTS (
        SELECT 1 FROM exposure_ratings er
        WHERE er.task_set_id = ts.id
          AND er.rater_model  = ${raterA}
          AND er.prompt_version = ${ratePromptVersion}
          AND er.repeat_index = 1
      ) AS has_rater_a,
      EXISTS (
        SELECT 1 FROM exposure_ratings er
        WHERE er.task_set_id = ts.id
          AND er.rater_model  = ${raterB}
          AND er.prompt_version = ${ratePromptVersion}
          AND er.repeat_index = 1
      ) AS has_rater_b
    FROM postings p
    JOIN task_sets ts
      ON  ts.posting_id    = p.id
      AND ts.input_basis   = ${basis}
      AND ts.prompt_version = ${extractPromptVersion}
    WHERE NOT (
      EXISTS (
        SELECT 1 FROM exposure_ratings er
        WHERE er.task_set_id = ts.id
          AND er.rater_model  = ${raterA}
          AND er.prompt_version = ${ratePromptVersion}
          AND er.repeat_index = 1
      )
      AND EXISTS (
        SELECT 1 FROM exposure_ratings er
        WHERE er.task_set_id = ts.id
          AND er.rater_model  = ${raterB}
          AND er.prompt_version = ${ratePromptVersion}
          AND er.repeat_index = 1
      )
    )
    ORDER BY p.id
    LIMIT ${limit}
  `) as Array<{
    id: number; title: string; employer: string; location: string;
    description_text: string; task_set_id: number;
    has_rater_a: boolean; has_rater_b: boolean;
  }>;

  const incomplete: IncompleteExposurePosting[] = incompleteRows.map(r => {
    const missing: string[] = [];
    if (!r.has_rater_a) missing.push(raterA);
    if (!r.has_rater_b) missing.push(raterB);
    return {
      posting: { id: r.id, title: r.title, employer: r.employer, location: r.location, description_text: r.description_text },
      taskSetId: r.task_set_id,
      missingRaters: missing,
    };
  });

  // Remaining slots filled with postings that have no task_set at all.
  const untouchedLimit = Math.max(0, limit - incomplete.length);
  const untouched = untouchedLimit === 0 ? [] : (await db.sql`
    SELECT p.id, p.title, p.employer, p.location, p.description_text
    FROM postings p
    WHERE NOT EXISTS (
      SELECT 1 FROM task_sets ts
      WHERE ts.posting_id    = p.id
        AND ts.input_basis   = ${basis}
        AND ts.prompt_version = ${extractPromptVersion}
    )
    ORDER BY p.id
    LIMIT ${untouchedLimit}
  `) as PipelinePosting[];

  return { incomplete, untouched, totalInDb: total[0]?.n ?? 0 };
}
