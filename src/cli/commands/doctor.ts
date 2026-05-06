import path from 'node:path';
import fsp from 'node:fs/promises';
import { StoreManager } from '../../store/store-manager.js';
import { readLockfile } from '../../lockfile/lockfile.js';
import { log } from '../../utils/logger.js';
import { depvaultHome } from '../../utils/platform.js';
import { pathExists } from '../../utils/fs-utils.js';

export interface DoctorCmdArgs {
  cwd: string;
}

/**
 * `depvault doctor`
 *
 * A diagnostic. Reports:
 *   1. Total store disk usage and package count
 *   2. Whether the current project's lockfile is consistent with the store
 *   3. Packages with install scripts (likely native modules — flagged for attention)
 *   4. Disk-usage estimate of the equivalent npm install (very rough heuristic)
 *
 * Returns exit code 1 if the store is inconsistent with the project lockfile.
 */
export async function runDoctor(args: DoctorCmdArgs): Promise<number> {
  const store = new StoreManager();
  const usage = await store.diskUsage();
  log.info(`store: ${depvaultHome()}`);
  log.info(`store size: ${formatBytes(usage.totalBytes)}, ${usage.packageCount} package(s)`);

  const lf = await readLockfile(args.cwd).catch(() => null);
  if (!lf) {
    log.warn('no depvault-lock.json in current directory — skipping consistency check');
    return 0;
  }

  let missingCas = 0;
  let nativeCount = 0;
  let totalBytes = 0;
  for (const [key, entry] of Object.entries(lf.packages)) {
    const casPath = path.resolve(depvaultHome(), 'store', 'cas', entry.casKey);
    if (!(await pathExists(casPath))) {
      log.error(`missing in store: ${key}`);
      missingCas++;
      continue;
    }
    if (entry.hasInstallScript) {
      nativeCount++;
    }
    totalBytes += await dirSize(casPath);
  }

  log.info(`project: ${Object.keys(lf.packages).length} packages locked, ` +
    `${formatBytes(totalBytes)} on disk`);

  if (nativeCount) {
    log.warn(`${nativeCount} package(s) declare install scripts (likely native). DepVault skips lifecycle scripts in MVP — these may not work without manual rebuild.`);
  }

  if (missingCas) {
    log.error(`${missingCas} package(s) missing from store. Run 'depvault install' to repair.`);
    return 1;
  }

  log.info('store is consistent with lockfile');
  return 0;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    const entries = await fsp.readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) {
        const s = await fsp.stat(full).catch(() => null);
        if (s) total += s.size;
      }
    }
  }
  return total;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MiB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}
