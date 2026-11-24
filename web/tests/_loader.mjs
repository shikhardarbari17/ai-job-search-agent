// Test-time module loader.
// The source code uses .js extensions in imports (standard for ESM output
// that Netlify's esbuild bundles). Node's --experimental-strip-types does not
// do that rewrite on its own, so this loader resolves a local .js specifier
// to its .ts source file when the .ts exists.

import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";

export async function resolve(specifier, context, nextResolve) {
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    specifier.endsWith(".js") &&
    context.parentURL
  ) {
    const parentDir = dirname(fileURLToPath(context.parentURL));
    const tsPath = resolvePath(parentDir, specifier.replace(/\.js$/, ".ts"));
    if (existsSync(tsPath)) {
      return nextResolve(pathToFileURL(tsPath).href, context);
    }
  }
  return nextResolve(specifier, context);
}
