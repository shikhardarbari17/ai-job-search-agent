// TEMPORARY local CSV loader. Remove before the final demo (ticket 10).
//
// Reads a CSV file and inserts directly into the local Postgres database via
// getLocalDb(). Does NOT call /api/import and does NOT need netlify dev.
//
// Supported files:
//   company_postings_1563.csv  → source_key = research_import
//     header: source,company,title,location,desc_len,url,description
//   workday_169.csv            → source_key = workday_import
//     header: source_file,sector,employer,title,location,country,
//             start_date,posted_on,time_type,url,description_html,fetched
//
// Uses the same fingerprint, column mapping and ON CONFLICT handling as
// import.ts and 0001_init.sql. Re-running never duplicates rows.
//
// Usage (from web/):
//   npm run local-load -- --file <path>
//   npm run local-load -- --file <path> --limit 50
//   npm run local-load -- --file <path> --dry-run
//
// Env vars:
//   LOCAL_DATABASE_URL — Postgres connection string
//
// Never prints or logs the connection string.

import { readFileSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { getLocalDb } from "./db.js";
import { cleanDesc } from "../../netlify/functions/_lib/pipeline.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

// ── arg parsing ───────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
function opt(name: string): string | null {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : null;
}
function flag(name: string): boolean { return argv.includes(name); }

const filePath = opt("--file");
const limitArg = opt("--limit");
const dryRun = flag("--dry-run");

if (!filePath) {
  console.error(
    "Usage: npm run local-load -- --file <path> [--limit N] [--dry-run]\n" +
    "  Supported: company_postings_1563.csv (research_import)\n" +
    "             workday_169.csv           (workday_import)"
  );
  process.exit(2);
}

const limit = limitArg ? Number.parseInt(limitArg, 10) : Number.POSITIVE_INFINITY;
if (limitArg && (!Number.isFinite(limit) || limit <= 0)) {
  console.error("--limit must be a positive integer");
  process.exit(2);
}

// ── CSV parser (RFC 4180, handles quoted multi-line fields) ───────────────────

function parseCSV(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuote = false;
  let i = 0;

  while (i < content.length) {
    const ch = content[i];
    if (inQuote) {
      if (ch === '"' && content[i + 1] === '"') { field += '"'; i += 2; }
      else if (ch === '"')                        { inQuote = false; i++; }
      else                                        { field += ch; i++; }
    } else {
      if      (ch === '"')                              { inQuote = true; i++; }
      else if (ch === ',')                              { row.push(field); field = ""; i++; }
      else if (ch === '\r' && content[i + 1] === '\n') { row.push(field); rows.push(row); row = []; field = ""; i += 2; }
      else if (ch === '\n' || ch === '\r')              { row.push(field); rows.push(row); row = []; field = ""; i++; }
      else                                              { field += ch; i++; }
    }
  }
  if (field || row.length > 0) {
    row.push(field);
    if (row.some(f => f !== "")) rows.push(row);
  }
  return rows;
}

function csvToObjects(rows: string[][]): Record<string, string>[] {
  if (rows.length < 2) return [];
  const [headers, ...dataRows] = rows;
  return dataRows
    .filter(r => r.length === headers.length)
    .map(r => Object.fromEntries(headers.map((h, i) => [h.trim(), r[i]])));
}

// ── employer industry map ─────────────────────────────────────────────────────

function loadIndustryMap(): Map<string, string> {
  const path = resolve(repoRoot, "research", "raw_workbooks", "employer_industry_coding.csv");
  try {
    const objs = csvToObjects(parseCSV(readFileSync(path, "utf8")));
    const map = new Map<string, string>();
    for (const row of objs) {
      if (row["employer_lowercase"] && row["my_industry_coding"]) {
        map.set(row["employer_lowercase"].trim().toLowerCase(), row["my_industry_coding"].trim());
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

// ── column mapping ────────────────────────────────────────────────────────────

type SourceKey = "research_import" | "workday_import";

interface PostingRecord {
  sourceJobId: string;
  title: string;
  employer: string;
  location: string;
  country: string | null;
  url: string;
  descriptionText: string;
  descriptionIsFull: boolean;
  postedAt: string | null;
  employerIndustry: string | null;
}

function detectSource(file: string): SourceKey {
  const name = basename(file).toLowerCase();
  if (name.includes("workday")) return "workday_import";
  return "research_import";
}

function mapCompanyRow(
  row: Record<string, string>,
  industryMap: Map<string, string>
): PostingRecord | null {
  const url = row["url"]?.trim() ?? "";
  if (!url) return null;
  const employer = row["company"]?.trim() ?? "";
  return {
    sourceJobId: url,
    title:       row["title"]?.trim() ?? "",
    employer,
    location:    row["location"]?.trim() ?? "",
    country:     null,
    url,
    // company descriptions are plain text (confirmed: 0/1563 have HTML tags),
    // but cleanDesc is applied defensively to handle entities and future changes.
    descriptionText:  cleanDesc(row["description"] ?? ""),
    descriptionIsFull: true,
    postedAt: null,   // research snapshot — no date per schema comment
    employerIndustry: industryMap.get(employer.toLowerCase()) ?? null,
  };
}

function mapWorkdayRow(
  row: Record<string, string>,
  industryMap: Map<string, string>
): PostingRecord | null {
  const url = row["url"]?.trim() ?? "";
  if (!url) return null;
  const employer = row["employer"]?.trim() ?? "";
  const startDate = row["start_date"]?.trim() ?? "";
  return {
    sourceJobId: url,
    title:    row["title"]?.trim() ?? "",
    employer,
    location: row["location"]?.trim() ?? "",
    country:  row["country"]?.trim() || null,
    url,
    descriptionText:  cleanDesc(row["description_html"] ?? ""),
    descriptionIsFull: true,
    postedAt: /^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(startDate) ? startDate.slice(0, 10) : null,
    employerIndustry: industryMap.get(employer.toLowerCase()) ?? null,
  };
}

// ── batch insert (same SQL as import.ts + RETURNING) ─────────────────────────

async function insertBatch(
  db: ReturnType<typeof getLocalDb>,
  sourceKey: SourceKey,
  batch: PostingRecord[]
): Promise<{ inserted: number; skipped: number }> {
  const rows = (await db.sql`
    INSERT INTO postings (
      source_key, source_job_id, fingerprint,
      title, employer, location, country, url,
      description_text, description_is_full,
      posted_at, closes_at,
      salary_min, salary_max, salary_period,
      employer_industry, raw_json
    )
    SELECT
      ${sourceKey},
      COALESCE(NULLIF(elem->>'sourceJobId', ''), elem->>'url'),
      lower(COALESCE(elem->>'employer', '')) || '|' ||
        lower(COALESCE(elem->>'title',    '')) || '|' ||
        lower(trim(split_part(COALESCE(elem->>'location', ''), ',', 1))),
      COALESCE(elem->>'title',    ''),
      COALESCE(elem->>'employer', ''),
      COALESCE(elem->>'location', ''),
      NULLIF(elem->>'country', ''),
      COALESCE(elem->>'url', ''),
      COALESCE(elem->>'descriptionText', ''),
      COALESCE((elem->>'descriptionIsFull')::boolean, false),
      CASE WHEN elem->>'postedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
           THEN LEFT(elem->>'postedAt', 10)::date END,
      NULL::date,
      NULL::numeric, NULL::numeric, NULL::text,
      NULLIF(elem->>'employerIndustry', ''),
      elem
    FROM jsonb_array_elements(CAST(${JSON.stringify(batch)} AS jsonb)) AS elem
    ON CONFLICT (source_key, source_job_id) DO UPDATE
      SET
        fingerprint         = EXCLUDED.fingerprint,
        title               = COALESCE(NULLIF(EXCLUDED.title,    ''), postings.title),
        employer            = COALESCE(NULLIF(EXCLUDED.employer, ''), postings.employer),
        location            = COALESCE(NULLIF(EXCLUDED.location, ''), postings.location),
        country             = COALESCE(EXCLUDED.country,              postings.country),
        url                 = COALESCE(NULLIF(EXCLUDED.url, ''),      postings.url),
        description_text    = COALESCE(NULLIF(EXCLUDED.description_text, ''), postings.description_text),
        description_is_full = postings.description_is_full OR EXCLUDED.description_is_full,
        posted_at           = COALESCE(EXCLUDED.posted_at,            postings.posted_at),
        closes_at           = COALESCE(EXCLUDED.closes_at,            postings.closes_at),
        salary_min          = COALESCE(EXCLUDED.salary_min,           postings.salary_min),
        salary_max          = COALESCE(EXCLUDED.salary_max,           postings.salary_max),
        salary_period       = COALESCE(EXCLUDED.salary_period,        postings.salary_period),
        employer_industry   = COALESCE(EXCLUDED.employer_industry,    postings.employer_industry),
        raw_json            = EXCLUDED.raw_json,
        last_seen_at        = now()
    RETURNING (xmax = 0)::boolean AS is_insert
  `) as Array<{ is_insert: boolean }>;

  const inserted = rows.filter(r => r.is_insert).length;
  return { inserted, skipped: rows.length - inserted };
}

// ── main ──────────────────────────────────────────────────────────────────────

const sourceKey = detectSource(filePath);
console.log(`File:   ${filePath}`);
console.log(`Source: ${sourceKey}`);

// Read and parse CSV
let csvContent: string;
try {
  csvContent = readFileSync(filePath, "utf8");
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`Cannot read file: ${msg}`);
  process.exit(1);
}

const industryMap = loadIndustryMap();
console.log(`Industry map: ${industryMap.size} entries`);

const rawRows = csvToObjects(parseCSV(csvContent));
const mapFn = sourceKey === "workday_import" ? mapWorkdayRow : mapCompanyRow;
const allRecords = rawRows
  .map(r => mapFn(r, industryMap))
  .filter((r): r is PostingRecord => r !== null);

const records = Number.isFinite(limit) ? allRecords.slice(0, limit) : allRecords;
console.log(`Parsed: ${allRecords.length} valid rows${Number.isFinite(limit) ? `, limited to ${records.length}` : ""}`);

if (dryRun) {
  console.log("\nDry run — first 3 records:");
  for (const r of records.slice(0, 3)) {
    console.log(`  [${r.sourceJobId.slice(-50)}]`);
    console.log(`    title:    ${r.title}`);
    console.log(`    employer: ${r.employer}  industry: ${r.employerIndustry ?? "(none)"}`);
    console.log(`    desc(80): ${r.descriptionText.slice(0, 80).replace(/\n/g, " ")}`);
    console.log(`    postedAt: ${r.postedAt ?? "(none)"}`);
  }
  console.log("\nRe-run without --dry-run to write to the database.");
  process.exit(0);
}

// Connect and insert
const db = getLocalDb();
const CHUNK = 50;
let totalInserted = 0;
let totalSkipped = 0;

try {
  for (let offset = 0; offset < records.length; offset += CHUNK) {
    const batch = records.slice(offset, offset + CHUNK);
    const { inserted, skipped } = await insertBatch(db, sourceKey, batch);
    totalInserted += inserted;
    totalSkipped += skipped;
    process.stdout.write(
      `  chunk ${String(Math.floor(offset / CHUNK) + 1).padStart(3)}: ` +
      `+${inserted} new, ${skipped} skip\n`
    );
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  // sanitize connection string from error message
  console.error(`\nFailed: ${msg.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgres://***").slice(0, 300)}`);
  await db.close();
  process.exit(1);
}

// Per-source totals
const totals = (await db.sql`
  SELECT source_key, COUNT(*)::int AS n FROM postings GROUP BY source_key ORDER BY source_key
`) as Array<{ source_key: string; n: number }>;

await db.close();

console.log(`\nInserted: ${totalInserted}  Skipped (already existed): ${totalSkipped}`);
console.log("Totals in postings by source:");
for (const row of totals) {
  console.log(`  ${row.source_key.padEnd(20)} ${row.n}`);
}
