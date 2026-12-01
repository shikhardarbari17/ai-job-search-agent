import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import {
  cleanDesc,
  extractTasks,
  rateTasks,
  scoreFit,
  planExposureRun,
  type DbLike,
  type PipelinePosting,
} from "../../netlify/functions/_lib/pipeline.ts";
import { loadPrompt } from "../../netlify/functions/_lib/prompts.ts";
import { MODELS } from "../../netlify/functions/_lib/models.ts";

// ── cleanDesc unit tests ─────────────────────────────────────────────────────

test("cleanDesc strips HTML tags", () => {
  assert.equal(cleanDesc("<h1>Hello</h1>"), "Hello");
  assert.equal(cleanDesc("<p>Foo</p><p>Bar</p>"), "Foo Bar");
  assert.equal(cleanDesc('<a href="x">link</a>'), "link");
});

test("cleanDesc decodes named HTML entities", () => {
  assert.equal(cleanDesc("AT&amp;T"), "AT&T");
  assert.equal(cleanDesc("3 &lt; 4 &gt; 2"), "3 < 4 > 2");
  assert.equal(cleanDesc("say &quot;hello&quot;"), 'say "hello"');
});

test("cleanDesc decodes numeric and hex entities", () => {
  assert.equal(cleanDesc("&#65;"), "A");           // decimal
  assert.equal(cleanDesc("&#x41;"), "A");           // hex
  assert.equal(cleanDesc("&#8217;"), "’");     // right single quote
});

test("cleanDesc collapses whitespace and trims", () => {
  assert.equal(cleanDesc("  hello   world  "), "hello world");
  assert.equal(cleanDesc("a&nbsp;b"), "a b");
});

// ── real entity tests (entities found in the data) ────────────────────────────

test("cleanDesc decodes &nbsp; &amp; &mdash; &gt; &lt; found in real data", () => {
  assert.equal(cleanDesc("hello&nbsp;world"),  "hello world");
  assert.equal(cleanDesc("AT&amp;T"),           "AT&T");
  assert.equal(cleanDesc("full&mdash;time"),    "full—time");
  assert.equal(cleanDesc("3&gt;2"),             "3>2");
  assert.equal(cleanDesc("a&lt;b"),             "a<b");
});

test("cleanDesc decodes numeric entities &#39; &#64; &#43; &#34; found in real data", () => {
  assert.equal(cleanDesc("it&#39;s"),     "it's");   // apostrophe  (char 39)
  assert.equal(cleanDesc("a&#64;b"),      "a@b");    // @           (char 64)
  assert.equal(cleanDesc("1&#43;1"),      "1+1");    // +           (char 43)
  assert.equal(cleanDesc("say&#34;hi&#34;"), 'say"hi"'); // "       (char 34)
});

test("cleanDesc removes real HTML tags: <p> </div> <br/>", () => {
  assert.equal(cleanDesc("<p>Hello</p>"),              "Hello");
  assert.equal(cleanDesc("<div>foo</div>"),            "foo");
  assert.equal(cleanDesc("line1<br/>line2"),           "line1 line2");
  assert.equal(cleanDesc("<span class=\"x\">y</span>"), "y");
  assert.equal(cleanDesc("</div>trailing"),             "trailing");
});

test("cleanDesc removes HTML comments", () => {
  assert.equal(cleanDesc("a<!-- hidden -->b"), "a b");
  assert.equal(cleanDesc("<!-- multi\nline -->text"), "text");
});

test("cleanDesc preserves literal < and > in plain text (not HTML tags)", () => {
  // "< N" and "> M" should NOT be stripped because the < is not followed by a letter
  const plain = "needs < 5 years and > 3 projects";
  assert.equal(cleanDesc(plain), plain);
  assert.equal(cleanDesc("score > 0.5"), "score > 0.5");
  assert.equal(cleanDesc("x < y"), "x < y");
});

