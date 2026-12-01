// TEMPORARY local pipeline runner. Remove before the final demo (ticket 10).
//
// Usage (from web/):
//   npm run local-run -- --mode fit --profile 1 --limit 5
//     (dry-run: shows what would be processed)
//   npm run local-run -- --mode fit --profile 1 --limit 5 --yes
//     (runs the pipeline)
//   npm run local-run -- --mode fit --profile-file ../data/profile_v1.txt --limit 5 --yes
//     (loads profile from file, inserts or reuses existing row, then runs)
//   npm run local-run -- --mode exposure --basis title_500 --limit 5 --yes
//   npm run local-run -- --mode fit --profile 1 --limit 100 --force-large --yes
//   npm run local-run -- --status
//     (read-only: per-basis task_set / rating counts, no API calls)
//
// Guards:
//   --limit > 10 requires --force-large.
//   Without --yes the script always exits after the dry-run summary.
//   --profile and --profile-file are mutually exclusive.
//
// Env vars:
//   LOCAL_DATABASE_URL — Postgres connection string
//   ANTHROPIC_API_KEY  — required for all modes (extractTasks + scoreFit use Anthropic)
//   OPENAI_API_KEY     — required for exposure mode (raterB is OpenAI)
//
// Never prints or logs any API key, connection string, or profile text.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { getLocalDb, type LocalDb } from "./db.js";
import {
  extractTasks,
  rateTasks,
  scoreFit,
  planExposureRun,
  type PipelinePosting,
  type InputBasis,
} from "../../netlify/functions/_lib/pipeline.js";
import { loadPrompt } from "../../netlify/functions/_lib/prompts.js";
import { MODELS, estimateCostUsd } from "../../netlify/functions/_lib/models.js";

// ── arg parsing ───────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);

function flag(name: string): boolean {
  return argv.includes(name);
}
function opt(name: string): string | null {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : null;
}

const mode = opt("--mode") as "fit" | "exposure" | null;
const basisArg = opt("--basis") as InputBasis | null;
const limitArg = opt("--limit");
const profileArg = opt("--profile");
const profileFileArg = opt("--profile-file");
const withYes = flag("--yes");
const forceLarge = flag("--force-large");
const withStatus = flag("--status");

// --status is read-only and bypasses mode validation.
if (!withStatus) {
  if (!mode || !["fit", "exposure"].includes(mode)) {
    console.error(
      "Usage: --mode fit|exposure\n" +
      "       [--profile <id> | --profile-file <path>]  (fit mode: exactly one required)\n" +
      "       [--basis title|title_500|full]  (exposure mode)\n" +
      "       [--limit N] [--force-large] [--yes]\n" +
      "       --status  (read-only per-basis counts, no API calls)"
    );
    process.exit(2);
  }
  if (mode === "exposure" && basisArg && !["title", "title_500", "full"].includes(basisArg)) {
    console.error("--basis must be title, title_500, or full");
    process.exit(2);
  }
  if (mode === "fit" && !profileArg && !profileFileArg) {
    console.error("--mode fit requires --profile <id> or --profile-file <path>");
    process.exit(2);
  }
  if (mode === "fit" && profileArg && profileFileArg) {
    console.error("--profile and --profile-file are mutually exclusive");
    process.exit(2);
  }
}

const basis: InputBasis = basisArg ?? "title_500";
const limit = limitArg ? Number.parseInt(limitArg, 10) : 10;
const profileIdArg = profileArg ? Number.parseInt(profileArg, 10) : null;

if (!withStatus) {
  if (!Number.isFinite(limit) || limit <= 0) {
    console.error("--limit must be a positive integer");
    process.exit(2);
  }
  if (limit > 10 && !forceLarge) {
    console.error(`--limit ${limit} exceeds the default safety cap of 10. Add --force-large to proceed.`);
    process.exit(2);
  }
}

// ── helpers ───────────────────────────────────────────────────────────────────

function sanitize(msg: string): string {
  return msg
    .replace(/sk-ant-[A-Za-z0-9_\-]{8,}/g, "sk-ant-***")
    .replace(/sk-[A-Za-z0-9_\-]{8,}/g, "sk-***")
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgres://***")
    .slice(0, 300);
}

function line(label: string, value: string, pad = 32): string {
  return `  ${label.padEnd(pad, ".")} ${value}`;
}

