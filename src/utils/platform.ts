import os from 'node:os';
import path from 'node:path';

// Resolves the user-level NDVE root. Override with NDVE_HOME for CI / shared caches.
export function ndveHome(): string {
  if (process.env.NDVE_HOME) return path.resolve(process.env.NDVE_HOME);
  return path.join(os.homedir(), '.ndve');
}

export function storeDir(): string {
  return path.join(ndveHome(), 'store');
}

export function casDir(): string {
  // Content-addressed blob store. Files keyed by the sha256 of their unpacked content layout.
  return path.join(storeDir(), 'cas');
}

export function packagesDir(): string {
  // Human-readable view: <name>/<version> -> resolves into a CAS directory via a marker file.
  return path.join(storeDir(), 'packages');
}

export function metaDir(): string {
  return path.join(storeDir(), 'meta');
}

export function tmpDir(): string {
  return path.join(ndveHome(), 'tmp');
}

export function platformKey(): string {
  // For native module builds — addons can't be shared across these axes.
  return `${process.platform}-${process.arch}-node${process.versions.modules}`;
}

export function isWindows(): boolean {
  return process.platform === 'win32';
}
