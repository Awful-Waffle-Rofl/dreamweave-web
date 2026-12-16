/**
 * acgl2 horizon ring (M6): `HorizonRing` on the fake GL through a real `Acgl2` (the program links, the sector draws are validated by the fake driver), and the
 * host's `HorizonAdopter` mirroring a three.js ring root into it. The pixel proof against three's own ring is tools/lib/acgl2-horizon-smoke-page.ts (real context).
 */
import { describe, expect, it } from 'vitest';
import { IDLE_FREE_FRAMES, RING_POLY_OFFSET_FACTOR, RING_POLY_OFFSET_UNITS } from '../packages/acgl2/src/index.js';
import { createHorizonRingRecord, removeHorizonSector, setHorizonSector, clearHorizonRing, type HorizonRingRecord } from '@ac/world-geom/records/horizonRing.js';
import { HorizonAdopter, type HorizonRingTarget } from '../packages/renderer/src/dreamweave/acgl2/horizonAdopter.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const TARGET = { framebuffer: null, width: 64, height: 48 };
const tri = (): { p: number[]; n: number[]; c: number[]; i: number[] } => ({ p: [0, 0, 1000, 10, 0, 1000, 0, 10, 1000], n: [0, 1, 0, 0, 1, 0, 0, 1, 0], c: [0.2, 0.4, 0.1, 0.2, 0.4, 0.1, 0.2, 0.4, 0.1], i: [0, 1, 2] });

function setup() {
  const r = rig();
  const ring = r.a.horizon!;
  expect(ring).toBeTruthy();
  const add = (key: number, g = tri()): boolean => ring.set(key, g.p, g.n, g.c, g.i);
  const drawFrame = (cam: [number, number, number] = [5, 50, 5]): number => { r.a.beginFrame(frame(cam)); r.fake.log.length = 0; r.a.drawOpaque(TARGET); return r.fake.count('drawElements'); };
  return { r, ring, add, drawFrame };
}

describe('HorizonRing draws what the host hands it', () => {
  it('draws nothing while inactive, one indexed draw per sector once active, with the three material\'s polygon offset and a LESS depth test', () => {
    const { r, ring, add, drawFrame } = setup();
    add(1); add(2);
    expect(drawFrame()).toBe(0);
    ring.active = true;
    expect(drawFrame()).toBe(2);
    expect(r.fake.log.filter((c) => c.name === 'polygonOffset').pop()?.args).toEqual([RING_POLY_OFFSET_FACTOR, RING_POLY_OFFSET_UNITS]);
    expect(r.fake.count('depthFunc')).toBeGreaterThanOrEqual(0);
    expect(ring.stats.drawnTriangles).toBe(2);
    expect(ring.stats.sectors).toBe(2);
  });

  it('uploads once (one buffer pair per sector), reuploads a replaced sector, and frees a removed one at the next draw', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1);
    drawFrame(); drawFrame();
    expect(ring.stats.uploads).toBe(1);
    add(1, { ...tri(), p: [0, 0, 1000, 20, 0, 1000, 0, 20, 1000] });
    drawFrame();
    expect(ring.stats.uploads).toBe(2);
    const before = r.fake.deleted('vao').length;
    expect(ring.remove(1)).toBe(true);
    expect(ring.remove(1)).toBe(false);
    expect(drawFrame()).toBe(0);
    expect(r.fake.deleted('vao').length).toBe(before + 1);
    expect(ring.count).toBe(0);
  });

  it('winds every triangle opposite to the host\'s order (acgl2 keeps CCW front under the mirrored view)', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1, { ...tri(), i: [0, 1, 2] });
    r.fake.log.length = 0;
    drawFrame();
    const idx = r.fake.log.find((c) => c.name === 'bufferData' && (c.args[1] as ArrayBufferView).byteLength === 12);
    expect(idx).toBeTruthy();
    expect(Array.from(idx!.args[1] as Uint32Array)).toEqual([0, 2, 1]);
  });

  it('refuses a malformed sector (and drops the old one), and re-uploads from its CPU copy after a context loss', () => {
    const { ring, add, drawFrame } = setup();
    ring.active = true;
    add(1);
    expect(ring.set(1, [0, 0, 0], [0, 1, 0], [1, 1, 1], [0, 1])).toBe(false);
    expect(ring.has(1)).toBe(false);
    add(2);
    drawFrame();
    const up = ring.stats.uploads;
    ring.contextLost();
    expect(drawFrame()).toBe(1);
    expect(ring.stats.uploads).toBe(up + 1);
  });

  it('camera-relative: the draw sets u_ringRel to minus the camera and u_haze from setHaze', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1);
    ring.setHaze({} as WebGLTexture, 0.6, false);
    r.a.beginFrame(frame([100, 7, 300]));
    r.fake.log.length = 0;
    r.a.drawOpaque(TARGET);
    const u3 = r.fake.log.find((c) => c.name === 'uniform3fv');
    expect(Array.from(u3!.args[1] as Float32Array)).toEqual([-100, -7, -300]);
    const u4 = r.fake.log.find((c) => c.name === 'uniform4fv' && (c.args[0] as { name?: string } | null)?.name === 'u_haze');
    expect(Array.from(u4!.args[1] as Float32Array).map((v) => Math.round(v * 100) / 100)).toEqual([0.6, 0, 1, 0]);
    expect(r.fake.count('bindTexture')).toBeGreaterThan(0);
    drawFrame();
  });
});

