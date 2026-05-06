import { log } from '../utils/logger.js';

// Public npm registry. Override with DEPVAULT_REGISTRY for private mirrors.
const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';

export interface RegistryDistInfo {
  tarball: string;
  // SRI integrity; older packages only have shasum. We accept both — store layer
  // will treat the absence of sha512 as "use the legacy shasum" path.
  integrity?: string;
  shasum?: string;
}

export interface RegistryVersionInfo {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  // Note: devDependencies are deliberately ignored; DepVault installs only what the runtime needs.
  bin?: string | Record<string, string>;
  main?: string;
  module?: string;
  exports?: unknown;
  type?: 'module' | 'commonjs';
  os?: string[];
  cpu?: string[];
  scripts?: Record<string, string>;
  // Native module signal: lifecycle scripts that call node-gyp.
  gypfile?: boolean;
  dist: RegistryDistInfo;
}

export interface PackumentDoc {
  name: string;
  'dist-tags': Record<string, string>;
  versions: Record<string, RegistryVersionInfo>;
}

export class RegistryClient {
  private readonly registry: string;
  private readonly packumentCache = new Map<string, Promise<PackumentDoc>>();

  constructor(registry: string = process.env.DEPVAULT_REGISTRY || DEFAULT_REGISTRY) {
    // Always end with a slash for safe concatenation with package names.
    this.registry = registry.endsWith('/') ? registry : registry + '/';
  }

  /**
   * Fetch the full packument (registry doc with all versions). Cached for the
   * duration of the install run — packuments are large so duplicate fetches
   * during transitive resolution are very expensive.
   */
  async fetchPackument(name: string): Promise<PackumentDoc> {
    let p = this.packumentCache.get(name);
    if (p) return p;

    p = (async () => {
      // Scoped names: encodeURIComponent turns @ -> %40 which the registry expects.
      const url = `${this.registry}${encodeURIComponent(name).replace(/%2[fF]/g, '/')}`;
      log.debug(`fetch packument ${name} -> ${url}`);
      const res = await fetch(url, {
        headers: {
          // Abbreviated packuments cut response size ~10x. They include all the
          // fields we need for resolution — full only matters for CLI tools showing readmes.
          accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8',
        },
      });
      if (!res.ok) {
        throw new Error(`Registry ${name} returned ${res.status} ${res.statusText}`);
      }
      return (await res.json()) as PackumentDoc;
    })();

    this.packumentCache.set(name, p);
    return p;
  }

  async fetchTarball(url: string): Promise<Buffer> {
    log.debug(`fetch tarball ${url}`);
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Tarball ${url} returned ${res.status} ${res.statusText}`);
    }
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }
}
