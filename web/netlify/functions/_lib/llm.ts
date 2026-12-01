import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { getDb } from "./db.js";
import { priceFor, estimateCostUsd, ANTHROPIC_THINKING, OPENAI_REASONING_EFFORT } from "./models.js";

export type Purpose = "fit" | "extract" | "rate";
export type Provider = "anthropic" | "openai";

export interface CallParams {
  purpose: Purpose;
  provider: Provider;
  model: string;
  promptVersion: string;
  systemPrompt: string;
  userMessage: string;
  maxOutputTokens?: number;
  runId?: number | null;
}

type SqlFn = (strings: TemplateStringsArray, ...params: unknown[]) => Promise<unknown[]>;
export interface DbLike { sql: SqlFn }

export interface LlmDeps {
  db?: DbLike;
  anthropic?: Anthropic;
  openai?: OpenAI;
  now?: () => Date;
}

export type CallResult =
  | {
      kind: "ok";
      json: unknown;
      modelReturned: string;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      llmCallId: number;
    }
  | { kind: "stopped_cap"; todayCostUsd: number; dailyCapUsd: number }
  | { kind: "error"; error: string; llmCallId?: number };

interface Attempt {
  rawText: string;
  modelReturned: string;
  inputTokens: number;
  outputTokens: number;
  stopReason: string | null;
  rawResponse: unknown;
}

const JSON_RETRY_NUDGE =
  "Your previous reply was not valid JSON. Return ONLY one raw JSON object, no markdown, no code fences, no prose.";

// ── public API ───────────────────────────────────────────────────────────────

