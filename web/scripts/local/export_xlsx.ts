// TEMPORARY local Excel export runner. Remove before the final demo (ticket 10).
//
// Writes a .xlsx file with 7 sheets (README, Ratings, Task_Labels, Fit_Scores,
// Postings_Raw, Summary, Call_Log) built from the local Postgres database.
//
// Never prints keys, connection strings, profile text, description text or fit text.
//
// Usage (from web/):
//   npm run local-export
//   npm run local-export -- --basis title
//   npm run local-export -- --out /tmp/my_export.xlsx
//
// Env vars:
//   LOCAL_DATABASE_URL — Postgres connection string

import { mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { getLocalDb } from "./db.js";
import { buildWorkbook } from "../../netlify/functions/_lib/export.js";
import type { InputBasis } from "../../netlify/functions/_lib/pipeline.js";

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, "..", "..");

// ── arg parsing ───────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
function opt(name: string): string | null {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : null;
}

const basisArg = opt("--basis");
const outArg = opt("--out");

const VALID_BASES = ["title", "title_500", "full"] as const;
let basis: InputBasis | undefined;
if (basisArg != null) {
  if (!(VALID_BASES as readonly string[]).includes(basisArg)) {
    console.error(`--basis must be one of: ${VALID_BASES.join(", ")}`);
    process.exit(2);
  }
  basis = basisArg as InputBasis;
}

// ── default output path ───────────────────────────────────────────────────────

function defaultOutPath(): string {
  const now = new Date().toLocaleString("en-CA", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  // "2026-11-30, 14:35" → "20261130_1435"
  const stamp = now.replace(", ", "_").replace(/[:\-]/g, "").replace("_", "_").slice(0, 13).replace("_", "_");
  const datePart = now.slice(0, 10).replace(/-/g, "");
  const timePart = now.slice(12, 17).replace(":", "");
  return resolve(webRoot, "exports", `job_agent_export_${datePart}_${timePart}.xlsx`);
}

const outPath = outArg ? resolve(outArg) : defaultOutPath();

// ── main ──────────────────────────────────────────────────────────────────────

const db = getLocalDb();

try {
  console.log(`Building workbook${basis != null ? ` (basis=${basis})` : " (all bases)"}…`);
  const buffer = await buildWorkbook(db, basis != null ? { basis } : undefined);

  const outDir = dirname(outPath);
  mkdirSync(outDir, { recursive: true });

  const { writeFileSync } = await import("node:fs");
  writeFileSync(outPath, buffer);

  console.log(`Output: ${outPath}`);
  console.log(`Size:   ${(buffer.length / 1024).toFixed(1)} KB`);
} catch (err) {
  const msg = (err instanceof Error ? err.message : String(err))
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgres://***")
    .slice(0, 300);
  console.error(`Failed: ${msg}`);
  process.exit(1);
} finally {
  await db.close();
}