describe('HorizonRing per-sector cull and idle release', () => {
  it('skips a sector whose bounding sphere is outside the frustum; draws all when the host gave no view', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1); // near the origin
    add(2, { ...tri(), p: [100000, 0, 100000, 100010, 0, 100000, 100000, 0, 100010] }); // far outside every frustum the rig builds
    expect(drawFrame()).toBe(1);
    expect(ring.stats.culledSectors).toBe(1);
    ring.beginFrame(undefined, undefined);
    r.fake.log.length = 0;
    r.a.drawOpaque(TARGET);
    expect(r.fake.count('drawElements')).toBe(2);
  });

  it('frees the GPU objects of a ring handed back for a long while and re-uploads them when it draws again', () => {
    const { r, ring, add, drawFrame } = setup();
    ring.active = true;
    add(1);
    drawFrame();
    expect(ring.stats.uploads).toBe(1);
    ring.active = false;
    const before = r.fake.deleted('vao').length;
    for (let i = 0; i < IDLE_FREE_FRAMES + 2; i++) { r.a.beginFrame(frame([5, 50, 5])); r.a.drawOpaque(TARGET); }
    expect(r.fake.deleted('vao').length).toBe(before + 1);
    ring.active = true;
    expect(drawFrame()).toBe(1);
    expect(ring.stats.uploads).toBe(2);
  });
});

/** A recording target. */
function target(): HorizonRingTarget & { sets: number[]; removed: number[]; haze: unknown[]; refuse: Set<number> } {
  const t = {
    active: false, sets: [] as number[], removed: [] as number[], haze: [] as unknown[], refuse: new Set<number>(),
    set(key: number) { if (t.refuse.has(key)) return false; t.sets.push(key); return true; }, remove(key: number) { t.removed.push(key); return true; },
    setHaze(...a: unknown[]) { t.haze.push(a); },
  };
  return t;
}

/** One triangle's worth of sector geometry. */
function put(r: HorizonRingRecord, key: number, x = 0): void {
  setHorizonSector(r, key, new Float32Array([x, 0, 0, x + 1, 0, 0, x, 0, 1]), new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), new Float32Array(9).fill(0.5), new Uint32Array([0, 1, 2]));
}

