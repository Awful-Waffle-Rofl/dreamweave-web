/**
 * @ac/world-geom heldItem.ts (acgl2 M3, players holding items): the world matrix of a held item composed without a scene
 * graph - holder part world matrix x holding location frame x item scale, and one level down the item's part frames.
 *
 * Expected values are three.js's own `matrixWorld`: the held copy is attached exactly as main.ts attachWieldedToPlayer /
 * attachWieldedToCreature do it (the `wielded_<loc>` group is positioned at the holding frame, then
 * WieldedItemVisual.attachHeldChild hangs it under the holder's `part_<N>` node and cancelHolderScale divides the chain
 * scale out), the root is transformed, and `updateMatrixWorld` runs. The function side is fed only world-geom matrices
 * (acFrameMatrix / mul4Into) and plain numbers, never a three object.
 *
 *  - Synthetic cases always run: hand-built holders (unit, uniformly scaled, non-uniformly scaled, rotated, a zero part
 *    scale) at three holding locations and two item scales.
 *  - DAT cases build the real holder Setups (the 9-location humanoid 0x0200004e and others) and real items through
 *    SetupModelRenderer + buildWieldedItemMesh, one case per holding location of each holder; they skip without the dat.
 *
 * The Into forms allocate nothing per call; the heap probe has a positive control (the allocating form).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { acFrameMatrix, mul4Into, type AcFrameVec3 } from '@ac/world-geom/acFrame.js';
import { heldItemMatrix, heldItemMatrixInto, heldItemPartMatrixInto, type HeldHoldFrame, type HeldPartFrame } from '@ac/world-geom/heldItem.js';
import { getPartPlacements, PLACEMENT_RESTING } from '@ac/world-geom/SetupModelGroup.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import type { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { attachHeldChild, buildWieldedItemMesh, itemVisualDescOf } from '../packages/renderer/src/models/WieldedItemVisual.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { heapGrowthBytes, leastGrowth } from './_harness/heapGrowth.js';

const EPS = 1e-6;

/** An AC frame (and optional part scale) as a world-geom matrix. */
const frameMatrix = (f: HeldHoldFrame | HeldPartFrame, scale?: AcFrameVec3 | null): Float64Array => acFrameMatrix(f.origin, f.orientation, scale);

const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  let m = 0;
  for (let i = 0; i < 16; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
};

/** An AC-axes unit quaternion for a rotation of `angle` about (x, y, z). */
function qAc(x: number, y: number, z: number, angle: number): { x: number; y: number; z: number; w: number } {
  const n = Math.hypot(x, y, z), s = Math.sin(angle / 2) / n;
  return { x: x * s, y: y * s, z: z * s, w: Math.cos(angle / 2) };
}

/** A frame in the holder's world: the three.js root transform, in three's own Y-up axes. */
interface RootXform { name: string; pos: [number, number, number]; quat: [number, number, number, number]; scale: [number, number, number] }

