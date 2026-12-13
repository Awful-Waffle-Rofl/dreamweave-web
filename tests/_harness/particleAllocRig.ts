/**
 * The particle allocation rig shared by tests/verify-acgl2-particles-alloc.ts and verify-acgl2-particles-alloc-noinline.ts: an Acgl2 on the fake GL with six world
 * alpha records in front of the camera and two emitters (a fading billboard-degrading one and a plain one) at their cap, driven the way the host drives them.
 */
import { PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, Particles, particleHostOf, type DrawTarget, type ModelLib } from '../../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig } from './acgl2WorldRig.ts';
import { PART_CELL_MESH, type CellFrameInput } from '../../packages/acgl2/src/index.js';
import * as L from './acgl2ListRig.ts';

export const HW = 0x01000777;
export const TARGET: DrawTarget = { framebuffer: null, width: 640, height: 480 };

export function emitter(over: Record<string, unknown>): ParticleEmitterInfo {
  return {
    emitterType: 1, particleType: 4, birthrate: 1, maxParticles: 20, initialParticles: 20, totalParticles: 0, totalSeconds: 0, lifespan: 1e9, lifespanRand: 0,
    offsetDir: { x: 0.3, y: 0.2, z: 0.9 }, minOffset: 0.1, maxOffset: 0.6,
    // Magnitudes 0: the particles stay where they are born. With lifespan 1e9 and the moving ones' drift they would leave the view for good within a few thousand frames, and the world
    // layer culls an emitter wholly outside the frustum, so the measured step would stop laying anything out.
    a: { x: 1, y: 0.5, z: 2 }, minA: 0, maxA: 0, b: { x: 0.2, y: -1, z: 0.3 }, minB: 0, maxB: 0, c: { x: 0.7, y: 0.4, z: -0.9 }, minC: 0, maxC: 0,
    startScale: 0.5, finalScale: 2, scaleRand: 0.3, startTrans: 0.1, finalTrans: 0.5, transRand: 0, isParentLocal: 1,
    hwGfxObjId: HW, gfxObjId: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}

export function rigParticles() {
  const r = rig();
  // The world's own alpha records, in front of the camera at several distances: the particle alpha records are merged into them by `executeWithParticles`.
  const slot = r.w.addBlock(blockId(0, 0));
  const wchain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA], { radius: 3 })]);
  for (let i = 0; i < 6; i++) r.w.addPart(slot, wchain, matrix(2 + i * 3, 2, i * 6), 2 + i * 3, 2, i * 6);
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA]);
  // Three levels: get_max_degrade_distance takes the second-to-last level's max_dist from 3 levels up (the first level's, 20 m, with two), which would degrade the emitter out.
  // Level 0 a plain level to 20 m, beyond it a billboard level (mode 2): both the degrade pick and the billboard re-orientation run.
  const chain = addChain(r, [mesh, mesh, mesh], [
    { gfxObjId: 1, degradeMode: 1, minDist: 0, idealDist: 20, maxDist: 20 },
    { gfxObjId: 2, degradeMode: 2, minDist: 0, idealDist: 1e9, maxDist: 1e9 },
    { gfxObjId: 3, degradeMode: 2, minDist: 0, idealDist: 1e9, maxDist: 1e9 },
  ] as never);
  const rec = makeRec(HW, [chain]);
  const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: () => rec, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
  const p = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  (r.a as unknown as { particles: Particles | null }).particles = p; // `Acgl2.beginFrame` / `drawOpaque` / `drawAlpha` drive it, as the host's attached module is
  const m = matrix(0, 0, 0);
  const rng = (): number => 0.37;
  p.start(emitter({}), { matrix: m }, -1, { x: 0.1, y: 0, z: 0.5 }, { rng, inLandCell: true });
  p.start(emitter({ particleType: 3, startTrans: 0, finalTrans: 0 }), { matrix: m }, -1, { x: 0, y: 0, z: 0 }, { rng, inLandCell: true });
  // The camera looks down +z from z = -40: the emitters (around the origin) and the world records (z 0..30) are 40..70 m ahead of it, in the frustum (the world layer culls an emitter wholly outside it).
  const f = frame([0, 1, -40]);
  const clock = new Float64Array(1); // not a captured `let`: a double in a closure context is boxed on every write
  const move = (): void => {
    clock[0] += 0.016;
    m[12] = 5 * Math.sin(clock[0]); m[14] = 5 * Math.cos(clock[0]); // the parent moves
    f.cameraPos[0] = 30 * Math.sin(clock[0] * 0.3); // the camera swings through the 20 m degrade boundary
  };
  for (let i = 0; i < 4; i++) { move(); p.update(0.016); r.a.beginFrame(f); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); } // real fake-GL frames first (uploads and first binds)
  r.fake.setQuiet(true);
  return { r, p, move, f };
}


