// Ticket 7: build exports/demo.html — a replay-only demo of stored exposure ratings.
//
//   npm run local-demo-build
//
// Reads the LOCAL database (LOCAL_DATABASE_URL) through the DbLike adapter. Makes no
// LLM/API calls and no network calls other than the local Postgres connection.
// Never prints posting text, secrets or env values: only counts and posting ids.
// Writes one self-contained file: web/exports/demo.html (exports/ is git-ignored).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getLocalDb, type DbLike } from "./db.js";
import { loadPrompt } from "../../netlify/functions/_lib/prompts.js";
import { MODELS } from "../../netlify/functions/_lib/models.js";
import {
  buildDemoData,
  escapeJsonForScript,
  TEXT_CHARS,
  type DemoCallRow,
  type DemoData,
  type DemoOptions,
  type DemoPostingRow,
  type DemoRatingRow,
  type DemoTaskSetRow,
} from "../../netlify/functions/_lib/demo_data.js";

export const MIN_TITLE500_TASK_SET_ID = 12; // task sets 1-11 = the earlier single-employer pilot

// ── DB reads ──────────────────────────────────────────────────────────────────
// Every query is scoped to the CURRENT prompt versions. raw_response is never selected.

export async function readDemoRows(db: DbLike, opts: DemoOptions) {
  const v = opts.promptVersions;
  const A = opts.raterA.model;
  const B = opts.raterB.model;

  const postings = (await db.sql`
    SELECT p.id, p.title, p.employer, p.employer_industry, p.description_text, p.source_key
    FROM postings p
    WHERE EXISTS (
      SELECT 1 FROM task_sets t5
      WHERE t5.posting_id = p.id AND t5.input_basis = 'title_500' AND t5.prompt_version = ${v.title_500}
    )
    ORDER BY p.id
  `) as DemoPostingRow[];

  const taskSets = (await db.sql`
    SELECT ts.id, ts.posting_id, ts.input_basis, ts.tasks_json, ts.llm_call_id
    FROM task_sets ts
    WHERE (   (ts.input_basis = 'title'     AND ts.prompt_version = ${v.title})
           OR (ts.input_basis = 'title_500' AND ts.prompt_version = ${v.title_500})
           OR (ts.input_basis = 'full'      AND ts.prompt_version = ${v.full}))
      AND ts.posting_id IN (
        SELECT t5.posting_id FROM task_sets t5
        WHERE t5.input_basis = 'title_500' AND t5.prompt_version = ${v.title_500})
    ORDER BY ts.id
  `) as DemoTaskSetRow[];

  const ratings = (await db.sql`
    SELECT er.task_set_id, er.rater_model, er.ratings_json, er.score, er.llm_call_id
    FROM exposure_ratings er
    JOIN task_sets ts ON ts.id = er.task_set_id
    WHERE er.prompt_version = ${v.rate}
      AND er.repeat_index = 1
      AND er.rater_model IN (${A}, ${B})
      AND (   (ts.input_basis = 'title'     AND ts.prompt_version = ${v.title})
           OR (ts.input_basis = 'title_500' AND ts.prompt_version = ${v.title_500})
           OR (ts.input_basis = 'full'      AND ts.prompt_version = ${v.full}))
      AND ts.posting_id IN (
        SELECT t5.posting_id FROM task_sets t5
        WHERE t5.input_basis = 'title_500' AND t5.prompt_version = ${v.title_500})
    ORDER BY er.id
  `) as DemoRatingRow[];

  const calls = (await db.sql`
    WITH cur_ts AS (
      SELECT ts.id, ts.llm_call_id FROM task_sets ts
      WHERE (   (ts.input_basis = 'title'     AND ts.prompt_version = ${v.title})
             OR (ts.input_basis = 'title_500' AND ts.prompt_version = ${v.title_500})
             OR (ts.input_basis = 'full'      AND ts.prompt_version = ${v.full}))
    ), cur_er AS (
      SELECT er.llm_call_id FROM exposure_ratings er
      JOIN cur_ts ON cur_ts.id = er.task_set_id
      WHERE er.prompt_version = ${v.rate} AND er.repeat_index = 1 AND er.rater_model IN (${A}, ${B})
    )
    SELECT c.id, c.purpose, c.provider, c.model_sent, c.model_returned, c.ok, c.cost_usd, c.created_at
    FROM llm_calls c
    WHERE c.id IN (SELECT llm_call_id FROM cur_ts)
       OR c.id IN (SELECT llm_call_id FROM cur_er)
    ORDER BY c.created_at, c.id
  `) as DemoCallRow[];

  return { postings, taskSets, ratings, calls };
}

// ── page ──────────────────────────────────────────────────────────────────────

