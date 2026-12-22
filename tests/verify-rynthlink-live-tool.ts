import { describe, expect, it } from 'vitest';
import {
  angleDiff, compassOfPose, containsAscii, exitCode, groundDistance, loginOrder, oddChunks, oneResult, payload, readServerMessage, readWholeFrame, streamFrame,
} from '../tools/lib/rynthlink-live-lib.js';

/** A message of u32 words, as the server frames them. */
const words = (...w: number[]): Uint8Array => {
  const out = new Uint8Array(w.length * 4);
  const view = new DataView(out.buffer);
  w.forEach((n, i) => view.setUint32(i * 4, n, true));
  return out;
};
/** The quaternion about Z for a counter-clockwise turn of `deg` degrees. */
const turn = (deg: number) => ({ qw: Math.cos((deg * Math.PI) / 360), qz: Math.sin((deg * Math.PI) / 360) });

describe('rynthlink live tool helpers', () => {
  it('packs action payloads little-endian', () => {
    expect([...payload(['u32', 0x01020304], ['f32', 1])]).toEqual([4, 3, 2, 1, 0, 0, 0x80, 0x3f]);
  });

  it('reads the login order and the server sequence', () => {
    const list = readServerMessage(words(0xf658, 0));
    const create = readServerMessage(words(0xf746, 0x50000001));
    const event = (seq: number) => readServerMessage(words(0xf7b0, 0x50000001, seq, 0x13));
    const me = readServerMessage(words(0xf745, 0x50000001));
    expect(loginOrder([list, create, event(1), me, event(2)])).toMatchObject({ ok: true, sequenceBreaks: 0, gameEvents: 2 });
    expect(loginOrder([create, list, me]).ok).toBe(false);
    expect(loginOrder([list, create, me, event(2), event(1)]).sequenceBreaks).toBe(1);
    expect(readServerMessage(words(0xf7b0, 1, 2, 0x01c0, 0x70000009, 0)).healthOf).toBe(0x70000009);
  });

  it('finds a prefix anywhere in a frame', () => {
    const bytes = new TextEncoder().encode('xx[WEB] code');
    expect(containsAscii(bytes, '[WEB] ')).toBe(true);
    expect(containsAscii(bytes, '[WEB]  ')).toBe(false);
  });

  it('reads a compass heading and a distance from poses', () => {
    expect(compassOfPose(turn(0))).toBeCloseTo(0, 5);
    expect(compassOfPose(turn(-90))).toBeCloseTo(90, 5);
    expect(compassOfPose(turn(90))).toBeCloseTo(270, 5);
    expect(angleDiff(359, 1)).toBe(2);
    expect(groundDistance({ cell: 0xa9b40001, x: 191, y: 5 }, { cell: 0xaab40001, x: 2, y: 5 })).toBeCloseTo(3, 5);
  });

  it('wants exactly one result and ranks a failed step above a rig fault', () => {
    const results = [{ id: 1, status: 0, code: 0 }, { id: 2, status: 0, code: 0 }, { id: 2, status: 0, code: 0 }];
    expect(oneResult(results, 1, 0).ok).toBe(true);
    expect(oneResult(results, 2, 0)).toMatchObject({ ok: false, count: 2 });
    expect(oneResult(results, 3, 0).count).toBe(0);
    expect(exitCode([{ verdict: 'PASS' }, { verdict: 'SKIPPED' }], false)).toBe(0);
    expect(exitCode([{ verdict: 'FAIL' }], true)).toBe(1);
    expect(exitCode([{ verdict: 'PASS' }], true)).toBe(2);
  });
});

describe('the stand-in bridge framing', () => {
  it('frames a body and reads a whole message back', () => {
    const frame = streamFrame(0x81, Uint8Array.of(7, 8));
    expect([...frame]).toEqual([3, 0, 0, 0, 0x81, 7, 8]);
    expect(readWholeFrame(frame)).toEqual({ type: 0x81, body: Uint8Array.of(7, 8) });
    expect(readWholeFrame(frame.subarray(0, 6))).toBeNull();
    expect(readWholeFrame(Uint8Array.of(...frame, 0))).toBeNull();
  });

  it('cuts a frame into pieces that add up to it', () => {
    const bytes = Uint8Array.from({ length: 40 }, (_, i) => i);
    const pieces = oddChunks(bytes);
    expect(pieces.map((p) => p.length)).toEqual([1, 2, 3, 5, 7, 22]);
    expect(pieces.flatMap((p) => [...p])).toEqual([...bytes]);
    expect(oddChunks(bytes.subarray(0, 4)).map((p) => p.length)).toEqual([1, 2, 1]);
  });
});
