import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { call, enforceMaxPostingsPerRun, type DbLike } from "../../netlify/functions/_lib/llm.ts";

// ── mock DB ──────────────────────────────────────────────────────────────────

interface LlmCallRow {
  run_id: number | null;
  purpose: string;
  provider: string;
  model_sent: string;
  model_returned: string | null;
  prompt_version: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number;
  ok: boolean;
  error: string | null;
  raw_response: unknown;
}

function makeMockDb(opts: { capUsd?: number; todayUsd?: number } = {}) {
  const inserts: LlmCallRow[] = [];
  let nextId = 1;

  const db: DbLike = {
    sql: async (strings: TemplateStringsArray, ...params: unknown[]) => {
      const raw = strings.join("?");
      if (/SELECT[\s\S]+daily_cost_cap_usd/i.test(raw)) {
        return [{ cap: String(opts.capUsd ?? 2.0), today: String(opts.todayUsd ?? 0) }];
      }
      if (/INSERT INTO llm_calls/i.test(raw)) {
        const [
          runId, purpose, provider, modelSent, modelReturned, promptVersion,
          inputTokens, outputTokens, costUsd, ok, error, rawResponseJson,
        ] = params;
        inserts.push({
          run_id: runId as number | null,
          purpose: purpose as string,
          provider: provider as string,
          model_sent: modelSent as string,
          model_returned: modelReturned as string | null,
          prompt_version: promptVersion as string,
          input_tokens: inputTokens as number | null,
          output_tokens: outputTokens as number | null,
          cost_usd: costUsd as number,
          ok: ok as boolean,
          error: error as string | null,
          raw_response: rawResponseJson,
        });
        const id = nextId++;
        return [{ id }];
      }
      return [];
    },
  };

  return { db, inserts };
}

// ── mock SDK clients (using the SDKs' custom-fetch option) ──────────────────

function makeAnthropicMock(bodies: unknown[], responses: unknown[]) {
  let i = 0;
  const fetchFn = async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    const body = responses[Math.min(i, responses.length - 1)];
    i++;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return new Anthropic({ apiKey: "test-key-not-real", fetch: fetchFn });
}

function makeOpenAIMock(bodies: unknown[], responses: unknown[]) {
  let i = 0;
  const fetchFn = async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    const body = responses[Math.min(i, responses.length - 1)];
    i++;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return new OpenAI({ apiKey: "test-key-not-real", fetch: fetchFn });
}

function anthropicResponse(text: string, model = "claude-haiku-5-5-20260101") {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model,
    stop_reason: "end_turn",
    stop_sequence: null,
    content: [{ type: "text", text }],
    usage: { input_tokens: 120, output_tokens: 40 },
  };
}

function openaiResponse(text: string, model = "gpt-6-luna-2026") {
  return {
    id: "chatcmpl_test",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
  };
}

// ── tests ────────────────────────────────────────────────────────────────────

test("Anthropic request body contains no temperature, top_p or top_k", async () => {
  const bodies: Record<string, unknown>[] = [];
  const anthropic = makeAnthropicMock(
    bodies,
    [anthropicResponse('{"score":7,"category":"AI Builder","fit":"ok","red_flag":"None"}')]
  );
  const { db } = makeMockDb();

  const res = await call(
    {
      purpose: "fit",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      promptVersion: "abcd1234",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, anthropic }
  );

  assert.equal(res.kind, "ok");
  assert.equal(bodies.length, 1);
  const body = bodies[0];
  assert.ok(!("temperature" in body), "temperature must not be in Anthropic body");
  assert.ok(!("top_p" in body), "top_p must not be in Anthropic body");
  assert.ok(!("top_k" in body), "top_k must not be in Anthropic body");
});

test("OpenAI request body contains no temperature, top_p or top_k", async () => {
  const bodies: Record<string, unknown>[] = [];
  const openai = makeOpenAIMock(
    bodies,
    [openaiResponse('{"ratings":["DO","DO","HELP","NONE","HELP","DO"]}')]
  );
  const { db } = makeMockDb();

  const res = await call(
    {
      purpose: "rate",
      provider: "openai",
      model: "gpt-6-luna",
      promptVersion: "99887766",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, openai }
  );

  assert.equal(res.kind, "ok");
  assert.equal(bodies.length, 1);
  const body = bodies[0];
  assert.ok(!("temperature" in body), "temperature must not be in OpenAI body");
  assert.ok(!("top_p" in body), "top_p must not be in OpenAI body");
  assert.ok(!("top_k" in body), "top_k must not be in OpenAI body");
});