const BX = 0x0a, BY = 0x0b;
const BLOCK = (BX << 24 | BY << 16) >>> 0;
const OX = BX * 192, OZ = BY * 192;
const CELL = (BLOCK | 0x100 | 1) >>> 0;

/**
 * The indoor view with a landscape backdrop (`setCellFrame` mode 1): landscape parts with opaque and alpha batches, an env cell with a structure and stabs, and four
 * emitters (a plain and a fading one, each in a land cell and in an env cell), so `drawOpaque` runs the split branch (landscape opaque, landscape alpha with the
 * land-cell particle records merged in, depth clear, cells) and `drawAlpha` the cells' alpha with the env-cell records merged in (`land` 0 and `land` 1 both run).
 */
export function rigSplitParticles() {
  const r = L.listRig();
  const slot = r.w.addBlock(BLOCK);
  const lmesh = L.addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA], { bucket: 3 });
  const lchain = L.addChain(r, [lmesh]);
  for (let i = 0; i < 8; i++) {
    const x = OX + 6 + (i % 4) * 20, z = OZ + 6 + Math.floor(i / 4) * 24;
    r.w.addPart(slot, lchain, L.matrix(x, 2, z), x, 2, z, 0);
  }
  r.w.openCell(CELL, r.w.ensureCellBlock(BLOCK));
  const z0 = OZ + 110;
  const structure = L.addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA], { bucket: 1 });
  r.w.addCellPart(CELL, L.addChain(r, [structure]), L.matrix(OX + 78, 2, z0), OX + 78, 2, z0, PART_CELL_MESH);
  const stab = L.addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA], { bucket: 4 });
  for (let k = 0; k < 3; k++) r.w.addCellPart(CELL, L.addChain(r, [stab]), L.matrix(OX + 70 + k * 6, 2, z0 + 3), OX + 70 + k * 6, 2, z0 + 3, 0);
  const ids = new Uint32Array(64); ids[0] = CELL;
  const set = { ids, count: 1, has: (id: number) => id === CELL };
  const cf: CellFrameInput = { mode: 1, frameNo: 1, landscape: true, drawn: set, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: { ids: new Uint32Array(64), count: 0, has: () => false } } as unknown as CellFrameInput;
  r.a.setCellFrame(cf);
  const pmesh = L.addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_ALPHA]);
  const pchain = L.addChain(r, [pmesh]);
  const rec = makeRec(HW, [pchain]);
  const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: () => rec, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
  const p = new Particles(particleHostOf(r.a, lib), { getFileData: () => null });
  (r.a as unknown as { particles: Particles | null }).particles = p;
  const m = L.matrix(OX + 30, 2, OZ + 20);
  const rng = (): number => 0.37;
  const fading = { startTrans: 0.1, finalTrans: 0.5 };
  const plain = { startTrans: 0, finalTrans: 0 };
  for (const [land, tr, dz] of [[true, plain, 0], [true, fading, 1], [false, plain, 2], [false, fading, 3]] as const) {
    p.start(emitter({ ...tr, particleType: 4, maxParticles: 8, initialParticles: 8 }), { matrix: m }, -1, { x: 0.1, y: 0, z: 0.5 + dz }, { rng, inLandCell: land });
  }
  const f = L.frame([OX + 12, 2, OZ + 1]);
  const clock = new Float64Array(1);
  const move = (): void => { clock[0] += 0.016; m[12] = OX + 30 + 5 * Math.sin(clock[0]); m[14] = OZ + 20 + 5 * Math.cos(clock[0]); f.cameraPos[0] = OX + 12 + 6 * Math.sin(clock[0] * 0.3); };
  for (let i = 0; i < 4; i++) { move(); p.update(0.016); r.a.beginFrame(f); r.a.drawOpaque(L.TARGET); r.a.drawAlpha(L.TARGET); }
  r.fake.setQuiet(true);
  return { r, p, f, move };
}