const CSS = `
:root{--bg:#0d1117;--panel:#151b23;--panel2:#1c232d;--line:#2b3440;--text:#e6edf3;--muted:#9da7b3;--do:#e8a33d;--help:#58a6ff;--none:#8b949e;--a:#f0883e;--b:#3fb9a0;--ok:#3fb950;--bad:#f85149}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;background:var(--bg);color:var(--text)}
body{font:16px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;min-height:100vh}
body.rec{font-size:20px}
.noscript{max-width:40em;margin:4em auto;padding:1.5em;border:1px solid var(--line);border-radius:8px;background:var(--panel)}
#app{display:flex;flex-direction:column;min-height:100vh}
.top{display:flex;justify-content:space-between;align-items:center;gap:1em;padding:.8em 1.5em;border-bottom:1px solid var(--line)}
.kicker{display:block;font-size:.72em;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}
.htitle{font-weight:600}
.badge{font-size:.85em;padding:.35em .8em;border-radius:999px;border:1px solid var(--line);white-space:nowrap}
.badge.ok{border-color:var(--ok);color:var(--ok)}
.badge.bad{background:var(--bad);border-color:var(--bad);color:#fff;font-weight:700}
.checkdetail{max-width:1200px;margin:.6em auto 0;padding:.6em 1em;border:1px solid var(--bad);border-radius:8px;color:#ffd7d5;font-size:.85em}
main{flex:1;padding:1.5em;max-width:1200px;width:100%;margin:0 auto}
.screen{display:none}
.screen.on{display:block;animation:fade .4s ease}
@keyframes fade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
body.rec .screen.on{animation:none}
h2{font-size:1.5em;margin:.2em 0 .6em}
h2 .step{color:var(--muted);font-weight:400;margin-right:.4em}
h3{font-size:1em;margin:0 0 .6em}
.big{font-size:1.9em;line-height:1.25;font-weight:600;max-width:24em;margin:.2em 0 .8em}
.sub,.muted{color:var(--muted)}
.small{font-size:.85em}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:1em 1.2em;margin-bottom:1em}
.cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:1em}
.cols>*{min-width:0}
@media (max-width:900px){.cols{grid-template-columns:1fr}}
.cap{color:var(--muted);font-size:.85em;border-left:3px solid var(--line);padding-left:.7em;margin:.8em 0 0}
body.nocap .cap{display:none}
.chip{display:inline-block;min-width:4.2em;text-align:center;padding:.05em .5em;border-radius:4px;font-weight:700;font-size:.78em;letter-spacing:.05em}
.chip-DO{background:var(--do);color:#1b1100}
.chip-HELP{background:var(--help);color:#03142b}
.chip-NONE{background:transparent;color:#c9d1d9;border:1px dashed var(--none)}
.setup li{margin:.25em 0}
.scale{display:flex;gap:1.4em;flex-wrap:wrap;margin:.6em 0 1em}
.scale div{display:flex;gap:.5em;align-items:center}
.headline{font-size:1.1em;margin:0}
.posting{margin:0;padding:.8em 1em;background:var(--panel2);border-radius:8px;white-space:pre-wrap;font-size:.9em;color:#cdd5de;max-height:16em;overflow:auto}
.meta{color:var(--muted);font-size:.85em;margin:-.3em 0 .8em}
.label-sm{font-size:.75em;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:.5em 0}
table{width:100%;border-collapse:collapse;font-size:.92em}
th,td{text-align:left;padding:.4em .5em;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:.85em}
td.num{color:var(--muted);width:2em}
tr.diff td{background:rgba(248,81,73,.08)}
tr.sel td{background:rgba(88,166,255,.16)}
.taskbtn{all:unset;cursor:pointer;display:block}
.taskbtn:hover,.taskbtn:focus-visible{text-decoration:underline}
.scores{display:flex;gap:1em;margin-top:.4em}
.scorebox{flex:1;background:var(--panel2);border-radius:8px;padding:.6em .8em;border-top:3px solid var(--line)}
.scorebox.a{border-top-color:var(--a)}
.scorebox.b{border-top-color:var(--b)}
.scorebox .v{font-size:1.8em;font-weight:700;line-height:1.2}
.scorebox .w{color:var(--muted);font-size:.85em}
.insp{background:var(--panel2);border:1px solid var(--line);border-radius:10px;padding:1em 1.2em;margin-bottom:1em;min-height:6em}
.insp-task{font-size:1.05em;margin:.2em 0 .7em}
.insp-row{display:flex;gap:.7em;align-items:center;margin:.35em 0}
.who{min-width:5em;font-weight:600}
.tag{display:inline-block;background:var(--panel2);border:1px solid var(--line);border-radius:6px;padding:.3em .7em;font-weight:600;margin-bottom:1em}
.gap{font-size:1.1em;margin:.4em 0 1em}
.meter{height:22px;background:var(--panel2);border-radius:11px;overflow:hidden;border:1px solid var(--line)}
.meter-fill{height:100%;width:0;background:linear-gradient(90deg,var(--help),var(--b));transition:width .25s linear}
.meter-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:.5em}
.meter-text{margin:.6em 0 .2em}
.current{color:var(--muted);font-size:.9em;min-height:1.5em;margin:0}
.barrow{margin:.6em 0 1em}
.barname{font-weight:600;margin-bottom:.25em}
.bar{display:flex;height:26px;border-radius:6px;overflow:hidden;background:var(--panel2)}
.seg{display:flex;align-items:center;justify-content:center;font-size:.75em;font-weight:700;white-space:nowrap;overflow:hidden}
.seglab{padding:0 .3em}
.seg-DO{background:var(--do);color:#1b1100}
.seg-HELP{background:var(--help);color:#03142b}
.seg-NONE{background:repeating-linear-gradient(45deg,#3a424d,#3a424d 6px,#2f3640 6px,#2f3640 12px);color:#e6edf3}
.barlegend{font-size:.8em;color:var(--muted);margin-top:.25em}
.toggle{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;margin-bottom:1em}
.toggle button{background:var(--panel);color:var(--text);border:0;border-right:1px solid var(--line);padding:.55em 1em;font:inherit;cursor:pointer}
.toggle button:last-child{border-right:0}
.toggle button.on{background:var(--help);color:#03142b;font-weight:700}
.stats{display:grid;grid-template-columns:auto 1fr;gap:.35em 1em;margin:0}
.stats dt{color:var(--muted)}
.stats dd{margin:0;font-weight:600}
.plotwrap{display:grid;grid-template-columns:1.4em 1fr;gap:.3em}
.yaxis{writing-mode:vertical-rl;transform:rotate(180deg);text-align:center;color:var(--muted);font-size:.8em}
.xaxis{grid-column:2;text-align:center;color:var(--muted);font-size:.8em}
.grid{display:grid;grid-template-columns:1.6em repeat(13,1fr);gap:2px;max-width:460px}
.cell{aspect-ratio:1;background:var(--panel2);border-radius:3px;display:flex;align-items:center;justify-content:center}
.cell.diag{background:#26303b;outline:1px dashed #3d4957}
.dot{border-radius:50%;background:var(--help);color:#03142b;font-size:.65em;font-weight:700;display:flex;align-items:center;justify-content:center}
.ylab,.xlab{font-size:.7em;color:var(--muted);display:flex;align-items:center;justify-content:center}
.caveat{border:1px solid var(--do);border-radius:8px;padding:.7em 1em;color:#f0d9b5;background:rgba(232,163,61,.08)}
.ticker{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.78em;background:#0a0e13;border:1px solid var(--line);border-radius:8px;padding:.6em .8em;height:17em;overflow:hidden}
.tick{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#9fb3c8;padding:.08em 0}
.tick.new{color:var(--text)}
.limits{max-width:46em;margin:0;padding-left:1.3em}
.limits li{margin:.35em 0}
.versions{margin:.2em 0 0;max-width:60em}
.controls{display:flex;flex-wrap:wrap;gap:.5em;align-items:center;padding:.7em 1.5em;border-top:1px solid var(--line);background:var(--panel)}
.controls button,.meter-head button{background:var(--panel2);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:.45em .9em;font:inherit;font-size:.9em;cursor:pointer}
.controls button:disabled{opacity:.45;cursor:not-allowed}
button:focus-visible{outline:2px solid var(--help);outline-offset:2px}
.dots{display:flex;gap:.3em;margin:0 .5em}
.dots button{width:2em;height:2em;padding:0;border-radius:50%}
.dots button.on{background:var(--help);color:#03142b;font-weight:700;border-color:var(--help)}
.prog{flex:1;min-width:6em;height:4px;background:var(--panel2);border-radius:2px;overflow:hidden}
.prog-bar{height:100%;width:0;background:var(--help)}
.why{background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--b);border-radius:8px;padding:.7em 1em;margin:0 0 1em;max-width:52em}
.why strong{display:block;font-size:.75em;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:.2em}
.takeaway{background:var(--panel2);border:1px solid var(--line);border-left:4px solid var(--help);border-radius:8px;padding:.7em 1em;margin:1em 0 0}
.takeaway .tk{display:block;font-size:.75em;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:.2em}
.takeaway p{margin:0;font-weight:600}
.foot{padding:.5em 1.5em;font-size:.8em;color:var(--muted);border-top:1px solid var(--line);display:flex;justify-content:space-between;gap:1em}
`;

