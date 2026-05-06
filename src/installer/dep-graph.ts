import semver from 'semver';
import { RegistryClient, type RegistryVersionInfo } from '../registry/client.js';
import { log } from '../utils/logger.js';

/**
 * A resolved dependency graph: every (name, version) referenced by the project.
 *
 * Nested-dependency conflict handling:
 *   When pkgA wants `lodash@^3` and pkgB wants `lodash@^4`, they both appear
 *   in the graph. The runtime resolver selects which version each importer
 *   sees by walking from the importer's own (name, version) — not by a flat
 *   global view. This is what makes DepVault behave correctly without nested node_modules.
 */

export interface ResolvedNode {
  name: string;
  version: string;
  integrity: string;
  tarballUrl: string;
  // Resolved transitive deps: child-package-name -> exact version this importer should see.
  // Populated during resolution; the runtime resolver consults this map.
  dependencies: Record<string, string>;
  // Optional/peer deps are recorded but not auto-installed in this MVP (peer especially).
  optionalDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  hasInstallScript: boolean;
  os?: string[];
  cpu?: string[];
  type?: 'module' | 'commonjs';
}

export interface ResolutionResult {
  // Direct deps the project asked for: name -> exact version.
  // Used for the lockfile's `dependencies` field and `depvault add` updates.
  rootDeps: Record<string, string>;
  // Every package in the graph keyed by `${name}@${version}`.
  packages: Map<string, ResolvedNode>;
}

interface ResolveOptions {
  // Direct dependencies as { name -> range }, e.g. { react: "^18.2.0" }.
  directDeps: Record<string, string>;
  // Skip optional deps that can't be satisfied for this os/cpu (matches npm behavior).
  includeOptional?: boolean;
}

/**
 * Walk the dependency graph from the project's direct deps, producing a fully-resolved
 * set of (name, version) nodes with integrity hashes ready for the store.
 *
 * Strategy: classic BFS with a memoized "best version satisfying X" cache.
 * For each package we ask for the highest version satisfying ALL ranges seen so far —
 * this matches npm's "max-satisfying" approach. If a later range can't be satisfied
 * by the current pick, we install both versions side-by-side (allowed by DepVault's design).
 */
export async function resolveDependencyGraph(
  registry: RegistryClient,
  opts: ResolveOptions,
): Promise<ResolutionResult> {
  const includeOptional = opts.includeOptional !== false;

  const packages = new Map<string, ResolvedNode>();
  // For each package name, the set of versions we've already picked. Used to
  // prefer reusing a version when the new range is compatible.
  const picked: Map<string, Set<string>> = new Map();

  const queue: Array<{
    name: string;
    range: string;
    parent: string | null;
    optional: boolean;
  }> = [];

  const rootDeps: Record<string, string> = {};

  for (const [name, range] of Object.entries(opts.directDeps)) {
    queue.push({ name, range, parent: null, optional: false });
  }

  while (queue.length) {
    const item = queue.shift()!;
    const { name, range, parent, optional } = item;

    let chosenVersion: string;
    try {
      chosenVersion = await pickVersion(registry, name, range, picked.get(name));
    } catch (err) {
      if (optional) {
        log.warn(`skipping optional dep ${name}@${range}: ${(err as Error).message}`);
        continue;
      }
      throw err;
    }

    if (!packages.has(`${name}@${chosenVersion}`)) {
      const versionInfo = await getVersionInfo(registry, name, chosenVersion);

      const integrity = versionInfo.dist.integrity ?? legacyShasumToSri(versionInfo.dist.shasum);
      if (!integrity) {
        throw new Error(`No integrity info for ${name}@${chosenVersion}`);
      }

      // Optional os/cpu gating: skip natives that don't apply to this platform.
      if (!platformMatches(versionInfo)) {
        if (optional) {
          log.warn(`skipping ${name}@${chosenVersion}: platform mismatch`);
          continue;
        }
        // Hard deps with platform mismatches still install — they'll fail at runtime
        // if actually loaded, but blocking install would break universal lockfiles.
      }

      const node: ResolvedNode = {
        name,
        version: chosenVersion,
        integrity,
        tarballUrl: versionInfo.dist.tarball,
        dependencies: {},
        optionalDependencies: {},
        peerDependencies: { ...(versionInfo.peerDependencies ?? {}) },
        hasInstallScript: detectInstallScript(versionInfo),
        os: versionInfo.os,
        cpu: versionInfo.cpu,
        type: versionInfo.type,
      };
      packages.set(`${name}@${chosenVersion}`, node);

      // Enqueue transitive deps.
      for (const [depName, depRange] of Object.entries(versionInfo.dependencies ?? {})) {
        queue.push({ name: depName, range: depRange, parent: `${name}@${chosenVersion}`, optional: false });
      }
      if (includeOptional) {
        for (const [depName, depRange] of Object.entries(versionInfo.optionalDependencies ?? {})) {
          queue.push({ name: depName, range: depRange, parent: `${name}@${chosenVersion}`, optional: true });
        }
      }
    }

    // Wire up the dep relationship from parent -> child.
    if (parent) {
      const parentNode = packages.get(parent);
      if (parentNode) {
        if (optional) parentNode.optionalDependencies[name] = chosenVersion;
        else parentNode.dependencies[name] = chosenVersion;
      }
    } else {
      rootDeps[name] = chosenVersion;
    }

    // Track picks for reuse.
    let pickedSet = picked.get(name);
    if (!pickedSet) {
      pickedSet = new Set();
      picked.set(name, pickedSet);
    }
    pickedSet.add(chosenVersion);
  }

  return { rootDeps, packages };
}

