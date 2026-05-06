// Pure-JS resolver core, shared by the CJS patch and the ESM loader.
//
// This file is intentionally CommonJS so both consumers can load it the same way:
//   - cjs-hook.cjs:  require('./resolver-core.cjs')
//   - loader.js (ESM): createRequire(import.meta.url)('./resolver-core.cjs')
//
// It must not import anything outside Node core — the loader runs in a context
// where userland modules (including TypeScript outputs) may not be loadable.
//
// All public functions are sync. Module resolution must be sync to satisfy CJS
// semantics; the ESM loader awaits its own logic but the underlying lookup is sync.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const os = require('node:os');

const BUILTINS = new Set(Module.builtinModules);

// -- Store paths ------------------------------------------------------------

function depvaultHome() {
  if (process.env.DEPVAULT_HOME) return path.resolve(process.env.DEPVAULT_HOME);
  return path.join(os.homedir(), '.depvault');
}
function casDir() {
  return path.join(depvaultHome(), 'store', 'cas');
}

// -- State ------------------------------------------------------------------
//
// Initialized once at startup with the project directory. The state contains:
//   - the parsed lockfile
//   - a CAS-path -> "name@version" reverse index, built by walking lockfile.packages
//   - a sorted list of CAS paths (longest first), for prefix-matching importer paths
//   - a resolution cache (specifier+importer -> absolute path), used hot
//   - a package.json cache, used hot

let STATE = null;

function init(projectDir) {
  const resolvedDir = path.resolve(projectDir);
  if (STATE && STATE.projectDir === resolvedDir) return STATE;

  const lfPath = path.join(resolvedDir, 'depvault-lock.json');
  if (!fs.existsSync(lfPath)) {
    throw new Error(
      `depvault: depvault-lock.json not found at ${lfPath}.\n` +
      `Run 'depvault install' to generate it before running with the resolver.`,
    );
  }

  const lockfile = JSON.parse(fs.readFileSync(lfPath, 'utf8'));
  if (lockfile.lockfileVersion !== 1) {
    throw new Error(`depvault: lockfile version ${lockfile.lockfileVersion} not supported. Re-run 'depvault install'.`);
  }

  const casByPath = new Map();
  for (const [key, entry] of Object.entries(lockfile.packages || {})) {
    const dir = path.resolve(casDir(), entry.casKey);
    casByPath.set(dir, key);
  }

  // Sort longest-first so nested CAS paths (e.g. one that's a subpath of another)
  // match correctly. In practice CAS paths are siblings, but the ordering is
  // a defensive measure.
  const sortedCasPaths = [...casByPath.keys()].sort((a, b) => b.length - a.length);

  STATE = {
    projectDir: resolvedDir,
    lockfile,
    casByPath,
    sortedCasPaths,
    resolveCache: new Map(),
    pkgJsonCache: new Map(),
  };
  return STATE;
}

function ensureInit() {
  if (!STATE) {
    const dir = process.env.DEPVAULT_PROJECT_DIR || process.cwd();
    init(dir);
  }
  return STATE;
}

// -- Importer identification ------------------------------------------------
//
// Given the absolute path of the file doing `require('foo')`, return either
// "name@version" (the package that owns that file) or "ROOT" (the project itself).
// Files outside both the store and the project root also return "ROOT" — they
// only get to see the project's direct deps. Tests, scripts, etc. all qualify.

function identifyImporter(parentPath, st) {
  if (!parentPath) return 'ROOT';
  const norm = path.resolve(parentPath);
  for (const casPath of st.sortedCasPaths) {
    if (norm === casPath || norm.startsWith(casPath + path.sep)) {
      return st.casByPath.get(casPath);
    }
  }
  return 'ROOT';
}

// -- Specifier parsing ------------------------------------------------------

function parseSpecifier(spec) {
  // Bare specifier; never called with relative/absolute paths.
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    if (parts.length < 2) {
      throw new Error(`Invalid scoped specifier: ${spec}`);
    }
    const name = `${parts[0]}/${parts[1]}`;
    const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
    return { name, subpath };
  }
  const slash = spec.indexOf('/');
  if (slash === -1) return { name: spec, subpath: '.' };
  return { name: spec.slice(0, slash), subpath: `./${spec.slice(slash + 1)}` };
}