const BODY = `
<noscript><div class="noscript"><h1>JavaScript is turned off</h1><p>This demo replays stored ratings and needs JavaScript to draw them. Please open the file in a browser with JavaScript turned on. Nothing is sent anywhere: the page makes no network requests.</p><p>Pilot data. Rules not locked.</p></div></noscript>
<div id="app" hidden>
<header class="top">
  <div><span class="kicker">Research demo · replay of stored ratings · no live AI calls</span><span class="htitle">Do two AI models agree on how exposed a job's tasks are to AI?</span></div>
  <div id="badge" class="badge" role="status">Checking data…</div>
</header>
<div id="checkdetail" class="checkdetail" hidden></div>
<main>
<section class="screen" id="scr-1" aria-labelledby="h-1">
  <h2 id="h-1"><span class="step">1</span>The question</h2>
  <p class="why" id="s1-why"><strong>Why this matters</strong>A job-search tool can ask an AI how much of a job's day-to-day tasks AI could do. Before trusting that number, we check whether two different AI models give the same answer when shown the same job. This page replays stored answers; nothing here calls an AI.</p>
  <p class="big">Do two AI models agree on how exposed a job's tasks are to AI?</p>
  <div class="cols">
    <div class="panel"><h3>The setup</h3><ol class="setup" id="s1-setup"></ol></div>
    <div class="panel"><h3>The three labels</h3><div class="scale" id="s1-scale"></div>
      <h3>What the stored ratings show</h3><p id="s1-headline" class="headline"></p>
      <p class="cap">Same label: how often both models put the same label on the same task. Cohen's kappa: agreement after removing what two raters would reach by chance (0 = chance level, 1 = always the same). Pearson r: whether postings that one model scores higher, the other also scores higher (0 = no link, 1 = perfect line).</p>
    </div>
  </div>
  <p class="muted small" id="s1-scope"></p>
</section>

<section class="screen" id="scr-2" aria-labelledby="h-2">
  <h2 id="h-2"><span class="step">2</span>One posting, start to finish</h2>
  <p class="sub" id="s2-why"></p>
  <div class="cols">
    <div class="panel">
      <h3 id="s2-title"></h3><p class="meta" id="s2-meta"></p>
      <p class="label-sm">Step 1 · What the models are given: the title and the first 500 characters (cleaned)</p>
      <blockquote class="posting" id="s2-text"></blockquote>
    </div>
    <div class="panel">
      <p class="label-sm">Step 2 · Six tasks are listed · Step 3 · Each model labels each task (click a task)</p>
      <table><thead><tr><th>#</th><th>Task</th><th id="s2-ha"></th><th id="s2-hb"></th></tr></thead><tbody id="s2-rows"></tbody></table>
      <p class="label-sm">Step 4 · Score = 2 × DO + 1 × HELP (0 to 12)</p>
      <div class="scores" id="s2-scores"></div>
      <p class="cap">Rows with a tinted background are tasks where the two models gave different labels.</p>
    </div>
  </div>
  <aside class="insp" id="s2-insp" aria-live="polite"></aside>
  <div class="takeaway"><span class="tk">Takeaway</span><p id="s2-take"></p></div>
</section>

<section class="screen" id="scr-3" aria-labelledby="h-3">
  <h2 id="h-3"><span class="step">3</span>The biggest disagreement</h2>
  <p class="tag">Largest score gap among the postings (at title + 500 characters)</p>
  <div class="cols">
    <div class="panel">
      <h3 id="s3-title"></h3><p class="meta" id="s3-meta"></p>
      <blockquote class="posting" id="s3-text"></blockquote>
    </div>
    <div class="panel">
      <div class="scores" id="s3-scores"></div>
      <p class="gap" id="s3-gap"></p>
      <table><thead><tr><th>#</th><th>Task</th><th id="s3-ha"></th><th id="s3-hb"></th><th>Same?</th></tr></thead><tbody id="s3-rows"></tbody></table>
      <p class="cap">Both models rated the same six tasks. The score gap comes only from the labels they chose.</p>
      <p class="muted small" id="s3-tie"></p>
    </div>
  </div>
  <div class="takeaway"><span class="tk">Takeaway</span><p id="s3-take"></p></div>
</section>

<section class="screen" id="scr-4" aria-labelledby="h-4">
  <h2 id="h-4"><span class="step">4</span>Agreement across all postings</h2>
  <p class="sub">Replaying the stored ratings at title + first 500 characters, one posting at a time, in posting-id order.</p>
  <div class="panel">
    <div class="meter-head"><span id="s4-count"></span><button type="button" id="s4-replay">Replay</button></div>
    <div class="meter" role="img" id="s4-meter"><div class="meter-fill" id="s4-fill"></div></div>
    <p class="meter-text" id="s4-meter-text"></p>
    <p class="current" id="s4-current"></p>
    <p class="cap">The bar shows the share of tasks so far where both models gave the same label. When the replay ends it equals the number on screen 1.</p>
  </div>
  <div class="cols">
    <div class="panel"><h3>How often each model uses each label</h3><div id="s4-bars"></div>
      <p class="cap">Each bar splits one model's labels across all tasks. A model with a longer DO part labels more tasks as doable by AI.</p></div>
    <div class="panel"><h3>Score gap by industry (title + first 500 characters)</h3>
      <table><thead><tr><th>Industry</th><th>n</th><th id="s4-gap-h"></th><th>Mean size of gap</th></tr></thead><tbody id="s4-ind"></tbody></table>
      <p class="cap">Gap = first model's score minus second model's score for the same posting. A positive mean gap means the first model scored that industry's postings higher on average. Groups with fewer than 5 postings are not given a number. Groups are small and no significance test was run, so these differences should not be read as real effects.</p></div>
  </div>
  <div class="takeaway"><span class="tk">Takeaway</span><p id="s4-take"></p></div>
</section>

<section class="screen" id="scr-5" aria-labelledby="h-5">
  <h2 id="h-5"><span class="step">5</span>How much text does the model see?</h2>
  <div class="toggle" role="group" aria-label="Text given to the models">
    <button type="button" id="s5-btn-title">Title only</button><button type="button" id="s5-btn-title_500">Title + first 500 characters</button><button type="button" id="s5-btn-full">Full text</button>
  </div>
  <div class="cols">
    <div class="panel"><h3 id="s5-h"></h3><dl class="stats" id="s5-stats"></dl>
      <p class="cap">The same postings under each setting. Only the amount of text given to the models changes.</p></div>
    <div class="panel"><h3 id="s5-plot-h"></h3>
      <div class="plotwrap"><div class="yaxis" id="s5-yaxis"></div><div id="s5-plot"></div><div class="xaxis" id="s5-xaxis"></div></div>
      <p class="cap">Each square is one pair of scores. The number in a dot is how many postings got that pair. Dots on the dashed diagonal are postings where both models gave the same total.</p></div>
  </div>
  <div class="panel"><h3>Does each model's own score change between settings?</h3>
    <table><thead><tr><th>Model</th><th>Settings compared</th><th>Same score</th><th>Mean change (points)</th></tr></thead><tbody id="s5-cross"></tbody></table>
    <p class="cap">Same score: share of postings where the model gave the identical score under both settings. Mean change: average size of the difference, in points out of 12.</p></div>
  <p class="caveat">Caveat: task lists are extracted separately for each setting, so a change can come from the task list changing as well as from the amount of text. The extractor is the same model as rater A.</p>
  <div class="takeaway"><span class="tk">Takeaway</span><p id="s5-take"></p></div>
</section>

<section class="screen" id="scr-6" aria-labelledby="h-6">
  <h2 id="h-6"><span class="step">6</span>Under the hood, and limits</h2>
  <div class="panel" id="s6-limits-block"><h3>Limits</h3><ul class="limits" id="s6-limits"></ul></div>
  <div class="panel" id="s6-log-block"><h3>Stored call log (replayed, not live)</h3>
    <p id="s6-sum"></p>
    <div class="ticker" id="s6-ticker" aria-live="off"></div>
    <p class="muted small" id="s6-count"></p>
    <p id="s6-cost"></p>
    <p class="cap">Every rating on this page traces to a stored record of the call that produced it. Each line shows when the call was made, what it was for, which text setting it used and which model answered.</p></div>
  <p class="muted small versions" id="s6-versions"></p>
  <div class="takeaway"><span class="tk">Takeaway</span><p id="s6-take"></p></div>
</section>
</main>
<nav class="controls" aria-label="Demo controls">
  <button type="button" id="btn-back">◀ Back</button>
  <button type="button" id="btn-play">Pause</button>
  <button type="button" id="btn-next">Next ▶</button>
  <div class="dots" id="dots"></div>
  <div class="prog"><div class="prog-bar" id="prog-bar"></div></div>
  <button type="button" id="btn-cap" aria-pressed="true">Captions: on</button>
  <button type="button" id="btn-rec" aria-pressed="false">Recording mode: off</button>
</nav>
<footer class="foot"><span>Pilot data. Rules not locked.</span><span id="foot-built"></span></footer>
</div>
`;