// ── profile resolution ────────────────────────────────────────────────────────

interface ResolvedProfile {
  id: number;
  label: string;
  body_text: string;
}

async function resolveProfile(db: LocalDb): Promise<ResolvedProfile | null> {
  if (profileFileArg) {
    let bodyText: string;
    try {
      bodyText = readFileSync(profileFileArg, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Cannot read profile file: ${msg}`);
      return null;
    }

    const existing = (await db.sql`
      SELECT id, label FROM profiles
      WHERE user_id = 'owner' AND body_text = ${bodyText}
      LIMIT 1
    `) as Array<{ id: number; label: string }>;

    if (existing.length > 0) {
      console.log(`  Profile: id=${existing[0].id} label="${existing[0].label}" (reused, ${bodyText.length} chars)`);
      return { id: existing[0].id, label: existing[0].label, body_text: bodyText };
    }

    const label = basename(profileFileArg).replace(/\.[^.]+$/, "") || "profile";
    const inserted = (await db.sql`
      INSERT INTO profiles (label, body_text) VALUES (${label}, ${bodyText}) RETURNING id
    `) as Array<{ id: number }>;
    console.log(`  Profile: id=${inserted[0].id} label="${label}" (new, ${bodyText.length} chars)`);
    return { id: inserted[0].id, label, body_text: bodyText };
  }

  const rows = (await db.sql`
    SELECT id, label, body_text FROM profiles WHERE id = ${profileIdArg!} LIMIT 1
  `) as Array<{ id: number; label: string; body_text: string }>;

  if (rows.length === 0) {
    console.error(`Profile id=${profileIdArg} not found`);
    return null;
  }
  return rows[0];
}

// ── status report (--status) ──────────────────────────────────────────────────

async function printStatus(db: LocalDb): Promise<void> {
  const raterA = MODELS.raterA;
  const raterB = MODELS.raterB;
  const ratePromptVersion = loadPrompt("rate.txt").version;
  const bases: InputBasis[] = ["title", "title_500", "full"];
  const promptFiles: Record<InputBasis, string> = {
    title:     "extract_title.txt",
    title_500: "extract_title500.txt",
    full:      "extract_full.txt",
  };

  console.log(`Exposure status  (rate prompt v${ratePromptVersion})\n`);
  console.log(
    "  " + "basis".padEnd(12) +
    "task_sets".padStart(10) +
    "both_rated".padStart(12) +
    "one_rated".padStart(10) +
    "none_rated".padStart(11)
  );
  console.log("  " + "-".repeat(55));

  for (const b of bases) {
    const extractVersion = loadPrompt(promptFiles[b]).version;
    const rows = (await db.sql`
      SELECT
        COUNT(*)::int AS total,
        COUNT(CASE WHEN rated_count = 2 THEN 1 END)::int AS both_rated,
        COUNT(CASE WHEN rated_count = 1 THEN 1 END)::int AS one_rated,
        COUNT(CASE WHEN rated_count = 0 THEN 1 END)::int AS none_rated
      FROM (
        SELECT
          ts.id,
          (
            SELECT COUNT(*) FROM exposure_ratings er
            WHERE er.task_set_id  = ts.id
              AND (er.rater_model = ${raterA} OR er.rater_model = ${raterB})
              AND er.prompt_version = ${ratePromptVersion}
              AND er.repeat_index  = 1
          )::int AS rated_count
        FROM task_sets ts
        WHERE ts.input_basis    = ${b}
          AND ts.prompt_version = ${extractVersion}
      ) sub
    `) as Array<{ total: number; both_rated: number; one_rated: number; none_rated: number }>;

    const r = rows[0] ?? { total: 0, both_rated: 0, one_rated: 0, none_rated: 0 };
    console.log(
      "  " + b.padEnd(12) +
      String(r.total).padStart(10) +
      String(r.both_rated).padStart(12) +
      String(r.one_rated).padStart(10) +
      String(r.none_rated).padStart(11)
    );
  }
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  let db: LocalDb;
  try {
    db = getLocalDb();
  } catch (err) {
    console.error(sanitize(err instanceof Error ? err.message : String(err)));
    return 1;
  }

  try {
    if (withStatus) {
      await printStatus(db);
      return 0;
    }
    if (mode === "fit") {
      return await runFit(db);
    }
    return await runExposure(db);
  } finally {
    await db.close();
  }
}

async function runFit(db: LocalDb): Promise<number> {
  const fitPrompt = loadPrompt("fit.txt");
  const model = MODELS.fit;

  const profile = await resolveProfile(db);
  if (!profile) return 1;

  const total = (await db.sql`
    SELECT COUNT(*)::int AS n FROM postings
  `) as Array<{ n: number }>;

  const postings = (await db.sql`
    SELECT p.id, p.title, p.employer, p.location, p.description_text
    FROM postings p
    WHERE NOT EXISTS (
      SELECT 1 FROM fit_scores fs
      WHERE fs.posting_id    = p.id
        AND fs.profile_id    = ${profile.id}
        AND fs.model         = ${model}
        AND fs.prompt_version = ${fitPrompt.version}
    )
    ORDER BY p.id
    LIMIT ${limit}
  `) as PipelinePosting[];

  const totalInDb = total[0]?.n ?? 0;

  console.log(`Mode: fit`);
  console.log(line("Profile id / label", `${profile.id} "${profile.label}"`));
  console.log(line("Model", model));
  console.log(line("Prompt", `fit.txt @ v${fitPrompt.version}`));
  console.log(line("Total postings in DB", String(totalInDb)));
  console.log(line("Postings needing fit score", `${postings.length} (capped at ${limit})`));
  console.log(line("Estimated LLM calls", String(postings.length)));

  if (postings.length === 0) {
    console.log("Nothing to do.");
    return 0;
  }
  if (!withYes) {
    console.log("\nRe-run with --yes to proceed.");
    return 0;
  }

  let done = 0;
  let errors = 0;

  for (const posting of postings) {
    const res = await scoreFit(db, posting, profile.id, profile.body_text);
    if (res.kind === "ok") {
      const tag = res.fromCache ? "(cached)" : "";
      console.log(`  [${posting.id}] score=${res.score} cat=${res.category} ${tag}`);
      done++;
    } else if (res.kind === "stopped_cap") {
      console.log(`  stopped_cap: today=$${res.todayCostUsd.toFixed(4)} cap=$${res.dailyCapUsd.toFixed(4)}`);
      break;
    } else {
      console.log(`  [${posting.id}] ERROR: ${sanitize(res.error)}`);
      errors++;
    }
  }

  const costRows = (await db.sql`
    SELECT COALESCE(SUM(cost_usd), 0) AS total
    FROM llm_calls
    WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'America/Toronto')
                          AT TIME ZONE 'America/Toronto')
      AND purpose = 'fit'
  `) as Array<{ total: string }>;
  const costUsd = Number(costRows[0]?.total ?? 0);

  console.log(`\nDone: ${done}/${postings.length} processed, ${errors} errors, today fit cost ~$${costUsd.toFixed(4)}`);
  return errors > 0 ? 1 : 0;
}

async function runExposure(db: LocalDb): Promise<number> {
  const extractPromptFile =
    basis === "title" ? "extract_title.txt" :
    basis === "full"  ? "extract_full.txt"  :
                        "extract_title500.txt";
  const extractPrompt = loadPrompt(extractPromptFile);
  const ratePrompt = loadPrompt("rate.txt");

  const { incomplete, untouched, totalInDb } = await planExposureRun(
    db, basis, extractPrompt.version, ratePrompt.version, limit
  );

  // ── cost estimate ──
  // Rough figures: extract ~800 input / 256 output tokens; rate ~400 / 256.
  const nExtract = untouched.length;
  const nRateIncomplete = incomplete.reduce((s, p) => s + p.missingRaters.length, 0);
  const nRateUntouched  = untouched.length * 2;
  const nRateA = incomplete.filter(p => p.missingRaters.includes(MODELS.raterA)).length + untouched.length;
  const nRateB = incomplete.filter(p => p.missingRaters.includes(MODELS.raterB)).length + untouched.length;
  const estCost =
    (estimateCostUsd(MODELS.fit,    800, 256) ?? 0) * nExtract +
    (estimateCostUsd(MODELS.raterA, 400, 256) ?? 0) * nRateA +
    (estimateCostUsd(MODELS.raterB, 400, 256) ?? 0) * nRateB;
  const totalWork = incomplete.length + untouched.length;

  console.log(`Mode: exposure`);
  console.log(line("Basis", basis));
  console.log(line("Extract model", MODELS.fit));
  console.log(line("Rater A", MODELS.raterA));
  console.log(line("Rater B", MODELS.raterB));
  console.log(line("Extract prompt", `${extractPrompt.name} @ v${extractPrompt.version}`));
  console.log(line("Rate prompt", `rate.txt @ v${ratePrompt.version}`));
  console.log(line("Total postings in DB", String(totalInDb)));
  console.log(line("Postings needing extraction", `${nExtract} (capped at ${limit})`));
  console.log(line("Postings needing rating only", String(incomplete.length)));
  if (incomplete.length > 0) {
    for (const p of incomplete) {
      console.log(`    [${p.posting.id}] missing: ${p.missingRaters.join(", ")}`);
    }
  }
  console.log(line("Estimated LLM calls",
    `${nExtract + nRateIncomplete + nRateUntouched} (${nExtract} extract + ${nRateIncomplete + nRateUntouched} rate)`));
  console.log(line("Approx cost (~800in/256out extract,", `$${estCost.toFixed(5)}`));
  console.log(line("  ~400in/256out rate)", "(rough estimate)"));

  if (totalWork === 0) {
    console.log("Nothing to do.");
    return 0;
  }
  if (!withYes) {
    console.log("\nRe-run with --yes to proceed.");
    return 0;
  }

  let done = 0;
  let errors = 0;

  // Phase 1: postings with existing task_set but incomplete ratings.
  for (const { posting, taskSetId } of incomplete) {
    const rateRes = await rateTasks(db, taskSetId);
    if (rateRes.kind === "stopped_cap") {
      console.log(`  stopped_cap: today=$${rateRes.todayCostUsd.toFixed(4)} cap=$${rateRes.dailyCapUsd.toFixed(4)}`);
      break;
    }
    if (rateRes.kind === "error") {
      console.log(`  [${posting.id}] rate ERROR: ${sanitize(rateRes.error)}`);
      errors++;
      continue;
    }
    const scores = rateRes.ratings.map(r => `${r.raterModel.split("-")[0]}=${r.score}${r.fromCache ? "©" : ""}`).join(" ");
    console.log(`  [${posting.id}] ts=${taskSetId} (rating only) ${scores}`);
    done++;
  }

  // Phase 2: untouched postings (need extraction then rating).
  for (const posting of untouched) {
    const extRes = await extractTasks(db, posting, basis);
    if (extRes.kind === "stopped_cap") {
      console.log(`  stopped_cap: today=$${extRes.todayCostUsd.toFixed(4)} cap=$${extRes.dailyCapUsd.toFixed(4)}`);
      break;
    }
    if (extRes.kind === "error") {
      console.log(`  [${posting.id}] extract ERROR: ${sanitize(extRes.error)}`);
      errors++;
      continue;
    }

    const rateRes = await rateTasks(db, extRes.taskSetId);
    if (rateRes.kind === "stopped_cap") {
      console.log(`  stopped_cap: today=$${rateRes.todayCostUsd.toFixed(4)} cap=$${rateRes.dailyCapUsd.toFixed(4)}`);
      break;
    }
    if (rateRes.kind === "error") {
      console.log(`  [${posting.id}] rate ERROR: ${sanitize(rateRes.error)}`);
      errors++;
      continue;
    }

    const extTag = extRes.fromCache ? "(extract cached)" : "";
    const scores = rateRes.ratings.map(r => `${r.raterModel.split("-")[0]}=${r.score}${r.fromCache ? "©" : ""}`).join(" ");
    console.log(`  [${posting.id}] ts=${extRes.taskSetId} ${extTag} ${scores}`);
    done++;
  }

  const costRows = (await db.sql`
    SELECT COALESCE(SUM(cost_usd), 0) AS total
    FROM llm_calls
    WHERE created_at >= (date_trunc('day', now() AT TIME ZONE 'America/Toronto')
                          AT TIME ZONE 'America/Toronto')
      AND purpose IN ('extract', 'rate')
  `) as Array<{ total: string }>;
  const costUsd = Number(costRows[0]?.total ?? 0);

  console.log(`\nDone: ${done}/${totalWork} processed, ${errors} errors, today extract+rate cost ~$${costUsd.toFixed(4)}`);
  return errors > 0 ? 1 : 0;
}

process.exit(await main());
