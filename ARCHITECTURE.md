# DepVault Architecture

## 1. System diagram

```
                                     ┌──────────────────────────┐
                                     │        npm registry       │
                                     │ (packuments + tarballs)  │
                                     └────────────┬─────────────┘
                                                  │   HTTP
                                                  ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                          dv install (one-shot)                            │
│                                                                             │
│   package.json ──► RegistryClient ──► resolveDependencyGraph ──► graph     │
│                                                                             │
│                                              │                              │
│                          tarballs (with SRI) │                              │
│                                              ▼                              │
│                                       StoreManager                          │
│                                              │                              │
│                                              ▼                              │
│   project/depvault-lock.json   ◄──── lockfileFromResolution                    │
└───────────────────────────────────────────────────────────────────────────┘

                          (filesystem, $DEPVAULT_HOME ≈ ~/.depvault)
                          ┌────────────────────────────────────┐
                          │ store/                             │
                          │   cas/sha512/<2>/<rest>/...        │  ← unpacked tarballs
                          │   packages/<name>/<version>/       │  ← marker files
                          │   meta/                            │
                          │   tmp/                             │
                          └────────────────────────────────────┘

┌───────────────────────────────────────────────────────────────────────────┐
│                            dv run app.js                                 │
│                                                                             │
│   spawns: node --require cjs-hook.cjs --import bootstrap.js app.js          │
│                                                                             │
│        ┌─────────────────┐         ┌─────────────────┐                     │
│        │  Node CJS path  │         │  Node ESM path  │                     │
│        │  Module._res…   │         │  loader hooks   │                     │
│        └─────────┬───────┘         └────────┬────────┘                     │
│                  │                          │                              │
│                  └──────────┬───────────────┘                              │
│                             ▼                                              │
│                   resolver-core.cjs ──► reads project/depvault-lock.json       │
│                             │             once at startup                  │
│                             ▼                                              │
│                  identifies importer package                               │
│                  finds dep version in lockfile                             │
│                  maps to absolute CAS path                                 │
└───────────────────────────────────────────────────────────────────────────┘
```

## 2. Folder structure

```
depvault/
├── package.json
├── tsconfig.json
├── README.md / ARCHITECTURE.md / PERFORMANCE.md
├── bin/depvault.mjs                      # CLI shim
├── scripts/copy-assets.mjs               # post-build asset copy
├── src/
│   ├── cli/
│   │   ├── index.ts                      # commander wiring
│   │   └── commands/{install,add,remove,run,clean,doctor}.ts
│   ├── store/
│   │   ├── store-manager.ts              # CAS read/write/GC
│   │   └── integrity.ts                  # SRI parse + verify
│   ├── registry/client.ts                # npm registry HTTP
│   ├── installer/
│   │   ├── dep-graph.ts                  # graph resolution
│   │   └── installer.ts                  # full install orchestrator
│   ├── lockfile/{lockfile,types}.ts
│   ├── resolver/
│   │   ├── resolver-core.cjs             # shared resolution engine
│   │   ├── cjs-hook.cjs                  # Module._resolveFilename patch
│   │   ├── loader.ts                     # ESM hooks
│   │   └── bootstrap.ts                  # register() entry
│   └── utils/{logger,platform,fs-utils,lru-cache}.ts
└── examples/hello-app/                   # working demo (no node_modules)
```

## 3. Core data structures

### Global store layout

```
~/.depvault/store/
├── cas/
│   └── sha512/
│       └── <2-char prefix>/
│           └── <remaining 126 chars>/
│               ├── package.json
│               ├── lib/...
│               └── ...
├── packages/
│   └── <name>/
│       └── <version>/
│           └── meta.json     # { name, version, integrity, casKey, installedAt }
├── meta/
└── tmp/                       # staging dirs for atomic extraction
```

The CAS path is the **canonical** location. The `packages/<name>/<version>`
tree is a human-readable index used by `dv doctor` and tooling. The CAS key
is derived from the tarball's SRI, so byte-identical tarballs collide — this
dedupes across renames and registry mirrors.

### Lockfile (`depvault-lock.json`)

