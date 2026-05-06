// Copies non-TS resolver assets (the .cjs hook) into dist so the CLI can spawn them.
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const pairs = [
  ['src/resolver/cjs-hook.cjs', 'dist/resolver/cjs-hook.cjs'],
  ['src/resolver/resolver-core.cjs', 'dist/resolver/resolver-core.cjs'],
];

for (const [src, dst] of pairs) {
  await mkdir(dirname(resolve(root, dst)), { recursive: true });
  await copyFile(resolve(root, src), resolve(root, dst));
}
