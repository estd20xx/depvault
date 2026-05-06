import path from 'node:path';
import { readJson, writeJson, pathExists } from '../utils/fs-utils.js';
import { LOCKFILE_NAME, LOCKFILE_VERSION, type Lockfile, type LockfilePackageEntry } from './types.js';
import { casKeyForIntegrity } from '../store/integrity.js';
import type { ResolutionResult } from '../installer/dep-graph.js';

export function lockfilePath(projectDir: string): string {
  return path.join(projectDir, LOCKFILE_NAME);
}

export async function readLockfile(projectDir: string): Promise<Lockfile | null> {
  const p = lockfilePath(projectDir);
  if (!(await pathExists(p))) return null;
  const lf = await readJson<Lockfile>(p);
  if (lf.lockfileVersion !== LOCKFILE_VERSION) {
    throw new Error(
      `${LOCKFILE_NAME} version ${lf.lockfileVersion} is incompatible with this DepVault (expected ${LOCKFILE_VERSION}). Run \`depvault install\` to regenerate.`,
    );
  }
  return lf;
}

export async function writeLockfile(projectDir: string, lf: Lockfile): Promise<void> {
  await writeJson(lockfilePath(projectDir), lf);
}

/**
 * Build a Lockfile from a fresh dep-graph resolution. Pure: no I/O.
 */
export function lockfileFromResolution(
  projectMeta: { name?: string; version?: string },
  result: ResolutionResult,
): Lockfile {
  const packages: Record<string, LockfilePackageEntry> = {};
  for (const [key, node] of result.packages) {
    const entry: LockfilePackageEntry = {
      integrity: node.integrity,
      resolved: node.tarballUrl,
      casKey: casKeyForIntegrity(node.integrity),
    };
    if (Object.keys(node.dependencies).length) entry.dependencies = sortKeys(node.dependencies);
    if (Object.keys(node.optionalDependencies).length) {
      entry.optionalDependencies = sortKeys(node.optionalDependencies);
    }
    if (Object.keys(node.peerDependencies).length) {
      entry.peerDependencies = sortKeys(node.peerDependencies);
    }
    if (node.hasInstallScript) entry.hasInstallScript = true;
    if (node.type) entry.type = node.type;
    if (node.os) entry.os = node.os;
    if (node.cpu) entry.cpu = node.cpu;
    packages[key] = entry;
  }

  return {
    lockfileVersion: LOCKFILE_VERSION,
    name: projectMeta.name,
    version: projectMeta.version,
    dependencies: sortKeys(result.rootDeps),
    packages: sortKeys(packages),
  };
}

function sortKeys<T>(obj: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of Object.keys(obj).sort()) out[k] = obj[k];
  return out;
}