```json
{
  "lockfileVersion": 1,
  "name": "my-app",
  "version": "1.0.0",
  "dependencies": {                           // direct deps only
    "react": "18.2.0"
  },
  "packages": {                               // FULL graph, every node
    "react@18.2.0": {
      "integrity": "sha512-...",
      "resolved": "https://registry.npmjs.org/.../react-18.2.0.tgz",
      "casKey": "sha512/ab/cdef...",          // path under store/cas/
      "dependencies": { "loose-envify": "1.4.0" },
      "type": "commonjs"
    },
    "loose-envify@1.4.0": { ... }
  }
}
```

The richness of `packages` is the trick: nested deps are pre-resolved so the
runtime resolver never re-runs semver math.

## 4. Step-by-step implementation plan

| # | Phase | Output | Key risk |
|---|---|---|---|
| 1 | Scaffold | Buildable TS project, CLI shell | TS module resolution config (Node16 vs NodeNext) |
| 2 | Store layer | `StoreManager`, integrity verification, atomic extract | Cross-volume rename, partial extracts visible to readers |
| 3 | Registry + dep-graph | `resolveDependencyGraph` with semver + reuse + platform gating | Optional deps that fail; circular deps |
| 4 | Lockfile | `depvault-lock.json` v1 schema | Version migrations later — start strict |
| 5 | **Resolver core** | `resolver-core.cjs`: importer ID, exports map, file probe | Performance — runs on every require |
| 6 | CJS hook | `Module._resolveFilename` patch | Builtins, encoded paths, ESM->CJS interop |
| 7 | ESM loader | `module.register` + `resolve`/`load` | Format inference for extensionless `.js` |
| 8 | CLI | install/add/remove/run/clean/doctor | UX consistency |
| 9 | Example app | end-to-end smoke test | n/a |
| 10 | Performance + docs | bench + design doc | n/a |

## 5. Module resolution algorithm

For a request `R` from importer file `I`:

1. **Pass-through** if `R` is a builtin, or starts with `./`, `../`, `/`, or
   `<drive>:` — let Node handle it. Relative imports stay inside the same CAS
   dir, so Node's default resolver works untouched.
2. **Identify importer.** If `I` is inside a CAS dir (prefix match against the
   sorted CAS-path index built at startup), the importer is the package owning
   that dir. Otherwise it's "ROOT" (the project itself).
3. **Parse specifier.** Split `R` into `(name, subpath)`. Scoped packages like
   `@scope/foo/bar` split into `("@scope/foo", "./bar")`.
4. **Look up version.** ROOT: read `lockfile.dependencies[name]`. Otherwise:
   read the importer's `dependencies` / `optionalDependencies` /
   `peerDependencies` from the lockfile.
5. **Look up package entry.** `lockfile.packages["${name}@${version}"]` →
   `casKey` → absolute CAS path.
6. **Resolve subpath.**
   - If the package has an `exports` field, resolve against it (conditional +
     wildcard map). No fallback to `main` — `exports` is exclusive.
   - Else if `subpath === "."`, use `module` (ESM) / `main` (CJS) / `index.{js,cjs,mjs,json}`.
   - Else probe `pkgDir/subpath` with extension fallbacks.

The result is **memoized** (LRU keyed by `${importerPath}|${condition}|${request}`).

### Why importer identification matters

Suppose `pkgA` requires `lodash@^3` and `pkgB` requires `lodash@^4`. Both
versions live in the store. When `pkgA/index.js` does `require('lodash')`, the
resolver:

1. Sees the importer path is inside `pkgA`'s CAS dir
2. Looks up `pkgA@<v>.dependencies.lodash` → `3.10.1`
3. Returns the `lodash@3.10.1` CAS path

When `pkgB` does the same call, it gets `lodash@4.x`. **No nested
node_modules.** Each package's view of the dep tree is determined entirely by
the lockfile entry for that package.

## 6. Performance optimizations

- **Resolution LRU cache** in `resolver-core.cjs`. Hits the hot path of
  hundreds of requires per process startup.
