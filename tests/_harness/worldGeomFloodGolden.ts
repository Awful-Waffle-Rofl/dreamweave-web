/**
 * Canonical text and digests for the @ac/world-geom portal-flood golden tests (tests/verify-world-geom-flood-*.ts).
 *
 * The expected values in those tests were produced by tools/wg-flood-golden-gen.ts running the ORIGINAL (pre-carve)
 * renderer functions. `canon` keeps what a plain JSON.stringify drops: the sign of zero, NaN, infinities and typed
 * arrays, and renders every number with String(), which round-trips a double exactly, so a digest over a grid moves
 * with any change of a single output bit.
 */
import { createHash } from 'node:crypto';

export function canon(v: unknown): string {
  if (typeof v === 'number') return Object.is(v, -0) ? '-0' : String(v);
  if (v === undefined) return 'undefined';
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (v instanceof Map) return `Map{${[...v.entries()].map(([k, x]) => `${canon(k)}=>${canon(x)}`).join(',')}}`;
  if (v instanceof Set) return `Set{${[...v].map(canon).join(',')}}`;
  if (ArrayBuffer.isView(v)) return `${v.constructor.name}[${Array.from(v as unknown as ArrayLike<number>).map(canon).join(',')}]`;
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${k}:${canon(o[k])}`).join(',')}}`;
}

/** An incremental SHA-256 over canonical values; `hex()` is the first 32 hex digits. */
export class Digest {
  private h = createHash('sha256');
  n = 0;
  add(v: unknown): this { this.h.update(canon(v)); this.h.update('\n'); this.n++; return this; }
  hex(): string { return this.h.digest('hex').slice(0, 32); }
}