// -- Dep lookup -------------------------------------------------------------

function resolveDepVersion(importerKey, name, st) {
  if (importerKey === 'ROOT') {
    return st.lockfile.dependencies?.[name];
  }
  const entry = st.lockfile.packages[importerKey];
  if (!entry) return undefined;
  return (
    entry.dependencies?.[name] ||
    entry.optionalDependencies?.[name] ||
    entry.peerDependencies?.[name] ||
    undefined
  );
}

// -- package.json lookup ----------------------------------------------------

function readPkgJson(pkgDir, st) {
  if (st.pkgJsonCache.has(pkgDir)) return st.pkgJsonCache.get(pkgDir);
  const p = path.join(pkgDir, 'package.json');
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    parsed = null;
  }
  st.pkgJsonCache.set(pkgDir, parsed);
  return parsed;
}

// -- File probing -----------------------------------------------------------

function probe(p) {
  // No-extension probe: try as a file, then with common extensions, then as a dir.
  // Order matches Node.js core resolution closely.
  const candidates = [p, `${p}.js`, `${p}.cjs`, `${p}.mjs`, `${p}.json`, `${p}.node`];
  for (const c of candidates) {
    try {
      const s = fs.statSync(c);
      if (s.isFile()) return c;
    } catch { /* ignore */ }
  }
  // Try as directory with index files.
  try {
    const s = fs.statSync(p);
    if (s.isDirectory()) {
      for (const idx of ['index.js', 'index.cjs', 'index.mjs', 'index.json']) {
        const ip = path.join(p, idx);
        try {
          const ss = fs.statSync(ip);
          if (ss.isFile()) return ip;
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return null;
}

// -- exports field resolution ----------------------------------------------
//
// Implements a practical subset of Node's exports-field algorithm:
//   - String shorthand: { exports: "./lib/index.js" }
//   - Subpath map: { exports: { ".": "...", "./feature": "..." } }
//   - Conditional map: { exports: { import: "...", require: "...", default: "..." } }
//   - Mixed: subpath -> conditional -> string
//   - Wildcard subpaths: "./features/*" -> "./src/features/*.js"
//   - Arrays of fallbacks
//
// Skipped intentionally for MVP: imports field, package self-reference,
// "exports" with "node-addons" condition (rare).

function isConditionalShorthand(obj) {
  // True iff the object has no keys starting with "." — i.e. it's a flat
  // condition map living at the root of the exports field.
  for (const k of Object.keys(obj)) {
    if (k.startsWith('.')) return false;
  }
  return true;
}

function resolveExportsTarget(target, condition, matched) {
  if (target == null) return null;
  if (typeof target === 'string') {
    return matched != null ? target.replace(/\*/g, matched) : target;
  }
  if (Array.isArray(target)) {
    for (const t of target) {
      const r = resolveExportsTarget(t, condition, matched);
      if (r) return r;
    }
    return null;
  }
  if (typeof target === 'object') {
    return resolveCondition(target, condition, matched);
  }
  return null;
}

function resolveCondition(condMap, condition, matched) {
  // Check conditions in priority order. Node + import/require + default form
  // the standard set; we don't implement "browser" since this is a Node tool.
  const tryKey = (k) => {
    if (k in condMap) {
      const r = resolveExportsTarget(condMap[k], condition, matched);
      if (r) return r;
    }
    return null;
  };
  if (condition === 'import') {
    return tryKey('import') || tryKey('node') || tryKey('default');
  }
  if (condition === 'require') {
    return tryKey('require') || tryKey('node') || tryKey('default');
  }
  return tryKey('default');
}

function resolveExports(exportsField, subpath, condition) {
  if (typeof exportsField === 'string') {
    return subpath === '.' ? exportsField : null;
  }
  if (!exportsField || typeof exportsField !== 'object') return null;

  if (isConditionalShorthand(exportsField)) {
    // Conditional shorthand only meaningful at "."
    return subpath === '.' ? resolveCondition(exportsField, condition, null) : null;
  }

  // Subpath map. Try exact match first, then wildcard patterns.
  if (subpath in exportsField) {
    return resolveExportsTarget(exportsField[subpath], condition, null);
  }
  for (const key of Object.keys(exportsField)) {
    if (key.endsWith('/*') || key.endsWith('*')) {
      const starIdx = key.indexOf('*');
      const prefix = key.slice(0, starIdx);
      const suffix = key.slice(starIdx + 1);
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
        const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
        const r = resolveExportsTarget(exportsField[key], condition, matched);
        if (r) return r;
      }
    }
  }
  return null;
}

// -- Subpath resolution within a package ------------------------------------

function resolveSubpath(pkgDir, subpath, condition, st) {
  const pkgJson = readPkgJson(pkgDir, st);

  if (pkgJson && pkgJson.exports !== undefined) {
    const target = resolveExports(pkgJson.exports, subpath, condition);
    if (!target) return null; // exports map is exclusive — no fallback to main/file probe.
    if (!target.startsWith('./')) {
      // Defensive: exports targets must be relative. Pass through anyway — probe handles absolute.
    }
    const abs = path.resolve(pkgDir, target);
    return probe(abs) || (fs.existsSync(abs) ? abs : null);
  }

  if (subpath === '.') {
    if (pkgJson) {
      const main = condition === 'import' && typeof pkgJson.module === 'string'
        ? pkgJson.module
        : (pkgJson.main || 'index.js');
      const r = probe(path.resolve(pkgDir, main));
      if (r) return r;
    }
    return probe(path.join(pkgDir, 'index'));
  }

  // No exports field, non-default subpath: do path-based lookup.
  return probe(path.resolve(pkgDir, subpath));
}

// -- Public entry point -----------------------------------------------------

function resolve(request, importerPath, condition) {
  const st = ensureInit();

  // Pass through: builtins, relative, and absolute paths. Node handles those itself.
  if (BUILTINS.has(request) || request.startsWith('node:')) return null;
  if (request.startsWith('./') || request.startsWith('../') || request.startsWith('/') || /^[A-Za-z]:[\\/]/.test(request)) {
    return null;
  }

  const cacheKey = `${importerPath || ''}|${condition}|${request}`;
  if (st.resolveCache.has(cacheKey)) return st.resolveCache.get(cacheKey);

  const importer = identifyImporter(importerPath, st);
  let parsed;
  try {
    parsed = parseSpecifier(request);
  } catch {
    st.resolveCache.set(cacheKey, null);
    return null;
  }
  const { name, subpath } = parsed;

  const version = resolveDepVersion(importer, name, st);
  if (!version) {
    // Not declared — let Node fall through and produce a helpful MODULE_NOT_FOUND.
    st.resolveCache.set(cacheKey, null);
    return null;
  }

  const pkgKey = `${name}@${version}`;
  const entry = st.lockfile.packages[pkgKey];
  if (!entry) {
    st.resolveCache.set(cacheKey, null);
    return null;
  }
  const pkgDir = path.resolve(casDir(), entry.casKey);
  const resolved = resolveSubpath(pkgDir, subpath, condition, st);
  st.resolveCache.set(cacheKey, resolved);
  return resolved;
}

// Used by the ESM loader when it's asked to load a CAS file with no extension —
// the loader needs to know the package format to pick the right module type.
function packageTypeFor(filePath) {
  const st = ensureInit();
  for (const casPath of st.sortedCasPaths) {
    if (filePath === casPath || filePath.startsWith(casPath + path.sep)) {
      const key = st.casByPath.get(casPath);
      const entry = st.lockfile.packages[key];
      return entry?.type || 'commonjs';
    }
  }
  return 'commonjs';
}

module.exports = {
  init,
  resolve,
  parseSpecifier,
  identifyImporter,
  packageTypeFor,
  casDir,
  depvaultHome,
  ensureInit,
};
