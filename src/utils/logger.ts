// Minimal level-aware logger. Quiet by default; chatty when NDVE_DEBUG is set.

const DEBUG = process.env.NDVE_DEBUG === '1' || process.env.NDVE_DEBUG === 'true';

function ts(): string {
  const d = new Date();
  return d.toISOString().slice(11, 23);
}

export const log = {
  info(msg: string, ...rest: unknown[]): void {
    process.stderr.write(`[ndve] ${msg}\n`);
    if (rest.length) console.error(...rest);
  },
  warn(msg: string, ...rest: unknown[]): void {
    process.stderr.write(`[ndve] WARN ${msg}\n`);
    if (rest.length) console.error(...rest);
  },
  error(msg: string, ...rest: unknown[]): void {
    process.stderr.write(`[ndve] ERROR ${msg}\n`);
    if (rest.length) console.error(...rest);
  },
  debug(msg: string, ...rest: unknown[]): void {
    if (!DEBUG) return;
    process.stderr.write(`[ndve ${ts()}] ${msg}\n`);
    if (rest.length) console.error(...rest);
  },
  raw(msg: string): void {
    process.stdout.write(msg);
  },
};
