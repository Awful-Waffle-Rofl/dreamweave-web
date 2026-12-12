/**
 * acgl2 host: what the server-object feed's `update` allocates per frame, measured on its own (the driver writes poses from precomputed arrays, so no
 * `Math.sin` or Quaternion setter is in the measured window). The numbers are printed (`ALLOC ...`) so a regression is visible; the assertions are loose
 * ceilings per object per frame and a positive control. Variants: outdoor, animation frames, indoor (cell ids above 2^31, every mesh stamped with `objCellId` as the host does) and held copies (8 of 80 holders carry one: the per-frame re-evaluation of each copy).
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ItemType } from '@ac/shared';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedFrame, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { controlGrowth, youngGrowth } from './_harness/youngGrowth.ts';

const N = 80, PARTS = 6, FRAMES = 1500;
const K: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, recolour: false };

/** A target that accepts everything and keeps nothing per call (no map writes: its own cost must not be in the window). */
class NullTarget implements Acgl2ObjectTarget {
  next = 1;
  create(): number { return this.next++; }
  setPose(): boolean { return true; }
  attach(): boolean { return true; }
  detach(): boolean { return true; }
  hide(): boolean { return true; }
  remove(): boolean { return true; }
  isFiled(): boolean { return true; }
  setScale(): boolean { return true; }
  setPhysicsState(): boolean { return true; }
  setTranslucency(): boolean { return true; }
  setLuminosity(): boolean { return true; }
  setDiffuse(): boolean { return true; }
}

function build(variant: 'outdoor' | 'cells' | 'frames' | 'held', low = false): { step(): void; read(): number; drawn(): number } {
  const world = new Map<number, FeedObject>();
  const meshes: THREE.Group[] = [];
  for (let i = 0; i < N; i++) {
    const g = new THREE.Group();
    for (let p = 0; p < PARTS; p++) { const part = new THREE.Group(); part.name = `part_${p}`; g.add(part); }
    // Every mesh carries the key, as the host stamps it (ServerObjectManager.updateInteriorVisibility, every frame): an env cell for the indoor variant (`low`: the same id below 2^31),
    // a land cell (isEnvCell false, so cell 0) for the rest. Without it the feed's one load site sees meshes with and without the key and boxes the double (16 B): a fixture artefact.
    g.userData.objCellId = variant === 'cells' ? ((low ? 0x29b40100 : 0xa9b40100) + i) >>> 0 : (0xa9b40000 + i) >>> 0;
    if (variant === 'held' && i % 10 === 0) { // 8 holders, each with one held copy under part_1: the per-frame re-check of the copy (item lookup, eligibility, lights, recolouring)
      const copy = new THREE.Group(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = (low ? 0x10000000 : 0x90000000) + i;
      g.children[1].add(copy);
    }
    meshes.push(g);
    world.set(0x80000100 + i, {
      guid: 0x80000100 + i, setupId: 0x02000001 + (i % 7), itemType: ItemType.Creature, objectDescFlags: 0, mesh: g, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      wielderId: 0, placement: undefined, translucency: 0, physics: undefined,
    } as unknown as FeedObject);
  }
  if (variant === 'held') {
    for (let i = 0; i < N; i += 10) {
      world.set((low ? 0x10000000 : 0x90000000) + i, {
        guid: (low ? 0x10000000 : 0x90000000) + i, setupId: 0x02000100, itemType: ItemType.MeleeWeapon, objectDescFlags: 0, mesh: null, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
        wielderId: 0x80000100 + i, placement: undefined, translucency: 0, physics: { scale: 1 },
      } as unknown as FeedObject);
    }
  }
  const fr: FeedFrame[] = [0, 1, 2, 3, 4, 5].map((k) => ({ origin: { x: k, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }));
  const frames = new Map<number, FeedFrame[]>();
  if (variant === 'frames') for (const k of world.keys()) frames.set(k, fr);
  const feed = new Acgl2ObjectFeed({ objects: () => world, frames: (g) => frames.get(g) ?? null, cellHeld: () => true, cellVersion: () => 1 }, () => {});
  feed.attach(new NullTarget());
  // The driver: positions from a precomputed table, indexed by frame (no arithmetic that makes a number in the window).
  const xs = new Float64Array(64); for (let i = 0; i < xs.length; i++) xs[i] = 5 + i * 0.1;
  const sink: THREE.Object3D[] = [];
  let t = 0;
  for (let i = 0; i < 6; i++) feed.update(++t, K);
  return {
    step(): void { const x = xs[t & 63]; for (let i = 0; i < N; i++) meshes[i].position.x = x; feed.update(++t, K); },
    read(): number { let s = 0; for (let i = 0; i < N; i++) s = (s + ((meshes[i].userData.objCellId as number | undefined) ?? 0)) | 0; return s; },
    drawn(): number { sink.length = 0; feed.drawables(sink); return sink.length; },
  };
}

/** The young-generation reading drops whenever a scavenge runs inside the window, so it only ever under-reports: the largest of several repeats is the estimate. */
function worst(step: () => void): number {
  for (let i = 0; i < 400; i++) step(); // tier up before measuring
  let m = -Infinity;
  for (let k = 0; k < 4; k++) m = Math.max(m, youngGrowth(step, FRAMES));
  return m;
}

describe('server-object feed: bytes per update, isolated', () => {
  it('prints the worst young-generation growth per object per frame for outdoor, indoor and animated objects, and a positive control', () => {
    const out: string[] = [];
    const per: Record<string, number> = {};
    for (const v of ['frames', 'outdoor', 'cells', 'held'] as const) {
      const r = build(v);
      expect(r.drawn()).toBe(N * PARTS); // held: every holder is drawn too, so every copy was attached
      const a = worst(() => r.step());
      per[v] = a / (N * FRAMES);
      out.push(`${v} ${a} (${per[v].toFixed(2)} B/object/frame)`);
    }
    // A bare read of the host's `userData.objCellId` in this loop (reference: costs ~0).
    const cellRead = build('cells');
    const readOnly = worst(() => { cellRead.read(); });
    out.push(`bare read of objCellId ${readOnly} (${(readOnly / (N * FRAMES)).toFixed(2)} B/object/frame)`);
    // Probes (printed, not asserted): the same loops with the id below 2^31 (a Smi): the reference for what a number above 2^31 costs.
    for (const v of ['cells', 'held'] as const) {
      const lo = build(v, true);
      const a = worst(() => lo.step());
      out.push(`${v} with the id below 2^31 ${a} (${(a / (N * FRAMES)).toFixed(2)} B/object/frame)`);
    }
    const c = build('outdoor');
    let keep: number[] | null = null;
    const control = worst(() => { c.step(); keep = new Array<number>(128).fill(1.5); });
    void keep;
    console.log('ALLOC ' + out.join(' | ') + ` | control ${control}`);
    expect(controlGrowth()).toBeGreaterThan(250_000);
    expect(control).toBeGreaterThan(800_000);
    // Ceiling (not zero): 8 B per object per frame for every variant (measured 0.04 to 0.09 B).
    for (const v of Object.keys(per)) expect(per[v], v).toBeLessThan(8);
  });
});
