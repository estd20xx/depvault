import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

export function pathExistsSync(p: string): boolean {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(p: string): Promise<void> {
  await fsp.mkdir(p, { recursive: true });
}

// Atomic-ish write: write to <dst>.tmp, then rename. Works across platforms when on the same volume.
export async function writeFileAtomic(dst: string, content: string | Uint8Array): Promise<void> {
  await ensureDir(path.dirname(dst));
  const tmp = `${dst}.tmp-${process.pid}-${Date.now().toString(36)}`;
  await fsp.writeFile(tmp, content);
  await fsp.rename(tmp, dst);
}

// Recursive copy fallback for when hardlinks aren't available (cross-volume, FS limits).
export async function copyDir(src: string, dst: string): Promise<void> {
  await fsp.cp(src, dst, { recursive: true, force: true, errorOnExist: false });
}

export async function readJson<T = unknown>(p: string): Promise<T> {
  const buf = await fsp.readFile(p, 'utf8');
  return JSON.parse(buf) as T;
}

export async function writeJson(p: string, data: unknown, pretty = true): Promise<void> {
  const text = pretty ? JSON.stringify(data, null, 2) + '\n' : JSON.stringify(data);
  await writeFileAtomic(p, text);
}

export async function rimraf(p: string): Promise<void> {
  await fsp.rm(p, { recursive: true, force: true });
}
