import { existsSync, realpathSync } from "node:fs";
import * as nodeModule from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let hooksRegistered = false;

function ensureNodeTsHooks() {
  if (hooksRegistered || typeof nodeModule.registerHooks !== "function") {
    return typeof nodeModule.registerHooks === "function";
  }
  nodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        specifier.endsWith(".js") &&
        context.parentURL?.endsWith(".ts")
      ) {
        try {
          const jsPath = fileURLToPath(new URL(specifier, context.parentURL));
          if (!existsSync(jsPath)) {
            const tsSpec = `${specifier.slice(0, -3)}.ts`;
            const tsPath = fileURLToPath(new URL(tsSpec, context.parentURL));
            if (existsSync(tsPath)) {
              return nextResolve(tsSpec, context);
            }
          }
        } catch {
          // Fall back to default resolution on malformed URLs.
        }
      }
      return nextResolve(specifier, context);
    },
  });
  hooksRegistered = true;
  return true;
}

/**
 * Load a TypeScript module under plain Node.js without a separate build step.
 * Uses Node's built-in type-stripping + `module.registerHooks` first, falling
 * back to `jiti` on older Node runtimes.
 */
export async function loadTsEntrypoint(callerUrl, relativeTsPath) {
  const callerDir = dirname(realpathSync(fileURLToPath(callerUrl)));
  const entryPath = resolve(callerDir, relativeTsPath);

  if (ensureNodeTsHooks()) {
    try {
      return await import(pathToFileURL(entryPath).href);
    } catch {
      // Fall back to jiti on Node builds where strip-types is disabled or incomplete.
    }
  }

  const { createJiti } = await import("jiti");
  const jiti = createJiti(callerUrl);
  return await jiti.import(entryPath);
}
