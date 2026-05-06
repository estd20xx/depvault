import { Command } from 'commander';
import { log } from '../utils/logger.js';
import { runInstall } from './commands/install.js';
import { runAdd } from './commands/add.js';
import { runRemove } from './commands/remove.js';
import { runRun } from './commands/run.js';
import { runClean } from './commands/clean.js';
import { runDoctor } from './commands/doctor.js';

export async function runCli(argv: string[]): Promise<void> {
  const program = new Command();
  program
    .name('depvault')
    .description('DepVault — global content-addressable dependency store + runtime resolver. No node_modules per project.')
    .version('0.1.0', '-v, --version')
    // Allow `depvault run app.js -- --flag-for-app` style. Anything after `--` goes through.
    .enablePositionalOptions();

  program
    .command('install')
    .alias('i')
    .description('Resolve dependencies, populate the global store, write depvault-lock.json')
    .option('-C, --cwd <dir>', 'project directory', process.cwd())
    .option('-c, --concurrency <n>', 'tarball download concurrency', (v) => parseInt(v, 10), 8)
    .option('--no-fast', 'always re-resolve from registry, even if lockfile is up-to-date')
    .action(async (opts) => {
      try {
        await runInstall({ cwd: opts.cwd, concurrency: opts.concurrency, fast: opts.fast });
      } catch (err) {
        log.error((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command('add <packages...>')
    .description('Add packages to dependencies and install (e.g. depvault add react @vue/runtime-core@^3.4)')
    .option('-C, --cwd <dir>', 'project directory', process.cwd())
    .action(async (packages: string[], opts) => {
      try {
        await runAdd({ cwd: opts.cwd, packages });
      } catch (err) {
        log.error((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command('remove <packages...>')
    .alias('rm')
    .description('Remove packages from dependencies and re-install')
    .option('-C, --cwd <dir>', 'project directory', process.cwd())
    .action(async (packages: string[], opts) => {
      try {
        await runRemove({ cwd: opts.cwd, packages });
      } catch (err) {
        log.error((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command('run <target>')
    .description('Run a Node entry script with DepVault resolution active. Forwards args after "--" to the script.')
    .passThroughOptions()
    .allowUnknownOption()
    .option('-C, --cwd <dir>', 'project directory', process.cwd())
    .action(async (target: string, opts, cmd) => {
      // commander gives us the whole args array; strip the matched ones.
      const forward = cmd.args.slice(1);
      try {
        const code = await runRun({ cwd: opts.cwd, target, forward });
        process.exit(code);
      } catch (err) {
        log.error((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command('clean')
    .description('Garbage-collect unreferenced packages from the global store')
    .option('-C, --cwd <dir>', 'project directory', process.cwd())
    .option('--scan <dirs...>', 'directories to scan for additional depvault-lock.json files (live set)')
    .option('--dry-run', 'show what would be removed without deleting')
    .action(async (opts) => {
      try {
        await runClean({ cwd: opts.cwd, scan: opts.scan, dryRun: opts.dryRun });
      } catch (err) {
        log.error((err as Error).message);
        process.exit(1);
      }
    });

  program
    .command('doctor')
    .description('Diagnose store/project consistency and disk usage')
    .option('-C, --cwd <dir>', 'project directory', process.cwd())
    .action(async (opts) => {
      try {
        const code = await runDoctor({ cwd: opts.cwd });
        process.exit(code);
      } catch (err) {
        log.error((err as Error).message);
        process.exit(1);
      }
    });

  await program.parseAsync(argv);
}
