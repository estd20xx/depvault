import crypto from 'node:crypto';

// SRI ("Subresource Integrity") strings are how npm publishes integrity hashes:
//   "sha512-<base64>" or "sha256-<base64>"
// We support sha512 (the npm default since 2017) and sha256 for older registries.

export type SriAlgorithm = 'sha512' | 'sha256' | 'sha1';

export interface ParsedSri {
  algorithm: SriAlgorithm;
  digest: Buffer;
  raw: string;
}

export function parseSri(sri: string): ParsedSri {
  const idx = sri.indexOf('-');
  if (idx < 0) throw new Error(`Invalid integrity string: ${sri}`);
  const algorithm = sri.slice(0, idx) as SriAlgorithm;
  if (algorithm !== 'sha512' && algorithm !== 'sha256' && algorithm !== 'sha1') {
    throw new Error(`Unsupported integrity algorithm: ${algorithm}`);
  }
  const digest = Buffer.from(sri.slice(idx + 1), 'base64');
  return { algorithm, digest, raw: sri };
}

export function hashBuffer(buf: Buffer, algorithm: SriAlgorithm = 'sha512'): string {
  const h = crypto.createHash(algorithm).update(buf).digest('base64');
  return `${algorithm}-${h}`;
}

export function verifyTarball(buf: Buffer, expected: string): void {
  const parsed = parseSri(expected);
  const actual = crypto.createHash(parsed.algorithm).update(buf).digest();
  if (!crypto.timingSafeEqual(actual, parsed.digest)) {
    const actualSri = `${parsed.algorithm}-${actual.toString('base64')}`;
    throw new IntegrityError(
      `Tarball integrity mismatch.\n  expected: ${expected}\n  actual:   ${actualSri}`,
    );
  }
}

// Content-id for the unpacked package. We use the *tarball* hash as the CAS key —
// the npm registry guarantees integrity over the tarball, so two packages with the
// same SRI string have byte-identical contents. This also dedupes across registries.
export function casKeyForIntegrity(integrity: string): string {
  const { algorithm, digest } = parseSri(integrity);
  // Use hex for filesystem safety. The first 2 chars become a fan-out prefix dir
  // so we don't end up with 100k entries in a single directory.
  const hex = digest.toString('hex');
  return `${algorithm}/${hex.slice(0, 2)}/${hex.slice(2)}`;
}

export class IntegrityError extends Error {
  override readonly name = 'IntegrityError';
}