- **package.json cache** keyed by package directory — avoids re-reading
  `exports` maps on every subpath request.
- **Sorted CAS-path index** (longest first) for O(prefix-comparisons) importer
  lookup instead of a Map miss + linear scan.
- **Bounded-concurrency download pool** in the installer (default 8). No
  third-party `p-limit` dep — a hand-rolled cursor is ~10 lines.
- **Lockfile fast path** in install: if the lockfile's direct deps match
  `package.json` and every CAS entry exists, skip resolution and downloads
  entirely. Common case in CI: ms-fast.
- **Packument cache** in `RegistryClient` — transitive resolution requests the
  same packument many times.

## 7. Native modules

Strategy (MVP flags only; full impl in roadmap):

- **Detection.** `dep-graph.ts` sets `hasInstallScript: true` when a package
  has `gypfile`, `scripts.install`, `preinstall`, or `postinstall`. The flag
  is persisted in the lockfile and surfaced by `dv doctor`.
- **Per-platform CAS variant.** Native packages should be stored under
  `cas/sha512/<...>/<platform>-<arch>-<abi>/` so the same source tarball
  produces multiple platform-specific build artifacts. Today the unpacked
  tarball is shared across platforms — JS-only packages are unaffected; native
  packages will need a rebuild step per machine. This is the same constraint
  pnpm has, so the pattern is well-trodden.
- **Roadmap.** A `dv rebuild` command runs `node-gyp rebuild` inside a
  scratch CAS dir tagged with `platformKey()`, and the resolver picks the
  matching variant.

## 8. Compatibility layer

- **Next.js / Vite / Webpack.** The bundlers do their own module resolution
  via `enhanced-resolve` or `vite`'s resolver. Both honor a custom resolver
  via plugin APIs. The MVP doesn't ship plugins — for now, large bundlers
  should be run with `--require` style hooks injected, or fall back to a
  generated `node_modules` (option C below).
- **TypeScript.** `tsc` reads from disk for type checking. The fallback path:
  generate a `node_modules` shim symlinking each direct dep into its CAS dir.
  `tsc` then sees a normal layout. Same for IDE "go to definition" — modern
  IDEs follow real paths into `~/.depvault/store/cas/...` and present them
  correctly.
- **Fallback escape hatch.** `dv install --materialize` (planned) generates
  a real `node_modules/` from the lockfile by hardlinking each direct dep's
  CAS dir. Useful for stubborn tools that can't be hooked.

## 9. Security

- **Integrity-first.** Tarballs are verified against the SRI from the
  packument before any unpack. `verifyTarball` uses `crypto.timingSafeEqual`.
- **No code execution at install time.** Lifecycle scripts are not run. This
  is a deliberate departure from `npm install`, which executes thousands of
  `postinstall` scripts. DepVault flags them and refuses; users opt in per-package.
- **Sandbox hook.** The `run` command spawns Node with the user's permissions;
  for hardening, `node --permission --allow-fs-read=$DEPVAULT_HOME ...` works
  out-of-the-box. The CLI does not enable it by default to keep behavior
  predictable.
- **No write-back to the store from app code.** The CAS dirs are owned by
  DepVault; nothing in the runtime hooks writes into them.

## 10. Edge cases handled

- Scoped packages (`@scope/name`)
- `exports` field with conditional + wildcard + array fallbacks
- Packages without `exports` (legacy `main`/`module`/`index`)
- Optional deps with platform mismatch (skipped, not failed)
- Peer deps (recorded; consulted at resolution time)
- Tarball SRI absent → fall back to legacy sha1 shasum
- Race in extraction: parallel `addFromTarball` for the same integrity
- Lockfile version mismatch (refuse and tell user to re-install)

## 11. Roadmap

- FUSE / projfs virtual `node_modules` (Option B from spec)
- Native module rebuild workflow + per-platform CAS variants
- Workspaces (monorepo support)
- Remote shared cache (S3/GCS) — protocol already maps onto CAS
- Bundler plugins (Webpack/Vite/Rspack) for non-Node toolchains
- `dv audit` (CVE check via npm advisories endpoint)
