// Benchmark: install + cold start, NDVE vs npm.
// Usage: node scripts/bench.mjs [--keep]
//
// What it measures:
//   1. Cold install time (no cache anywhere)
//   2. Warm install time (cache present)
//   3. Cold start time (process boot through first console.log)
//   4. Disk usage in the project directory
//
// Methodology notes:
//   - Same deps for both: lodash + chalk@4. Small graph, predictable.
//   - "Cold install" wipes the relevant cache before each run.
//   - Each timing is a median of 3 runs to dampen network jitter.
//   - This is a demo benchmark, not a marketing benchmark — results will
//     vary by network, disk speed, and registry mirror.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const ndveBin = join(here, '..', 'bin', 'ndve.mjs');

async function timed(fn) {
  const t0 = process.hrtime.bigint();
  const r = await fn();
  const t1 = process.hrtime.bigint();
  return { ms: Number(t1 - t0) / 1_000_000, result: r };
}

async function median(n, fn) {
  const results = [];
  for (let i = 0; i < n; i++) results.push((await timed(fn)).ms);
  results.sort((a, b) => a - b);
  return results[Math.floor(results.length / 2)];
}

function diskUsage(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try { total += statSync(full).size; } catch {}
      }
    }
  }
  return total;
}

const PKG = {
  name: 'bench-app',
  version: '1.0.0',
  type: 'commonjs',
  dependencies: { lodash: '^4.17.21', chalk: '^4.1.2' },
};
const APP = `const _ = require('lodash');\nconst chalk = require('chalk');\nconsole.log(chalk.green(_.sum([1,2,3])));\n`;

function setupProject() {
  const dir = mkdtempSync(join(tmpdir(), 'ndve-bench-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(PKG, null, 2));
  writeFileSync(join(dir, 'app.js'), APP);
  return dir;
}

async function ndveInstall(dir) {
  await exec(process.execPath, [ndveBin, 'install'], { cwd: dir, env: { ...process.env, NDVE_DEBUG: '0' } });
}
async function ndveRun(dir) {
  await exec(process.execPath, [ndveBin, 'run', 'app.js'], { cwd: dir });
}
async function npmInstall(dir) {
  await exec('npm', ['install', '--no-audit', '--no-fund', '--prefix', dir], { shell: true });
}
async function npmStart(dir) {
  await exec(process.execPath, ['app.js'], { cwd: dir });
}

console.log('NDVE vs npm benchmark');
console.log('---------------------');

// --- NDVE ---
const ndveDir = setupProject();
process.stdout.write('ndve cold install...   ');
// Wipe NDVE store for cold install. Comment this out to measure warm.
const home = process.env.NDVE_HOME || join(process.env.HOME || process.env.USERPROFILE, '.ndve');
rmSync(home, { recursive: true, force: true });
const ndveColdInstall = await median(1, () => ndveInstall(ndveDir));
console.log(`${ndveColdInstall.toFixed(0)} ms`);

process.stdout.write('ndve warm install...   ');
const ndveWarmInstall = await median(3, () => ndveInstall(ndveDir));
console.log(`${ndveWarmInstall.toFixed(0)} ms`);

process.stdout.write('ndve cold start...     ');
const ndveColdStart = await median(3, () => ndveRun(ndveDir));
console.log(`${ndveColdStart.toFixed(0)} ms`);
const ndveProjDisk = diskUsage(ndveDir);
const ndveStoreDisk = diskUsage(join(home, 'store'));

// --- npm ---
const npmDir = setupProject();
process.stdout.write('npm cold install...    ');
rmSync(join(npmDir, 'node_modules'), { recursive: true, force: true });
rmSync(join(npmDir, 'package-lock.json'), { force: true });
const npmColdInstall = await median(1, () => npmInstall(npmDir));
console.log(`${npmColdInstall.toFixed(0)} ms`);

process.stdout.write('npm warm install...    ');
const npmWarmInstall = await median(3, () => npmInstall(npmDir));
console.log(`${npmWarmInstall.toFixed(0)} ms`);

process.stdout.write('npm cold start...      ');
const npmColdStart = await median(3, () => npmStart(npmDir));
console.log(`${npmColdStart.toFixed(0)} ms`);
const npmProjDisk = diskUsage(npmDir);

// --- Report ---
console.log('');
console.log('| metric              | NDVE              | npm              |');
console.log('|---------------------|-------------------|------------------|');
console.log(`| cold install        | ${pad(ndveColdInstall.toFixed(0) + ' ms', 17)} | ${pad(npmColdInstall.toFixed(0) + ' ms', 16)} |`);
console.log(`| warm install        | ${pad(ndveWarmInstall.toFixed(0) + ' ms', 17)} | ${pad(npmWarmInstall.toFixed(0) + ' ms', 16)} |`);
console.log(`| cold start          | ${pad(ndveColdStart.toFixed(0) + ' ms', 17)} | ${pad(npmColdStart.toFixed(0) + ' ms', 16)} |`);
console.log(`| project disk        | ${pad(formatBytes(ndveProjDisk), 17)} | ${pad(formatBytes(npmProjDisk), 16)} |`);
console.log(`| global store        | ${pad(formatBytes(ndveStoreDisk), 17)} | ${pad('n/a', 16)} |`);

if (!process.argv.includes('--keep')) {
  rmSync(ndveDir, { recursive: true, force: true });
  rmSync(npmDir, { recursive: true, force: true });
} else {
  console.log('\nproject dirs kept:');
  console.log('  ndve:', ndveDir);
  console.log('  npm: ', npmDir);
}

function pad(s, n) { return s + ' '.repeat(Math.max(0, n - s.length)); }
function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}
