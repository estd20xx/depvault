# DepVault Performance

These numbers are from `scripts/bench.mjs` running on Windows 11 / Node 24.14
with the public npm registry. Reproduce locally with:

```bash
node scripts/bench.mjs
```

The bench installs `lodash + chalk@4` (a 7-package graph) into a fresh temp
project, then measures cold start of `console.log(chalk.green(_.sum([1,2,3])))`.

## Headline numbers

| metric              | DepVault       | npm        | delta |
|---------------------|------------|------------|-------|
| cold install        | **2113 ms** | 3860 ms   | **−45%** |
| warm install        | **90 ms**   | 489 ms    | **−82%** |
| cold start          | 187 ms     | **54 ms**  | +133 ms (loader overhead) |
| **project disk**    | **3.3 KiB** | 1.4 MiB   | **−99.8%** |
| global store        | 1.4 MiB    | n/a       | shared across all projects |

Single-graph numbers are not the whole story. The disk-space win compounds:
the second project that depends on lodash adds **0 bytes** (assuming version
overlap), versus another full 1.4 MiB copy with npm.

## Why DepVault wins on install

- **No per-project copy.** npm spends most of its install time copying tarball
  contents into `node_modules` per project. DepVault extracts each tarball **once**
  into the global CAS, then never moves it again.
- **Lockfile fast path.** Re-running `dv install` with an up-to-date lockfile
  is a stat() over the CAS dirs — no resolution, no downloads. 90 ms is mostly
  process boot.
- **No lifecycle scripts.** npm runs hundreds of `postinstall` scripts that
  add up. DepVault intentionally skips them in MVP (with `doctor` flagging
  packages that need a rebuild).

## Why DepVault pays at cold start

The +133 ms gap is loader overhead:

- `--require cjs-hook.cjs` adds a `Module._resolveFilename` patch that runs on
  every CJS resolution.
- `--import bootstrap.js` registers the ESM loader, which sits in front of
  every import.
- The first call to `core.init()` parses `depvault-lock.json` and builds the
  reverse index.

Where this matters and where it doesn't:

| scenario | impact |
|---|---|
| Long-running service / dev server | amortized to zero |
| Web server bootstrap | one-time cost at process start |
| Test suite (1000s of node invocations) | adds up — use a single runner instead of `node` per test |
| Build tools that fork node many times | noticeable; consider `--materialize` (planned) |
| First-time CI install | DepVault wins overall (smaller install dominates) |

## Where the disk savings come from

The 3.3 KiB in the project directory is just `package.json` + `depvault-lock.json`.
The 1.4 MiB store path is shared. With ten projects all using lodash@4.17.x
and chalk@4.1.x:

```
npm:    10 × 1.4 MiB  = 14 MiB
DepVault:        1.4 MiB  = 1.4 MiB     (90% savings, scales linearly with project count)
```

In a real monorepo or developer machine with hundreds of Node projects, this
is the difference between a 50 GB and a 5 GB working set.

## Methodology notes

- Cold install: `~/.depvault` and `node_modules` wiped before the run.
- Warm install: same lockfile, store/`node_modules` already populated.
- Cold start: spawned `node` process, time-to-exit. Includes JIT warmup.
- Warm install for DepVault is dominated by Node startup (~50 ms baseline) and
  the lockfile/CAS stat() check.
- Each timing is a median of 3 runs except cold install (single shot — wiping
  the cache and re-downloading is too slow for medians and the variance is
  network-dominated anyway).

## Caveats

- Numbers are illustrative. Real graphs have hundreds of packages with deeper
  dependency trees, and the loader-overhead constant grows roughly linearly
  with the number of distinct `require()` calls during startup.
- npm vs pnpm: pnpm is closer to DepVault's install timing because it also uses a
  global store with hardlinks. DepVault's edge over pnpm is the **zero-files-in-project**
  property and the smaller per-process resolution cost (no nested-`node_modules`
  walk; lockfile-driven O(1) lookups).
- Cold start can be reduced with V8 startup snapshots once the resolver is
  stable — that's a roadmap item.
