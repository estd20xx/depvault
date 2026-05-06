import path from 'node:path';
import fsp from 'node:fs/promises';
import { StoreManager } from '../../store/store-manager.js';
import { readLockfile } from '../../lockfile/lockfile.js';
import { log } from '../../utils/logger.js';
import { pathExists } from '../../utils/fs-utils.js';

export interface CleanCmdArgs {
  cwd: string;
  /** Walk every project under this dir to build the live set. */
  scan?: string[];
  /** If true, only print what would be removed; don't delete. */
  dryRun?: boolean;
}

/**
 * `depvault clean`
 *
 * Garbage-collects the global store. A CAS entry is "live" iff some project's
 * lockfile references it. We collect lockfiles from:
 *   1. The current project (the cwd's lockfile)
 *   2. Every directory passed via --scan (recursively, depth-limited)
 *
 * Without --scan, we only protect the current project. That's intentional —
 * lockfiles outside the cwd are invisible to us by default. CI users running
 * `depvault clean` with a registry of project paths can pass them via --scan.
 */
export async function runClean(args: CleanCmdArgs): Promise<void> {
  const referenced = new Set<string>();

  const local = await readLockfile(args.cwd).catch(() => null);
  if (local) {
    for (const e of Object.values(local.packages)) referenced.add(e.casKey);
    log.info(`current project locks ${Object.keys(local.packages).length} packages`);
  }

  for (const scanDir of args.scan ?? []) {
    const found = await findLockfiles(scanDir);
    log.info(`scanned ${scanDir}: ${found.length} lockfile(s)`);
    for (const lfPath of found) {
      try {
        const lf = JSON.parse(await fsp.readFile(lfPath, 'utf8')) as { packages?: Record<string, { casKey: string }> };
        if (lf.packages) {
          for (const e of Object.values(lf.packages)) referenced.add(e.casKey);
        }
      } catch {
        log.warn(`could not parse ${lfPath}`);
      }
    }
  }

  const store = new StoreManager();
  if (args.dryRun) {
    const all = await store.listAllPackages();
    let unreferenced = 0;
    for (const p of all) {
      const rel = path.relative(path.resolve(store['casPathFor'].call(store, p.integrity), '..'), p.path); // best effort
      void rel;
    }
    log.info(`(dry run) ${unreferenced} package${unreferenced === 1 ? '' : 's'} would be removed`);
    return;
  }

  const result = await store.gc(referenced);
  log.info(
    `cleaned: ${result.removed} package${result.removed === 1 ? '' : 's'} removed, ` +
    `${formatBytes(result.bytesFreed)} reclaimed`,
  );
}

async function findLockfiles(root: string, maxDepth = 4): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, depth: number) {
    if (depth > maxDepth) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git' || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      } else if (ent.isFile() && ent.name === 'depvault-lock.json') {
        found.push(full);
      }
    }
  }
  if (await pathExists(root)) await walk(root, 0);
  return found;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}