test("cost guard returns stopped_cap when today's cost is at the cap and makes no API call", async () => {
  const bodies: Record<string, unknown>[] = [];
  const anthropic = makeAnthropicMock(
    bodies,
    [anthropicResponse('{"score":7,"category":"AI Builder","fit":"ok","red_flag":"None"}')]
  );
  const { db, inserts } = makeMockDb({ capUsd: 2.0, todayUsd: 2.0 });

  const res = await call(
    {
      purpose: "fit",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      promptVersion: "abcd1234",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, anthropic }
  );

  assert.equal(res.kind, "stopped_cap");
  assert.equal(bodies.length, 0, "no API call should have been made");
  assert.equal(inserts.length, 0, "no llm_calls row should have been written");
});

test("model with null price is refused and no API call is made", async () => {
  const bodies: Record<string, unknown>[] = [];
  const anthropic = makeAnthropicMock(
    bodies,
    [anthropicResponse('{"score":7}')]
  );
  const { db, inserts } = makeMockDb();

  const res = await call(
    {
      purpose: "fit",
      provider: "anthropic",
      model: "model-that-is-not-in-the-price-table",
      promptVersion: "aaaabbbb",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, anthropic }
  );

  assert.equal(res.kind, "error");
  if (res.kind === "error") assert.match(res.error, /no price/);
  assert.equal(bodies.length, 0, "no API call for a model without a price");
  assert.equal(inserts.length, 1, "a refusal row should be written");
  assert.equal(inserts[0].ok, false);
});

test("bad JSON on first attempt triggers one retry that succeeds", async () => {
  const bodies: Record<string, unknown>[] = [];
  const anthropic = makeAnthropicMock(bodies, [
    anthropicResponse("not even close to JSON"),
    anthropicResponse('{"score":8,"category":"AI Builder","fit":"ok","red_flag":"None"}'),
  ]);
  const { db, inserts } = makeMockDb();

  const res = await call(
    {
      purpose: "fit",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      promptVersion: "retry01x",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, anthropic }
  );

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") assert.deepEqual(res.json, {
    score: 8, category: "AI Builder", fit: "ok", red_flag: "None",
  });
  assert.equal(bodies.length, 2, "exactly two API calls (first + retry)");
  const badRows = inserts.filter((r) => r.ok === false);
  const goodRows = inserts.filter((r) => r.ok === true);
  assert.equal(badRows.length, 1, "one row written for the bad-JSON attempt");
  assert.equal(goodRows.length, 1, "one row written for the successful retry");
  assert.match(badRows[0].error ?? "", /invalid_json/);
});

test("llm_calls row is written on success", async () => {
  const bodies: Record<string, unknown>[] = [];
  const anthropic = makeAnthropicMock(
    bodies,
    [anthropicResponse('{"score":9,"category":"AI Automation","fit":"ok","red_flag":"None"}')]
  );
  const { db, inserts } = makeMockDb();

  const res = await call(
    {
      purpose: "fit",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      promptVersion: "succ0000",
      systemPrompt: "sys",
      userMessage: "user",
      runId: 42,
    },
    { db, anthropic }
  );

  assert.equal(res.kind, "ok");
  assert.equal(inserts.length, 1);
  const row = inserts[0];
  assert.equal(row.ok, true);
  assert.equal(row.purpose, "fit");
  assert.equal(row.provider, "anthropic");
  assert.equal(row.model_sent, "claude-haiku-5-5");
  assert.equal(row.prompt_version, "succ0000");
  assert.equal(row.run_id, 42);
  assert.equal(row.input_tokens, 120);
  assert.equal(row.output_tokens, 40);
  // $0.10/M in + $0.50/M out = 120*0.10/1e6 + 40*0.50/1e6 = 0.000012 + 0.00002 = 0.000032
  assert.ok(Math.abs(row.cost_usd - 0.000032) < 1e-9, `got cost_usd=${row.cost_usd}`);
});