// Pure text + timing helpers used by the page script. Self-contained ES5 (no DOM), so
// tests can evaluate this snippet on its own. Every number is computed in the page
// from the embedded data (labels, source keys, call records).
export const PAGE_TEXT_JS = String.raw`
  var SOURCE_TEXT = {
    research_import: "from a hand-collected set of company career pages (source research_import)",
    workday_import: "from Workday job boards (source workday_import)"
  };
  var SOURCE_ORDER = ["research_import", "workday_import"];
  function txtPct(x) { return (typeof x === "number" && isFinite(x)) ? x.toFixed(1) + "%" : "n/a"; }
  function txt2(x) { return (typeof x === "number" && isFinite(x)) ? x.toFixed(2) : "n/a"; }
  function txtScore(ls) { var s = 0; for (var i = 0; i < ls.length; i++) { s += ls[i] === "DO" ? 2 : ls[i] === "HELP" ? 1 : 0; } return s; }
  function txtPoints(g) { return g + (g === 1 ? " point" : " points"); }
  function txtSameCount(x) { var c = 0; for (var i = 0; i < x.a.length; i++) { if (x.a[i] === x.b[i]) { c++; } } return c; }

  // "N job postings from employer career pages: X from ..., Y from ...". Unknown keys show the raw key.
  function sourceText(postings) {
    var counts = Object.create(null), keys = [], i, k;
    for (i = 0; i < postings.length; i++) {
      k = String(postings[i].sourceKey);
      if (!counts[k]) { counts[k] = 0; keys.push(k); }
      counts[k]++;
    }
    var known = SOURCE_ORDER.filter(function (s) { return counts[s] > 0; });
    var other = keys.filter(function (s) { return SOURCE_ORDER.indexOf(s) < 0; }).sort();
    var parts = known.concat(other).map(function (s) {
      return counts[s] + " " + (SOURCE_TEXT[s] || ("from source " + s));
    });
    var n = postings.length;
    return n + (n === 1 ? " job posting" : " job postings") + " from employer career pages" + (parts.length ? ": " + parts.join(", ") : "") + ".";
  }

  // x = one posting's ratings at one setting: { a: [...], b: [...] }
  function takeawayS2(x, ra, rb) {
    var sa = txtScore(x.a), sb = txtScore(x.b);
    return "On this posting the two models gave the same label to " + txtSameCount(x) + " of 6 tasks. Score gap: " +
      txtPoints(Math.abs(sa - sb)) + " out of 12 (" + ra.label + " " + sa + ", " + rb.label + " " + sb + ").";
  }
  function takeawayS3(x) {
    return "Score gap: " + txtPoints(Math.abs(txtScore(x.a) - txtScore(x.b))) + " out of 12. The two models gave different labels on " +
      (6 - txtSameCount(x)) + " of 6 tasks.";
  }
  // R = numbers the page recomputed from the embedded labels (keys as in the self-check).
  function takeawayS4(R) {
    return "At title + first 500 characters, the two models gave the same label to " + R["title_500.agree"] + " of " +
      R["title_500.total"] + " tasks (" + txtPct(R["title_500.pctSame"]) + ") and the same total score to " +
      R["title_500.equalTotals"] + " of " + R.n + " postings.";
  }
  function takeawayS5(R) {
    var names = [["title", "title only"], ["title_500", "title + first 500 characters"], ["full", "full text"]];
    return "Same label, by setting: " + names.map(function (b) {
      return b[1] + " " + txtPct(R[b[0] + ".pctSame"]) + " (Cohen's kappa " + txt2(R[b[0] + ".kappa"]) + ")";
    }).join("; ") + ".";
  }
  function takeawayS6(nCalls) {
    return nCalls + (nCalls === 1 ? " stored call record is" : " stored call records are") + " linked to the ratings on this page.";
  }
  // Screen 5 auto-play: three equal parts of the screen's time, title -> title_500 -> full.
  function s5BasisAt(t, dur) {
    var order = ["title", "title_500", "full"];
    var i = Math.floor(t / (dur / 3));
    return order[Math.max(0, Math.min(2, i))];
  }
`;

