// ESM loader hooks. Registered via `module.register()` from the bootstrap entry,
// or wired in with `--import` / `--experimental-loader` on the command line.
//
// Implements the modern Node loader API:
//   - resolve(specifier, context, nextResolve)
//   - load(url, context, nextLoad)  — only used for CAS-rooted files where we
//     need to pick the right format (CJS vs ESM) based on the lockfile.
//
// Resolution logic is delegated to resolver-core.cjs, the same module the CJS
// hook uses. This keeps both code paths in lock-step on subtle behavior like
// exports-field condition matching.

import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

interface ResolverCore {
  init(projectDir: string): unknown;
  ensureInit(): unknown;
  resolve(request: string, importerPath: string | null, condition: 'import' | 'require'): string | null;
  packageTypeFor(filePath: string): 'module' | 'commonjs';
  casDir(): string;
}

// `import.meta.url` lets us createRequire pointing at this loader's location.
// resolver-core.cjs sits next to it in dist/.
const require = createRequire(import.meta.url);
const core: ResolverCore = require('./resolver-core.cjs');

// Initialize eagerly. If DEPVAULT_PROJECT_DIR is unset we fall back to cwd.
try {
  core.init(process.env.DEPVAULT_PROJECT_DIR || process.cwd());
} catch (err) {
  if (process.env.DEPVAULT_DEBUG) {
    process.stderr.write(`[depvault] esm loader init deferred: ${(err as Error).message}\n`);
  }
}

interface ResolveContext {
  parentURL?: string;
  conditions?: string[];
  importAssertions?: Record<string, string>;
}
interface ResolveResult {
  url: string;
  format?: 'module' | 'commonjs' | 'json' | 'wasm' | 'builtin';
  shortCircuit?: boolean;
}
type NextResolve = (specifier: string, context: ResolveContext) => Promise<ResolveResult>;

interface LoadContext {
  format?: string;
  conditions?: string[];
  importAssertions?: Record<string, string>;
}
interface LoadResult {
  source?: string | ArrayBuffer | Uint8Array | null;
  format: string;
  shortCircuit?: boolean;
}
type NextLoad = (url: string, context: LoadContext) => Promise<LoadResult>;

export async function resolve(
  specifier: string,
  context: ResolveContext,
  nextResolve: NextResolve,
): Promise<ResolveResult> {
  // Pass-through cases: builtins, relative paths, absolute paths, file: URLs.
  if (
    specifier.startsWith('node:') ||
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier.startsWith('/') ||
    specifier.startsWith('file://') ||
    specifier.startsWith('data:') ||
    /^[A-Za-z]:[\\/]/.test(specifier)
  ) {
    return nextResolve(specifier, context);
  }

  const parentPath = context.parentURL && context.parentURL.startsWith('file://')
    ? fileURLToPath(context.parentURL)
    : null;

  const resolved = core.resolve(specifier, parentPath, 'import');
  if (!resolved) {
    return nextResolve(specifier, context);
  }

  const url = pathToFileURL(resolved).href;
  const format = await formatForFile(resolved);

  return { url, format, shortCircuit: true };
}

export async function load(
  url: string,
  context: LoadContext,
  nextLoad: NextLoad,
): Promise<LoadResult> {
  // Only intervene for CAS-rooted files where Node can't auto-detect the format
  // (because there's no walk to a package.json with type:"module" in node_modules).
  if (!url.startsWith('file://')) return nextLoad(url, context);

  const filePath = fileURLToPath(url);
  const casRoot = path.resolve(core.casDir());
  if (!filePath.startsWith(casRoot + path.sep)) return nextLoad(url, context);

  const ctx: LoadContext = { ...context };
  if (!ctx.format) {
    ctx.format = await formatForFile(filePath);
  }
  return nextLoad(url, ctx);
}

async function formatForFile(filePath: string): Promise<'module' | 'commonjs' | 'json' | 'wasm'> {
  if (filePath.endsWith('.mjs')) return 'module';
  if (filePath.endsWith('.cjs')) return 'commonjs';
  if (filePath.endsWith('.json')) return 'json';
  if (filePath.endsWith('.wasm')) return 'wasm';
  if (filePath.endsWith('.node')) return 'commonjs'; // native addons load via require
  // .js: depends on the package's type field.
  const t = core.packageTypeFor(filePath);
  return t === 'module' ? 'module' : 'commonjs';
}
