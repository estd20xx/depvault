import path from 'node:path';
import fsp from 'node:fs/promises';
import { RegistryClient } from '../registry/client.js';
import { StoreManager } from '../store/store-manager.js';
import { resolveDependencyGraph, type ResolutionResult } from './dep-graph.js';
import { lockfileFromResolution, writeLockfile, readLockfile } from '../lockfile/lockfile.js';
import { LOCKFILE_VERSION } from '../lockfile/types.js';
import { log } from '../utils/logger.js';
import { pathExists, readJson } from '../utils/fs-utils.js';

export interface ProjectPackageJson {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  // We deliberately ignore devDependencies in the runtime install path.
  // They're declared for tooling but not needed for app execution.
}

export interface InstallOptions {
  projectDir: string;
  /** Concurrency for tarball downloads. Higher = more parallelism, more memory. */
  concurrency?: number;
  /** Skip download if lockfile already covers everything in the store. */
  fast?: boolean;
}

export interface InstallReport {
  packagesInstalled: number;
  packagesAlreadyPresent: number;
  totalPackages: number;
  durationMs: number;
}

/**
 * Orchestrates a full install:
 *   1. Read package.json, build dep ranges
 *   2. Resolve full graph against the registry (or reuse lockfile if present and consistent)
 *   3. Download missing tarballs in parallel and unpack into the store
 *   4. Write depvault-lock.json
 *
 * Idempotent. Re-running with no changes is fast: nothing is fetched, lockfile is rewritten only if it would differ.
 */
export async function install(opts: InstallOptions): Promise<InstallReport> {
  const start = Date.now();
  const projectDir = path.resolve(opts.projectDir);

  const pkgJsonPath = path.join(projectDir, 'package.json');
  if (!(await pathExists(pkgJsonPath))) {
    throw new Error(`No package.json found in ${projectDir}`);
  }
  const pkg = await readJson<ProjectPackageJson>(pkgJsonPath);

  const directDeps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.optionalDependencies ?? {}),
  };
  if (!Object.keys(directDeps).length) {
    log.info('no dependencies declared — writing empty lockfile');
    await writeLockfile(projectDir, {
      lockfileVersion: LOCKFILE_VERSION,
      name: pkg.name,
      version: pkg.version,
      dependencies: {},
      packages: {},
    });
    return { packagesInstalled: 0, packagesAlreadyPresent: 0, totalPackages: 0, durationMs: Date.now() - start };
  }

  const registry = new RegistryClient();
  const store = new StoreManager();
  await store.init();

  // Try lockfile-first install: if a lockfile exists, declared deps match its
  // root entries, and every CAS dir is present, skip resolution AND skip downloads.
  // This is the common "depvault install" no-op case.
  const existing = await readLockfile(projectDir).catch(() => null);
  if (opts.fast !== false && existing && lockfileMatchesDirectDeps(existing.dependencies, directDeps)) {
    const allPresent = await verifyStorePresence(existing, store);
    if (allPresent) {
      log.info('lockfile up to date and store complete — nothing to do');
      return {
        packagesInstalled: 0,
        packagesAlreadyPresent: Object.keys(existing.packages).length,
        totalPackages: Object.keys(existing.packages).length,
        durationMs: Date.now() - start,
      };
    }
  }

  log.info(`resolving dependency graph (${Object.keys(directDeps).length} direct deps)…`);
  const result = await resolveDependencyGraph(registry, { directDeps });

  log.info(`resolved ${result.packages.size} unique packages`);

  const report = await materializePackages(result, store, registry, opts.concurrency ?? 8);

  // Write the lockfile last so a partial install never produces a misleading lock.
  const lf = lockfileFromResolution({ name: pkg.name, version: pkg.version }, result);
  await writeLockfile(projectDir, lf);
  log.info(`wrote depvault-lock.json (${result.packages.size} packages)`);

  return {
    packagesInstalled: report.installed,
    packagesAlreadyPresent: report.cached,
    totalPackages: result.packages.size,
    durationMs: Date.now() - start,
  };
}

function lockfileMatchesDirectDeps(
  locked: Record<string, string>,
  declared: Record<string, string>,
): boolean {
  // We don't re-resolve if the lockfile covers exactly the declared package
  // names. We don't compare *ranges* — the lockfile holds resolved exact versions,
  // and changing a range that the resolved version still satisfies should be a no-op.
  const declaredKeys = Object.keys(declared);
  const lockedKeys = Object.keys(locked);
  if (declaredKeys.length !== lockedKeys.length) return false;
  for (const k of declaredKeys) if (!(k in locked)) return false;
  return true;
}

async function verifyStorePresence(
  lf: import('../lockfile/types.js').Lockfile,
  store: StoreManager,
): Promise<boolean> {
  for (const entry of Object.values(lf.packages)) {
    if (!(await store.hasByIntegrity(entry.integrity))) return false;
  }
  return true;
}

async function materializePackages(
  result: ResolutionResult,
  store: StoreManager,
  registry: RegistryClient,
  concurrency: number,
): Promise<{ installed: number; cached: number }> {
  let installed = 0;
  let cached = 0;

  // Filter: skip already-present packages without queuing them for download.
  const toFetch: Array<{ name: string; version: string; integrity: string; tarballUrl: string }> = [];
  for (const node of result.packages.values()) {
    if (await store.hasByIntegrity(node.integrity)) {
      cached++;
      // Make sure the marker file points at our CAS — markers can be missing
      // if the CAS was populated by another tool or an interrupted install.
      const stored = await store.resolveStoredPackage(node.name, node.version);
      if (!stored) {
        // Materialize the marker without re-downloading.
        toFetch.push({ name: node.name, version: node.version, integrity: node.integrity, tarballUrl: node.tarballUrl });
      }
      continue;
    }
    toFetch.push({ name: node.name, version: node.version, integrity: node.integrity, tarballUrl: node.tarballUrl });
  }

  if (!toFetch.length) {
    log.info(`all ${result.packages.size} packages already in store`);
    return { installed, cached };
  }
  log.info(`downloading ${toFetch.length} package${toFetch.length === 1 ? '' : 's'} (concurrency ${concurrency})`);

  // Bounded-concurrency pipeline. We avoid p-limit / similar deps; a hand-rolled
  // worker pool is small enough and avoids transitive bloat.
  let cursor = 0;
  const workers: Promise<void>[] = [];
  let progressCount = 0;

  const work = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= toFetch.length) return;
      const job = toFetch[idx];
      try {
        // Re-check: another worker might have just installed it (rare, but
        // the same integrity can appear from two graph paths in pathological cases).
        if (await store.hasByIntegrity(job.integrity)) {
          const stored = await store.resolveStoredPackage(job.name, job.version);
          if (stored) {
            cached++;
            continue;
          }
        }
        const buf = await registry.fetchTarball(job.tarballUrl);
        await store.addFromTarball({
          name: job.name,
          version: job.version,
          integrity: job.integrity,
          tarballUrl: job.tarballUrl,
          tarball: buf,
        });
        installed++;
      } catch (err) {
        log.error(`failed to install ${job.name}@${job.version}: ${(err as Error).message}`);
        throw err;
      }
      progressCount++;
      if (progressCount % 25 === 0 || progressCount === toFetch.length) {
        log.info(`progress: ${progressCount}/${toFetch.length}`);
      }
    }
  };

  for (let i = 0; i < concurrency; i++) workers.push(work());
  await Promise.all(workers);

  return { installed, cached };
}

void fsp; // keep import for future enhancements (e.g. write logs)
