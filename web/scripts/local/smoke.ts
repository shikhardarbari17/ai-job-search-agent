// TEMPORARY local smoke runner. Remove before the final demo (ticket 10).
//
// Usage (from web/):
//   npm run local-smoke                           # Step A only
//   npm run local-smoke -- --live anthropic       # + one real Anthropic call
//   npm run local-smoke -- --live openai          # + one real OpenAI call
//
// The npm script wraps:
//   node --experimental-strip-types --no-warnings \
//        --loader ./tests/_loader.mjs scripts/local/smoke.ts [args]
//
// Env vars:
//   LOCAL_DATABASE_URL — Postgres URL (schema already migrated with
//                        web/netlify/database/migrations/0001_init.sql)
//   ANTHROPIC_API_KEY  — only if --live anthropic
//   OPENAI_API_KEY     — only if --live openai
//
// Never prints or logs any API key, the passcode, or the connection string.

import { getLocalDb, type LocalDb } from "./db.js";
import {
  readCapAndToday,
  writeLlmCall,
  call,
} from "../../netlify/functions/_lib/llm.js";
import { MODELS } from "../../netlify/functions/_lib/models.js";

// ── argument parsing ────────────────────────────────────────────────────────

const args = process.argv.slice(2);
let live: "anthropic" | "openai" | null = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--live") {
    const v = args[i + 1];
    if (v === "anthropic" || v === "openai") {
      live = v;
      i++;
    } else {
      console.error("--live must be followed by 'anthropic' or 'openai'");
      process.exit(2);
    }
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────

function sanitize(msg: string): string {
  return msg
    .replace(/sk-ant-[A-Za-z0-9_\-]{8,}/g, "sk-ant-***")
    .replace(/sk-[A-Za-z0-9_\-]{8,}/g, "sk-***")
    .replace(/Bearer\s+[A-Za-z0-9_.\-]+/g, "Bearer ***")
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgres://***")
    .slice(0, 300);
}

function errMsg(err: unknown): string {
  return sanitize(err instanceof Error ? err.message : String(err));
}

function line(label: string, value: string, pad = 24): string {
  return `  ${label.padEnd(pad, ".")} ${value}`;
}

// ── Step A: real DB round-trip through real llm.ts helpers ─────────────────

async function stepA(db: LocalDb): Promise<boolean> {
  console.log("Step A — DB round-trip through real llm.ts helpers");
  let allOk = true;

  // 1. readCapAndToday
  try {
    const [{ cap, today }] = await readCapAndToday(db);
    console.log(line("readCapAndToday", `ok (cap=${cap} today=${today})`));
  } catch (err) {
    console.log(line("readCapAndToday", `FAIL — ${errMsg(err)}`));
    return false;
  }

  // 2. writeLlmCall
  let insertedId: number | null = null;
  try {
    const { id } = await writeLlmCall(db, {
      runId: null,
      purpose: "fit",
      provider: "anthropic",
      modelSent: "smoke-test",
      modelReturned: null,
      promptVersion: "smoke000",
      inputTokens: null,
      outputTokens: null,
      costUsd: 0,
      ok: false,
      error: "smoke test",
      rawResponse: { smoke: true },
    });
    insertedId = id;
    console.log(line("writeLlmCall", `ok (id=${id})`));
  } catch (err) {
    console.log(line("writeLlmCall", `FAIL — ${errMsg(err)}`));
    return false;
  }

  // 3. read back and verify raw_response->>'smoke' = 'true'
  try {
    const rows = (await db.sql`
      SELECT id, raw_response->>'smoke' AS smoke
        FROM llm_calls
       WHERE id = ${insertedId}
    `) as Array<{ id: number; smoke: string | null }>;
    const row = rows[0];
    const ok = row != null && row.smoke === "true";
    console.log(
      line(
        "readBackAndVerify",
        ok ? "ok (smoke='true')" : `FAIL (smoke=${JSON.stringify(row?.smoke ?? null)})`
      )
    );
    allOk = allOk && ok;
  } catch (err) {
    console.log(line("readBackAndVerify", `FAIL — ${errMsg(err)}`));
    allOk = false;
  }

  // 4. delete only that row
  try {
    const rows = (await db.sql`
      DELETE FROM llm_calls WHERE id = ${insertedId} RETURNING id
    `) as Array<{ id: number }>;
    const ok = rows.length === 1;
    console.log(line("deleteTestRow", ok ? `ok (deleted ${rows.length} row)` : `FAIL (deleted ${rows.length})`));
    allOk = allOk && ok;
  } catch (err) {
    console.log(line("deleteTestRow", `FAIL — ${errMsg(err)}`));
    allOk = false;
  }

  return allOk;
}

// ── Step B: one real call() ─────────────────────────────────────────────────

async function stepB(db: LocalDb, provider: "anthropic" | "openai"): Promise<boolean> {
  console.log(`\nStep B — one real call() with provider=${provider}`);

  const envVar = provider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  if (!process.env[envVar]) {
    console.log(line("FAIL", `${envVar} is not set`));
    return false;
  }

  const model = provider === "anthropic" ? MODELS.raterA : MODELS.raterB;

  const result = await call(
    {
      purpose: "extract",
      provider,
      model,
      promptVersion: "smoke",
      systemPrompt: 'Return only JSON: {"ok": true}',
      userMessage: "ping",
      maxOutputTokens: 50,
    },
    { db }
  );

  if (result.kind === "ok") {
    console.log(line("status", "ok"));
    console.log(line("model_sent", model));
    console.log(line("model_returned", result.modelReturned));
    console.log(line("input_tokens", String(result.inputTokens)));
    console.log(line("output_tokens", String(result.outputTokens)));
    console.log(line("cost_usd", String(result.costUsd)));
    console.log(line("llm_call_id", String(result.llmCallId)));
    console.log(line("parsed", JSON.stringify(result.json)));
    return true;
  }

  if (result.kind === "stopped_cap") {
    console.log(line("status", "stopped_cap"));
    console.log(line("today_cost_usd", String(result.todayCostUsd)));
    console.log(line("daily_cap_usd", String(result.dailyCapUsd)));
    return false;
  }

  console.log(line("status", "error"));
  console.log(line("model_sent", model));
  console.log(line("error", sanitize(result.error)));
  console.log(line("llm_call_id", result.llmCallId == null ? "(none)" : String(result.llmCallId)));
  return false;
}

// ── main ────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  let db: LocalDb;
  try {
    db = getLocalDb();
  } catch (err) {
    console.error(errMsg(err));
    return 1;
  }

  try {
    const aOk = await stepA(db);
    const bOk = live ? await stepB(db, live) : true;
    return aOk && bOk ? 0 : 1;
  } finally {
    await db.close();
  }
}

process.exit(await main());
