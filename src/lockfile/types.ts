/**
 * The shape of depvault-lock.json.
 *
 * This is the source of truth at runtime: the resolver loads it once at startup
 * and uses it to map every (importer, specifier) pair to an absolute path in the
 * global store. The format intentionally encodes the *full* resolved tree —
 * not just direct deps — so that nested resolution doesn't require any
 * registry calls or semver math at runtime.
 */

export const LOCKFILE_VERSION = 1;
export const LOCKFILE_NAME = 'depvault-lock.json';

export interface LockfilePackageEntry {
  /** SRI integrity string (sha512-... for new packages, sha1-... for legacy). */
  integrity: string;
  /** Tarball URL we resolved this from. Recorded for audit/debugging. */
  resolved: string;
  /** CAS key inside the global store: `<algo>/<prefix>/<rest>`. */
  casKey: string;
  /** Map of dep-name -> exact version this package should see. Empty for leaves. */
  dependencies?: Record<string, string>;
  /** Optional deps; resolver tolerates missing ones. */
  optionalDependencies?: Record<string, string>;
  /** Peer deps — recorded for diagnostics; resolver looks them up in the importer's chain. */
  peerDependencies?: Record<string, string>;
  /** Native module signal; doctor uses this to suggest rebuilds. */
  hasInstallScript?: boolean;
  /** package.json type field (module | commonjs). Used by the resolver to decide loader path. */
  type?: 'module' | 'commonjs';
  /** os/cpu constraints. Resolver warns at load time if mismatched. */
  os?: string[];
  cpu?: string[];
}

export interface Lockfile {
  /** Bumped whenever the on-disk schema changes incompatibly. */
  lockfileVersion: number;
  /** Project name copied from package.json (informational). */
  name?: string;
  /** Project version copied from package.json (informational). */
  version?: string;
  /** Direct dependencies the project asked for: name -> exact resolved version. */
  dependencies: Record<string, string>;
  /** Every package in the graph keyed by `${name}@${version}`. */
  packages: Record<string, LockfilePackageEntry>;
}
