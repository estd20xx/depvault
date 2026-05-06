import { install } from '../../installer/installer.js';
import { log } from '../../utils/logger.js';

export interface InstallCmdArgs {
  cwd: string;
  concurrency?: number;
  fast?: boolean;
}

export async function runInstall(args: InstallCmdArgs): Promise<void> {
  const report = await install({
    projectDir: args.cwd,
    concurrency: args.concurrency,
    fast: args.fast,
  });
  log.info(
    `done: ${report.packagesInstalled} installed, ${report.packagesAlreadyPresent} cached, ` +
    `${report.totalPackages} total in ${(report.durationMs / 1000).toFixed(2)}s`,
  );
}