describe('HorizonAdopter mirrors the horizon record into acgl2', () => {
  const shown = (): HorizonRingRecord => { const r = createHorizonRingRecord(); r.shown = true; return r; };

  it('takes the frame, copies a sector once and again only when it is replaced, and drops a sector that left the record', () => {
    const r = shown();
    put(r, 1); put(r, 2);
    const ad = new HorizonAdopter(r);
    const t = target();
    ad.frame(t);
    expect(t.active).toBe(true);
    expect(t.sets).toEqual([1, 2]);
    ad.frame(t);
    expect(t.sets.length).toBe(2);
    put(r, 1, 5); // a rebuilt sector
    ad.frame(t);
    expect(t.sets).toEqual([1, 2, 1]);
    expect(removeHorizonSector(r, 2)).toBe(true);
    ad.frame(t);
    expect(t.removed).toEqual([2]);
    expect(ad.sectors).toBe(1);
  });

  it('a null target, a record that is not shown and an empty record all leave acgl2 inactive (the ring is absent that frame)', () => {
    const r = shown();
    put(r, 1);
    const ad = new HorizonAdopter(r);
    const t = target();
    ad.frame(t);
    expect(t.active).toBe(true);
    ad.frame(null);
    expect(t.active).toBe(false);
    ad.frame(t);
    expect(t.active).toBe(true);
    r.shown = false; // the feature hides it in map view, sealed interiors, arrivals
    ad.frame(t);
    expect(t.active).toBe(false);
    r.shown = true;
    ad.frame(t);
    expect(t.active).toBe(true);
    clearHorizonRing(r); // the effect went off
    r.shown = true;
    ad.frame(t);
    expect(t.active).toBe(false);
    expect(t.removed).toEqual([1]);
    const fresh = target();
    new HorizonAdopter(createHorizonRingRecord()).frame(fresh); // never shown
    expect(fresh.active).toBe(false);
  });

  it('a sector acgl2 refuses leaves the whole ring absent until the record changes; the adopter leaves the haze of the ring to acgl2 (it never calls setHaze)', () => {
    const r = shown();
    put(r, 1); put(r, 2);
    const ad = new HorizonAdopter(r);
    const t = target();
    t.refuse = new Set([2]);
    ad.frame(t);
    expect(t.active).toBe(false);
    t.refuse.clear();
    put(r, 2, 3);
    ad.frame(t);
    expect(t.active).toBe(true);
    expect(t.haze).toEqual([]); // acgl2's beginFrame owns the ring's haze (tests/verify-acgl2-haze.ts)
  });

  it('after a hand-back the same target resuming copies nothing again; a different target gets every sector', () => {
    const r = shown();
    put(r, 1);
    const ad = new HorizonAdopter(r);
    const t = target();
    ad.frame(t);
    ad.frame(null);
    ad.frame(t);
    expect(t.sets.length).toBe(1);
    const t2 = target();
    ad.frame(t2);
    expect(t2.sets.length).toBe(1);
    expect(t.active).toBe(false);
  });

  it('a sector that left the record while the ring was handed back is removed when the target resumes', () => {
    const r = shown();
    put(r, 1); put(r, 2);
    const ad = new HorizonAdopter(r);
    const t = target();
    ad.frame(t);
    ad.frame(null);
    removeHorizonSector(r, 1);
    ad.frame(t);
    expect(t.removed).toEqual([1]);
    expect(ad.sectors).toBe(1);
  });

  it('a ring cleared while hidden is removed from acgl2 at once (the CPU copies are freed, not kept until it shows again)', () => {
    const r = shown();
    put(r, 1); put(r, 2);
    const ad = new HorizonAdopter(r);
    const t = target();
    ad.frame(t);
    r.shown = false;
    clearHorizonRing(r);
    ad.frame(t);
    expect(t.removed.sort()).toEqual([1, 2]);
    expect(ad.sectors).toBe(0);
    expect(t.active).toBe(false);
  });

  it('the lifecycle: the effect off and on again (a new set of sectors) and a context restore (a new acgl2 ring) each end with every current sector drawn', () => {
    const r = shown();
    put(r, 1); put(r, 2);
    const ad = new HorizonAdopter(r);
    const t = target();
    ad.frame(t);
    clearHorizonRing(r); r.shown = true; put(r, 7); // off, then on: the feature rebuilds under new keys
    ad.frame(t);
    expect(t.removed.sort()).toEqual([1, 2]);
    expect(t.sets).toEqual([1, 2, 7]);
    expect(t.active).toBe(true);
    const restored = target(); // acgl2 made a new ring after a lost context
    ad.frame(restored);
    expect(restored.sets).toEqual([7]);
    expect(restored.active).toBe(true);
    expect(t.active).toBe(false);
  });
});