test("llm_calls row is written on failure (API throws)", async () => {
  const anthropic = new Anthropic({
    apiKey: "test",
    fetch: async () => new Response("boom", { status: 500 }),
    maxRetries: 0,
  });
  const { db, inserts } = makeMockDb();

  const res = await call(
    {
      purpose: "fit",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      promptVersion: "fail0000",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, anthropic }
  );

  assert.equal(res.kind, "error");
  assert.equal(inserts.length, 1, "exactly one row written for the failed call");
  assert.equal(inserts[0].ok, false);
  assert.ok(inserts[0].error, "error column populated");
});

test("enforceMaxPostingsPerRun clamps requested to the setting", () => {
  assert.equal(enforceMaxPostingsPerRun({ max_postings_per_run: "200" }, 500), 200);
  assert.equal(enforceMaxPostingsPerRun({ max_postings_per_run: "200" }, 10), 10);
  assert.equal(enforceMaxPostingsPerRun({}, 999), 999);
  assert.equal(enforceMaxPostingsPerRun({ max_postings_per_run: "0" }, 999), 999);
});

test("Anthropic request body contains thinking:{type:'disabled'}", async () => {
  const bodies: Record<string, unknown>[] = [];
  const anthropic = makeAnthropicMock(
    bodies,
    [anthropicResponse('{"score":7,"category":"AI Builder","fit":"ok","red_flag":"None"}')]
  );
  const { db } = makeMockDb();

  const res = await call(
    {
      purpose: "fit",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      promptVersion: "think001",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, anthropic }
  );

  assert.equal(res.kind, "ok");
  assert.equal(bodies.length, 1);
  assert.deepEqual((bodies[0] as Record<string, unknown>).thinking, { type: "disabled" });
});

test("OpenAI request body contains reasoning_effort:'none'", async () => {
  const bodies: Record<string, unknown>[] = [];
  const openai = makeOpenAIMock(
    bodies,
    [openaiResponse('{"ratings":["DO","DO","HELP","NONE","HELP","DO"]}')]
  );
  const { db } = makeMockDb();

  const res = await call(
    {
      purpose: "rate",
      provider: "openai",
      model: "gpt-6-luna",
      promptVersion: "reason01",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, openai }
  );

  assert.equal(res.kind, "ok");
  assert.equal(bodies.length, 1);
  assert.equal((bodies[0] as Record<string, unknown>).reasoning_effort, "none");
});

test("Anthropic stop_reason max_tokens returns truncated error without retry", async () => {
  const bodies: Record<string, unknown>[] = [];
  const anthropic = makeAnthropicMock(bodies, [
    {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-haiku-5-5-20260101",
      stop_reason: "max_tokens",
      stop_sequence: null,
      content: [{ type: "thinking", thinking: "..." }],
      usage: { input_tokens: 120, output_tokens: 256 },
    },
  ]);
  const { db, inserts } = makeMockDb();

  const res = await call(
    {
      purpose: "fit",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      promptVersion: "trunc001",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, anthropic }
  );

  assert.equal(res.kind, "error");
  if (res.kind === "error") assert.match(res.error, /truncated/);
  assert.equal(bodies.length, 1, "exactly one API call, no retry");
  assert.equal(inserts.length, 1, "one failure row written");
  assert.equal(inserts[0].ok, false);
  assert.match(inserts[0].error ?? "", /truncated/);
  assert.match(inserts[0].error ?? "", /max_tokens/);
});

test("OpenAI finish_reason length returns truncated error without retry", async () => {
  const bodies: Record<string, unknown>[] = [];
  const openai = makeOpenAIMock(bodies, [
    {
      id: "chatcmpl_test",
      object: "chat.completion",
      created: 0,
      model: "gpt-6-luna-2026",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: '{"ratings":["DO' },
          finish_reason: "length",
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 256, total_tokens: 376 },
    },
  ]);
  const { db, inserts } = makeMockDb();

  const res = await call(
    {
      purpose: "rate",
      provider: "openai",
      model: "gpt-6-luna",
      promptVersion: "trunc002",
      systemPrompt: "sys",
      userMessage: "user",
    },
    { db, openai }
  );

  assert.equal(res.kind, "error");
  if (res.kind === "error") assert.match(res.error, /truncated/);
  assert.equal(bodies.length, 1, "exactly one API call, no retry");
  assert.equal(inserts.length, 1, "one failure row written");
  assert.equal(inserts[0].ok, false);
  assert.match(inserts[0].error ?? "", /truncated/);
  assert.match(inserts[0].error ?? "", /length/);
});