test("cleanDesc title_500 uses clean text length, not raw HTML length", () => {
  // 10 chars of real text wrapped in many bytes of HTML
  const html = "<div><p><span>" + "X".repeat(10) + "</span></p></div>";
  const clean = cleanDesc(html);
  assert.equal(clean.length, 10);
  assert.equal(clean, "X".repeat(10));
  // The 500-char slice in extractTasks works on `clean`, so a 10-char description
  // yields exactly 10 chars even if the raw HTML was much longer.
  assert.equal(clean.slice(0, 500), "X".repeat(10));
});

// ── mock helpers ─────────────────────────────────────────────────────────────

interface MockDbOpts {
  taskSetsSelect?: unknown[];
  taskSetsFetch?: unknown[];  // for rateTasks SELECT tasks_json
  exposureSelect?: unknown[];
  // Per-call override: receives the params array and returns rows (or null to fall through).
  exposureSelectFn?: (params: unknown[]) => unknown[] | null;
  fitScoresSelect?: unknown[];
  capUsd?: number;
  todayUsd?: number;
  // For planExposureRun: postings table count and postings rows
  postingsCount?: number;
  postingsRows?: unknown[];
}

function makeMockDb(opts: MockDbOpts = {}) {
  const inserts: { table: string; params: unknown[] }[] = [];
  let nextId = 100;

  const db: DbLike = {
    sql: async (strings: TemplateStringsArray, ...params: unknown[]) => {
      const raw = strings.join("§");

      if (/daily_cost_cap_usd/i.test(raw)) {
        return [{ cap: String(opts.capUsd ?? 2.0), today: String(opts.todayUsd ?? 0) }];
      }
      if (/INSERT INTO llm_calls/i.test(raw)) {
        return [{ id: nextId++ }];
      }

      if (/COUNT.*FROM postings/i.test(raw)) {
        return [{ n: opts.postingsCount ?? 0 }];
      }

      // planExposureRun — incomplete: postings JOIN task_sets (has EXISTS subqueries)
      if (/JOIN task_sets/i.test(raw) && !/INSERT/i.test(raw)) {
        return opts.taskSetsSelect ?? [];
      }

      // planExposureRun — untouched: postings WHERE NOT EXISTS (SELECT … FROM task_sets)
      if (/FROM postings/i.test(raw) && /NOT EXISTS/i.test(raw) && !/INSERT/i.test(raw)) {
        return opts.postingsRows ?? [];
      }

      if (/FROM task_sets/i.test(raw) && !/INSERT/i.test(raw)) {
        if (/tasks_json FROM task_sets WHERE id/i.test(raw)) {
          return opts.taskSetsFetch ?? [{ tasks_json: ["t1","t2","t3","t4","t5","t6"] }];
        }
        return opts.taskSetsSelect ?? [];
      }
      if (/INSERT INTO task_sets/i.test(raw)) {
        const id = nextId++;
        inserts.push({ table: "task_sets", params });
        return [{ id }];
      }

      if (/FROM exposure_ratings/i.test(raw) && !/INSERT/i.test(raw)) {
        if (opts.exposureSelectFn) {
          const override = opts.exposureSelectFn(params);
          if (override !== null) return override;
        }
        return opts.exposureSelect ?? [];
      }
      if (/INSERT INTO exposure_ratings/i.test(raw)) {
        const id = nextId++;
        inserts.push({ table: "exposure_ratings", params });
        return [{ id }];
      }

      if (/FROM fit_scores/i.test(raw) && !/INSERT/i.test(raw)) {
        return opts.fitScoresSelect ?? [];
      }
      if (/INSERT INTO fit_scores/i.test(raw)) {
        const id = nextId++;
        inserts.push({ table: "fit_scores", params });
        return [{ id }];
      }

      return [];
    },
  };

  return { db, inserts };
}

function makeAnthropicMock(text: string) {
  const fetchFn = async (_input: string | URL | Request, init?: RequestInit) => {
    void _input;
    void init;
    const body = {
      id: "msg_test", type: "message", role: "assistant",
      model: "claude-haiku-5-5-20260101", stop_reason: "end_turn",
      content: [{ type: "text", text }],
      usage: { input_tokens: 100, output_tokens: 50 },
    };
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  };
  return new Anthropic({ apiKey: "test-key", fetch: fetchFn });
}

