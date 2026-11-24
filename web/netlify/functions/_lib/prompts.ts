import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

// Resolve web/prompts/ relative to this file so it works from both
// netlify/functions/_lib/ at build time and bundled at run time.
const here = dirname(fileURLToPath(import.meta.url));
const promptsDir = resolve(here, "..", "..", "..", "prompts");

export interface LoadedPrompt {
  name: string;
  text: string;
  version: string;  // first 8 hex chars of sha256(text)
}

export function versionFor(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
}

export function loadPrompt(name: string, dir: string = promptsDir): LoadedPrompt {
  const path = join(dir, name);
  const text = readFileSync(path, "utf8");
  return { name, text, version: versionFor(text) };
}

export function fillTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (_match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : `{${key}}`
  );
}