export async function call(params: CallParams, deps: LlmDeps = {}): Promise<CallResult> {
  const db = deps.db ?? (getDb() as unknown as DbLike);

  // 1. Price check: refuse any paid call for a model whose price is null / unknown.
  const price = priceFor(params.model);
  if (!price || price.inputPerMTok == null || price.outputPerMTok == null) {
    const row = await writeLlmCall(db, {
      runId: params.runId ?? null,
      purpose: params.purpose,
      provider: params.provider,
      modelSent: params.model,
      modelReturned: null,
      promptVersion: params.promptVersion,
      inputTokens: null,
      outputTokens: null,
      costUsd: 0,
      ok: false,
      error: `no price registered for model ${params.model}`,
      rawResponse: null,
    });
    return {
      kind: "error",
      error: `refused: no price registered for model ${params.model}`,
      llmCallId: row.id,
    };
  }

  // 2. Cost guard: sum today's llm_calls.cost_usd and compare to the cap.
  const [{ cap, today }] = await readCapAndToday(db);
  if (today >= cap) {
    return { kind: "stopped_cap", todayCostUsd: today, dailyCapUsd: cap };
  }

  // 3. First attempt.
  const attempt1 = await invoke(params, deps, []);
  if (!attempt1.ok) {
    const row = await writeLlmCall(db, {
      runId: params.runId ?? null,
      purpose: params.purpose,
      provider: params.provider,
      modelSent: params.model,
      modelReturned: null,
      promptVersion: params.promptVersion,
      inputTokens: null,
      outputTokens: null,
      costUsd: 0,
      ok: false,
      error: attempt1.error.slice(0, 300),
      rawResponse: null,
    });
    return { kind: "error", error: attempt1.error.slice(0, 300), llmCallId: row.id };
  }

  // Truncation check: fail immediately (no retry) if the model ran out of tokens.
  // A retry would truncate again, wasting money.
  const stopReason1 = attempt1.value.stopReason;
  if (stopReason1 === "max_tokens" || stopReason1 === "length") {
    const errMsg = `truncated: stop_reason=${stopReason1}`;
    const truncCost1 = estimateCostUsd(params.model, attempt1.value.inputTokens, attempt1.value.outputTokens) ?? 0;
    const row = await writeLlmCall(db, {
      runId: params.runId ?? null,
      purpose: params.purpose,
      provider: params.provider,
      modelSent: params.model,
      modelReturned: attempt1.value.modelReturned,
      promptVersion: params.promptVersion,
      inputTokens: attempt1.value.inputTokens,
      outputTokens: attempt1.value.outputTokens,
      costUsd: truncCost1,
      ok: false,
      error: errMsg,
      rawResponse: attempt1.value.rawResponse,
    });
    return { kind: "error", error: errMsg, llmCallId: row.id };
  }

  const parsed1 = tryParseJson(attempt1.value.rawText);
  const cost1 = estimateCostUsd(params.model, attempt1.value.inputTokens, attempt1.value.outputTokens) ?? 0;

  if (parsed1.ok) {
    const row = await writeLlmCall(db, {
      runId: params.runId ?? null,
      purpose: params.purpose,
      provider: params.provider,
      modelSent: params.model,
      modelReturned: attempt1.value.modelReturned,
      promptVersion: params.promptVersion,
      inputTokens: attempt1.value.inputTokens,
      outputTokens: attempt1.value.outputTokens,
      costUsd: cost1,
      ok: true,
      error: null,
      rawResponse: attempt1.value.rawResponse,
    });
    return {
      kind: "ok",
      json: parsed1.value,
      modelReturned: attempt1.value.modelReturned,
      inputTokens: attempt1.value.inputTokens,
      outputTokens: attempt1.value.outputTokens,
      costUsd: cost1,
      llmCallId: row.id,
    };
  }

  // 4. Record the bad-JSON attempt, then retry once.
  await writeLlmCall(db, {
    runId: params.runId ?? null,
    purpose: params.purpose,
    provider: params.provider,
    modelSent: params.model,
    modelReturned: attempt1.value.modelReturned,
    promptVersion: params.promptVersion,
    inputTokens: attempt1.value.inputTokens,
    outputTokens: attempt1.value.outputTokens,
    costUsd: cost1,
    ok: false,
    error: `invalid_json: ${parsed1.error.slice(0, 200)}`,
    rawResponse: attempt1.value.rawResponse,
  });

  // Re-check the cost guard before paying for the retry.
  const [{ cap: cap2, today: today2 }] = await readCapAndToday(db);
  if (today2 >= cap2) {
    return { kind: "stopped_cap", todayCostUsd: today2, dailyCapUsd: cap2 };
  }

  const attempt2 = await invoke(params, deps, [
    { role: "assistant", content: attempt1.value.rawText },
    { role: "user", content: JSON_RETRY_NUDGE },
  ]);
  if (!attempt2.ok) {
    const row = await writeLlmCall(db, {
      runId: params.runId ?? null,
      purpose: params.purpose,
      provider: params.provider,
      modelSent: params.model,
      modelReturned: null,
      promptVersion: params.promptVersion,
      inputTokens: null,
      outputTokens: null,
      costUsd: 0,
      ok: false,
      error: attempt2.error.slice(0, 300),
      rawResponse: null,
    });
    return { kind: "error", error: attempt2.error.slice(0, 300), llmCallId: row.id };
  }

  const stopReason2 = attempt2.value.stopReason;
  if (stopReason2 === "max_tokens" || stopReason2 === "length") {
    const errMsg = `truncated: stop_reason=${stopReason2}`;
    const truncCost2 = estimateCostUsd(params.model, attempt2.value.inputTokens, attempt2.value.outputTokens) ?? 0;
    const row = await writeLlmCall(db, {
      runId: params.runId ?? null,
      purpose: params.purpose,
      provider: params.provider,
      modelSent: params.model,
      modelReturned: attempt2.value.modelReturned,
      promptVersion: params.promptVersion,
      inputTokens: attempt2.value.inputTokens,
      outputTokens: attempt2.value.outputTokens,
      costUsd: truncCost2,
      ok: false,
      error: errMsg,
      rawResponse: attempt2.value.rawResponse,
    });
    return { kind: "error", error: errMsg, llmCallId: row.id };
  }

  const parsed2 = tryParseJson(attempt2.value.rawText);
  const cost2 = estimateCostUsd(params.model, attempt2.value.inputTokens, attempt2.value.outputTokens) ?? 0;

  if (parsed2.ok) {
    const row = await writeLlmCall(db, {
      runId: params.runId ?? null,
      purpose: params.purpose,
      provider: params.provider,
      modelSent: params.model,
      modelReturned: attempt2.value.modelReturned,
      promptVersion: params.promptVersion,
      inputTokens: attempt2.value.inputTokens,
      outputTokens: attempt2.value.outputTokens,
      costUsd: cost2,
      ok: true,
      error: null,
      rawResponse: attempt2.value.rawResponse,
    });
    return {
      kind: "ok",
      json: parsed2.value,
      modelReturned: attempt2.value.modelReturned,
      inputTokens: attempt2.value.inputTokens,
      outputTokens: attempt2.value.outputTokens,
      costUsd: cost2,
      llmCallId: row.id,
    };
  }

  // Second attempt also failed to parse. Record and give up.
  const row = await writeLlmCall(db, {
    runId: params.runId ?? null,
    purpose: params.purpose,
    provider: params.provider,
    modelSent: params.model,
    modelReturned: attempt2.value.modelReturned,
    promptVersion: params.promptVersion,
    inputTokens: attempt2.value.inputTokens,
    outputTokens: attempt2.value.outputTokens,
    costUsd: cost2,
    ok: false,
    error: `invalid_json_after_retry: ${parsed2.error.slice(0, 200)}`,
    rawResponse: attempt2.value.rawResponse,
  });
  return { kind: "error", error: "invalid JSON after one retry", llmCallId: row.id };
}

// ── run-level guard ──────────────────────────────────────────────────────────

export function enforceMaxPostingsPerRun(
  settings: Record<string, string>,
  requested: number
): number {
  const raw = settings["max_postings_per_run"];
  const cap = raw ? Number.parseInt(raw, 10) : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(cap) || cap <= 0) return requested;
  return Math.min(requested, cap);
}