const rq = (() => { const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0.3, 0.8, 0.5).normalize(), 1.1); return [q.x, q.y, q.z, q.w] as [number, number, number, number]; })();
const ROOTS: RootXform[] = [
  { name: 'unit', pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
  { name: 'scaled 1.7', pos: [4, 1, -2], quat: [0, 0, 0, 1], scale: [1.7, 1.7, 1.7] },
  { name: 'rotated', pos: [12, -3, 40], quat: rq, scale: [1, 1, 1] },
  { name: 'rotated, scaled 0.6', pos: [-7, 2.5, 9], quat: rq, scale: [0.6, 0.6, 0.6] },
  { name: 'rotated, non-uniform scale', pos: [3, 3, -3], quat: rq, scale: [1.3, 0.9, 1.1] },
];

function applyRoot(g: THREE.Object3D, x: RootXform): void {
  g.position.set(...x.pos);
  g.quaternion.set(...x.quat);
  g.scale.set(...x.scale);
}

/** The root's world matrix, from three's compose (an input of the test, not the thing under test). */
const rootMatrix = (x: RootXform): Float64Array => Float64Array.from(new THREE.Matrix4().compose(new THREE.Vector3(...x.pos), new THREE.Quaternion(...x.quat), new THREE.Vector3(...x.scale)).elements);

/** The chain scale from the root to a part, in AC axes (the root's Y-up scale swapped back, times the part's AC scale). */
const chainOf = (x: RootXform, partScale?: AcFrameVec3 | null): AcFrameVec3 => ({
  x: x.scale[0] * (partScale?.x ?? 1), y: x.scale[2] * (partScale?.y ?? 1), z: x.scale[1] * (partScale?.z ?? 1),
});

/** SetupModelRenderer's poseSetupPart and part scale swap (both private there), for hand-built nodes. */
function poseNode(node: THREE.Object3D, frame: HeldPartFrame, scale?: AcFrameVec3 | null): void {
  const o = frame.origin, q = frame.orientation;
  node.position.set(o.x, o.z, o.y);
  node.quaternion.set(-q.x, -q.z, -q.y, q.w);
  if (scale) node.scale.set(scale.x, scale.z, scale.y);
}

interface PartSpec { frame: HeldPartFrame; scale?: AcFrameVec3 | null }

interface HeldRig {
  rx: RootXform;
  root: THREE.Object3D;
  holderParts: PartSpec[];
  holdPart: number;
  hold: HeldHoldFrame;
  objScale: number;
  item: THREE.Object3D;
  itemParts: Array<PartSpec & { partIndex: number }>;
}

/**
 * Compare the function with three for one rig; returns the held matrix, three's, and the holder part world matrix the
 * function was fed (built from world-geom matrices only).
 */
function check(rig: HeldRig, label: string): { held: Float64Array; threeHeld: ArrayLike<number>; partW: Float64Array; chain: AcFrameVec3 } {
  rig.root.updateMatrixWorld(true);
  const part = rig.holderParts[rig.holdPart];
  const partW = mul4Into(new Float64Array(16), rootMatrix(rig.rx), frameMatrix(part.frame, part.scale));
  const partNode = rig.root.getObjectByName(`part_${rig.holdPart}`)!;
  expect(maxDiff(partW, partNode.matrixWorld.elements), `${label}: holder part world`).toBeLessThanOrEqual(EPS);
  const chain = chainOf(rig.rx, part.scale);
  const held = heldItemMatrix(partW, rig.hold, rig.objScale, chain);
  const d = maxDiff(held, rig.item.matrixWorld.elements);
  expect(d, `${label}: held item root`).toBeLessThanOrEqual(EPS);
  for (const p of rig.itemParts) {
    const node = rig.item.getObjectByName(`part_${p.partIndex}`)!;
    const m = heldItemPartMatrixInto(new Float64Array(16), held, p.frame, p.scale);
    const dp = maxDiff(m, node.matrixWorld.elements);
    expect(dp, `${label}: item part_${p.partIndex}`).toBeLessThanOrEqual(EPS);
  }
  return { held, threeHeld: rig.item.matrixWorld.elements, partW, chain };
}

// ---------------------------------------------------------------- synthetic (no dat)

const IDENT = { x: 0, y: 0, z: 0, w: 1 };
const HOLDER_PARTS: PartSpec[] = [
  { frame: { origin: { x: 0, y: 0, z: 0 }, orientation: IDENT } },
  { frame: { origin: { x: 0.1, y: 0.0, z: 0.9 }, orientation: qAc(0, 0, 1, 0.4) } },
  { frame: { origin: { x: 0.3, y: -0.1, z: 1.2 }, orientation: qAc(1, 0, 0, -0.9) } },
  { frame: { origin: { x: -0.35, y: 0.05, z: 1.05 }, orientation: qAc(0.2, 0.7, 0.4, 2.0) } },
  { frame: { origin: { x: 0.5, y: 0.2, z: 0.3 }, orientation: qAc(0, 1, 0, 1.3) } },
];
const HOLDS: Array<{ name: string; frame: HeldHoldFrame }> = [
  { name: 'RightHand-like', frame: { origin: { x: 0.07, y: -0.02, z: 0.11 }, orientation: qAc(1, 0, 0, Math.PI / 2) } },
  { name: 'Shield-like', frame: { origin: { x: -0.05, y: 0.1, z: 0.0 }, orientation: qAc(0, 0, 1, 2.8) } },
  { name: 'Belt-like', frame: { origin: { x: 0, y: 0, z: -0.2 }, orientation: IDENT } },
];
const ITEM_PARTS: Array<PartSpec & { partIndex: number }> = [
  { partIndex: 0, frame: { origin: { x: 0, y: 0, z: 0 }, orientation: IDENT } },
  { partIndex: 1, frame: { origin: { x: 0.02, y: 0.4, z: -0.1 }, orientation: qAc(0, 1, 0, 0.8) }, scale: { x: 1, y: 2, z: 0.5 } },
];
const PART_SCALES: Array<{ name: string; scale: AcFrameVec3 | null }> = [
  { name: 'no part scale', scale: null },
  { name: 'part scale 0.8', scale: { x: 0.8, y: 0.8, z: 0.8 } },
  { name: 'part scale 1.2/0.7/1.5', scale: { x: 1.2, y: 0.7, z: 1.5 } },
];

function syntheticRig(rx: RootXform, holdPartScale: AcFrameVec3 | null, hold: HeldHoldFrame, objScale: number): HeldRig {
  const root = new THREE.Group();
  applyRoot(root, rx);
  const holderParts = HOLDER_PARTS.map((p, i) => (i === 3 ? { ...p, scale: holdPartScale } : p));
  holderParts.forEach((p, i) => {
    const g = new THREE.Group();
    g.name = `part_${i}`;
    poseNode(g, p.frame, p.scale);
    root.add(g);
  });
  // As buildWieldedItemMesh builds the copy, then as main.ts positions and attaches it.
  const item = new THREE.Group();
  if (objScale !== 1) item.scale.setScalar(objScale);
  for (const p of ITEM_PARTS) {
    const g = new THREE.Group();
    g.name = `part_${p.partIndex}`;
    poseNode(g, p.frame, p.scale);
    item.add(g);
  }
  item.position.set(hold.origin.x, hold.origin.z, hold.origin.y);
  item.quaternion.set(-hold.orientation.x, -hold.orientation.z, -hold.orientation.y, hold.orientation.w);
  attachHeldChild(root, root.getObjectByName('part_3')!, item, 1, 7001);
  return { rx, root, holderParts, holdPart: 3, hold, objScale, item, itemParts: ITEM_PARTS };
}

describe('heldItemMatrix equals three.js matrixWorld of an attached held item (synthetic holders)', () => {
  it('every root transform x part scale x holding location x item scale', () => {
    let n = 0, chainActive = 0, noChainDiffers = 0;
    for (const rx of ROOTS) for (const ps of PART_SCALES) for (const h of HOLDS) for (const objScale of [1, 2.3]) {
      const rig = syntheticRig(rx, ps.scale, h.frame, objScale);
      const label = `${rx.name} / ${ps.name} / ${h.name} / item scale ${objScale}`;
      const { threeHeld, partW, chain } = check(rig, label);
      n++;
      if (chain.x !== 1 || chain.y !== 1 || chain.z !== 1) {
        chainActive++;
        // Positive control: ignoring the chain scale is a different matrix, so the chain input is what makes it equal.
        if (maxDiff(heldItemMatrix(partW, h.frame, objScale), threeHeld) > 1e-3) noChainDiffers++;
      }
    }
    expect(n).toBe(5 * 3 * 3 * 2);
    expect(chainActive).toBeGreaterThan(50);
    expect(noChainDiffers).toBe(chainActive);
  });

  it('a zero part scale is not divided out (three skips the cancel for a zero component)', () => {
    for (const objScale of [1, 1.4]) {
      const rig = syntheticRig(ROOTS[3], { x: 0, y: 1, z: 1 }, HOLDS[0].frame, objScale);
      const { held } = check(rig, `zero part scale / item scale ${objScale}`);
      for (let i = 0; i < 16; i++) expect(Number.isFinite(held[i]), `element ${i}`).toBe(true);
    }
  });

  it('a chain of all ones is the same as no chain, bit for bit', () => {
    const partW = mul4Into(new Float64Array(16), rootMatrix(ROOTS[2]), frameMatrix(HOLDER_PARTS[3].frame));
    const a = heldItemMatrix(partW, HOLDS[1].frame, 1.5, { x: 1, y: 1, z: 1 });
    const b = heldItemMatrix(partW, HOLDS[1].frame, 1.5);
    expect(Array.from(a).map(String)).toEqual(Array.from(b).map(String));
  });

  it('a holder part world matrix with its scale divided out (retail Frame::combine input), no chain, gives three\'s matrix for a uniform chain scale', () => {
    let n = 0;
    for (const rx of [ROOTS[0], ROOTS[1], ROOTS[2], ROOTS[3]]) for (const u of [null, 0.8]) for (const h of HOLDS) for (const objScale of [1, 2.3]) {
      const ps = u === null ? null : { x: u, y: u, z: u };
      const rig = syntheticRig(rx, ps, h.frame, objScale);
      rig.root.updateMatrixWorld(true);
      const chain = chainOf(rx, ps).x; // uniform: all three components agree
      const partW = mul4Into(new Float64Array(16), rootMatrix(rx), frameMatrix(HOLDER_PARTS[3].frame, ps));
      for (const i of [0, 1, 2, 4, 5, 6, 8, 9, 10]) partW[i] /= chain;
      const held = heldItemMatrix(partW, h.frame, objScale);
      expect(maxDiff(held, rig.item.matrixWorld.elements), `${rx.name} / part scale ${u} / ${h.name} / ${objScale}`).toBeLessThanOrEqual(EPS);
      n++;
    }
    expect(n).toBe(4 * 2 * 3 * 2);
  });

  it('out may be the holder part matrix itself', () => {
    const partW = mul4Into(new Float64Array(16), rootMatrix(ROOTS[4]), frameMatrix(HOLDER_PARTS[3].frame, PART_SCALES[2].scale));
    const chain = chainOf(ROOTS[4], PART_SCALES[2].scale);
    const want = heldItemMatrix(partW, HOLDS[0].frame, 1.7, chain);
    const alias = Float64Array.from(partW);
    expect(heldItemMatrixInto(alias, alias, HOLDS[0].frame, 1.7, chain)).toBe(alias);
    expect(Array.from(alias).map(String)).toEqual(Array.from(want).map(String));
    const heldRoot = Float64Array.from(want);
    const partWant = heldItemPartMatrixInto(new Float64Array(16), want, ITEM_PARTS[1].frame, ITEM_PARTS[1].scale);
    expect(heldItemPartMatrixInto(heldRoot, heldRoot, ITEM_PARTS[1].frame, ITEM_PARTS[1].scale)).toBe(heldRoot);
    expect(Array.from(heldRoot).map(String)).toEqual(Array.from(partWant).map(String));
  });

  it('Into equals the allocating form element for element, and takes a Float32Array or number[] target', () => {
    const partW = mul4Into(new Float64Array(16), rootMatrix(ROOTS[3]), frameMatrix(HOLDER_PARTS[3].frame, PART_SCALES[1].scale));
    const chain = chainOf(ROOTS[3], PART_SCALES[1].scale);
    const a = heldItemMatrix(partW, HOLDS[2].frame, 1.2, chain);
    const out = new Float64Array(16).fill(NaN);
    expect(heldItemMatrixInto(out, partW, HOLDS[2].frame, 1.2, chain)).toBe(out);
    expect(Array.from(out).map(String)).toEqual(Array.from(a).map(String));
    expect(maxDiff(heldItemMatrixInto(new Float32Array(16), partW, HOLDS[2].frame, 1.2, chain), a)).toBeLessThan(1e-4);
    expect(maxDiff(heldItemMatrixInto(new Array<number>(16).fill(0), partW, HOLDS[2].frame, 1.2, chain), a)).toBe(0);
  });
});

describe('the Into forms allocate nothing per call', () => {
  const partW = mul4Into(new Float64Array(16), rootMatrix(ROOTS[3]), frameMatrix(HOLDER_PARTS[3].frame, PART_SCALES[2].scale));
  const chain = chainOf(ROOTS[3], PART_SCALES[2].scale);
  const hold = HOLDS[0].frame;

  it('heldItemMatrixInto, with and without a chain scale, and heldItemPartMatrixInto; the probe sees an allocation (positive control: heldItemMatrix)', () => {
    const out = new Float64Array(16);
    const withChain = leastGrowth(() => { heldItemMatrixInto(out, partW, hold, 1.3, chain); }, 200000);
    const noChain = leastGrowth(() => { heldItemMatrixInto(out, partW, hold, 1.3); }, 200000);
    const part = leastGrowth(() => { heldItemPartMatrixInto(out, partW, ITEM_PARTS[1].frame, ITEM_PARTS[1].scale); }, 200000);
    const control = heapGrowthBytes(() => { (globalThis as { __sink?: unknown }).__sink = heldItemMatrix(partW, hold, 1.3, chain); }, 200000);
    expect(control).toBeGreaterThan(1_000_000);
    // Idle readings (200000 calls, min of 3 runs, measured on sim): 22-60 KB, from the probe's own getHeapStatistics results
    // and GC timing. A real per-call allocation reads 8 MB or more (an array literal 7.9 MB, a Float64Array(16) 35 MB; a boxed
    // double per call alone is 1.6 MB), so 1 MB has ~17x headroom over idle and still catches all of them.
    const LIMIT = 1_048_576;
    expect(withChain).toBeLessThan(LIMIT);
    expect(noChain).toBeLessThan(LIMIT);
    expect(part).toBeLessThan(LIMIT);
  });
});

// ---------------------------------------------------------------- real Setups (dat)

/** Humanoids and creatures with holding locations (the portal.dat Setups the probe listed), and items of one, several and two parts. */
const HOLDER_SETUPS = [0x0200004e, 0x02000040, 0x02000038, 0x020004d6];
const ITEM_SETUPS = [0x020000a9, 0x02000124, 0x02000162, 0x020000ce];
const PLACEMENTS = [PLACEMENT_RESTING, 0, 3, 6, 102];

describe.skipIf(!existsSync(DAT_PATHS.portal))('heldItemMatrix equals three.js matrixWorld for real holder and item Setups', () => {
  let renderer: SetupModelRenderer;
  const newRenderer = (): SetupModelRenderer => new SetupModelRenderer(openDat(DAT_PATHS.portal), { createMesh: () => new THREE.Group() } as unknown as ModelRenderer);
  beforeAll(() => { renderer = newRenderer(); });

  /** Build the real holder and held copy as the wield path does, and check one holding location. */
  function realRig(r: SetupModelRenderer, holderId: number, location: number, itemId: number, placement: number, rx: RootXform, objScale: number): HeldRig {
    const holder = r.loadSetupModel(holderId)!;
    const loc = holder.holdingLocations.get(location)!;
    const root = r.createSetupMeshWithOverrides(holderId)!;
    applyRoot(root, rx);
    const partMesh = root.getObjectByName(`part_${loc.partId}`)!;
    expect(partMesh, `part_${loc.partId} of 0x${holderId.toString(16)}`).toBeTruthy();
    const item = buildWieldedItemMesh(r, itemVisualDescOf({ setupId: itemId, objScale })!, placement, () => null)!;
    expect(item, `item 0x${itemId.toString(16)}`).toBeTruthy();
    item.position.set(loc.frame.origin.x, loc.frame.origin.z, loc.frame.origin.y);
    item.quaternion.set(-loc.frame.orientation.x, -loc.frame.orientation.z, -loc.frame.orientation.y, loc.frame.orientation.w);
    attachHeldChild(root, partMesh, item, location, 9000 + location);
    const itemSetup = r.loadSetupModel(itemId)!;
    return {
      rx, root, objScale, item, hold: loc.frame, holdPart: loc.partId,
      holderParts: getPartPlacements(holder, PLACEMENT_RESTING).map((p) => ({ frame: p.frame, scale: p.scale })),
      itemParts: getPartPlacements(itemSetup, placement).map((p) => ({ partIndex: p.partIndex, frame: p.frame, scale: p.scale })),
    };
  }

  it('every holding location of four real holders, five root transforms, item scale 1 and 1.35, four items at five placements', () => {
    let n = 0;
    const locations = new Set<number>();
    for (const holderId of HOLDER_SETUPS) {
      const holder = renderer.loadSetupModel(holderId)!;
      expect(holder.holdingLocations.size, `0x${holderId.toString(16)} holding locations`).toBeGreaterThan(0);
      for (const location of holder.holdingLocations.keys()) {
        locations.add(location);
        const itemId = ITEM_SETUPS[n % ITEM_SETUPS.length];
        const rx = ROOTS[n % ROOTS.length];
        const placement = PLACEMENTS[n % PLACEMENTS.length];
        const objScale = n % 2 === 0 ? 1 : 1.35;
        check(realRig(renderer, holderId, location, itemId, placement, rx, objScale), `holder 0x${holderId.toString(16)} loc ${location} item 0x${itemId.toString(16)} placement ${placement} / ${rx.name} / item scale ${objScale}`);
        n++;
      }
    }
    expect(n).toBeGreaterThanOrEqual(16);
    expect(locations.size).toBeGreaterThanOrEqual(8);
  });

  it('each location of the 9-location humanoid against every root transform and item (the full product)', () => {
    const holderId = 0x0200004e;
    const holder = renderer.loadSetupModel(holderId)!;
    expect(holder.holdingLocations.size).toBe(9);
    let n = 0;
    for (const location of holder.holdingLocations.keys()) for (const rx of ROOTS) for (const itemId of ITEM_SETUPS) {
      check(realRig(renderer, holderId, location, itemId, PLACEMENTS[n % PLACEMENTS.length], rx, 1 + (n % 3) * 0.2), `0x${holderId.toString(16)} loc ${location} ${rx.name} item 0x${itemId.toString(16)}`);
      n++;
    }
    expect(n).toBe(9 * 5 * 4);
  });

  it('a real holder with per-part default scales (set on its Setup: every shipped holder has unit scales)', () => {
    const r = newRenderer();
    const holderId = 0x0200004e;
    const holder = r.loadSetupModel(holderId)!;
    holder.defaultScale = holder.parts.map((_, i) => ({ x: 1 + 0.03 * (i % 4), y: 0.85 + 0.02 * (i % 3), z: 1.1 }));
    let n = 0;
    for (const location of holder.holdingLocations.keys()) for (const rx of [ROOTS[0], ROOTS[1], ROOTS[3], ROOTS[4]]) {
      check(realRig(r, holderId, location, ITEM_SETUPS[n % ITEM_SETUPS.length], PLACEMENTS[n % PLACEMENTS.length], rx, 1.2), `scaled 0x${holderId.toString(16)} loc ${location} ${rx.name}`);
      n++;
    }
    expect(n).toBe(9 * 4);
  });
});