// Page script. Plain ES5-style JS, no template literals. Inserts all data text with
// textContent only (never innerHTML/eval). Recomputes every headline number from the
// embedded labels with its own code and compares with the build-time numbers.
export const PAGE_JS = "\n(function () {\n  \"use strict\";\n" + PAGE_TEXT_JS + String.raw`
  var LABELS = ["DO", "HELP", "NONE"];
  var BASES = ["title", "title_500", "full"];
  var BASIS_NAME = { title: "Title only", title_500: "Title + first 500 characters", full: "Full text" };
  var MEANING = {
    DO: "AI could complete the task to an acceptable standard with only light human review.",
    HELP: "AI could not do it alone, but could cut a skilled worker's time by roughly half or more.",
    NONE: "Neither."
  };
  var PAIRS = [["title", "title_500"], ["title", "full"], ["title_500", "full"]];
  var NAMES = ["The question", "One posting", "Biggest disagreement", "Agreement", "How much text", "Under the hood"];
  var DURATIONS = [25, 45, 35, 45, 40, 35];
  var TICK = 0.25;
  var MIN_N = 5;

  function $(id) { var e = document.getElementById(id); if (!e) { throw new Error("missing element #" + id); } return e; }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) { e.className = cls; }
    if (text !== undefined && text !== null) { e.textContent = String(text); }
    return e;
  }
  function clear(e) { e.textContent = ""; }
  function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function isNum(x) { return typeof x === "number" && isFinite(x); }
  function pct(x) { return isNum(x) ? x.toFixed(1) + "%" : "n/a"; }
  function f2(x) { return isNum(x) ? x.toFixed(2) : "n/a"; }
  function signed(x) { return isNum(x) ? (x > 0 ? "+" : "") + x.toFixed(2) : "n/a"; }
  function chip(l) { return el("span", "chip chip-" + l, l); }
  function labelScore(ls) { var s = 0; for (var i = 0; i < ls.length; i++) { s += ls[i] === "DO" ? 2 : ls[i] === "HELP" ? 1 : 0; } return s; }
  function avg(xs) { if (!xs.length) { return null; } var s = 0; for (var i = 0; i < xs.length; i++) { s += xs[i]; } return s / xs.length; }
  function corr(x, y) {
    var n = x.length; if (n < 2) { return null; }
    var mx = avg(x), my = avg(y), sxy = 0, sxx = 0, syy = 0;
    for (var i = 0; i < n; i++) { var dx = x[i] - mx, dy = y[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
    if (sxx === 0 || syy === 0) { return null; }
    return sxy / Math.sqrt(sxx * syy);
  }
  function absGap(p) { var x = p.bases.title_500; return Math.abs(labelScore(x.a) - labelScore(x.b)); }

  // ── independent recompute from the raw labels ─────────────────────────────
  function recompute(D) {
    var P = D.postings, out = { n: P.length };
    BASES.forEach(function (b) {
      var A = [], B = [], sa = [], sb = [], eq = 0;
      P.forEach(function (p) {
        var x = p.bases[b];
        for (var i = 0; i < x.a.length; i++) { A.push(x.a[i]); B.push(x.b[i]); }
        var s1 = labelScore(x.a), s2 = labelScore(x.b);
        sa.push(s1); sb.push(s2); if (s1 === s2) { eq++; }
      });
      var N = A.length, ag = 0, ca = { DO: 0, HELP: 0, NONE: 0 }, cb = { DO: 0, HELP: 0, NONE: 0 };
      for (var i = 0; i < N; i++) { if (A[i] === B[i]) { ag++; } ca[A[i]]++; cb[B[i]]++; }
      var pe = 0;
      LABELS.forEach(function (k) { if (N) { pe += (ca[k] / N) * (cb[k] / N); } });
      out[b + ".agree"] = ag;
      out[b + ".total"] = N;
      out[b + ".pctSame"] = N ? (ag / N) * 100 : null;
      out[b + ".kappa"] = (N === 0 || pe === 1) ? null : (ag / N - pe) / (1 - pe);
      out[b + ".pearson"] = corr(sa, sb);
      out[b + ".meanA"] = avg(sa);
      out[b + ".meanB"] = avg(sb);
      out[b + ".equalTotals"] = eq;
      LABELS.forEach(function (k) { out[b + ".a." + k] = N ? ca[k] / N : 0; out[b + ".b." + k] = N ? cb[k] / N : 0; });
    });
    ["a", "b"].forEach(function (r) {
      PAIRS.forEach(function (pr) {
        var key = "cross." + r + "." + pr[0] + "." + pr[1];
        if (!P.length) { out[key + ".pctIdentical"] = null; out[key + ".meanAbsDiff"] = null; return; }
        var same = 0, sum = 0;
        P.forEach(function (p) {
          var s1 = labelScore(p.bases[pr[0]][r]), s2 = labelScore(p.bases[pr[1]][r]);
          if (s1 === s2) { same++; } sum += Math.abs(s1 - s2);
        });
        out[key + ".pctIdentical"] = (same / P.length) * 100;
        out[key + ".meanAbsDiff"] = sum / P.length;
      });
    });
    var groups = Object.create(null), order = [];
    P.forEach(function (p) {
      var k = p.industry === null ? "Not coded" : p.industry, x = p.bases.title_500;
      if (!groups[k]) { groups[k] = []; order.push(k); }
      groups[k].push(labelScore(x.a) - labelScore(x.b));
    });
    order.forEach(function (k) {
      var g = groups[k], few = g.length < MIN_N;
      out["ind." + k + ".n"] = g.length;
      out["ind." + k + ".meanGap"] = few ? null : avg(g);
      out["ind." + k + ".meanAbsGap"] = few ? null : avg(g.map(Math.abs));
    });
    var big = null, bg = -1;
    P.forEach(function (p) { var g = absGap(p); if (g > bg || (g === bg && p.id < big)) { big = p.id; bg = g; } });
    out.biggestId = big;
    var sorted = P.slice().sort(function (x, y) { return absGap(x) - absGap(y) || x.id - y.id; });
    out.medianId = P.length ? sorted[Math.floor((P.length - 1) / 2)].id : null;
    return out;
  }

  // Flatten the build-time metrics object (the numbers actually displayed) to the same keys.
  function flattenMetrics(M, n) {
    var out = { n: n };
    BASES.forEach(function (b) {
      var m = M.perBasis[b];
      out[b + ".agree"] = m.agree; out[b + ".total"] = m.total; out[b + ".pctSame"] = m.pctSame;
      out[b + ".kappa"] = m.kappa; out[b + ".pearson"] = m.pearson; out[b + ".meanA"] = m.meanA;
      out[b + ".meanB"] = m.meanB; out[b + ".equalTotals"] = m.equalTotals;
      LABELS.forEach(function (k) { out[b + ".a." + k] = m.sharesA[k]; out[b + ".b." + k] = m.sharesB[k]; });
    });
    M.cross.forEach(function (c) {
      var key = "cross." + c.rater + "." + c.from + "." + c.to;
      out[key + ".pctIdentical"] = c.pctIdentical; out[key + ".meanAbsDiff"] = c.meanAbsDiff;
    });
    M.industries.forEach(function (r) {
      out["ind." + r.industry + ".n"] = r.n; out["ind." + r.industry + ".meanGap"] = r.meanGap; out["ind." + r.industry + ".meanAbsGap"] = r.meanAbsGap;
    });
    out.biggestId = M.biggestId; out.medianId = M.medianId;
    return out;
  }

  function close(x, y) {
    if (x === null || y === null || x === undefined || y === undefined) { return x === y; }
    return Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x));
  }
  function compare(label, expected, got, probs) {
    var k;
    for (k in expected) { if (has(expected, k)) {
      if (!has(got, k)) { probs.push(label + ": missing " + k); }
      else if (!close(expected[k], got[k])) { probs.push(label + ": " + k + " is " + expected[k] + ", page computes " + got[k]); }
    } }
    for (k in got) { if (has(got, k) && !has(expected, k)) { probs.push(label + ": extra " + k); } }
  }
  function structure(D) {
    var probs = [];
    if (!D || !D.meta || !Array.isArray(D.postings) || !D.metrics || !D.check) { return ["data block is incomplete"]; }
    if (D.meta.n !== D.postings.length) { probs.push("posting count does not match"); }
    D.postings.forEach(function (p) {
      if (typeof p.text500 !== "string" || p.text500.length > 500) { probs.push("posting " + p.id + ": text longer than 500 characters"); }
      if (typeof p.sourceKey !== "string") { probs.push("posting " + p.id + ": no source key"); }
      BASES.forEach(function (b) {
        var x = p.bases && p.bases[b];
        if (!x) { probs.push("posting " + p.id + ": no " + b + " ratings"); return; }
        if (!Array.isArray(x.tasks) || x.tasks.length !== 6) { probs.push("posting " + p.id + " " + b + ": not 6 tasks"); }
        ["a", "b"].forEach(function (r) {
          var ls = x[r], ok = Array.isArray(ls) && ls.length === 6;
          if (ok) { ls.forEach(function (l) { if (LABELS.indexOf(l) < 0) { ok = false; } }); }
          if (!ok) { probs.push("posting " + p.id + " " + b + ": rater " + r + " does not have 6 valid labels"); return; }
          var stored = r === "a" ? x.scoreA : x.scoreB;
          if (labelScore(ls) !== stored) { probs.push("posting " + p.id + " " + b + ": rater " + r + " score does not match its labels"); }
        });
      });
    });
    return probs;
  }
  function runCheck(D) {
    var probs = structure(D);
    if (!probs.length) {
      var got = recompute(D);
      compare("build check block", D.check, got, probs);
      compare("displayed numbers", flattenMetrics(D.metrics, D.meta.n), got, probs);
    }
    return probs;
  }
  function setBadge(probs) {
    var b = $("badge"), d = $("checkdetail");
    if (!probs.length) {
      b.className = "badge ok";
      b.textContent = "Data check passed";
      b.title = "On opening, this page recomputed every number from the embedded labels and got the same values as the build. Every posting has 3 text settings × 2 models.";
      d.hidden = true;
    } else {
      b.className = "badge bad";
      b.textContent = "Data check FAILED, numbers may be wrong";
      b.title = probs.slice(0, 5).join("\n");
      d.hidden = false;
      clear(d);
      d.appendChild(el("strong", null, "Data check FAILED. First problems found: "));
      d.appendChild(el("span", null, probs.slice(0, 5).join("; ")));
    }
  }

  // ── state ────────────────────────────────────────────────────────────────
  var D = null, R = null, byId = {}, RA = null, RB = null, barLabels = [];
  var visible = [], cur = 0, playing = true, rec = false, animT = 0, autoT = 0;
  var s2Rows = [], s2Sel = -1, s2Manual = false, s4Shown = -1, s5Manual = false, s6Shown = -1;

  function postingCard(p, prefix) {
    $(prefix + "-title").textContent = p.title;
    $(prefix + "-meta").textContent = [p.employer, p.industry === null ? "Industry not coded" : p.industry, "Posting id " + p.id].join(" · ");
    $(prefix + "-text").textContent = p.text500 + (p.text500.length >= 500 ? " …" : "");
  }
  function scoreBox(cls, rater, labels, score) {
    var box = el("div", "scorebox " + cls);
    box.appendChild(el("div", "w", rater.label));
    box.appendChild(el("div", "v", score + " / 12"));
    var d = 0, h = 0; labels.forEach(function (l) { if (l === "DO") { d++; } else if (l === "HELP") { h++; } });
    box.appendChild(el("div", "w", "2 × " + d + " DO + " + h + " HELP"));
    return box;
  }
  function headlineText(b) {
    var m = D.metrics.perBasis[b];
    return "At " + BASIS_NAME[b].toLowerCase() + ", the two models gave the same label to " + m.agree + " of " + m.total +
      " tasks (" + pct(m.pctSame) + "). Cohen's kappa = " + f2(m.kappa) + ". Pearson r between the two models' posting scores = " +
      f2(m.pearson) + ". Mean score out of 12: " + RA.label + " " + f2(m.meanA) + ", " + RB.label + " " + f2(m.meanB) +
      ". Same total score on " + m.equalTotals + " of " + m.n + " postings.";
  }

  // ── screen 1 ─────────────────────────────────────────────────────────────
  function renderS1() {
    var n = D.meta.n, setup = $("s1-setup");
    clear(setup);
    [
      sourceText(D.postings),
      "Two AI models: " + RA.label + " (" + RA.model + ") and " + RB.label + " (" + RB.model + ").",
      "For each posting, " + RA.label + " first writes a list of six tasks the job involves. Both models then rate the same six tasks.",
      "Each task gets one label: DO, HELP or NONE.",
      "Score per posting = 2 × (number of DO) + 1 × (number of HELP), from 0 to 12.",
      "Each posting is run three times: title only, title + first 500 characters, and full text."
    ].forEach(function (t) { setup.appendChild(el("li", null, t)); });
    var scale = $("s1-scale"); clear(scale);
    [["DO", "2 points"], ["HELP", "1 point"], ["NONE", "0 points"]].forEach(function (x) {
      var d = el("div"); d.appendChild(chip(x[0])); d.appendChild(el("span", null, x[1] + ": " + MEANING[x[0]])); scale.appendChild(d);
    });
    $("s1-headline").textContent = n ? headlineText("title_500") : "No complete postings were found in the data.";
    $("s1-scope").textContent = "Postings shown: " + n + ". Earlier pilot postings left out: " + D.meta.excludedPilot +
      ". Postings dropped because a task list or rating was missing: " + D.meta.droppedIncomplete + ".";
  }

  // ── screen 2 ─────────────────────────────────────────────────────────────
  function renderS2() {
    var p = byId[D.metrics.medianId], x = p.bases.title_500;
    $("s2-why").textContent = "This posting was chosen by rule: its score gap between the two models is the median gap among the " +
      D.meta.n + " postings (at title + first 500 characters).";
    postingCard(p, "s2");
    $("s2-ha").textContent = RA.label; $("s2-hb").textContent = RB.label;
    var tb = $("s2-rows"); clear(tb); s2Rows = [];
    x.tasks.forEach(function (t, i) {
      var tr = el("tr", x.a[i] === x.b[i] ? "" : "diff");
      tr.appendChild(el("td", "num", i + 1));
      var td = el("td"), btn = el("button", "taskbtn", t);
      btn.type = "button";
      btn.addEventListener("click", function () { selectTask(i, true); });
      td.appendChild(btn); tr.appendChild(td);
      var ta = el("td"); ta.appendChild(chip(x.a[i])); tr.appendChild(ta);
      var tb2 = el("td"); tb2.appendChild(chip(x.b[i])); tr.appendChild(tb2);
      tb.appendChild(tr); s2Rows.push(tr);
    });
    var sc = $("s2-scores"); clear(sc);
    sc.appendChild(scoreBox("a", RA, x.a, x.scoreA));
    sc.appendChild(scoreBox("b", RB, x.b, x.scoreB));
    $("s2-take").textContent = takeawayS2(x, RA, RB);
    selectTask(-1, false);
  }
  function selectTask(i, manual) {
    if (manual) { s2Manual = true; }
    s2Sel = i;
    s2Rows.forEach(function (r, j) { r.classList.toggle("sel", j === i); });
    var box = $("s2-insp"); clear(box);
    if (i < 0) { box.appendChild(el("p", "muted", "Inspector: click any task to see both models' labels side by side.")); return; }
    var x = byId[D.metrics.medianId].bases.title_500;
    box.appendChild(el("h3", null, "Task " + (i + 1) + " of 6"));
    box.appendChild(el("p", "insp-task", x.tasks[i]));
    [["a", RA], ["b", RB]].forEach(function (pr) {
      var row = el("div", "insp-row"), l = x[pr[0]][i];
      row.appendChild(el("span", "who", pr[1].label)); row.appendChild(chip(l)); row.appendChild(el("span", null, MEANING[l]));
      box.appendChild(row);
    });
    box.appendChild(el("p", null, x.a[i] === x.b[i] ? "Both models gave the same label." : "The models gave different labels."));
    box.appendChild(el("p", "muted small", "The models returned labels only. No written reasons were stored, so none are shown."));
  }
  function autoS2(t) {
    if (s2Manual || t < 4) { return; }
    var k = Math.floor((t - 4) / 6);
    if (k < 6 && k !== s2Sel) { selectTask(k, false); }
  }

  // ── screen 3 ─────────────────────────────────────────────────────────────
  function renderS3() {
    var p = byId[D.metrics.biggestId], x = p.bases.title_500, diffs = 0;
    postingCard(p, "s3");
    var sc = $("s3-scores"); clear(sc);
    sc.appendChild(scoreBox("a", RA, x.a, x.scoreA));
    sc.appendChild(scoreBox("b", RB, x.b, x.scoreB));
    $("s3-ha").textContent = RA.label; $("s3-hb").textContent = RB.label;
    var tb = $("s3-rows"); clear(tb);
    x.tasks.forEach(function (t, i) {
      var same = x.a[i] === x.b[i]; if (!same) { diffs++; }
      var tr = el("tr", same ? "" : "diff");
      tr.appendChild(el("td", "num", i + 1)); tr.appendChild(el("td", null, t));
      var ta = el("td"); ta.appendChild(chip(x.a[i])); tr.appendChild(ta);
      var tb2 = el("td"); tb2.appendChild(chip(x.b[i])); tr.appendChild(tb2);
      tr.appendChild(el("td", null, same ? "same" : "different"));
      tb.appendChild(tr);
    });
    var g = Math.abs(x.scoreA - x.scoreB);
    $("s3-gap").textContent = "Gap: " + g + " points out of 12. Different labels on " + diffs + " of 6 tasks.";
    var ties = D.postings.filter(function (q) { return Math.abs(q.bases.title_500.scoreA - q.bases.title_500.scoreB) === g; }).length;
    $("s3-take").textContent = takeawayS3(x);
    $("s3-tie").textContent = ties > 1 ? ties + " postings share this gap. The one with the lowest posting id is shown." : "";
  }

  // ── screen 4 ─────────────────────────────────────────────────────────────
  // A bar label that does not fit inside its segment is hidden, not clipped
  // (the same percentages are in the text line under each bar).
  function fitBarLabels() {
    barLabels.forEach(function (x) {
      x[1].hidden = false;
      var need = x[1].offsetWidth, have = x[0].clientWidth;
      if (isNum(need) && isNum(have) && have > 0 && need + 4 > have) { x[1].hidden = true; }
    });
  }
  function bars(box, sA, sB) {
    clear(box); barLabels = [];
    [[RA, sA], [RB, sB]].forEach(function (pr) {
      var wrap = el("div", "barrow"), bar = el("div", "bar");
      wrap.appendChild(el("div", "barname", pr[0].label));
      LABELS.forEach(function (k) {
        var v = pr[1][k], seg = el("div", "seg seg-" + k);
        if (v >= 0.12) {
          var lab = el("span", "seglab", k + " " + Math.round(v * 100) + "%");
          seg.appendChild(lab);
          barLabels.push([seg, lab]);
        }
        seg.style.width = (v * 100) + "%";
        seg.title = k + ": " + pct(v * 100);
        bar.appendChild(seg);
      });
      wrap.appendChild(bar);
      wrap.appendChild(el("div", "barlegend", LABELS.map(function (k) { return k + " " + pct(pr[1][k] * 100); }).join("  ·  ")));
      box.appendChild(wrap);
    });
  }
  function renderS4() {
    var m = D.metrics.perBasis.title_500;
    bars($("s4-bars"), m.sharesA, m.sharesB);
    $("s4-gap-h").textContent = "Mean gap (" + RA.label + " − " + RB.label + ")";
    var tb = $("s4-ind"); clear(tb);
    D.metrics.industries.forEach(function (r) {
      var tr = el("tr");
      tr.appendChild(el("td", null, r.industry));
      tr.appendChild(el("td", null, r.n));
      if (r.tooFew) { var td = el("td", "muted", "too few to read (n < " + MIN_N + ")"); td.colSpan = 2; tr.appendChild(td); }
      else { tr.appendChild(el("td", null, signed(r.meanGap))); tr.appendChild(el("td", null, f2(r.meanAbsGap))); }
      tb.appendChild(tr);
    });
    $("s4-take").textContent = takeawayS4(R);
    s4Shown = -1;
  }
  function animS4(t) {
    var P = D.postings, N = P.length, step = Math.min(0.5, 30 / Math.max(1, N));
    var k = Math.min(N, Math.floor(t / step));
    if (k === s4Shown) { return; }
    s4Shown = k;
    var ag = 0, tot = 0, eq = 0;
    for (var i = 0; i < k; i++) {
      var x = P[i].bases.title_500;
      for (var j = 0; j < 6; j++) { if (x.a[j] === x.b[j]) { ag++; } }
      tot += 6; if (x.scoreA === x.scoreB) { eq++; }
    }
    var share = tot ? (ag / tot) * 100 : 0;
    $("s4-fill").style.width = share + "%";
    $("s4-meter").setAttribute("aria-label", "Same label so far: " + pct(share));
    $("s4-count").textContent = "Postings replayed: " + k + " of " + N;
    $("s4-meter-text").textContent = tot ? "Same label so far: " + ag + " of " + tot + " tasks (" + pct(share) + "). Same total score so far: " + eq + " of " + k + " postings." : "Starting the replay…";
    if (k > 0) {
      var p = P[k - 1], y = p.bases.title_500;
      $("s4-current").textContent = "Latest: " + p.title + " · " + RA.label + " " + y.scoreA + ", " + RB.label + " " + y.scoreB;
    } else { $("s4-current").textContent = ""; }
  }

  // ── screen 5 ─────────────────────────────────────────────────────────────
  function setBasis(b, manual) {
    if (manual) { s5Manual = true; }
    BASES.forEach(function (x) {
      var btn = $("s5-btn-" + x);
      btn.classList.toggle("on", x === b);
      btn.setAttribute("aria-pressed", x === b ? "true" : "false");
    });
    var m = D.metrics.perBasis[b];
    $("s5-h").textContent = "Agreement at: " + BASIS_NAME[b];
    var dl = $("s5-stats"); clear(dl);
    [
      ["Same label", m.agree + " of " + m.total + " tasks (" + pct(m.pctSame) + ")"],
      ["Cohen's kappa", f2(m.kappa)],
      ["Pearson r, posting scores", f2(m.pearson)],
      ["Mean score, " + RA.label, f2(m.meanA)],
      ["Mean score, " + RB.label, f2(m.meanB)],
      ["Same total score", m.equalTotals + " of " + m.n + " postings"]
    ].forEach(function (r) { dl.appendChild(el("dt", null, r[0])); dl.appendChild(el("dd", null, r[1])); });
    $("s5-plot-h").textContent = RA.label + " score vs " + RB.label + " score · " + BASIS_NAME[b];
    plot(b);
  }
  function plot(b) {
    var box = $("s5-plot"), counts = Object.create(null), max = 1;
    clear(box);
    D.postings.forEach(function (p) {
      var k = p.bases[b].scoreA + "," + p.bases[b].scoreB;
      counts[k] = (counts[k] || 0) + 1; if (counts[k] > max) { max = counts[k]; }
    });
    var grid = el("div", "grid");
    for (var y = 12; y >= 0; y--) {
      grid.appendChild(el("div", "ylab", y));
      for (var x = 0; x <= 12; x++) {
        var c = counts[x + "," + y] || 0, cell = el("div", "cell" + (x === y ? " diag" : ""));
        if (c) {
          var d = el("div", "dot", c > 1 ? c : ""), size = 35 + 60 * Math.sqrt(c / max);
          d.style.width = size + "%"; d.style.height = size + "%";
          cell.appendChild(d);
          cell.title = RA.label + " " + x + ", " + RB.label + " " + y + ": " + c + (c === 1 ? " posting" : " postings");
        }
        grid.appendChild(cell);
      }
    }
    grid.appendChild(el("div", "ylab", ""));
    for (var z = 0; z <= 12; z++) { grid.appendChild(el("div", "xlab", z)); }
    box.appendChild(grid);
  }
  function renderS5() {
    BASES.forEach(function (b) { $("s5-btn-" + b).addEventListener("click", function () { setBasis(b, true); }); });
    $("s5-yaxis").textContent = RB.label + " score →";
    $("s5-xaxis").textContent = RA.label + " score →";
    var tb = $("s5-cross"); clear(tb);
    D.metrics.cross.forEach(function (c) {
      var tr = el("tr");
      tr.appendChild(el("td", null, c.rater === "a" ? RA.label : RB.label));
      tr.appendChild(el("td", null, BASIS_NAME[c.from] + " vs " + BASIS_NAME[c.to]));
      tr.appendChild(el("td", null, pct(c.pctIdentical)));
      tr.appendChild(el("td", null, f2(c.meanAbsDiff)));
      tb.appendChild(tr);
    });
    $("s5-take").textContent = takeawayS5(R);
  }
  function autoS5(t) {
    if (s5Manual) { return; }
    var want = s5BasisAt(t, DURATIONS[4]);
    if ($("s5-btn-" + want).getAttribute("aria-pressed") !== "true") { setBasis(want, false); }
  }

  // ── screen 6 ─────────────────────────────────────────────────────────────
  function when(iso) { var s = String(iso); return /Z$/.test(s) ? s.slice(0, 19).replace("T", " ") + " UTC" : s; }
  function tickLine(c) {
    var what = c.purpose === "extract" ? "extract 6 tasks" : c.purpose === "rate" ? "rate 6 tasks" : c.purpose;
    return when(c.t) + "  ·  " + what + "  ·  " + BASIS_NAME[c.basis] + "  ·  " + c.model + (c.ok ? "" : "  ·  failed");
  }
  function renderS6() {
    var calls = D.calls, ext = 0, rate = 0;
    calls.forEach(function (c) { if (c.purpose === "extract") { ext++; } else if (c.purpose === "rate") { rate++; } });
    $("s6-sum").textContent = calls.length + " stored call records are linked to these ratings: " + ext + " task-list extractions and " + rate + " ratings.";
    var c = D.cost, t;
    if (c.callsFound === 0) { t = "No call records were found for these ratings, so no cost is shown."; }
    else if (c.callsWithCost === c.callsLinked) {
      t = "Recorded cost of these " + c.callsLinked + " calls: US$" + c.sumUsd.toFixed(4) + ". Failed or retried attempts that did not produce a stored rating are not linked and not included.";
    } else {
      t = "Cost was recorded for " + c.callsWithCost + " of the " + c.callsLinked + " linked calls; those add up to US$" + c.sumUsd.toFixed(4) + ". The cost of the other calls is not known.";
    }
    $("s6-cost").textContent = t;
    $("s6-take").textContent = takeawayS6(calls.length);
    var ul = $("s6-limits"); clear(ul);
    [
      "Pilot of " + D.meta.n + " postings.",
      "The rating rubric and the cut-offs between exposure levels are not locked.",
      "Both models were run with reasoning turned off.",
      "The model that writes the task list (" + RA.model + ") is the same model as rater A (" + RA.label + ").",
      "Task lists differ between the three text settings, because they are extracted separately for each setting.",
      "The sample is stratified from employer career-page postings (sources on screen 1). It is not a random sample of all jobs.",
      "The " + D.meta.excludedPilot + " earlier pilot postings (single employer) are excluded.",
      D.meta.droppedIncomplete + " postings were dropped because a task list or rating was missing.",
      "Each model rated each task list once. Repeat ratings are not shown."
    ].forEach(function (s) { ul.appendChild(el("li", null, s)); });
    var v = D.meta.promptVersions;
    $("s6-versions").textContent = "Prompt versions (first 8 characters of a hash of each prompt file): extract title " + v.title +
      ", extract title + 500 " + v.title_500 + ", extract full " + v.full + ", rate " + v.rate + ". Page built " + when(D.meta.builtAt) + ".";
    s6Shown = -1;
  }
  function animS6(t) {
    var calls = D.calls, k;
    if (rec) { k = Math.min(calls.length, 12); }
    else { var per = Math.max(0.03, 28 / Math.max(1, calls.length)); k = Math.min(calls.length, Math.floor(t / per) + 1); }
    if (k === s6Shown) { return; }
    s6Shown = k;
    var box = $("s6-ticker"); clear(box);
    for (var i = Math.max(0, k - 12); i < k; i++) { box.appendChild(el("div", "tick" + (i === k - 1 && !rec ? " new" : ""), tickLine(calls[i]))); }
    $("s6-count").textContent = rec ? "Recording mode: ticker paused. Showing the first " + k + " of " + calls.length + " records." : "Record " + k + " of " + calls.length;
  }

  // ── navigation ───────────────────────────────────────────────────────────
  var SCREENS = [
    { id: "scr-1" },
    { id: "scr-2", enter: function () { s2Manual = false; selectTask(-1, false); }, auto: autoS2 },
    { id: "scr-3" },
    { id: "scr-4", enter: function () { s4Shown = -1; fitBarLabels(); }, anim: animS4 },
    { id: "scr-5", enter: function () { s5Manual = false; setBasis("title", false); }, auto: autoS5 },
    { id: "scr-6", enter: function () { s6Shown = -1; }, anim: animS6 }
  ];
  SCREENS.forEach(function (s, i) { s.idx = i; });

  function go(i) {
    if (i < 0 || i >= visible.length) { return; }
    cur = i; animT = 0; autoT = 0;
    SCREENS.forEach(function (s) { $(s.id).classList.remove("on"); });
    var s = visible[cur];
    $(s.id).classList.add("on");
    var dots = $("dots").children || [];
    for (var j = 0; j < dots.length; j++) {
      dots[j].classList.toggle("on", j === cur);
      if (j === cur) { dots[j].setAttribute("aria-current", "step"); } else { dots[j].removeAttribute("aria-current"); }
    }
    $("btn-back").disabled = cur === 0;
    $("btn-next").disabled = cur === visible.length - 1;
    $("prog-bar").style.width = "0%";
    if (s.enter) { s.enter(); }
    if (s.anim) { s.anim(0); }
  }
  function setPlaying(on) {
    playing = on && !rec;
    $("btn-play").textContent = playing ? "Pause" : "Play";
    $("btn-play").setAttribute("aria-pressed", playing ? "true" : "false");
  }
  function tick() {
    var s = visible[cur];
    animT += TICK;
    if (s.anim) { s.anim(animT); }
    if (!playing || rec) { return; }
    autoT += TICK;
    if (s.auto) { s.auto(autoT); }
    var dur = DURATIONS[s.idx];
    $("prog-bar").style.width = Math.min(100, (autoT / dur) * 100) + "%";
    if (autoT >= dur) { if (cur < visible.length - 1) { go(cur + 1); } else { setPlaying(false); } }
  }
  function wireControls() {
    var dots = $("dots"); clear(dots);
    visible.forEach(function (s, i) {
      var b = el("button", null, i + 1);
      b.type = "button";
      b.title = NAMES[s.idx];
      b.setAttribute("aria-label", "Screen " + (i + 1) + ": " + NAMES[s.idx]);
      b.addEventListener("click", function () { go(i); });
      dots.appendChild(b);
    });
    $("btn-back").addEventListener("click", function () { go(cur - 1); });
    $("btn-next").addEventListener("click", function () { go(cur + 1); });
    $("btn-play").addEventListener("click", function () {
      if (!playing && cur === visible.length - 1 && autoT >= DURATIONS[visible[cur].idx]) { go(0); }
      setPlaying(!playing);
    });
    $("btn-cap").addEventListener("click", function () {
      var off = document.body.classList.toggle("nocap");
      $("btn-cap").textContent = off ? "Captions: off" : "Captions: on";
      $("btn-cap").setAttribute("aria-pressed", off ? "false" : "true");
    });
    $("btn-rec").addEventListener("click", function () {
      rec = !rec;
      document.body.classList.toggle("rec", rec);
      $("btn-rec").textContent = rec ? "Recording mode: on" : "Recording mode: off";
      $("btn-rec").setAttribute("aria-pressed", rec ? "true" : "false");
      $("btn-play").disabled = rec;
      setPlaying(false);
      s6Shown = -1;
      var s = visible[cur]; if (s.anim) { s.anim(animT); }
      if (s.id === "scr-4") { fitBarLabels(); }
    });
    if (typeof window !== "undefined" && window.addEventListener) {
      window.addEventListener("resize", function () { if (visible[cur] && visible[cur].id === "scr-4") { fitBarLabels(); } });
    }
    $("s4-replay").addEventListener("click", function () { animT = 0; s4Shown = -1; animS4(0); });
    document.addEventListener("keydown", function (e) {
      if (e.altKey || e.ctrlKey || e.metaKey) { return; }
      if (e.key === "ArrowRight") { go(cur + 1); e.preventDefault(); }
      else if (e.key === "ArrowLeft") { go(cur - 1); e.preventDefault(); }
    });
  }

  // ── start ────────────────────────────────────────────────────────────────
  $("app").hidden = false;
  try { D = JSON.parse($("demo-data").textContent); }
  catch (e) { setBadge(["the embedded data could not be read"]); return; }
  var probs = runCheck(D);
  setBadge(probs);
  if (!(D && D.meta && D.meta.raters && Array.isArray(D.postings) && D.metrics && D.metrics.perBasis)) { return; }
  RA = D.meta.raters.a; RB = D.meta.raters.b;
  D.postings.forEach(function (p) { byId[p.id] = p; });
  $("foot-built").textContent = "Replay of stored ratings. Built " + when(D.meta.builtAt) + ".";
  try {
    R = recompute(D);
    if (D.postings.length === 0) {
      visible = [SCREENS[0]];
      renderS1();
    } else {
      var missingBasis = BASES.some(function (b) { return !D.metrics.perBasis[b]; });
      visible = SCREENS.filter(function (s) { return !(missingBasis && s.id === "scr-5"); });
      renderS1(); renderS2(); renderS3(); renderS4(); if (!missingBasis) { renderS5(); } renderS6();
    }
  } catch (e) {
    setBadge(probs.concat(["the page could not draw the data"]));
    visible = [SCREENS[0]];
  }
  SCREENS.forEach(function (s) { if (visible.indexOf(s) < 0) { $(s.id).hidden = true; } });
  wireControls();
  setPlaying(true);
  go(0);
  setInterval(tick, TICK * 1000);
})();
`;

