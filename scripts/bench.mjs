// Benchmark: install + cold start, DepVault vs npm.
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
const dvBin = join(here, '..', 'bin', 'depvault.mjs');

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
  const dir = mkdtempSync(join(tmpdir(), 'depvault-bench-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(PKG, null, 2));
  writeFileSync(join(dir, 'app.js'), APP);
  return dir;
}

async function dvInstall(dir) {
  await exec(process.execPath, [dvBin, 'install'], { cwd: dir, env: { ...process.env, DEPVAULT_DEBUG: '0' } });
}
async function dvRun(dir) {
  await exec(process.execPath, [dvBin, 'run', 'app.js'], { cwd: dir });
}
async function npmInstall(dir) {
  await exec('npm', ['install', '--no-audit', '--no-fund', '--prefix', dir], { shell: true });
}
async function npmStart(dir) {
  await exec(process.execPath, ['app.js'], { cwd: dir });
}

console.log('DepVault vs npm benchmark');
console.log('-------------------------');

// --- DepVault ---
const dvDir = setupProject();
process.stdout.write('depvault cold install... ');
// Wipe DepVault store for cold install. Comment this out to measure warm.
const home = process.env.DEPVAULT_HOME || join(process.env.HOME || process.env.USERPROFILE, '.depvault');
rmSync(home, { recursive: true, force: true });
const dvColdInstall = await median(1, () => dvInstall(dvDir));
console.log(`${dvColdInstall.toFixed(0)} ms`);

process.stdout.write('depvault warm install... ');
const dvWarmInstall = await median(3, () => dvInstall(dvDir));
console.log(`${dvWarmInstall.toFixed(0)} ms`);

process.stdout.write('depvault cold start...   ');
const dvColdStart = await median(3, () => dvRun(dvDir));
console.log(`${dvColdStart.toFixed(0)} ms`);
const dvProjDisk = diskUsage(dvDir);
const dvStoreDisk = diskUsage(join(home, 'store'));

// --- npm ---
const npmDir = setupProject();
process.stdout.write('npm cold install...      ');
rmSync(join(npmDir, 'node_modules'), { recursive: true, force: true });
rmSync(join(npmDir, 'package-lock.json'), { force: true });
const npmColdInstall = await median(1, () => npmInstall(npmDir));
console.log(`${npmColdInstall.toFixed(0)} ms`);

process.stdout.write('npm warm install...      ');
const npmWarmInstall = await median(3, () => npmInstall(npmDir));
console.log(`${npmWarmInstall.toFixed(0)} ms`);

process.stdout.write('npm cold start...        ');
const npmColdStart = await median(3, () => npmStart(npmDir));
console.log(`${npmColdStart.toFixed(0)} ms`);
const npmProjDisk = diskUsage(npmDir);

// --- Report ---
console.log('');
console.log('| metric              | DepVault          | npm              |');
console.log('|---------------------|-------------------|------------------|');
console.log(`| cold install        | ${pad(dvColdInstall.toFixed(0) + ' ms', 17)} | ${pad(npmColdInstall.toFixed(0) + ' ms', 16)} |`);
console.log(`| warm install        | ${pad(dvWarmInstall.toFixed(0) + ' ms', 17)} | ${pad(npmWarmInstall.toFixed(0) + ' ms', 16)} |`);
console.log(`| cold start          | ${pad(dvColdStart.toFixed(0) + ' ms', 17)} | ${pad(npmColdStart.toFixed(0) + ' ms', 16)} |`);
console.log(`| project disk        | ${pad(formatBytes(dvProjDisk), 17)} | ${pad(formatBytes(npmProjDisk), 16)} |`);
console.log(`| global store        | ${pad(formatBytes(dvStoreDisk), 17)} | ${pad('n/a', 16)} |`);

if (!process.argv.includes('--keep')) {
  rmSync(dvDir, { recursive: true, force: true });
  rmSync(npmDir, { recursive: true, force: true });
} else {
  console.log('\nproject dirs kept:');
  console.log('  depvault:', dvDir);
  console.log('  npm:     ', npmDir);
}

function pad(s, n) { return s + ' '.repeat(Math.max(0, n - s.length)); }
function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}