function makeOpenAIMock(text: string) {
  const fetchFn = async (_input: string | URL | Request, init?: RequestInit) => {
    void _input;
    void init;
    const body = {
      id: "chatcmpl_test", object: "chat.completion", created: 0,
      model: "gpt-6-luna-2026",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    };
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  };
  return new OpenAI({ apiKey: "test-key", fetch: fetchFn });
}

const SAMPLE_POSTING: PipelinePosting = {
  id: 42,
  title: "Software Engineer",
  employer: "Acme Corp",
  location: "Ottawa, ON",
  description_text: "<p>Build cool <b>things</b> &amp; ship code.</p>",
};

// ── extractTasks ─────────────────────────────────────────────────────────────

test("extractTasks returns fromCache when task_set already exists", async () => {
  const extractVersion = loadPrompt("extract_title.txt").version;
  const { db } = makeMockDb({
    taskSetsSelect: [{ id: 7, tasks_json: ["t1","t2","t3","t4","t5","t6"] }],
  });
  const anthropic = makeAnthropicMock("{}");

  const res = await extractTasks(db, SAMPLE_POSTING, "title", { anthropic });

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.equal(res.taskSetId, 7);
    assert.equal(res.fromCache, true);
    assert.deepEqual(res.tasks, ["t1","t2","t3","t4","t5","t6"]);
  }
  void extractVersion;
});

test("extractTasks calls LLM and stores result when no cache", async () => {
  const { db, inserts } = makeMockDb({ taskSetsSelect: [] });
  const tasks = ["Write code","Review PRs","Deploy services","Debug issues","Write tests","Document APIs"];
  const anthropic = makeAnthropicMock(JSON.stringify({ tasks }));

  const res = await extractTasks(db, SAMPLE_POSTING, "title", { anthropic });

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.equal(res.fromCache, false);
    assert.deepEqual(res.tasks, tasks);
    assert.ok(res.taskSetId > 0);
  }
  assert.equal(inserts.filter(r => r.table === "task_sets").length, 1);
});

test("extractTasks uses MODELS.fit (anthropic) for extraction", async () => {
  const capturedBodies: unknown[] = [];
  const fetchFn = async (_u: string | URL | Request, init?: RequestInit) => {
    capturedBodies.push(JSON.parse(String(init?.body ?? "{}")));
    const tasks = ["t1","t2","t3","t4","t5","t6"];
    const body = {
      id: "msg_test", type: "message", role: "assistant",
      model: MODELS.fit + "-20260101", stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify({ tasks }) }],
      usage: { input_tokens: 50, output_tokens: 30 },
    };
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  };
  const { db } = makeMockDb();
  const anthropic = new Anthropic({ apiKey: "test", fetch: fetchFn });

  await extractTasks(db, SAMPLE_POSTING, "title", { anthropic });

  assert.equal(capturedBodies.length, 1);
  const body = capturedBodies[0] as Record<string, unknown>;
  assert.equal(body.model, MODELS.fit);
});

