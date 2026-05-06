// Entry script preloaded via `node --import ./bootstrap.js`.
//
// The CJS hook is preloaded separately (--require) because it must run before
// any require() happens. This bootstrap registers the ESM loader.
//
// Why both? Many real projects have a mix: ESM entry that imports CJS deps,
// or CJS entry that requires ESM via dynamic import(). Both paths route
// through the same resolver-core, so behavior stays consistent.

import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(path.join(here, 'loader.js')).href, pathToFileURL(here + '/').href);
