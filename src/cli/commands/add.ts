import path from 'node:path';
import { readJson, writeJson, pathExists } from '../../utils/fs-utils.js';
import { install } from '../../installer/installer.js';
import { log } from '../../utils/logger.js';
import { RegistryClient } from '../../registry/client.js';

interface PackageJson {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface AddCmdArgs {
  cwd: string;
  packages: string[]; // accepts "react", "react@^18", "react@latest", etc.
}

/**
 * `depvault add <pkg...>`
 *
 * For each input:
 *   - If a version/range is provided, use it verbatim
 *   - Otherwise, ask the registry for "latest" and pin "^X.Y.Z" (npm-style)
 *
 * Then write package.json and run a full install.
 */
export async function runAdd(args: AddCmdArgs): Promise<void> {
  if (!args.packages.length) {
    throw new Error('No packages specified. Usage: depvault add <pkg> [pkg...]');
  }

  const pkgPath = path.join(args.cwd, 'package.json');
  if (!(await pathExists(pkgPath))) {
    throw new Error(`No package.json in ${args.cwd}. Create one first.`);
  }
  const pkg = await readJson<PackageJson>(pkgPath);
  pkg.dependencies = pkg.dependencies ?? {};

  const registry = new RegistryClient();

  for (const spec of args.packages) {
    const { name, range } = parseAddSpec(spec);
    if (range) {
      pkg.dependencies[name] = range;
      log.info(`+ ${name}@${range}`);
    } else {
      const packument = await registry.fetchPackument(name);
      const latest = packument['dist-tags']?.latest;
      if (!latest) throw new Error(`Cannot determine latest version of ${name}`);
      pkg.dependencies[name] = `^${latest}`;
      log.info(`+ ${name}@^${latest}`);
    }
  }

  pkg.dependencies = sortKeys(pkg.dependencies);
  await writeJson(pkgPath, pkg);

  await install({ projectDir: args.cwd });
}

function parseAddSpec(spec: string): { name: string; range: string | null } {
  // Handle "@scope/foo@^1.2.3" — the first "@" is part of the name.
  if (spec.startsWith('@')) {
    const at = spec.indexOf('@', 1);
    if (at === -1) return { name: spec, range: null };
    return { name: spec.slice(0, at), range: spec.slice(at + 1) };
  }
  const at = spec.indexOf('@');
  if (at === -1) return { name: spec, range: null };
  return { name: spec.slice(0, at), range: spec.slice(at + 1) };
}

function sortKeys<T>(obj: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of Object.keys(obj).sort()) out[k] = obj[k];
  return out;
}