test("extractTasks title_500 sends at most 500 cleaned chars in description", async () => {
  const capturedBodies: unknown[] = [];
  const fetchFn = async (_u: string | URL | Request, init?: RequestInit) => {
    capturedBodies.push(JSON.parse(String(init?.body ?? "{}")));
    const tasks = ["t1","t2","t3","t4","t5","t6"];
    const body = {
      id: "msg_test", type: "message", role: "assistant",
      model: MODELS.fit + "-20260101", stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify({ tasks }) }],
      usage: { input_tokens: 50, output_tokens: 30 },
    };
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  };
  const { db } = makeMockDb();
  const anthropic = new Anthropic({ apiKey: "test", fetch: fetchFn });

  // description is 1000 chars of raw HTML wrapping 800 chars of text
  const posting: PipelinePosting = {
    ...SAMPLE_POSTING,
    description_text: "<p>" + "A".repeat(800) + "</p>",
  };

  await extractTasks(db, posting, "title_500", { anthropic });

  assert.equal(capturedBodies.length, 1);
  const body = capturedBodies[0] as { messages: Array<{ content: string }> };
  const userMsg: string = body.messages[0].content;
  assert.ok(userMsg.includes("Description: "), "user message includes Description field");
  // Extract the description part after "Description: "
  const descPart = userMsg.split("Description: ")[1] ?? "";
  assert.ok(descPart.length <= 500, `description should be at most 500 chars, got ${descPart.length}`);
  // Verify no HTML tags in the description
  assert.ok(!/<[^>]+>/.test(descPart), "description must not contain HTML tags");
});

// ── rateTasks ─────────────────────────────────────────────────────────────────

test("rateTasks returns fromCache for existing ratings", async () => {
  const rateVersion = loadPrompt("rate.txt").version;
  const { db } = makeMockDb({
    exposureSelect: [
      { id: 10, ratings_json: ["DO","HELP","NONE","DO","HELP","NONE"], score: 6, rater_model: MODELS.raterA },
    ],
  });

  const res = await rateTasks(db, 7);

  // Both raters should be attempted; the first one is cached.
  // The second (openai) has no mock and falls through to empty[] → cached array is reused for it too
  // because makeMockDb returns the same exposureSelect for both SELECT queries.
  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.ok(res.ratings.length > 0);
    assert.equal(res.ratings[0].fromCache, true);
  }
  void rateVersion;
});

test("rateTasks calls both raters and inserts rows when no cache", async () => {
  const { db, inserts } = makeMockDb({ exposureSelect: [] });
  const ratingsA = ["DO","DO","HELP","NONE","HELP","DO"];
  const ratingsB = ["HELP","DO","NONE","NONE","HELP","DO"];
  const anthropic = makeAnthropicMock(JSON.stringify({ ratings: ratingsA }));
  const openai = makeOpenAIMock(JSON.stringify({ ratings: ratingsB }));

  const res = await rateTasks(db, 7, { anthropic, openai });

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.equal(res.ratings.length, 2);
    assert.equal(res.ratings[0].fromCache, false);
    assert.equal(res.ratings[1].fromCache, false);
    // raterA: DO DO HELP NONE HELP DO → 2+2+1+0+1+2 = 8
    assert.equal(res.ratings[0].score, 8);
    // raterB: HELP DO NONE NONE HELP DO → 1+2+0+0+1+2 = 6
    assert.equal(res.ratings[1].score, 6);
  }
  assert.equal(inserts.filter(r => r.table === "exposure_ratings").length, 2);
});

test("rateTasks score calculation: DO=2 HELP=1 NONE=0 max=12", async () => {
  const { db } = makeMockDb({ exposureSelect: [] });
  const anthropic = makeAnthropicMock(JSON.stringify({ ratings: ["DO","DO","DO","DO","DO","DO"] }));
  const openai = makeOpenAIMock(JSON.stringify({ ratings: ["NONE","NONE","NONE","NONE","NONE","NONE"] }));

  const res = await rateTasks(db, 7, { anthropic, openai });

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.equal(res.ratings[0].score, 12, "all DO = 12");
    assert.equal(res.ratings[1].score, 0,  "all NONE = 0");
  }
});

test("rateTasks returns stopped_cap when cap is hit during first rater", async () => {
  // cap=0 so today(0) >= cap(0)
  const { db } = makeMockDb({ capUsd: 0, todayUsd: 0, exposureSelect: [] });
  const anthropic = makeAnthropicMock("{}");

  const res = await rateTasks(db, 7, { anthropic });

  assert.equal(res.kind, "stopped_cap");
});

// ── scoreFit ──────────────────────────────────────────────────────────────────

