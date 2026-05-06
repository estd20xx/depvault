// Public programmatic API.
//
// Most users invoke DepVault through the `depvault` CLI binary. This module is
// for the minority who want to embed DepVault in their own tooling (CI scripts,
// custom CLIs, monorepo orchestrators) without shelling out.

export { install, type InstallOptions, type InstallReport } from './installer/installer.js';
export { resolveDependencyGraph, type ResolutionResult, type ResolvedNode } from './installer/dep-graph.js';
export { StoreManager, type StoredPackage } from './store/store-manager.js';
export { RegistryClient } from './registry/client.js';
export { readLockfile, writeLockfile, lockfileFromResolution, lockfilePath } from './lockfile/lockfile.js';
export type { Lockfile, LockfilePackageEntry } from './lockfile/types.js';
export { LOCKFILE_VERSION, LOCKFILE_NAME } from './lockfile/types.js';
export { depvaultHome, storeDir, casDir, packagesDir } from './utils/platform.js';
export { runCli } from './cli/index.js';
