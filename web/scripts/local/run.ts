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
  applyLocationFilter,
  selectSample,
  planSameBasisRun,
  extractUserMsg,
  type PipelinePosting,
  type InputBasis,
  type SampleablePosting,
  type LocationFilterMode,
  type ReferenceSetItem,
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
const withSamplePreview = flag("--sample-preview");
const withCompareBases = flag("--compare-bases");
const sampleArg = opt("--sample");
const seedArg = opt("--seed");
const locationFilterArg = opt("--location-filter");
const sameAsBasisArg = opt("--same-as-basis") as InputBasis | null;
const minRefTaskSetIdArg = opt("--min-ref-task-set-id");

const seed = seedArg ? Number.parseInt(seedArg, 10) : 42;
const locationFilter: LocationFilterMode =
  locationFilterArg && (["canada", "canada_or_remote", "any"] as string[]).includes(locationFilterArg)
    ? (locationFilterArg as LocationFilterMode)
    : "canada_or_remote";
const minRefTaskSetId = minRefTaskSetIdArg ? Number.parseInt(minRefTaskSetIdArg, 10) : 1;

// --status, --sample-preview and --compare-bases are read-only and bypass mode validation.
if (!withStatus && !withSamplePreview && !withCompareBases) {
  if (!mode || !["fit", "exposure"].includes(mode)) {
    console.error(
      "Usage: --mode fit|exposure\n" +
      "       [--profile <id> | --profile-file <path>]  (fit mode: exactly one required)\n" +
      "       [--basis title|title_500|full]  (exposure mode)\n" +
      "       [--limit N] [--force-large] [--yes]\n" +
      "       [--sample stratified] [--seed N] [--location-filter canada|canada_or_remote|any]\n" +
      "       [--same-as-basis title|title_500|full] [--min-ref-task-set-id N]\n" +
      "       --status  (read-only per-basis counts, no API calls)\n" +
      "       --sample-preview  (read-only sampling distribution, no API calls)\n" +
      "       --compare-bases   (read-only cross-basis agreement stats, no API calls)"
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
  if (sameAsBasisArg && !["title", "title_500", "full"].includes(sameAsBasisArg)) {
    console.error("--same-as-basis must be title, title_500, or full");
    process.exit(2);
  }
  if (sampleArg && sameAsBasisArg) {
    console.error("--sample and --same-as-basis are mutually exclusive");
    process.exit(2);
  }
  if (sameAsBasisArg && mode !== "exposure") {
    console.error("--same-as-basis only applies to --mode exposure");
    process.exit(2);
  }
  if (minRefTaskSetIdArg && !Number.isFinite(minRefTaskSetId)) {
    console.error("--min-ref-task-set-id must be an integer");
    process.exit(2);
  }
}

const basis: InputBasis = basisArg ?? "title_500";
const explicitLimit = limitArg !== null;
const limit = limitArg ? Number.parseInt(limitArg, 10) : 10;
const profileIdArg = profileArg ? Number.parseInt(profileArg, 10) : null;

if (!withStatus && !withCompareBases) {
  if (!Number.isFinite(limit) || limit <= 0) {
    console.error("--limit must be a positive integer");
    process.exit(2);
  }
  // --sample-preview is read-only: skip the force-large guard.
  if (!withSamplePreview && limit > 10 && !forceLarge) {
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

// ── sample preview (--sample-preview) ────────────────────────────────────────

async function runSamplePreview(db: LocalDb): Promise<number> {
  const all = (await db.sql`
    SELECT p.id, p.title, p.employer, p.location, p.description_text,
           p.employer_industry, p.source_key
    FROM postings p
    ORDER BY p.id
  `) as SampleablePosting[];

  const { included, excludedCount } = applyLocationFilter(all, locationFilter);
  const sample = selectSample(included, { limit, seed });

  const byIndustry = new Map<string, { candidates: number; selected: number }>();
  for (const p of included) {
    const key = p.employer_industry ?? "unclassified";
    if (!byIndustry.has(key)) byIndustry.set(key, { candidates: 0, selected: 0 });
    byIndustry.get(key)!.candidates++;
  }
  for (const p of sample) {
    const key = p.employer_industry ?? "unclassified";
    byIndustry.get(key)!.selected++;
  }

  const bySource = new Map<string, number>();
  for (const p of sample) bySource.set(p.source_key, (bySource.get(p.source_key) ?? 0) + 1);

  const empCounts = new Map<string, number>();
  for (const p of sample) {
    const k = p.employer.toLowerCase().trim();
    empCounts.set(k, (empCounts.get(k) ?? 0) + 1);
  }

  console.log(`\nSample preview  limit=${limit}  seed=${seed}  location-filter=${locationFilter}\n`);
  console.log(line("Total postings in DB", String(all.length)));
  console.log(line("Excluded by location filter", String(excludedCount)));
  console.log(line("Candidates after filter", String(included.length)));
  console.log(line("Selected", String(sample.length)));
  console.log(line("Distinct employers in sample", String(empCounts.size)));
  console.log(line("Max from one employer", String(empCounts.size > 0 ? Math.max(...empCounts.values()) : 0)));
  console.log();
  console.log("  By industry:");
  for (const [key, { candidates, selected }] of Array.from(byIndustry.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    console.log(`    ${key.padEnd(42)} candidates=${String(candidates).padStart(4)}  selected=${selected}`);
  }
  console.log();
  console.log("  By source:");
  for (const [key, count] of Array.from(bySource.entries()).sort()) {
    console.log(`    ${key.padEnd(42)} selected=${count}`);
  }
  console.log();
  console.log(`  Selected IDs (${sample.length}): ${sample.map(p => p.id).join(", ")}`);

  return 0;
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
    if (withSamplePreview) {
      return await runSamplePreview(db);
    }
    if (withCompareBases) {
      return await runCompareBases(db);
    }
    if (mode === "fit") {
      return await runFit(db);
    }
    if (sameAsBasisArg) {
      return await runSameBasis(db);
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

  const { incomplete, untouched: untouchedFromPlan, totalInDb } = await planExposureRun(
    db, basis, extractPrompt.version, ratePrompt.version, limit
  );

  let untouched: PipelinePosting[];
  let excludedByFilter = 0;

  if (sampleArg === "stratified") {
    const untouchedCandidates = (await db.sql`
      SELECT p.id, p.title, p.employer, p.location, p.description_text,
             p.employer_industry, p.source_key
      FROM postings p
      WHERE NOT EXISTS (
        SELECT 1 FROM task_sets ts
        WHERE ts.posting_id    = p.id
          AND ts.input_basis   = ${basis}
          AND ts.prompt_version = ${extractPrompt.version}
      )
      ORDER BY p.id
    `) as SampleablePosting[];

    const { included, excludedCount } = applyLocationFilter(untouchedCandidates, locationFilter);
    excludedByFilter = excludedCount;
    const untouchedSlots = Math.max(0, limit - incomplete.length);
    untouched = selectSample(included, { limit: untouchedSlots, seed });
  } else {
    untouched = untouchedFromPlan;
  }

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
  if (sampleArg === "stratified") {
    console.log(line("Sample", `stratified  seed=${seed}  location-filter=${locationFilter}`));
    console.log(line("Excluded by location filter", String(excludedByFilter)));
  }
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

// ── same-as-basis (--same-as-basis) ───────────────────────────────────────────

const EXTRACT_PROMPT_FOR_BASIS: Record<InputBasis, string> = {
  title:     "extract_title.txt",
  title_500: "extract_title500.txt",
  full:      "extract_full.txt",
};
const TEXT_CAP_CHARS = 60000;

async function runSameBasis(db: LocalDb): Promise<number> {
  const refBasis = sameAsBasisArg!;
  const targetBasis = basis;
  const refExtract = loadPrompt(EXTRACT_PROMPT_FOR_BASIS[refBasis]);
  const targetExtract = loadPrompt(EXTRACT_PROMPT_FOR_BASIS[targetBasis]);
  const ratePrompt = loadPrompt("rate.txt");
  const raterA = MODELS.raterA;
  const raterB = MODELS.raterB;

  const rows = (await db.sql`
    SELECT
      p.id, p.title, p.employer, p.location, p.description_text,
      ref_ts.id        AS ref_task_set_id,
      tgt_ts.id        AS tgt_task_set_id,
      COALESCE(EXISTS (
        SELECT 1 FROM exposure_ratings er
        WHERE er.task_set_id   = tgt_ts.id
          AND er.rater_model   = ${raterA}
          AND er.prompt_version = ${ratePrompt.version}
          AND er.repeat_index  = 1
      ), false) AS has_rater_a,
      COALESCE(EXISTS (
        SELECT 1 FROM exposure_ratings er
        WHERE er.task_set_id   = tgt_ts.id
          AND er.rater_model   = ${raterB}
          AND er.prompt_version = ${ratePrompt.version}
          AND er.repeat_index  = 1
      ), false) AS has_rater_b
    FROM postings p
    JOIN task_sets ref_ts
      ON  ref_ts.posting_id    = p.id
      AND ref_ts.input_basis   = ${refBasis}
      AND ref_ts.prompt_version = ${refExtract.version}
    LEFT JOIN task_sets tgt_ts
      ON  tgt_ts.posting_id    = p.id
      AND tgt_ts.input_basis   = ${targetBasis}
      AND tgt_ts.prompt_version = ${targetExtract.version}
    WHERE ref_ts.id >= ${minRefTaskSetId}
    ORDER BY p.id
  `) as Array<{
    id: number; title: string; employer: string; location: string;
    description_text: string;
    ref_task_set_id: number;
    tgt_task_set_id: number | null;
    has_rater_a: boolean; has_rater_b: boolean;
  }>;

  const items: ReferenceSetItem[] = rows.map(r => ({
    posting: {
      id: r.id, title: r.title, employer: r.employer,
      location: r.location, description_text: r.description_text,
    },
    tgtTaskSetId: r.tgt_task_set_id,
    hasRaterA: r.has_rater_a,
    hasRaterB: r.has_rater_b,
  }));

  const cap = explicitLimit ? limit : undefined;
  const plan = planSameBasisRun(items, targetBasis, raterA, raterB, TEXT_CAP_CHARS, cap);

  // ── cost estimate (per-posting text length for target basis) ──
  let extractCost = 0;
  let maxExtractTokens = 0;
  let maxExtractId: number | null = null;
  for (const p of plan.untouched) {
    const chars = extractUserMsg(p, targetBasis).length;
    const inputTokens = Math.ceil(chars / 4);
    const cost = estimateCostUsd(MODELS.fit, inputTokens, 300) ?? 0;
    extractCost += cost;
    if (inputTokens > maxExtractTokens) {
      maxExtractTokens = inputTokens;
      maxExtractId = p.id;
    }
  }
  const nRateIncomplete = plan.incomplete.reduce((s, p) => s + p.missingRaters.length, 0);
  const nRateUntouched  = plan.untouched.length * 2;
  const nRateA = plan.incomplete.filter(p => p.missingRaters.includes(raterA)).length + plan.untouched.length;
  const nRateB = plan.incomplete.filter(p => p.missingRaters.includes(raterB)).length + plan.untouched.length;
  const rateCost =
    (estimateCostUsd(MODELS.raterA, 400, 256) ?? 0) * nRateA +
    (estimateCostUsd(MODELS.raterB, 400, 256) ?? 0) * nRateB;
  const totalCost = extractCost + rateCost;
  const totalWork = plan.incomplete.length + plan.untouched.length;

  console.log(`Mode: exposure (same-as-basis)`);
  console.log(line("Reference basis", refBasis));
  console.log(line("Target basis", targetBasis));
  console.log(line("Reference extract prompt", `${refExtract.name} @ v${refExtract.version}`));
  console.log(line("Target extract prompt", `${targetExtract.name} @ v${targetExtract.version}`));
  console.log(line("Rate prompt", `rate.txt @ v${ratePrompt.version}`));
  console.log(line("Extract model", MODELS.fit));
  console.log(line("Rater A", raterA));
  console.log(line("Rater B", raterB));
  console.log(line("Min ref task_set id", String(minRefTaskSetId)));
  console.log(line("Reference postings", String(items.length)));
  console.log(line("Already complete at target", String(plan.complete.length)));
  console.log(line("Skipped (>60000 chars)", String(plan.skippedTooLong.length)));
  if (plan.skippedTooLong.length > 0) {
    console.log(`    Skipped IDs: ${plan.skippedTooLong.map(p => p.id).join(", ")}`);
  }
  console.log(line("Rating only (incomplete)", String(plan.incomplete.length)));
  if (plan.incomplete.length > 0) {
    for (const p of plan.incomplete) {
      console.log(`    [${p.posting.id}] missing: ${p.missingRaters.join(", ")}`);
    }
  }
  console.log(line("Needs extraction", String(plan.untouched.length)));
  console.log(line("Cap", cap === undefined ? "none" : String(cap)));
  console.log(line("Largest extract input tokens", maxExtractId !== null ? `${maxExtractTokens} (posting id=${maxExtractId})` : "n/a"));
  console.log(line("Approx extract cost", `$${extractCost.toFixed(5)} (approximate)`));
  console.log(line("Approx rate cost", `$${rateCost.toFixed(5)} (approximate)`));
  console.log(line("Approx total cost", `$${totalCost.toFixed(5)} (approximate)`));
  console.log(line("Estimated LLM calls",
    `${plan.untouched.length + nRateIncomplete + nRateUntouched} (${plan.untouched.length} extract + ${nRateIncomplete + nRateUntouched} rate)`));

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

  for (const { posting, taskSetId } of plan.incomplete) {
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

  for (const posting of plan.untouched) {
    const extRes = await extractTasks(db, posting, targetBasis);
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

// ── compare-bases (--compare-bases) ───────────────────────────────────────────

async function runCompareBases(db: LocalDb): Promise<number> {
  const titleV = loadPrompt("extract_title.txt").version;
  const title500V = loadPrompt("extract_title500.txt").version;
  const fullV = loadPrompt("extract_full.txt").version;
  const ratePromptVersion = loadPrompt("rate.txt").version;
  const raterA = MODELS.raterA;
  const raterB = MODELS.raterB;

  const rows = (await db.sql`
    SELECT p.id AS posting_id, ts.input_basis, er.rater_model, er.score
    FROM postings p
    JOIN task_sets ts        ON ts.posting_id    = p.id
    JOIN exposure_ratings er ON er.task_set_id   = ts.id
    WHERE er.prompt_version = ${ratePromptVersion}
      AND er.repeat_index   = 1
      AND (
           (ts.input_basis = 'title'     AND ts.prompt_version = ${titleV})
        OR (ts.input_basis = 'title_500' AND ts.prompt_version = ${title500V})
        OR (ts.input_basis = 'full'      AND ts.prompt_version = ${fullV})
      )
  `) as Array<{ posting_id: number; input_basis: InputBasis; rater_model: string; score: number }>;

  // posting_id → basis → rater → score
  const byPosting = new Map<number, Partial<Record<InputBasis, Partial<Record<string, number>>>>>();
  for (const r of rows) {
    let b = byPosting.get(r.posting_id);
    if (!b) { b = {}; byPosting.set(r.posting_id, b); }
    const perBasis = b[r.input_basis] ?? {};
    perBasis[r.rater_model] = r.score;
    b[r.input_basis] = perBasis;
  }

  const bases: InputBasis[] = ["title", "title_500", "full"];
  const raters: Array<{ model: string; label: string }> = [
    { model: raterA, label: "Claude" },
    { model: raterB, label: "OpenAI" },
  ];

  const complete: Array<{ id: number; scores: Record<InputBasis, Record<string, number>> }> = [];
  for (const [id, data] of byPosting) {
    let hasAll = true;
    const scores: Record<string, Record<string, number>> = {};
    for (const b of bases) {
      const raterMap = data[b];
      if (!raterMap) { hasAll = false; break; }
      scores[b] = {};
      for (const { model } of raters) {
        if (raterMap[model] === undefined) { hasAll = false; break; }
        scores[b][model] = raterMap[model]!;
      }
      if (!hasAll) break;
    }
    if (hasAll) complete.push({ id, scores: scores as Record<InputBasis, Record<string, number>> });
  }

  console.log(`Compare bases  (rate prompt v${ratePromptVersion})\n`);
  console.log(line("Postings rated at all three bases", String(complete.length)));

  if (complete.length === 0) {
    return 0;
  }

  const pairs: Array<[InputBasis, InputBasis]> = [
    ["title", "title_500"],
    ["title", "full"],
    ["title_500", "full"],
  ];

  for (const [b1, b2] of pairs) {
    console.log(`\n  ${b1} vs ${b2}:`);
    for (const { model, label } of raters) {
      let identical = 0;
      let sumAbsDiff = 0;
      for (const c of complete) {
        const s1 = c.scores[b1][model];
        const s2 = c.scores[b2][model];
        if (s1 === s2) identical++;
        sumAbsDiff += Math.abs(s1 - s2);
      }
      const pctIdentical = (identical / complete.length) * 100;
      const meanAbsDiff = sumAbsDiff / complete.length;
      console.log(`    ${label.padEnd(8)} identical=${pctIdentical.toFixed(1)}%  mean_abs_diff=${meanAbsDiff.toFixed(2)}`);
    }
  }

  return 0;
}

process.exit(await main());
