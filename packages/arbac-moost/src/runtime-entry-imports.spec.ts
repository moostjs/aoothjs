import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vite-plus/test";

/**
 * `@atscript/core` is the Atscript compiler: its main entry loads rolldown,
 * whose native binding does not load from a bundled server. A run-time entry
 * of an `@aooth/*` package may reach `@atscript/core/nav` only, never the
 * compiler or a `./plugin` entry. The walk reads the sources, so it runs
 * before a build.
 */
const PACKAGES = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
/**
 * The only `@atscript/*` entries outside this workspace that run-time code may
 * load. `@atscript/db` and `@atscript/moost-db` keep the compiler out of their
 * own run-time entries (guarded in atscript-db).
 */
const RUNTIME_SAFE = new Set([
  "@atscript/core/nav",
  "@atscript/typescript/utils",
  "@atscript/db",
  "@atscript/moost-db",
  "@atscript/moost-wf",
]);

/** The source file at `base`, `base.ts` or `base/index.ts`. */
function sourceOf(base: string): string {
  const file = [base, `${base}.ts`, join(base, "index.ts")].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
  if (!file) throw new Error(`cannot resolve ${relative(PACKAGES, base)}`);
  return file;
}

/**
 * Workspace package names, and every published entry → its source file:
 * `./dist/x.mjs` ← `src/x.ts` or `src/x/index.ts`; an `.as` export is its own source.
 */
const NAMES: string[] = [];
const ENTRIES = new Map<string, string>();
for (const dir of readdirSync(PACKAGES)) {
  const manifest = join(PACKAGES, dir, "package.json");
  if (!existsSync(manifest)) continue;
  const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
    name: string;
    exports?: Record<string, string | { import?: string; default?: string }>;
  };
  NAMES.push(pkg.name);
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    const file = typeof target === "string" ? target : (target.import ?? target.default);
    if (!file) continue;
    const dist = /^\.\/dist\/(.+)\.mjs$/.exec(file)?.[1];
    const source = dist ? sourceOf(join(PACKAGES, dir, "src", dist)) : join(PACKAGES, dir, file);
    ENTRIES.set(pkg.name + subpath.slice(1), source);
  }
}

const isWorkspace = (spec: string) =>
  NAMES.some((name) => spec === name || spec.startsWith(`${name}/`));

/** A package import that may load the compiler: an `@atscript/*` entry not known to be safe, rolldown, an unplugin. */
const loadsCompiler = (spec: string) =>
  (spec.startsWith("@atscript/") && !RUNTIME_SAFE.has(spec)) || /^(rolldown|unplugin-)/.test(spec);

/** Module specifiers a file loads at run time (`import type` / `export type` are erased). */
function runtimeSpecifiers(file: string): string[] {
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    let spec: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) spec = node.moduleSpecifier;
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly) spec = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      spec = node.arguments[0];
    }
    if (spec && ts.isStringLiteralLike(spec)) specs.push(spec.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest));
  return specs;
}

/** The file a specifier loads; `null` for a package outside the workspace. */
function resolveSpecifier(from: string, spec: string): string | null {
  if (spec.startsWith(".")) return sourceOf(resolve(dirname(from), spec));
  const entry = ENTRIES.get(spec);
  if (entry) return entry;
  if (isWorkspace(spec)) {
    throw new Error(`${relative(PACKAGES, from)}: "${spec}" is not a published entry`);
  }
  return null;
}

/** The import chain from `entry` to the import that may load the compiler (the last link), or `undefined`. */
function chainToCompiler(entry: string): string[] | undefined {
  const parent = new Map<string, string | undefined>([[entry, undefined]]);
  const queue = [entry];
  for (const file of queue) {
    // An `.as` model compiles to a module importing `@atscript/typescript/utils` only.
    if (!file.endsWith(".ts")) continue;
    for (const spec of runtimeSpecifiers(file)) {
      if (loadsCompiler(spec)) {
        const chain = [spec];
        for (let at: string | undefined = file; at; at = parent.get(at)) {
          chain.unshift(relative(PACKAGES, at));
        }
        return chain;
      }
      const next = resolveSpecifier(file, spec);
      if (next && !parent.has(next)) {
        parent.set(next, file);
        queue.push(next);
      }
    }
  }
  return undefined;
}

const RUNTIME = [...ENTRIES].filter(
  ([entry, file]) => !entry.endsWith("/plugin") && file.endsWith(".ts"),
);

describe("run-time entries never load the Atscript compiler", () => {
  it("finds every package's entries", () => {
    expect(RUNTIME.length).toBeGreaterThanOrEqual(15);
  });

  it.each(RUNTIME)("%s", (_entry, file) => {
    expect(chainToCompiler(file)).toBeUndefined();
  });
});
