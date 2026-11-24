import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { versionFor, loadPrompt, fillTemplate } from "../../netlify/functions/_lib/prompts.ts";

test("versionFor returns 8 hex chars", () => {
  const v = versionFor("hello world");
  assert.equal(v.length, 8);
  assert.match(v, /^[0-9a-f]{8}$/);
});

test("versionFor is deterministic for the same text", () => {
  assert.equal(versionFor("same text"), versionFor("same text"));
});

test("versionFor changes when the text changes", () => {
  const a = versionFor("Return ONLY JSON.");
  const b = versionFor("Return ONLY JSON. "); // one trailing space
  assert.notEqual(a, b);
});

test("versionFor is sensitive to even a one-character change", () => {
  const a = versionFor("abc");
  const b = versionFor("abd");
  assert.notEqual(a, b);
});

test("loadPrompt reads a file and computes its version", () => {
  const dir = mkdtempSync(join(tmpdir(), "jobagent-prompt-test-"));
  try {
    const text = "Rate this. Return JSON: {\"x\":1}\n";
    writeFileSync(join(dir, "sample.txt"), text, "utf8");
    const loaded = loadPrompt("sample.txt", dir);
    assert.equal(loaded.name, "sample.txt");
    assert.equal(loaded.text, text);
    assert.equal(loaded.version, versionFor(text));
    assert.match(loaded.version, /^[0-9a-f]{8}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fillTemplate replaces {var} placeholders and leaves unknown ones alone", () => {
  assert.equal(fillTemplate("Hello {name}", { name: "world" }), "Hello world");
  assert.equal(fillTemplate("Hi {a}, {b}", { a: "x", b: "y" }), "Hi x, y");
  assert.equal(fillTemplate("Keep {unknown} as is", { other: "z" }), "Keep {unknown} as is");
});

test("fit.txt loads and has a {profile} placeholder", () => {
  const p = loadPrompt("fit.txt");
  assert.ok(p.text.includes("{profile}"), "fit.txt must have a {profile} placeholder");
});

// Dynamic leak check: pull the profile's distinctive proper-noun-like tokens
// from data/profile_v1.txt (git-ignored) and verify none of them appear in
// fit.txt. Skips cleanly when the profile file is not present.
test("fit.txt does not contain distinctive terms from data/profile_v1.txt", (t) => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, "..", "..", "..");
  const profilePath = resolve(repoRoot, "data", "profile_v1.txt");

  if (!existsSync(profilePath)) {
    t.skip(
      `data/profile_v1.txt not found at ${profilePath} — skipping the personal-leak check. ` +
        "Create data/profile_v1.txt (git-ignored) to enable it."
    );
    return;
  }

  const profileText = readFileSync(profilePath, "utf8");
  const fitText = loadPrompt("fit.txt").text;

  // Candidate tokens: start with an uppercase letter, 4+ chars, alphanumeric
  // with some internal punctuation allowed. This catches proper-noun / CamelCase /
  // dotted / hyphenated compounds that are common in employer and tool names.
  const tokenRe = /\b[A-Z][A-Za-z0-9.&_\-]{3,}\b/g;
  const profileTokens = new Set<string>([...profileText.matchAll(tokenRe)].map((m) => m[0]));

  // Words that genuinely belong in a generic job-fit prompt are allowed to
  // appear in both files. Everything else from the profile is treated as a
  // distinctive personal term that must not leak into fit.txt.
  const GENERIC_ALLOWED = new Set<string>([
    // Prompt mechanics / output schema
    "PROFILE", "END", "Return", "Output", "Input", "Score", "Scoring",
    "Procedure", "Category", "Apply", "Follow", "Judge", "Match", "Keep",
    "None", "JSON",
    // Fields in the posting template
    "Title", "Company", "Location", "Description",
    // Generic role / level words likely to show up in both
    "Senior", "Junior", "Manager", "Director", "Analyst", "Engineer",
    "Developer", "Specialist", "Consultant", "Operations", "Strategy",
    "Innovation", "Lead", "Head",
    // App-domain category names (also listed in fit.txt as the output set)
    "Builder", "Automation", "Enablement", "Risk", "Digital",
    "Transformation", "Marketing", "Analytics", "Data", "Skip",
    // Generic engineering-judgement concepts the fit prompt can legitimately
    // reference without naming the person or any employer.
    "DEPTH", "AI-assisted",
  ]);

  const leaks: string[] = [];
  for (const token of profileTokens) {
    if (GENERIC_ALLOWED.has(token)) continue;
    // Match the token on word boundaries — a substring match would false-positive.
    const re = new RegExp(`\\b${escapeRegex(token)}\\b`);
    if (re.test(fitText)) leaks.push(token);
  }

  assert.deepEqual(
    leaks.sort(),
    [],
    `fit.txt contains distinctive term(s) from the profile: ${leaks.join(", ")}`
  );
});

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
