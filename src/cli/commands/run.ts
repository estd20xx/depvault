import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pathExists } from '../../utils/fs-utils.js';
import { log } from '../../utils/logger.js';

export interface RunCmdArgs {
  cwd: string;
  /** First positional arg: either a script file or a script name in package.json. */
  target: string;
  /** Remaining args passed to the user's program. */
  forward: string[];
  /** Extra Node flags to inject before the entry. */
  nodeArgs?: string[];
}

/**
 * `depvault run <entry>` or `depvault run <package-json-script>`
 *
 * Spawns Node with the DepVault hooks preloaded:
 *   - --require ./cjs-hook.cjs
 *   - --import file://.../bootstrap.js
 *
 * The child Node process resolves all bare specifiers through the global store.
 * No node_modules is needed (or used).
 */
export async function runRun(args: RunCmdArgs): Promise<number> {
  const lockfile = path.join(args.cwd, 'depvault-lock.json');
  if (!(await pathExists(lockfile))) {
    throw new Error(
      `No depvault-lock.json in ${args.cwd}. Run 'depvault install' first.`,
    );
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  // here = .../dist/cli/commands. Resolver assets live at .../dist/resolver/.
  const distRoot = path.resolve(here, '..', '..');
  const cjsHook = path.join(distRoot, 'resolver', 'cjs-hook.cjs');
  const bootstrap = path.join(distRoot, 'resolver', 'bootstrap.js');

  const env = { ...process.env, DEPVAULT_PROJECT_DIR: args.cwd };
  const nodeArgs = [
    ...(args.nodeArgs ?? []),
    '--require', cjsHook,
    '--import', pathToFileURL(bootstrap).href,
  ];

  // If `target` looks like a file path, run it directly. Otherwise treat it as a
  // package.json script name (npm-style).
  const entry = await resolveEntry(args.cwd, args.target);
  nodeArgs.push(entry);
  nodeArgs.push(...args.forward);

  log.debug(`spawning: node ${nodeArgs.join(' ')}`);
  const child = spawn(process.execPath, nodeArgs, {
    cwd: args.cwd,
    env,
    stdio: 'inherit',
  });

  return await new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) {
        // Re-raise the signal in this process so callers see it.
        process.kill(process.pid, signal);
        resolve(1);
      } else {
        resolve(code ?? 0);
      }
    });
  });
}

async function resolveEntry(cwd: string, target: string): Promise<string> {
  // If target is an existing file path, prefer that.
  const asPath = path.isAbsolute(target) ? target : path.join(cwd, target);
  if (await pathExists(asPath)) return asPath;

  // Otherwise, look up in package.json scripts. We don't run shell scripts —
  // we extract the leading "node entry.js [args]" if present, similar to npm run
  // with --node-only semantics.
  const pkgJsonPath = path.join(cwd, 'package.json');
  if (await pathExists(pkgJsonPath)) {
    const { readJson } = await import('../../utils/fs-utils.js');
    const pkg = await readJson<{ scripts?: Record<string, string>; main?: string }>(pkgJsonPath);
    if (pkg.scripts && pkg.scripts[target]) {
      const cmd = pkg.scripts[target].trim();
      // Naive parse: take first whitespace token as entry if it ends with a JS-ish ext.
      const tokens = cmd.split(/\s+/);
      // If the script starts with "node", take the next token.
      let entryToken = tokens[0];
      if (entryToken === 'node' && tokens.length > 1) entryToken = tokens[1];
      const entryPath = path.isAbsolute(entryToken) ? entryToken : path.join(cwd, entryToken);
      if (await pathExists(entryPath)) return entryPath;
      throw new Error(
        `depvault run can't execute non-node scripts. Script "${target}" was: ${cmd}`,
      );
    }
  }

  throw new Error(`Cannot resolve entry: ${target} (not a file, not a script)`);
}
