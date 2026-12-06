/**
 * DreamWeave perf - doorway occlusion rule 1, closed doors (packages/renderer/src/dreamweave/world/doorwayDoors.ts): the raw
 * closed state, the see-through test, a doorway's footprint and a door's pairing with it, and the tracker's hysteresis over a swing.
 * The mutation proofs in the session notes break the hysteresis and the see-through test and watch these fail.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  DOOR_CLOSE_AFTER_FRAMES, DOOR_SEE_THROUGH_SETUP_IDS, DoorTracker, MOTION_OFF_LOW, MOTION_ON_LOW, doorBoxCovers, doorLocalBox, doorRawClosed, doorSeeThrough,
  gateFootprint, materialSeeThrough, pointPairsWithFootprint, type DoorProbe, type GateFootprint,
} from '../packages/renderer/src/dreamweave/world/doorwayDoors.js';
import { CLIP_LIST_KEY } from '../packages/renderer/src/models/RetailLighting.js';

const CLOSED = { ethereal: false, motionKnown: true, pending: false, moving: false, substate: MOTION_OFF_LOW };

/** A doorway in the plane z = -10 (three), x -1..1, y 0..2.2, as two triangles of a fan. */
function doorwayTris(z = -10, x0 = -1, x1 = 1, y0 = 0, y1 = 2.2): Float64Array {
  return Float64Array.from([x0, y0, z, x1, y0, z, x1, y1, z, x0, y0, z, x1, y1, z, x0, y1, z]);
}

function doorRoot(opts: { z?: number; x?: number; width?: number; material?: THREE.Material } = {}): THREE.Group {
  const root = new THREE.Group();
  const geo = new THREE.BoxGeometry(opts.width ?? 2, 2.2, 0.1);
  geo.translate(0, 1.1, 0);
  const part = new THREE.Mesh(geo, opts.material ?? new THREE.MeshLambertMaterial());
  part.name = 'part_0';
  root.add(part);
  root.position.set(opts.x ?? 0, 0, opts.z ?? -10);
  root.updateMatrixWorld(true);
  return root;
}

function probe(guid: number, root: THREE.Object3D, over: Partial<DoorProbe> = {}): DoorProbe {
  return { guid, root, setupId: 0x02000001, ...CLOSED, ...over };
}

interface Gate { name: string }

describe('doorRawClosed', () => {
  it('is closed only at rest in Off with the table known, nothing pending or moving, and not Ethereal', () => {
    expect(doorRawClosed(CLOSED)).toBe(true);
    expect(doorRawClosed({ ...CLOSED, substate: MOTION_ON_LOW })).toBe(false);
    expect(doorRawClosed({ ...CLOSED, substate: 0 })).toBe(false);
    expect(doorRawClosed({ ...CLOSED, ethereal: true })).toBe(false);
    expect(doorRawClosed({ ...CLOSED, motionKnown: false })).toBe(false);
    expect(doorRawClosed({ ...CLOSED, pending: true })).toBe(false);
    expect(doorRawClosed({ ...CLOSED, moving: true })).toBe(false);
  });
});

describe('see-through doors', () => {
  const m = (f: (x: THREE.MeshLambertMaterial) => void): THREE.MeshLambertMaterial => { const x = new THREE.MeshLambertMaterial(); f(x); return x; };

  it('an opaque material is not see-through; each transparency signal is', () => {
    expect(materialSeeThrough(new THREE.MeshLambertMaterial())).toBe(false);
    expect(materialSeeThrough(m((x) => { x.transparent = true; }))).toBe(true);
    expect(materialSeeThrough(m((x) => { x.opacity = 0.5; }))).toBe(true);
    expect(materialSeeThrough(m((x) => { x.alphaTest = 0.5; }))).toBe(true);
    expect(materialSeeThrough(m((x) => { x.alphaToCoverage = true; }))).toBe(true);
    expect(materialSeeThrough(m((x) => { x.userData[CLIP_LIST_KEY] = true; }))).toBe(true);
    expect(materialSeeThrough(null)).toBe(false);
  });

  it('a door is see-through when any drawn part material is, including an array material; a hidden part and a particle do not count', () => {
    expect(doorSeeThrough(doorRoot(), 1)).toBe(false);
    expect(doorSeeThrough(doorRoot({ material: m((x) => { x.alphaTest = 0.4; }) }), 1)).toBe(true);
    const root = doorRoot();
    const second = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), [new THREE.MeshLambertMaterial(), m((x) => { x.transparent = true; })]);
    root.add(second);
    expect(doorSeeThrough(root, 1)).toBe(true);
    second.visible = false;
    expect(doorSeeThrough(root, 1)).toBe(false);
    const fx = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), m((x) => { x.transparent = true; }));
    fx.name = 'particle_glow';
    root.add(fx);
    expect(doorSeeThrough(root, 1)).toBe(false);
  });

  it('the setup allowlist makes an opaque-looking door see-through', () => {
    expect(doorSeeThrough(doorRoot(), 0x02000999, new Set([0x02000999]))).toBe(true);
    expect(doorSeeThrough(doorRoot(), 0x02000999, new Set())).toBe(false);
    expect(DOOR_SEE_THROUGH_SETUP_IDS.size).toBeGreaterThanOrEqual(0);
  });
});

