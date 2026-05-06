import path from 'node:path';
import { readJson, writeJson, pathExists } from '../../utils/fs-utils.js';
import { install } from '../../installer/installer.js';
import { log } from '../../utils/logger.js';

interface PackageJson {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface RemoveCmdArgs {
  cwd: string;
  packages: string[];
}

/**
 * `depvault remove <pkg...>`
 *
 * Removes from package.json then re-installs to refresh the lockfile.
 * The store itself is untouched — `depvault clean` is the way to reclaim space.
 */
export async function runRemove(args: RemoveCmdArgs): Promise<void> {
  const pkgPath = path.join(args.cwd, 'package.json');
  if (!(await pathExists(pkgPath))) {
    throw new Error(`No package.json in ${args.cwd}.`);
  }
  const pkg = await readJson<PackageJson>(pkgPath);

  let removed = 0;
  for (const name of args.packages) {
    if (pkg.dependencies?.[name] !== undefined) {
      delete pkg.dependencies[name];
      removed++;
      log.info(`- ${name}`);
    }
    if (pkg.optionalDependencies?.[name] !== undefined) {
      delete pkg.optionalDependencies[name];
      removed++;
      log.info(`- ${name} (optional)`);
    }
  }

  if (!removed) {
    log.warn('nothing to remove');
    return;
  }

  await writeJson(pkgPath, pkg);
  await install({ projectDir: args.cwd });
}
