import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import * as tar from 'tar';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ensureDir, pathExists, pathExistsSync, rimraf, writeFileAtomic, writeJson } from '../utils/fs-utils.js';
import { casKeyForIntegrity, verifyTarball } from './integrity.js';
import { casDir, packagesDir, metaDir, tmpDir, isWindows } from '../utils/platform.js';
import { log } from '../utils/logger.js';

export interface StoredPackage {
  name: string;
  version: string;
  integrity: string;
  // Absolute path to the unpacked package directory. This is the read-only canonical location.
  // Direct module loading reads from here — there is no per-project node_modules copy.
  path: string;
}

interface PackageMeta {
  name: string;
  version: string;
  integrity: string;
  resolvedFrom: string; // tarball URL
  casKey: string;
  installedAt: string;
}

/**
 * Layout of the global store:
 *
 *   ~/.depvault/store/
 *     cas/sha512/<2-char-prefix>/<rest-of-hash>/   <- unpacked package contents (read-only)
 *     packages/<name>/<version>/                   <- meta.json pointing at the CAS dir
 *     meta/                                        <- registry-level metadata cache
 *
 * The CAS directory is the canonical location. The packages/ tree is a
 * human-friendly index for tooling (`depvault doctor`, dep visualizer).
 *
 * Why content-addressed and not <name>/<version> directly?
 *   - A given (name, version) can have its tarball re-published (rare but it happens).
 *     Keying by the tarball SRI is correct; keying by version is a footgun.
 *   - It also dedupes across renames and across registries with mirrored content.
 */
export class StoreManager {
  /** Ensure all store directories exist. Cheap to call repeatedly. */
  async init(): Promise<void> {
    await ensureDir(casDir());
    await ensureDir(packagesDir());
    await ensureDir(metaDir());
    await ensureDir(tmpDir());
  }

  /** Return the CAS path for an integrity string without checking existence. */
  casPathFor(integrity: string): string {
    return path.join(casDir(), casKeyForIntegrity(integrity));
  }

  /** Return the packages/<name>/<version> dir without checking existence. */
  packageInfoDir(name: string, version: string): string {
    // Scoped names like @scope/pkg need the slash kept as a real directory.
    return path.join(packagesDir(), name, version);
  }

  /** Has this exact (integrity) tarball already been unpacked? */
  async hasByIntegrity(integrity: string): Promise<boolean> {
    return pathExists(this.casPathFor(integrity));
  }

  hasByIntegritySync(integrity: string): boolean {
    return pathExistsSync(this.casPathFor(integrity));
  }

  /**
   * Look up the unpacked path for (name, version) by reading the package marker.
   * Returns null if the package is not in the store.
   */
  async resolveStoredPackage(name: string, version: string): Promise<StoredPackage | null> {
    const metaPath = path.join(this.packageInfoDir(name, version), 'meta.json');
    if (!(await pathExists(metaPath))) return null;
    const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8')) as PackageMeta;
    const casPath = path.join(casDir(), meta.casKey);
    if (!(await pathExists(casPath))) {
      // Marker exists but CAS is gone — corruption. Caller should re-fetch.
      return null;
    }
    return { name: meta.name, version: meta.version, integrity: meta.integrity, path: casPath };
  }