describe('doorway footprint and pairing', () => {
  const key = (): object => ({});
  const fp = (tris = doorwayTris()): GateFootprint => gateFootprint(key(), tris)!;

  it('reads the plane and the in-plane bounds of a doorway', () => {
    const f = fp();
    expect(Math.abs(f.nz)).toBeCloseTo(1, 6);
    expect(f.verts.length).toBe(4 * 3);
    expect(f.uMax - f.uMin).toBeCloseTo(2, 6);
    expect(f.vMax - f.vMin).toBeCloseTo(2.2, 6);
  });

  it('a polygon that is not planar, or has no area, has no footprint', () => {
    expect(gateFootprint(key(), Float64Array.from([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 5]))).toBeNull();
    expect(gateFootprint(key(), Float64Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
    expect(gateFootprint(key(), null)).toBeNull();
  });

  it('a point pairs when it is near the plane and inside the bounds grown by the margin', () => {
    const f = fp();
    expect(pointPairsWithFootprint(f, 0, 0, -10)).toBe(true);
    expect(pointPairsWithFootprint(f, 0, 0, -10.5)).toBe(true);
    expect(pointPairsWithFootprint(f, 0, 0, -11.2)).toBe(false);
    expect(pointPairsWithFootprint(f, 1.9, 1, -10)).toBe(true);
    expect(pointPairsWithFootprint(f, 2.5, 1, -10)).toBe(false);
    expect(pointPairsWithFootprint(f, 0, 4, -10)).toBe(false);
  });

  it('a door box covers the doorway vertices it spans and not the ones past its margin', () => {
    const wide = doorLocalBox(doorRoot())!;
    const f = fp();
    for (let k = 0; k < f.verts.length; k += 3) expect(doorBoxCovers(wide, f.verts[k], f.verts[k + 1], f.verts[k + 2])).toBe(true);
    const narrow = doorLocalBox(doorRoot({ width: 1 }))!;
    expect(doorBoxCovers(narrow, 1, 0, -10)).toBe(false);
  });
});

describe('DoorTracker: hysteresis, swing, pairing', () => {
  const gateA: Gate = { name: 'A' };
  const gateB: Gate = { name: 'B' };
  const feet = new Map<Gate, GateFootprint | null>();
  const footprintOf = (g: Gate): GateFootprint | null => feet.get(g) ?? null;
  const blockedAfter = (t: DoorTracker, probes: DoorProbe[], gates: Gate[] = [gateA, gateB], gen = 1): Gate[] => {
    t.update(probes, gates, gen, footprintOf);
    return gates.filter((g) => t.blocked.has(g));
  };
  const setup = (): void => { feet.clear(); feet.set(gateA, gateFootprint(gateA, doorwayTris())); feet.set(gateB, gateFootprint(gateB, doorwayTris(-40))); };

  it('a door at rest in Off blocks its gate after DOOR_CLOSE_AFTER_FRAMES updates, not before', () => {
    setup();
    const t = new DoorTracker();
    const p = [probe(1, doorRoot())];
    expect(DOOR_CLOSE_AFTER_FRAMES).toBe(2);
    expect(blockedAfter(t, p)).toEqual([]);
    expect(blockedAfter(t, p)).toEqual([gateA]);
    expect(blockedAfter(t, p)).toEqual([gateA]);
    expect(t.stats).toMatchObject({ doors: 1, closedDoors: 1, pairedDoors: 1, seeThroughDoors: 0, blockedGates: 1 });
    expect(t.blocked.get(gateA)).toEqual([p[0].root]);
  });

  it('a swing sequence over several frames: open at the first frame of any motion, closed again only after the swing has finished and the state has held', () => {
    setup();
    const t = new DoorTracker();
    const root = doorRoot();
    const frames: Array<[Partial<DoorProbe>, boolean]> = [
      [{}, false],                                                       // rest, off, first read
      [{}, true],                                                        // second read: closed
      [{ substate: MOTION_ON_LOW, moving: true, ethereal: false }, false], // the On motion's first frame: open at once
      [{ substate: MOTION_ON_LOW, moving: true, ethereal: true }, false],  // mid-swing, the hook flipped Ethereal
      [{ substate: MOTION_ON_LOW, moving: false, ethereal: true }, false], // swing finished, held open
      [{ substate: MOTION_OFF_LOW, moving: true, ethereal: true }, false], // the Off motion starts
      [{ substate: MOTION_OFF_LOW, moving: true, ethereal: false }, false],// the closing swing, Ethereal cleared by the hook
      [{ substate: MOTION_OFF_LOW, moving: false }, false],                // swing finished: first rest frame, still open (hysteresis)
      [{ substate: MOTION_OFF_LOW, moving: false }, true],                 // held: closed
    ];
    frames.forEach(([over, blocked], i) => {
      const got = blockedAfter(t, [probe(1, root, over)]);
      expect(got.length === 1, `frame ${i}`).toBe(blocked);
    });
  });

  it('a door held open by a player (CHECK_ETHEREAL) at rest in Off stays open', () => {
    setup();
    const t = new DoorTracker();
    const root = doorRoot();
    for (let i = 0; i < 5; i++) expect(blockedAfter(t, [probe(1, root, { ethereal: true })])).toEqual([]);
  });

  it('a door whose animation is pending or unknown never blocks', () => {
    setup();
    const t = new DoorTracker();
    const root = doorRoot();
    for (let i = 0; i < 4; i++) expect(blockedAfter(t, [probe(1, root, { pending: true })])).toEqual([]);
    for (let i = 0; i < 4; i++) expect(blockedAfter(t, [probe(1, root, { motionKnown: false })])).toEqual([]);
  });

  it('a see-through door never blocks, and the test is read from the door\'s own materials', () => {
    setup();
    const t = new DoorTracker();
    const root = doorRoot({ material: new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.6 }) });
    for (let i = 0; i < 4; i++) expect(blockedAfter(t, [probe(1, root)])).toEqual([]);
    expect(t.stats.seeThroughDoors).toBe(1);
  });

  it('a door far from every doorway is unpaired and blocks nothing; the gate that is not its own stays open', () => {
    setup();
    const t = new DoorTracker();
    const far = doorRoot({ z: -25 });
    for (let i = 0; i < 4; i++) expect(blockedAfter(t, [probe(1, far)])).toEqual([]);
    expect(t.stats.pairedDoors).toBe(0);
    const t2 = new DoorTracker();
    const near = doorRoot();
    for (let i = 0; i < 3; i++) blockedAfter(t2, [probe(1, near)]);
    expect(t2.blocked.has(gateB)).toBe(false);
  });

  it('a door narrower than its doorway does not block it, two doors that together span it do, and one of them open reopens it', () => {
    setup();
    const t = new DoorTracker();
    const narrow = doorRoot({ width: 1 });
    for (let i = 0; i < 4; i++) expect(blockedAfter(t, [probe(1, narrow)])).toEqual([]);
    const left = doorRoot({ x: -0.5, width: 1.1 }), right = doorRoot({ x: 0.5, width: 1.1 });
    const t2 = new DoorTracker();
    for (let i = 0; i < 3; i++) blockedAfter(t2, [probe(1, left), probe(2, right)]);
    expect(t2.blocked.has(gateA)).toBe(true);
    blockedAfter(t2, [probe(1, left), probe(2, right, { substate: MOTION_ON_LOW, moving: true })]);
    expect(t2.blocked.has(gateA)).toBe(false);
  });

  it('pairing is cached per generation and rebuilt when it changes', () => {
    setup();
    const t = new DoorTracker();
    const root = doorRoot();
    let calls = 0;
    const counting = (g: Gate): GateFootprint | null => { calls++; return footprintOf(g); };
    const run = (gen: number): void => t.update([probe(1, root)], [gateA, gateB], gen, counting);
    run(1); run(1);
    const after = calls;
    run(1);
    // Only the blocked-gate coverage reads the footprint once the pairing is cached.
    expect(calls - after).toBeLessThanOrEqual(1);
    const before = calls;
    run(2);
    expect(calls - before).toBeGreaterThanOrEqual(2);
  });

  it('a door that leaves the world is forgotten', () => {
    setup();
    const t = new DoorTracker();
    const root = doorRoot();
    for (let i = 0; i < 3; i++) blockedAfter(t, [probe(1, root)]);
    expect(t.blocked.size).toBe(1);
    expect(blockedAfter(t, [])).toEqual([]);
    expect(t.stats.doors).toBe(0);
  });
});
