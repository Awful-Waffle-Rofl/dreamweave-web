/**
 * DreamWeave chargen preview set: the wire format (packages/renderer/src/dreamweave/chargenSet/format.ts)
 * on synthetic bytes. Round trip, hash verification, tamper rejection and writer determinism.
 * No dats needed.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  CHARGEN_SET_VERSION, INDEX_FILE_ID, ChargenSetError, bigFilesNeeded, hashBytes, objectUrl, openObject, openPack, packFor, packUrl, parsePointer,
  pointerUrl, readPack, verifyHash, writePack, writePointer,
  type ChargenPackIndex, type IndexEntry,
} from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { gzipStable } from '../tools/lib/chargen-set-build.js';

const nodeSha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const bytesOf = (s: string) => new TextEncoder().encode(s);

/** Files: 0x06000001 big (not in pack), 0x06000002 big dep of 0x0d000001, small ones in the pack. */
function synthetic() {
  const big1 = bytesOf('big-one-'.repeat(900));
  const big2 = bytesOf('big-two-'.repeat(700));
  const s1 = bytesOf('small one');
  const s2 = bytesOf('small two, a root that needs a big file');
  const entry = (d: Uint8Array): IndexEntry => ({ hash: nodeSha(d), size: d.byteLength });
  const files: Record<string, IndexEntry> = {
    [String(0x06000001)]: { ...entry(big1), big: true },
    [String(0x06000002)]: { ...entry(big2), big: true },
    [String(0x04000001)]: entry(s1),
    [String(0x0d000001)]: { ...entry(s2), deps: [0x06000001, 0x06000002] },
  };
  const index: ChargenPackIndex = { v: CHARGEN_SET_VERSION, heritage: 3, gender: 2, files };
  const inPack = [{ id: 0x0d000001, data: s2 }, { id: 0x04000001, data: s1 }];
  return { big1, big2, s1, s2, index, inPack };
}