  /**
   * Persist a tarball into the CAS. Verifies integrity, unpacks, and writes the marker.
   * Idempotent: if the CAS path already exists with a valid marker, this is a no-op.
   */
  async addFromTarball(opts: {
    name: string;
    version: string;
    integrity: string;
    tarballUrl: string;
    tarball: Buffer;
  }): Promise<StoredPackage> {
    await this.init();

    verifyTarball(opts.tarball, opts.integrity);

    const casKey = casKeyForIntegrity(opts.integrity);
    const finalDir = path.join(casDir(), casKey);

    if (await pathExists(finalDir)) {
      // Already extracted by a parallel install — make sure the marker exists and return.
      await this.writePackageMarker(opts, casKey);
      return { name: opts.name, version: opts.version, integrity: opts.integrity, path: finalDir };
    }

    // Extract into a temp dir, then atomically rename. This avoids partial extractions
    // becoming visible to readers if we crash midway.
    const stagingDir = path.join(
      tmpDir(),
      `extract-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await ensureDir(stagingDir);

    try {
      await pipeline(
        Readable.from(opts.tarball),
        // npm tarballs always have a single top-level "package/" prefix — strip it.
        tar.x({ cwd: stagingDir, strip: 1 }),
      );

      await ensureDir(path.dirname(finalDir));
      try {
        await fsp.rename(stagingDir, finalDir);
      } catch (err) {
        // Lost a race with another extractor. If the destination now exists, accept it.
        if ((err as NodeJS.ErrnoException).code === 'ENOTEMPTY' || (err as NodeJS.ErrnoException).code === 'EEXIST' || (err as NodeJS.ErrnoException).code === 'EPERM') {
          if (await pathExists(finalDir)) {
            await rimraf(stagingDir).catch(() => {});
          } else throw err;
        } else throw err;
      }
    } catch (err) {
      await rimraf(stagingDir).catch(() => {});
      throw err;
    }

    await this.writePackageMarker(opts, casKey);

    log.debug(`stored ${opts.name}@${opts.version} -> ${finalDir}`);
    return { name: opts.name, version: opts.version, integrity: opts.integrity, path: finalDir };
  }

  /**
   * Returns a list of (name, version, casPath) for every package known to the store.
   * Used by `depvault doctor` and the disk-usage analyzer.
   */
  async listAllPackages(): Promise<StoredPackage[]> {
    const root = packagesDir();
    if (!(await pathExists(root))) return [];

    const out: StoredPackage[] = [];
    const names = await fsp.readdir(root, { withFileTypes: true });

    for (const ent of names) {
      if (!ent.isDirectory()) continue;
      // Scoped packages: @scope is a dir containing pkg dirs. Recurse one level.
      if (ent.name.startsWith('@')) {
        const scopedRoot = path.join(root, ent.name);
        const inner = await fsp.readdir(scopedRoot, { withFileTypes: true });
        for (const innerEnt of inner) {
          if (!innerEnt.isDirectory()) continue;
          out.push(...await this.listVersions(`${ent.name}/${innerEnt.name}`));
        }
      } else {
        out.push(...await this.listVersions(ent.name));
      }
    }
    return out;
  }

  private async listVersions(name: string): Promise<StoredPackage[]> {
    const dir = path.join(packagesDir(), name);
    const versions = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    const out: StoredPackage[] = [];
    for (const v of versions) {
      if (!v.isDirectory()) continue;
      const pkg = await this.resolveStoredPackage(name, v.name);
      if (pkg) out.push(pkg);
    }
    return out;
  }

  /** Compute approximate on-disk size of the entire store. Walks the CAS layer. */
  async diskUsage(): Promise<{ totalBytes: number; packageCount: number }> {
    const cas = casDir();
    if (!(await pathExists(cas))) return { totalBytes: 0, packageCount: 0 };
    let total = 0;
    let count = 0;
    const stack: string[] = [cas];
    while (stack.length) {
      const dir = stack.pop()!;
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          stack.push(full);
        } else if (ent.isFile()) {
          const stat = await fsp.stat(full).catch(() => null);
          if (stat) total += stat.size;
        }
      }
    }
    const all = await this.listAllPackages();
    count = all.length;
    return { totalBytes: total, packageCount: count };
  }

  /** Remove a package from the store. Caller must guarantee no project depends on it. */
  async remove(name: string, version: string): Promise<boolean> {
    const stored = await this.resolveStoredPackage(name, version);
    if (!stored) return false;
    await rimraf(stored.path);
    await rimraf(this.packageInfoDir(name, version));
    return true;
  }

  /**
   * Garbage-collect: delete CAS entries with no marker pointing at them.
   * Returns count of orphaned entries reclaimed and bytes freed.
   */
  async gc(referencedCasKeys: Set<string>): Promise<{ removed: number; bytesFreed: number }> {
    const cas = casDir();
    if (!(await pathExists(cas))) return { removed: 0, bytesFreed: 0 };

    let removed = 0;
    let bytes = 0;

    // CAS layout is sha512/<2>/<rest>. Walk that exact depth.
    const algos = await fsp.readdir(cas, { withFileTypes: true }).catch(() => []);
    for (const algo of algos) {
      if (!algo.isDirectory()) continue;
      const algoDir = path.join(cas, algo.name);
      const prefixes = await fsp.readdir(algoDir, { withFileTypes: true });
      for (const prefix of prefixes) {
        if (!prefix.isDirectory()) continue;
        const prefixDir = path.join(algoDir, prefix.name);
        const rests = await fsp.readdir(prefixDir, { withFileTypes: true });
        for (const rest of rests) {
          if (!rest.isDirectory()) continue;
          const key = `${algo.name}/${prefix.name}/${rest.name}`;
          if (referencedCasKeys.has(key)) continue;
          const dir = path.join(prefixDir, rest.name);
          const size = await dirSize(dir);
          await rimraf(dir);
          bytes += size;
          removed += 1;
        }
      }
    }

    // Sweep package markers whose CAS is now gone.
    for (const pkg of await this.listAllPackages()) {
      if (!await pathExists(pkg.path)) {
        await rimraf(this.packageInfoDir(pkg.name, pkg.version));
      }
    }

    return { removed, bytesFreed: bytes };
  }

  private async writePackageMarker(
    opts: { name: string; version: string; integrity: string; tarballUrl: string },
    casKey: string,
  ): Promise<void> {
    const meta: PackageMeta = {
      name: opts.name,
      version: opts.version,
      integrity: opts.integrity,
      resolvedFrom: opts.tarballUrl,
      casKey,
      installedAt: new Date().toISOString(),
    };
    const dir = this.packageInfoDir(opts.name, opts.version);
    await ensureDir(dir);
    await writeJson(path.join(dir, 'meta.json'), meta);
  }
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    const entries = await fsp.readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) {
        const st = await fsp.stat(full).catch(() => null);
        if (st) total += st.size;
      }
    }
  }
  return total;
}

// Sentinel to silence unused-import lints when fs is not used directly.
void fs;
void writeFileAtomic;
void isWindows;