export function renderDemoHtml(data: DemoData): string {
  const json = escapeJsonForScript(data);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link rel="icon" href="data:,">
<title>Do two AI models agree? Replay of stored ratings (pilot)</title>
<style>${CSS}</style>
</head>
<body>${BODY}
<script type="application/json" id="demo-data">${json}</script>
<script>${PAGE_JS}</script>
</body>
</html>
`;
}

// Final guard before writing: no literal URLs, no raw_response, posting text capped.
export function assertSafePage(html: string, data: DemoData): void {
  if (/https?:\/\//i.test(html)) throw new Error("page contains an http:// or https:// string");
  if (html.includes("raw_response")) throw new Error("page mentions raw_response");
  for (const p of data.postings) {
    if (p.text500.length > TEXT_CHARS) throw new Error(`posting ${p.id}: embedded text over ${TEXT_CHARS} characters`);
  }
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  const opts: DemoOptions = {
    raterA: { model: MODELS.raterA, label: "Claude" },
    raterB: { model: MODELS.raterB, label: "OpenAI" },
    minTitle500TaskSetId: MIN_TITLE500_TASK_SET_ID,
    promptVersions: {
      title: loadPrompt("extract_title.txt").version,
      title_500: loadPrompt("extract_title500.txt").version,
      full: loadPrompt("extract_full.txt").version,
      rate: loadPrompt("rate.txt").version,
    },
    builtAt: new Date().toISOString(),
  };

  let db;
  try {
    db = getLocalDb();
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }

  try {
    const rows = await readDemoRows(db, opts);
    const { data, dropped } = buildDemoData(rows, opts);
    const html = renderDemoHtml(data);
    assertSafePage(html, data);

    const here = dirname(fileURLToPath(import.meta.url));
    const outPath = resolve(here, "..", "..", "exports", "demo.html");
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, html, "utf8");

    // Counts and ids only. No posting text, no secrets.
    console.log(`Postings with a current title_500 task set: ${rows.postings.length}`);
    console.log(`Excluded (pilot task sets below ${opts.minTitle500TaskSetId}): ${data.meta.excludedPilot}`);
    console.log(`Dropped (incomplete): ${dropped.length}`);
    for (const d of dropped) console.log(`  posting ${d.id}: ${d.reason}`);
    console.log(`Included: ${data.meta.n}`);
    const bySource = new Map<string, number>();
    for (const p of data.postings) bySource.set(p.sourceKey, (bySource.get(p.sourceKey) ?? 0) + 1);
    console.log(`Included by source_key: ${[...bySource].map(([k, c]) => `${k} ${c}`).join(", ") || "none"}`);
    console.log(`Call records linked: ${data.cost.callsLinked}, found: ${data.cost.callsFound}, with cost: ${data.cost.callsWithCost}`);
    console.log(`Biggest-gap posting id: ${data.metrics.biggestId}; median-gap posting id: ${data.metrics.medianId}`);
    console.log(`Wrote ${outPath} (${Buffer.byteLength(html, "utf8")} bytes)`);
    return data.meta.n === 0 ? 1 : 0;
  } catch (e) {
    console.error(`Build failed: ${(e as Error).message}`);
    return 1;
  } finally {
    await db.close();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exit(await main());
}