test("scoreFit returns fromCache when fit_score already exists", async () => {
  const { db } = makeMockDb({
    fitScoresSelect: [{
      id: 20, score: 8, category: "AI Builder",
      fit: "Good match", red_flag: "None",
    }],
  });

  const res = await scoreFit(db, SAMPLE_POSTING, 1, "sample profile text");

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.equal(res.fitScoreId, 20);
    assert.equal(res.score, 8);
    assert.equal(res.fromCache, true);
  }
});

test("scoreFit calls LLM and inserts row when no cache", async () => {
  const { db, inserts } = makeMockDb({ fitScoresSelect: [] });
  const payload = { score: 7, category: "AI Automation", fit: "Strong fit", red_flag: "None" };
  const anthropic = makeAnthropicMock(JSON.stringify(payload));

  const res = await scoreFit(db, SAMPLE_POSTING, 1, "sample profile text", { anthropic });

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.equal(res.score, 7);
    assert.equal(res.category, "AI Automation");
    assert.equal(res.fit, "Strong fit");
    assert.equal(res.redFlag, "None");
    assert.equal(res.fromCache, false);
  }
  assert.equal(inserts.filter(r => r.table === "fit_scores").length, 1);
});

test("scoreFit sends cleaned description to the model (no HTML tags)", async () => {
  const capturedBodies: unknown[] = [];
  const fetchFn = async (_u: string | URL | Request, init?: RequestInit) => {
    capturedBodies.push(JSON.parse(String(init?.body ?? "{}")));
    const payload = { score: 5, category: "Skip", fit: "ok", red_flag: "None" };
    const body = {
      id: "msg_test", type: "message", role: "assistant",
      model: MODELS.fit + "-20260101", stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(payload) }],
      usage: { input_tokens: 50, output_tokens: 30 },
    };
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  };
  const { db } = makeMockDb({ fitScoresSelect: [] });
  const anthropic = new Anthropic({ apiKey: "test", fetch: fetchFn });

  // description_text contains HTML
  const posting: PipelinePosting = {
    ...SAMPLE_POSTING,
    description_text: "<p>Build <strong>systems</strong> &amp; write <em>tests</em>.</p>",
  };

  await scoreFit(db, posting, 1, "profile", { anthropic });

  const body = capturedBodies[0] as { messages: Array<{ content: string }> };
  const userMsg: string = body.messages[0].content;
  assert.ok(!/<[^>]+>/.test(userMsg), "user message must not contain HTML tags");
  assert.ok(userMsg.includes("Build systems & write tests"), "entities decoded correctly");
});

test("scoreFit returns error for invalid score (not 1-10)", async () => {
  const { db } = makeMockDb({ fitScoresSelect: [] });
  const anthropic = makeAnthropicMock(JSON.stringify({ score: 99, category: "x", fit: "x", red_flag: "x" }));

  const res = await scoreFit(db, SAMPLE_POSTING, 1, "profile", { anthropic });

  assert.equal(res.kind, "error");
  if (res.kind === "error") assert.match(res.error, /invalid score/);
});

// ── rateTasks partial-caching tests ───────────────────────────────────────────

test("rateTasks with no existing ratings calls both raters (no extract call)", async () => {
  // task_set row already in DB; exposureSelect = [] means no ratings cached.
  const { db, inserts } = makeMockDb({ exposureSelect: [] });
  const ratingsA = ["DO","DO","HELP","NONE","HELP","DO"];
  const ratingsB = ["NONE","HELP","DO","DO","NONE","HELP"];
  const anthropic = makeAnthropicMock(JSON.stringify({ ratings: ratingsA }));
  const openai    = makeOpenAIMock(JSON.stringify({ ratings: ratingsB }));

  const res = await rateTasks(db, 55, { anthropic, openai });

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.equal(res.ratings.length, 2, "both raters called");
    assert.equal(res.ratings[0].fromCache, false);
    assert.equal(res.ratings[1].fromCache, false);
  }
  // No task_sets INSERT — we passed an existing task_set_id directly
  assert.equal(inserts.filter(r => r.table === "task_sets").length, 0, "no extract call");
  assert.equal(inserts.filter(r => r.table === "exposure_ratings").length, 2);
});