describe('chargen set format', () => {
  it('writes a pack, a pointer and objects and reads them back, hashes verified', async () => {
    const { big1, big2, s1, s2, index, inPack } = synthetic();
    const raw = writePack(index, inPack);
    const stored = gzipStable(raw);
    const { pointer, bytes } = writePointer({
      portal: 'a'.repeat(64), chargen: 'b'.repeat(64),
      packs: [{ heritage: 3, gender: 2, hash: nodeSha(raw), size: raw.byteLength, stored: stored.byteLength }],
    });
    const p = parsePointer(bytes);
    expect(p).toEqual(pointer);
    expect(packFor(p, 3, 2)?.hash).toBe(nodeSha(raw));
    expect(packFor(p, 3, 1)).toBeUndefined();

    const pack = await openPack(stored, packFor(p, 3, 2)!);
    expect([...pack.files.keys()].sort((a, b) => a - b)).toEqual([0x04000001, 0x0d000001]);
    expect(pack.files.get(0x04000001)).toEqual(s1);
    expect(pack.files.get(0x0d000001)).toEqual(s2);
    expect(pack.index).toEqual(index);
    expect(readPack(raw).index.files[String(INDEX_FILE_ID)]).toBeUndefined();

    // A click on root 0x0d000001 needs both big files; one already held leaves one.
    expect(bigFilesNeeded(pack.index, [0x0d000001])).toEqual([0x06000001, 0x06000002]);
    expect(bigFilesNeeded(pack.index, [0x0d000001, 0x04000001], new Set([0x06000001]))).toEqual([0x06000002]);
    expect(bigFilesNeeded(pack.index, [0x04000001, 0x0badf00d])).toEqual([]);
    expect(bigFilesNeeded(pack.index, [0x06000002])).toEqual([0x06000002]);

    const obj = await openObject(gzipStable(big1), nodeSha(big1), big1.byteLength);
    expect(obj).toEqual(big1);
    expect(hashBytes(big2)).toBe(nodeSha(big2));
  });

  it('URLs follow chargen/v1/{pointer.json,p/,o/} and refuse a non-hash name', () => {
    const h = 'c'.repeat(64);
    expect(pointerUrl('https://x.example')).toBe('https://x.example/chargen/v1/pointer.json');
    expect(packUrl(h, 'https://x.example/')).toBe(`https://x.example/chargen/v1/p/${h}`);
    expect(objectUrl(h)).toBe(`chargen/v1/o/${h}`);
    expect(() => objectUrl('../etc/passwd')).toThrow(ChargenSetError);
    expect(() => packUrl(h.toUpperCase())).toThrow(ChargenSetError);
  });

  it('rejects a tampered byte in an object, a pack, a pack payload and the pointer', async () => {
    const { big1, index, inPack } = synthetic();
    const bad = new Uint8Array(big1); bad[7] ^= 1;
    await expect(openObject(gzipStable(bad), nodeSha(big1))).rejects.toThrow(/does not match/);
    expect(() => verifyHash(big1, nodeSha(big1), big1.byteLength + 1)).toThrow(/expected/);

    const raw = writePack(index, inPack);
    const entry = { heritage: 3, gender: 2, hash: nodeSha(raw), size: raw.byteLength, stored: 0 };
    const tampered = new Uint8Array(raw); tampered[tampered.length - 1] ^= 1; // inside the index JSON
    await expect(openPack(gzipStable(tampered), entry)).rejects.toThrow(ChargenSetError);
    await expect(openPack(new Uint8Array([1, 2, 3]), entry)).rejects.toThrow(/gzip/);

    // A payload flipped AND the pack hash recomputed still fails the index's per-file hash.
    const t2 = new Uint8Array(raw);
    const at = t2.indexOf(bytesOf('small one')[0], 8 + 3 * 12);
    t2[at] ^= 1;
    expect(() => readPack(t2)).toThrow(/pack file|does not match/);

    const { bytes } = writePointer({ portal: 'a'.repeat(64), chargen: 'b'.repeat(64), packs: [] });
    const text = new TextDecoder().decode(bytes).replace('"a', '"b');
    expect(() => parsePointer(bytesOf(text))).toThrow(/set id/);
    expect(() => parsePointer(bytesOf('nope'))).toThrow(/not JSON/);
  });

  it('refuses a pack that holds a big file, lacks a small one, or has no index', () => {
    const { index, inPack } = synthetic();
    const noIndex = (() => { const r = writePack(index, inPack); return r; })();
    expect(() => readPack(new Uint8Array([0x41, 0x43, 0x50, 0x4b, 0, 0, 0, 0]))).toThrow(/no index/);
    const missing = writePack(index, inPack.slice(1));
    expect(() => readPack(missing)).toThrow(/missing/);
    const bigIn = writePack(index, [...inPack, { id: 0x06000001, data: bytesOf('x') }]);
    expect(() => readPack(bigIn)).toThrow(/big file/);
    expect(noIndex.byteLength).toBeGreaterThan(8);
  });

  it('is deterministic: the same input writes the same bytes, whatever the input order', () => {
    const a = synthetic();
    const b = synthetic();
    const r1 = writePack(a.index, a.inPack);
    const r2 = writePack(b.index, [...b.inPack].reverse());
    expect(r1).toEqual(r2);
    // Index field and key order do not leak into the bytes.
    const shuffled: ChargenPackIndex = { ...b.index, files: Object.fromEntries(Object.entries(b.index.files).reverse()) };
    expect(writePack(shuffled, b.inPack)).toEqual(r1);
    expect(gzipStable(r1)).toEqual(gzipStable(r2));
    const w = (order: number) => writePointer({
      portal: 'a'.repeat(64), chargen: 'b'.repeat(64),
      packs: order ? [{ heritage: 2, gender: 1, hash: 'd'.repeat(64), size: 1, stored: 1 }, { heritage: 1, gender: 2, hash: 'e'.repeat(64), size: 2, stored: 2 }]
        : [{ heritage: 1, gender: 2, hash: 'e'.repeat(64), size: 2, stored: 2 }, { heritage: 2, gender: 1, hash: 'd'.repeat(64), size: 1, stored: 1 }],
    });
    expect(w(0).bytes).toEqual(w(1).bytes);
    expect(w(0).pointer.set).toBe(w(1).pointer.set);
  });

  it('gzipStable pins the header (mtime 0, OS 255) so the bytes do not depend on the host', () => {
    const g = gzipStable(bytesOf('hello'));
    expect([...g.subarray(0, 3)]).toEqual([0x1f, 0x8b, 8]);
    expect([...g.subarray(4, 8)]).toEqual([0, 0, 0, 0]);
    expect(g[9]).toBe(0xff);
  });
});