// ── providers ────────────────────────────────────────────────────────────────

type ExtraMsg = { role: "assistant" | "user"; content: string };
type AttemptResult = { ok: true; value: Attempt } | { ok: false; error: string };

async function invoke(
  params: CallParams,
  deps: LlmDeps,
  extraMessages: ExtraMsg[]
): Promise<AttemptResult> {
  try {
    if (params.provider === "anthropic") {
      return { ok: true, value: await callAnthropic(params, deps, extraMessages) };
    }
    return { ok: true, value: await callOpenAI(params, deps, extraMessages) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }
}

async function callAnthropic(
  params: CallParams,
  deps: LlmDeps,
  extraMessages: ExtraMsg[]
): Promise<Attempt> {
  const client =
    deps.anthropic ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY ?? "" });

  const messages = [
    { role: "user" as const, content: params.userMessage },
    ...extraMessages,
  ];

  // NOTE: temperature / top_p / top_k are intentionally omitted (Rule 3).
  // thinking: ANTHROPIC_THINKING prevents adaptive thinking from consuming the
  // entire token budget before producing answer text (stop_reason="max_tokens").
  const response = await client.messages.create({
    model: params.model,
    max_tokens: params.maxOutputTokens ?? 1024,
    system: params.systemPrompt,
    messages,
    thinking: ANTHROPIC_THINKING,
  });

  const rawText = response.content
    .filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
    .map((b) => b.text)
    .join("");

  return {
    rawText,
    modelReturned: response.model,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    stopReason: response.stop_reason ?? null,
    rawResponse: response,
  };
}

async function callOpenAI(
  params: CallParams,
  deps: LlmDeps,
  extraMessages: ExtraMsg[]
): Promise<Attempt> {
  const client = deps.openai ?? new OpenAI({ apiKey: process.env.OPENAI_API_KEY ?? "" });

  const messages = [
    { role: "system" as const, content: params.systemPrompt },
    { role: "user" as const, content: params.userMessage },
    ...extraMessages,
  ];

  // NOTE: temperature / top_p / top_k are intentionally omitted (Rule 3,
  // applied to both providers for consistency).
  // reasoning_effort: "none" disables reasoning to prevent token budget exhaustion.
  const response = await client.chat.completions.create({
    model: params.model,
    messages,
    max_completion_tokens: params.maxOutputTokens ?? 1024,
    reasoning_effort: OPENAI_REASONING_EFFORT,
  });

  const rawText = response.choices[0]?.message?.content ?? "";

  return {
    rawText,
    modelReturned: response.model,
    inputTokens: response.usage?.prompt_tokens ?? 0,
    outputTokens: response.usage?.completion_tokens ?? 0,
    stopReason: response.choices[0]?.finish_reason ?? null,
    rawResponse: response,
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function readCapAndToday(db: DbLike): Promise<[{ cap: number; today: number }]> {
  const rows = (await db.sql`
    SELECT
      (SELECT value FROM settings WHERE key = 'daily_cost_cap_usd')              AS cap,
      (SELECT COALESCE(SUM(cost_usd), 0)
         FROM llm_calls
        WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'America/Toronto')
                              AT TIME ZONE 'America/Toronto'))                   AS today
  `) as Array<{ cap: string | null; today: string | number | null }>;
  const r = rows[0] ?? { cap: null, today: 0 };
  const cap = r.cap == null ? Number.POSITIVE_INFINITY : Number.parseFloat(String(r.cap));
  const today = r.today == null ? 0 : Number.parseFloat(String(r.today));
  return [{ cap, today }];
}

interface LlmCallWrite {
  runId: number | null;
  purpose: Purpose;
  provider: Provider;
  modelSent: string;
  modelReturned: string | null;
  promptVersion: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  ok: boolean;
  error: string | null;
  rawResponse: unknown;
}

async function writeLlmCall(db: DbLike, w: LlmCallWrite): Promise<{ id: number }> {
  const rows = (await db.sql`
    INSERT INTO llm_calls (
      run_id, purpose, provider, model_sent, model_returned, prompt_version,
      input_tokens, output_tokens, cost_usd, ok, error, raw_response
    ) VALUES (
      ${w.runId}, ${w.purpose}, ${w.provider}, ${w.modelSent}, ${w.modelReturned}, ${w.promptVersion},
      ${w.inputTokens}, ${w.outputTokens}, ${w.costUsd}, ${w.ok}, ${w.error},
      CAST(${w.rawResponse == null ? null : JSON.stringify(w.rawResponse)} AS jsonb)
    )
    RETURNING id
  `) as Array<{ id: number }>;
  return rows[0];
}

// Exported for smoke-test endpoints (smoke-db.ts). Safe to call from any
// passcode-protected handler. Not called by the UI or by run-background.
export { readCapAndToday, writeLlmCall };