test("rateTasks with raterA cached only calls raterB", async () => {
  // First SELECT on exposure_ratings (raterA cache check) returns a row.
  // Second SELECT (raterB cache check) returns nothing.
  let callCount = 0;
  const { db, inserts } = makeMockDb({
    exposureSelectFn: () => {
      callCount++;
      if (callCount === 1) {
        // raterA is cached
        return [{ id: 10, ratings_json: ["DO","DO","DO","DO","DO","DO"], score: 12 }];
      }
      // raterB is not cached
      return [];
    },
  });
  const openai = makeOpenAIMock(JSON.stringify({ ratings: ["NONE","NONE","NONE","NONE","NONE","NONE"] }));
  const anthropic = makeAnthropicMock("{}"); // should not be called

  const res = await rateTasks(db, 55, { anthropic, openai });

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.equal(res.ratings.length, 2);
    assert.equal(res.ratings[0].fromCache, true,  "raterA from cache");
    assert.equal(res.ratings[1].fromCache, false, "raterB called");
    assert.equal(res.ratings[1].score, 0);
  }
  assert.equal(inserts.filter(r => r.table === "exposure_ratings").length, 1, "only raterB inserted");
});

test("rateTasks with both raters cached makes zero API calls", async () => {
  const bodies: unknown[] = [];
  const fetchFn = async (_u: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response("{}", { headers: { "Content-Type": "application/json" } });
  };
  const anthropic = new Anthropic({ apiKey: "test", fetch: fetchFn });
  const openai    = new OpenAI({ apiKey: "test", fetch: fetchFn });

  const { db, inserts } = makeMockDb({
    // Both raters cached — return a row for every SELECT on exposure_ratings
    exposureSelect: [{ id: 10, ratings_json: ["DO","HELP","NONE","DO","HELP","DO"], score: 8 }],
  });

  const res = await rateTasks(db, 55, { anthropic, openai });

  assert.equal(res.kind, "ok");
  if (res.kind === "ok") {
    assert.equal(res.ratings[0].fromCache, true);
    assert.equal(res.ratings[1].fromCache, true);
  }
  assert.equal(bodies.length, 0, "zero API calls for a complete set");
  assert.equal(inserts.filter(r => r.table === "exposure_ratings").length, 0);
});

test("planExposureRun returns incomplete postings before untouched", async () => {
  // The DB has:
  //   - posting 1: task_set exists but no ratings (incomplete)
  //   - posting 2: no task_set (untouched)
  // We mock the task_sets SELECT (for incomplete) to return posting 1's task_set.
  // We mock the postings SELECT (for untouched) to return posting 2.

  const rateVersion = loadPrompt("rate.txt").version;
  const extractVersion = loadPrompt("extract_title500.txt").version;

  const { db } = makeMockDb({
    postingsCount: 2,
    // incomplete query hits JOIN task_sets ... and returns task_set rows
    taskSetsSelect: [
      {
        id: 10, title: "Engineer A", employer: "Acme", location: "Ottawa",
        description_text: "", task_set_id: 10, has_rater_a: false, has_rater_b: false,
      },
    ],
    // untouched query hits FROM postings WHERE NOT EXISTS task_sets
    postingsRows: [
      { id: 2, title: "Engineer B", employer: "Beta", location: "Toronto", description_text: "" },
    ],
    exposureSelect: [],
  });

  const plan = await planExposureRun(db, "title_500", extractVersion, rateVersion, 10);

  assert.equal(plan.incomplete.length, 1, "one incomplete posting");
  assert.equal(plan.untouched.length,  1, "one untouched posting");
  // incomplete must come first in plan — the two separate arrays encode this
  assert.equal(plan.incomplete[0].taskSetId, 10);
  assert.equal(plan.incomplete[0].missingRaters.length, 2, "both raters missing");
  assert.equal(plan.untouched[0].id, 2);
});
