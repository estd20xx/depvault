// CommonJS resolution hook.
//
// We patch Module._resolveFilename — the lowest-level join point in CJS
// resolution. When `require('react')` runs, Node calls this function to
// produce the absolute path; we intercept bare specifiers and consult the
// DepVault resolver, falling back to default Node behavior for everything else.
//
// This file must be CommonJS (.cjs) because it uses Node's classic Module API.
// It's preloaded via `node --require=cjs-hook.cjs ...`.

'use strict';

const Module = require('node:module');
const path = require('node:path');
const core = require('./resolver-core.cjs');

// Eagerly init using the env var the CLI sets when spawning. If unset, we
// init lazily on first call from cwd — works for direct `node -r` usage.
const projectDir = process.env.DEPVAULT_PROJECT_DIR || process.cwd();
try {
  core.init(projectDir);
} catch (err) {
  // Defer the error to the first resolve attempt, where it'll surface with context.
  // Common cause: someone preloaded the hook in a non-DepVault project.
  if (process.env.DEPVAULT_DEBUG) {
    console.error('[depvault] init deferred:', err.message);
  }
}

const origResolveFilename = Module._resolveFilename;

Module._resolveFilename = function depvaultResolveFilename(request, parent, isMain, options) {
  // Builtins and relative/absolute paths bypass us entirely.
  if (typeof request !== 'string' || request.length === 0) {
    return origResolveFilename.call(this, request, parent, isMain, options);
  }
  if (request.startsWith('node:') || Module.builtinModules.includes(request)) {
    return origResolveFilename.call(this, request, parent, isMain, options);
  }
  if (request.startsWith('./') || request.startsWith('../') || path.isAbsolute(request)) {
    return origResolveFilename.call(this, request, parent, isMain, options);
  }

  const parentPath = parent && parent.filename ? parent.filename : null;
  let resolved = null;
  try {
    resolved = core.resolve(request, parentPath, 'require');
  } catch (err) {
    // Resolver errors shouldn't crash unrelated requires — fall through to Node.
    if (process.env.DEPVAULT_DEBUG) {
      console.error(`[depvault] cjs resolve error for ${request}:`, err.message);
    }
  }

  if (resolved) return resolved;

  // Fall through to Node. This handles two cases gracefully:
  //   1. Local files via internal Node paths we don't know about.
  //   2. Genuinely missing modules — Node will produce its standard MODULE_NOT_FOUND.
  return origResolveFilename.call(this, request, parent, isMain, options);
};

// Expose a small debug API for tests / tools.
Module._depvaultCore = core;