async function pickVersion(
  registry: RegistryClient,
  name: string,
  range: string,
  alreadyPicked: Set<string> | undefined,
): Promise<string> {
  // Reuse an already-picked version if the range allows it. This minimizes
  // unique nodes in the graph and keeps the store smaller.
  if (alreadyPicked) {
    for (const v of alreadyPicked) {
      if (semver.satisfies(v, range, { includePrerelease: true })) return v;
    }
  }
  const packument = await registry.fetchPackument(name);
  const versions = Object.keys(packument.versions);

  // Resolve dist-tags (e.g. "latest"). semver.maxSatisfying handles concrete ranges.
  if (packument['dist-tags'] && packument['dist-tags'][range]) {
    return packument['dist-tags'][range];
  }

  const max = semver.maxSatisfying(versions, range, { includePrerelease: false });
  if (!max) {
    // Retry with prereleases — some packages publish prerelease-only major versions.
    const maxPre = semver.maxSatisfying(versions, range, { includePrerelease: true });
    if (!maxPre) throw new Error(`No version of ${name} satisfies ${range}`);
    return maxPre;
  }
  return max;
}

async function getVersionInfo(
  registry: RegistryClient,
  name: string,
  version: string,
): Promise<RegistryVersionInfo> {
  const packument = await registry.fetchPackument(name);
  const info = packument.versions[version];
  if (!info) throw new Error(`Version ${version} of ${name} missing from packument`);
  return info;
}

function legacyShasumToSri(shasum?: string): string | undefined {
  if (!shasum) return undefined;
  // shasum is hex sha1. Convert to base64 SRI.
  const buf = Buffer.from(shasum, 'hex');
  return `sha1-${buf.toString('base64')}`;
}

function detectInstallScript(info: RegistryVersionInfo): boolean {
  const s = info.scripts;
  if (info.gypfile) return true;
  if (!s) return false;
  return Boolean(s.install || s.preinstall || s.postinstall);
}

function platformMatches(info: RegistryVersionInfo): boolean {
  const platform = process.platform;
  const arch = process.arch;
  if (info.os && info.os.length && !matchesList(info.os, platform)) return false;
  if (info.cpu && info.cpu.length && !matchesList(info.cpu, arch)) return false;
  return true;
}

function matchesList(list: string[], current: string): boolean {
  // npm uses ! prefix for negation. Match if any positive entry matches AND no negation matches.
  let positiveMatched = false;
  let positivesPresent = false;
  for (const entry of list) {
    if (entry.startsWith('!')) {
      if (entry.slice(1) === current) return false;
    } else {
      positivesPresent = true;
      if (entry === current) positiveMatched = true;
    }
  }
  return !positivesPresent || positiveMatched;
}
