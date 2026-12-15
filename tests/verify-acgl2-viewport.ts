/**
 * @ac/acgl2 second viewport (A4.8, retail's CreatureMode): what the GL receives for a viewport, against expectations derived by hand from retail's
 * values and from the projection algebra (not from the code under test). No dats: hand-built models on the fake GL; the real-pixel counterpart is
 * tools/acgl2-gl-smoke.ts and the dat counterpart is verify-acgl2-viewport-dat.ts.
 *
 * Retail values used (decomp 11.4186): CreatureMode ctor @ 00454390 (ambient 0.3, FOV pi/4 vertical), UIViewportObject::Render @ 00695030 (viewport =
 * the element's rect, a DEPTH-only clear, no colour clear), CreatureMode::Render @ 004529d0 (level 0, one distant light, the opaque list then the alpha
 * list), gmSmartBoxUI::PostInit @ 004d6b60 (camera (0.24, -2.7, 0.88), light 2.0 along (0.3, -1.9, 0.65)).
 */
import { describe, expect, it } from 'vitest';
import {
  CREATURE_MODE_AMBIENT, CREATURE_MODE_FOV_RADIANS, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, REC_INTS, creatureEntryInto, nearForViewDistance, resolveLensInto,
  toLightInto, ViewportSet,
} from '../packages/acgl2/src/index.js';
import { addMesh, frame } from './_harness/acgl2WorldRig.ts';
import { ALPHA_GFX, CLIP_GFX, OPAQUE_GFX, TWO_GFX, callsOf, lastFrameBlock, viewportRig } from './_harness/acgl2ViewportRig.ts';
import type { FakeTexture } from './_harness/acgl2FakeGl.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const RECT = { x: 40, y: 30, width: 200, height: 100 };
const EPS = 1e-5;
const SCISSOR_TEST = 0x0c11, CULL_FACE = 0x0b44;

/** The clip position of a camera-relative point through a packed viewRot*proj (column-major f32): x, y, z, w. */
function clipOf(frameBlock: Float32Array, p: [number, number, number]): number[] {
  const out = [0, 0, 0, 0];
  for (let row = 0; row < 4; row++) out[row] = frameBlock[row] * p[0] + frameBlock[4 + row] * p[1] + frameBlock[8 + row] * p[2] + frameBlock[12 + row];
  return out;
}

describe('viewport lens and light helpers (hand-derived)', () => {
  it('a fixed lens is CreatureMode\'s pi/4 vertical with the 0.1 near; a smartbox lens is gameFov / (aspect - 0.1)', () => {
    const out = { fovDeg: 0, near: 0 };
    resolveLensInto(out, { kind: 'fixed' }, 2);
    expect(out.fovDeg).toBeCloseTo((0.7853982 * 180) / Math.PI, 9);
    expect(out.near).toBe(0.1);
    // 90 degrees at 16:9: (pi/2) / (16/9 - 0.1) radians = 53.64 degrees (the world camera's own rule, SmartBox::SetDefaultFov / Render::SetFOVRad)
    resolveLensInto(out, { kind: 'smartbox' }, 16 / 9);
    expect(out.fovDeg).toBeCloseTo(90 / (16 / 9 - 0.1), 9);
    expect(out.near).toBe(0.1);
    // a rejected angle (>= pi) falls back to the 90 degree default, as the tunnel does
    resolveLensInto(out, { kind: 'smartbox', gameFovDeg: 400 }, 1.5);
    expect(out.fovDeg).toBeCloseTo(90 / (1.5 - 0.1), 9);
  });

  it('a view-distance ratio widens the angle by tan(half) * ratio and shrinks the near plane below v = 0.4 (Render::set_vdst @ 0054b240)', () => {
    const out = { fovDeg: 0, near: 0 };
    resolveLensInto(out, { kind: 'smartbox', gameFovDeg: 90, viewDistanceRatio: 10 }, 16 / 9);
    const base = 90 / (16 / 9 - 0.1);
    const half = Math.atan(Math.tan((base * Math.PI) / 360) * 10);
    expect(out.fovDeg).toBeCloseTo((half * 360) / Math.PI, 9);
    const v = 1 / Math.tan((out.fovDeg * Math.PI) / 360);
    expect(v).toBeLessThan(0.4);
    expect(out.near).toBeCloseTo(0.25 * v, 12);
    expect(nearForViewDistance(60, 0.1)).toBe(0.1); // v = 1.73 >= 0.4: the base near
  });

  it('the light vector toward a light travelling along AC (0.3, -1.9, 0.65) is the negated, normalised, axis-swapped direction', () => {
    const out = new Float32Array(3);
    toLightInto(out, [0.3, -1.9, 0.65]);
    const len = Math.sqrt(0.3 * 0.3 + 1.9 * 1.9 + 0.65 * 0.65);
    expect(Array.from(out)).toEqual([Math.fround(-0.3 / len), Math.fround(-0.65 / len), Math.fround(1.9 / len)]);
  });

  it('an object entry puts a model that faces AC +y at heading 90 facing AC +x (Frame::set_heading: 0 north, 90 east)', () => {
    const m = creatureEntryInto(new Float64Array(16), [1, 2, 3], 90);
    // the model's forward is three +z (AC +y): column 2 of the matrix
    expect([m[8], m[9], m[10]].map((v) => Math.round(v * 1e9) / 1e9)).toEqual([1, 0, 0]);
    expect([m[12], m[13], m[14]]).toEqual([1, 3, 2]); // AC (x, y, z) -> (x, z, y)
  });

  it('the heading is a proper rotation about the vertical: at 90 the model\'s right (AC +x, three +x) turns to AC -y (three -z)', () => {
    const m = creatureEntryInto(new Float64Array(16), [0, 0, 0], 90);
    const r9 = (v: number): number => Math.round(v * 1e9) / 1e9 + 0;
    expect([m[0], m[1], m[2]].map(r9)).toEqual([0, 0, -1]); // column 0: where three +x goes
    expect([m[4], m[5], m[6]].map(r9)).toEqual([0, 1, 0]); // the vertical is kept
    // at an arbitrary heading the 3x3 block is orthonormal with determinant +1 (hand: a rotation, not a reflection or shear)
    const q = creatureEntryInto(new Float64Array(16), [0, 0, 0], 37);
    const det = q[0] * (q[5] * q[10] - q[9] * q[6]) - q[4] * (q[1] * q[10] - q[9] * q[2]) + q[8] * (q[1] * q[6] - q[5] * q[2]);
    expect(det).toBeCloseTo(1, 12);
    expect(q[0] * q[8] + q[1] * q[9] + q[2] * q[10]).toBeCloseTo(0, 12);
  });
});

describe('what the GL receives for a viewport', () => {
  function posed(rollDeg = 0) {
    const v = viewportRig();
    const vp = v.make({ rect: RECT });
    vp.setCamera([0.24, -2.7, 0.88], rollDeg);
    vp.setLight([0.3, -1.9, 0.65], 2.0);
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    expect(h).toBeGreaterThanOrEqual(0);
    vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [1, 2, 3], 90));
    return { v, vp, h };
  }

  it('a viewport\'s objects are never picked (A5.3): pick through the object finds nothing and does not throw, though the library has pick geometry', () => {
    const { v, vp } = posed();
    vp.render(TARGET);
    v.r.a.beginFrame(frame([0, 1.5, -20]));
    v.r.a.drawOpaque(TARGET);
    // Straight at the posed object (three space (1, 3, 2)), from both sides.
    expect(vp.objects.pick({ origin: { x: 1, y: 3, z: -10 }, direction: { x: 0, y: 0, z: 1 }, near: 0, far: Infinity })).toBeNull();
    expect(vp.objects.pick({ origin: { x: 1, y: 3, z: 12 }, direction: { x: 0, y: 0, z: -1 }, near: 0, far: Infinity })).toBeNull();
  });

  it('sets the viewport and the scissor to the rect, clears depth only (retail Clear(4)), draws, then turns the scissor off', () => {
    const { v, vp } = posed();
    const from = v.r.fake.log.length;
    vp.render(TARGET);
    const log = v.r.fake.log.slice(from);
    const names = log.map((c) => c.name);
    const vpIdx = names.indexOf('viewport');
    expect(log[vpIdx].args).toEqual([40, 30, 200, 100]);
    expect(callsOf(log, 'scissor')[0].args).toEqual([40, 30, 200, 100]);
    const enable = log.findIndex((c) => c.name === 'enable' && c.args[0] === SCISSOR_TEST);
    const clear = names.indexOf('clear');
    const firstDraw = names.indexOf('drawElements');
    const lastDraw = names.lastIndexOf('drawElements');
    const disable = log.findIndex((c) => c.name === 'disable' && c.args[0] === SCISSOR_TEST);
    expect(vpIdx).toBeGreaterThan(-1);
    expect(enable).toBeGreaterThan(vpIdx);
    expect(clear).toBeGreaterThan(enable);
    expect(firstDraw).toBeGreaterThan(clear);
    expect(disable).toBeGreaterThan(lastDraw);
    // retail clears depth only: no colour bit, no clearColor call
    expect(callsOf(log, 'clear')[0].args[0]).toBe(v.r.a.gl.DEPTH_BUFFER_BIT);
    expect(callsOf(log, 'clearColor')).toHaveLength(0);
  });

  it('a clear colour adds the colour bit and the colour', () => {
    const v = viewportRig();
    const vp = v.make({ rect: RECT, clearColor: [0, 0, 0, 1] });
    const from = v.r.fake.log.length;
    vp.render(TARGET);
    const log = v.r.fake.log.slice(from);
    expect(callsOf(log, 'clearColor')[0].args).toEqual([0, 0, 0, 1]);
    expect(callsOf(log, 'clear')[0].args[0]).toBe(v.r.a.gl.DEPTH_BUFFER_BIT | v.r.a.gl.COLOR_BUFFER_BIT);
  });

  it('the Frame block holds the retail camera, light and ambient: clip positions follow the projection algebra by hand', () => {
    const { v, vp } = posed();
    const from = v.r.fake.log.length;
    vp.render(TARGET, 3.5);
    const fb = lastFrameBlock(v.r.fake.since(from))!;
    expect(fb).not.toBeNull();
    const f = 1 / Math.tan(CREATURE_MODE_FOV_RADIANS / 2), asp = 2, near = 0.1, far = 100;
    // roll 0: the camera looks along three +z; the mirror flips clip x: a point (a, b, c) camera-relative lands at x = f a / asp, y = f b, w = c.
    const c = clipOf(fb, [1, 2, 5]);
    expect(c[0]).toBeCloseTo((f * 1) / asp, 5);
    expect(c[1]).toBeCloseTo(f * 2, 5);
    expect(c[3]).toBeCloseTo(5, 5);
    expect(c[2]).toBeCloseTo(((far + near) / (far - near)) * 5 - (2 * far * near) / (far - near), 4);
    // light: 2.0 white from the retail direction; ambient 0.3 grey, object ambient scale 1; the target holds sRGB; the time is the frame's
    const len = Math.sqrt(0.3 ** 2 + 1.9 ** 2 + 0.65 ** 2);
    expect(Array.from(fb.slice(16, 19))).toEqual([Math.fround(-0.3 / len), Math.fround(-0.65 / len), Math.fround(1.9 / len)]);
    expect(Array.from(fb.slice(20, 23))).toEqual([2, 2, 2]);
    expect(Array.from(fb.slice(24, 27)).map((x) => Math.round(x * 1e6) / 1e6)).toEqual([CREATURE_MODE_AMBIENT, CREATURE_MODE_AMBIENT, CREATURE_MODE_AMBIENT]);
    expect(fb[27]).toBe(1);
    expect(fb[28 + 3]).toBe(0); // no fog
    expect(fb[34]).toBe(1);
  });

  it('a roll turns the picture about the view axis: at 90 degrees x = -f b / asp, y = f a', () => {
    const { v, vp } = posed(90);
    const from = v.r.fake.log.length;
    vp.render(TARGET);
    const fb = lastFrameBlock(v.r.fake.since(from))!;
    const f = 1 / Math.tan(CREATURE_MODE_FOV_RADIANS / 2);
    const c = clipOf(fb, [1, 2, 5]);
    expect(c[0]).toBeCloseTo((-f * 2) / 2, 5);
    expect(c[1]).toBeCloseTo(f * 1, 5);
    expect(c[3]).toBeCloseTo(5, 5);
  });

  it('the viewport owns a one-row block texture (64 slots, one live), uploaded once per render, and its camera position is the retail (0.24, 0.88, -2.7) in three space', () => {
    const { v, vp } = posed();
    const from = v.r.fake.log.length;
    vp.render(TARGET);
    const sub = callsOf(v.r.fake.since(from), 'texSubImage2D').filter((c) => c.args[4] === 64);
    expect(sub).toHaveLength(1);
    expect(sub[0].args.slice(2, 6)).toEqual([0, 0, 64, 1]);
    // ... and it reached the viewport's own one-row texture, on this FIRST render (the texture was made, and its bind shadowed, earlier in the same
    // render; the shared flushes in between move the active unit, so an upload that trusted the skipped bind went to another unit's texture)
    const own = v.r.fake.textures.filter((t) => t.storage !== null && t.storage[3] === 64 && t.storage[4] === 1);
    expect(own).toHaveLength(1);
    expect(own[0].uploads.filter((u) => u.w === 64 && u.h === 1)).toHaveLength(1);
    expect(v.r.fake.textures.filter((t) => t !== own[0]).flatMap((t) => t.uploads).filter((u) => u.w === 64 && u.h === 1)).toHaveLength(0);
    expect(vp.lastFrame.cameraPos[0]).toBeCloseTo(0.24, 12);
    expect(vp.lastFrame.cameraPos[1]).toBeCloseTo(0.88, 12);
    expect(vp.lastFrame.cameraPos[2]).toBeCloseTo(-2.7, 12);
  });

  it('the part row holds entry x part frame for block 0, and the object draws at level 0 in the opaque list', () => {
    const { v, vp, h } = posed();
    const rows = { first: 0, count: 0 };
    expect(v.r.w.dyn!.rowsOf(h, rows)).toBe(true);
    const stats = vp.render(TARGET);
    const sh = v.r.a.parts!.tex.shadow;
    const i = rows.first;
    // heading 90: rotation about Y by 90 degrees: row0 = (cos, 0, sin) = (0, 0, 1); translation (1, 3, 2); block index 0
    expect([sh[i * 16], sh[i * 16 + 1], sh[i * 16 + 2]].map((x) => Math.round(x * 1e9) / 1e9)).toEqual([0, 0, 1]);
    expect([sh[i * 16 + 3], sh[i * 16 + 7], sh[i * 16 + 11]]).toEqual([1, 3, 2]);
    expect(sh[i * 16 + 12]).toBe(0);
    expect(stats.records).toBe(1);
    expect(stats.alphaRecords).toBe(0);
    const rec = vp.recordsForTest();
    expect(Array.from(rec.opaque.slice(0, REC_INTS))).toEqual([PIPE_MESH_OPAQUE, 0, i, 0, v.r.batches.first[v.r.meshes[0].batchStart], v.r.batches.count[v.r.meshes[0].batchStart]]);
  });

  it('degrades are disabled in the viewport (CreatureMode::Render @ 004529d0, degrades_disabled = 1): a chain with a far level still draws level 0 at 300 m, where the world pick takes the far level (A5.4)', () => {
    const v = viewportRig();
    const near = v.r.chains[v.chainOf.get(OPAQUE_GFX)!].levelMesh[0];
    const far = addMesh(v.r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { slotBase: 0, bucket: 0, radius: 1 });
    const lod = (g: number, min: number, ideal: number, max: number) => ({ gfxObjId: g, degradeMode: 1, minDist: min, idealDist: ideal, maxDist: max }) as never;
    const chain = v.r.chains[v.chainOf.get(OPAQUE_GFX)!];
    chain.degrades = [lod(1, 0, 20, 20), lod(2, 20, 1e9, 1e9)];
    chain.levelMesh = Int32Array.from([near, far]);
    const vp = v.make({ rect: RECT });
    vp.setCamera([0, -300, 0], 0);
    vp.setLight([0, -1, 0], 1);
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
    expect(vp.render(TARGET).records).toBe(1); // level 0: one batch (the far level has two)
    expect(vp.objects.setNoDegrade(h, true)).toBe(true); // the viewport's band takes the A5.4 flag too, and the draw is unchanged
    expect(vp.render(TARGET).records).toBe(1);
    expect(vp.objects.setNoDegrade(h, false)).toBe(true);
    // the same chain through the world's pick, at the same distance, takes the far level: the distance really would have degraded it
    const slot = v.r.w.addBlock(0x00000000);
    const i = v.r.w.addPart(slot, v.chainOf.get(OPAQUE_GFX)!, new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 96, 0, 100, 1]), 96, 0, 100, 1);
    expect(v.r.w.pickLevel(i, 96, 0, -200, 0, 625, 0)).toBe(1);
  });

  it('draws the opaque records before the alpha-tested (clip) ones, whatever order the objects were made in (the world\'s ranks 2 then 4)', () => {
    const v = viewportRig();
    const vp = v.make({ rect: RECT });
    vp.setCamera([0, -10, 0], 0);
    const clip = vp.objects.create({ setupId: CLIP_GFX });
    const opaque = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(clip, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
    vp.objects.setPose(opaque, creatureEntryInto(new Float64Array(16), [0, 1, 0], 0));
    expect(vp.render(TARGET).records).toBe(2);
    const rec = vp.recordsForTest();
    expect([rec.opaque[0], rec.opaque[REC_INTS]]).toEqual([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP]);
  });

  it('part diffuse reaches the viewport rows like the world\'s (A4.7): set before the first pose it lands at the pose, set after it is written at once, kept across a re-pose and a translucency write, and it does not make the object alpha', () => {
    // retail's paper doll blinks part selection through CPhysicsObj::SetPartLighting (gmPaperDollUI::ApplyPartSelectionLighting @ 004a3ca0): luminosity AND diffuse
    const v = viewportRig();
    const vp = v.make({ rect: RECT });
    const op = vp.objects.create({ setupId: OPAQUE_GFX });
    const other = vp.objects.create({ setupId: OPAQUE_GFX });
    const dq = Math.round((1 - 0.35) * 255); // 166
    expect(vp.objects.setDiffuse(op, -1, 0.35)).toBe(true); // before the first pose
    vp.objects.setPose(op, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
    vp.objects.setPose(other, creatureEntryInto(new Float64Array(16), [0, 1, 0], 0));
    const rows = { first: 0, count: 0 }, orows = { first: 0, count: 0 };
    expect(v.r.w.dyn!.rowsOf(op, rows)).toBe(true);
    expect(v.r.w.dyn!.rowsOf(other, orows)).toBe(true);
    const i = rows.first, o = orows.first;
    const stats = vp.render(TARGET);
    let sh = v.r.a.parts!.tex.shadow;
    expect(sh[i * 16 + 12]).toBe(0 + 4096 * dq); // VIEWPORT_BLOCK 0 + the dq in the high part
    expect(sh[o * 16 + 12]).toBe(0);
    expect([stats.records, stats.alphaRecords]).toEqual([2, 0]); // a diffuse alone is not a fade: both stay in the opaque list
    // a translucency write after it must not reset the diffuse (the band writes all three channels together)
    expect(vp.objects.setTranslucency(op, -1, 0.5)).toBe(true);
    sh = v.r.a.parts!.tex.shadow;
    expect([sh[i * 16 + 12], sh[i * 16 + 14]]).toEqual([4096 * dq, 0.5]);
    // a re-pose keeps it
    vp.objects.setPose(op, creatureEntryInto(new Float64Array(16), [0, 0.5, 0], 0));
    sh = v.r.a.parts!.tex.shadow;
    expect([sh[i * 16 + 12], sh[i * 16 + 14]]).toEqual([4096 * dq, 0.5]);
    // set after the pose: written at once; back to 1 clears it
    expect(vp.objects.setDiffuse(op, -1, 1)).toBe(true);
    sh = v.r.a.parts!.tex.shadow;
    expect(sh[i * 16 + 12]).toBe(0);
    expect(vp.objects.setDiffuse(op, -1, Number.NaN)).toBe(false);
  });

  it('part translucency and luminosity reach the viewport rows and its lists as in the world (A4.0): faded opaque -> alpha list, faded clip keeps its rank, t = 1 draws nothing', () => {
    const v = viewportRig();
    const vp = v.make({ rect: RECT });
    const op = vp.objects.create({ setupId: OPAQUE_GFX });
    const clip = vp.objects.create({ setupId: CLIP_GFX });
    // set before the first pose: the values land in texel 3 when the row is placed
    expect(vp.objects.setTranslucency(op, -1, 0.5)).toBe(true);
    expect(vp.objects.setLuminosity(op, -1, 0.25)).toBe(true);
    vp.objects.setPose(op, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
    vp.objects.setPose(clip, creatureEntryInto(new Float64Array(16), [0, 1, 0], 0));
    const rows = { first: 0, count: 0 }, crows = { first: 0, count: 0 };
    expect(v.r.w.dyn!.rowsOf(op, rows)).toBe(true);
    expect(v.r.w.dyn!.rowsOf(clip, crows)).toBe(true);
    const i = rows.first, c = crows.first;
    let stats = vp.render(TARGET);
    let sh = v.r.a.parts!.tex.shadow;
    expect([sh[i * 16 + 14], sh[i * 16 + 15]]).toEqual([0.5, 0.25]);
    expect([sh[c * 16 + 14], sh[c * 16 + 15]]).toEqual([0, -1]);
    expect([stats.records, stats.alphaRecords]).toEqual([1, 1]);
    let rec = vp.recordsForTest();
    expect([rec.alpha[0], rec.alpha[2]]).toEqual([PIPE_MESH_ALPHA, i]);
    expect([rec.opaque[0], rec.opaque[2]]).toEqual([PIPE_MESH_CLIP, c]);
    // a faded clip part stays in the clip rank, drawn with the alpha state (ListFill.emit's fadedPipeline); set after the pose: written at once.
    // A plain opaque object made AFTER it still draws first: the faded clip record keeps the clip rank, not the opaque one.
    expect(vp.objects.setTranslucency(clip, -1, 0.3)).toBe(true);
    sh = v.r.a.parts!.tex.shadow;
    expect(sh[c * 16 + 14]).toBeCloseTo(0.3, 6);
    const plain = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(plain, creatureEntryInto(new Float64Array(16), [0, 2, 0], 0));
    const prows = { first: 0, count: 0 };
    expect(v.r.w.dyn!.rowsOf(plain, prows)).toBe(true);
    stats = vp.render(TARGET);
    rec = vp.recordsForTest();
    expect([stats.records, stats.alphaRecords]).toEqual([2, 1]);
    expect([rec.opaque[0], rec.opaque[2]]).toEqual([PIPE_MESH_OPAQUE, prows.first]);
    expect([rec.opaque[REC_INTS], rec.opaque[REC_INTS + 2]]).toEqual([PIPE_MESH_ALPHA, c]);
    vp.objects.remove(plain);
    // t = 1: the part is not drawn at all (CPhysicsPart::Draw returns), and back to 0 it is opaque again
    expect(vp.objects.setTranslucency(op, -1, 1)).toBe(true);
    stats = vp.render(TARGET);
    expect([stats.records, stats.alphaRecords, stats.parts]).toEqual([1, 0, 1]);
    expect(vp.objects.setTranslucency(op, -1, 0)).toBe(true);
    expect(vp.objects.setTranslucency(clip, -1, 0)).toBe(true);
    stats = vp.render(TARGET);
    rec = vp.recordsForTest();
    expect([stats.records, stats.alphaRecords]).toEqual([2, 0]);
    expect([rec.opaque[0], rec.opaque[REC_INTS]]).toEqual([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP]);
    // a dead handle is refused
    vp.objects.remove(op);
    expect(vp.objects.setTranslucency(op, -1, 0.5)).toBe(false);
  });

  it('isFiled is false for a viewport object, posed or not (its rows are in no world cell list), while render still draws it', () => {
    const v = viewportRig();
    const vp = v.make({ rect: RECT });
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    expect(vp.objects.isFiled(h)).toBe(false);
    vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
    expect(vp.objects.isFiled(h)).toBe(false);
    expect(v.r.w.dyn!.isFiled(h)).toBe(false); // the world's own answer for the same rows agrees
    expect(vp.render(TARGET).records).toBe(1);
  });

  it('draws opaque records before alpha ones, and the alpha ones back to front by sort-centre distance', () => {
    const v = viewportRig();
    const vp = v.make({ rect: RECT });
    vp.setCamera([0, -10, 0], 0);
    vp.setLight([0, 1, 0], 1);
    const near = vp.objects.create({ setupId: ALPHA_GFX });
    const far = vp.objects.create({ setupId: ALPHA_GFX });
    const both = vp.objects.create({ setupId: TWO_GFX });
    vp.objects.setPose(near, creatureEntryInto(new Float64Array(16), [0, -2, 0], 0));
    vp.objects.setPose(far, creatureEntryInto(new Float64Array(16), [0, 5, 0], 0));
    vp.objects.setPose(both, creatureEntryInto(new Float64Array(16), [0, 1, 0], 0));
    const from = v.r.fake.log.length;
    const stats = vp.render(TARGET);
    expect(stats.records).toBe(1); // TWO_GFX's opaque batch
    expect(stats.alphaRecords).toBe(3);
    const rec = vp.recordsForTest();
    expect(rec.opaque[0]).toBe(PIPE_MESH_OPAQUE);
    const rows = { first: 0, count: 0 };
    const part = (h: number): number => { v.r.w.dyn!.rowsOf(h, rows); return rows.first; };
    // alpha order: farthest first. Distances from the camera at y = -10 (AC): far 15, both 11, near 8.
    expect([rec.alpha[2], rec.alpha[REC_INTS + 2], rec.alpha[2 * REC_INTS + 2]]).toEqual([part(far), part(both), part(near)]);
    expect(rec.alpha[0]).toBe(PIPE_MESH_ALPHA);
    // the GL saw four draws: opaque first
    const draws = callsOf(v.r.fake.since(from), 'drawElements');
    expect(draws).toHaveLength(4);
  });

  it('draws nothing of the world: the main frame never lists the viewport\'s rows and `drawnLastFrame` never names them', () => {
    const { v, vp, h } = posed();
    vp.render(TARGET);
    const a = v.r.a;
    a.invalidateGlState();
    a.beginFrame(frame([0, 0, -10]));
    expect(v.r.w.opaqueCount).toBe(0);
    expect(v.r.w.alphaCount).toBe(0);
    expect(v.r.w.dyn!.drawnLastFrameOf(h)).toBe(false);
    expect(v.r.w.dyn!.stats.posed).toBe(0);
  });

  it('the main frame after a viewport, with NO invalidateGlState between, re-issues its own target, Frame buffer and block texture', () => {
    const { v, vp } = posed();
    const a = v.r.a;
    vp.render(TARGET);
    const from = v.r.fake.log.length;
    a.beginFrame(frame([0, 0, -10]));
    a.drawOpaque(TARGET);
    const log = v.r.fake.since(from);
    // the viewport left its rect, its Frame buffer and its block texture in the cache shadow: the world must not take them for its own
    expect(callsOf(log, 'viewport').map((c) => c.args)).toContainEqual([0, 0, TARGET.width, TARGET.height]);
    expect(callsOf(log, 'bindBufferBase').some((c) => c.args[2] === a.ubos!.frameBuffer)).toBe(true);
    expect(callsOf(log, 'bindTexture').some((c) => c.args[1] === a.ubos!.blocksTexture)).toBe(true);
  });

  it('a viewport pass binds the per-part scroll velocity texture beside the part matrices (the mesh sampler must not read another pass\'s texture)', () => {
    const { v, vp } = posed();
    const a = v.r.a;
    vp.render(TARGET); // the first pass uploads the texture (that flush binds it too), so look at the second, with the cache shadow forgotten and nothing left to upload
    a.invalidateGlState();
    const from = v.r.fake.log.length;
    vp.render(TARGET);
    const log = v.r.fake.since(from);
    expect(callsOf(log, 'bindTexture').some((c) => c.args[1] === a.parts!.uv.texture)).toBe(true);
  });

  it('setRect refuses an empty rect (a minimised window) as create does, and keeps the last good one', () => {
    const { vp } = posed();
    expect(() => vp.setRect({ x: 0, y: 0, width: 300, height: 0 })).toThrow(/positive width and height/);
    expect(() => vp.setRect({ x: 0, y: 0, width: -1, height: 10 })).toThrow(/positive width and height/);
    expect(vp.rect).toEqual(RECT);
    vp.setRect({ x: 1, y: 2, width: 3, height: 4 });
    expect(vp.rect).toEqual({ x: 1, y: 2, width: 3, height: 4 });
  });

  it('the Frame block carries the world\'s texture LOD bias unless the viewport sets its own', () => {
    const { v, vp } = posed();
    v.r.a.beginFrame({ ...frame([0, 0, -10]), mipBias: -0.5 });
    vp.render(TARGET);
    expect(lastFrameBlock(v.r.fake.log)![23]).toBe(-0.5); // Frame.sunColor.w
    vp.mipBias = 0.25;
    vp.render(TARGET);
    expect(lastFrameBlock(v.r.fake.log)![23]).toBe(0.25);
  });

  it('context loss and restore: the next render makes a new block texture, uploads to it, re-uploads the part rows and still draws the object', () => {
    const v = viewportRig();
    const a = v.r.a;
    (a as unknown as { lib: unknown }).lib = v.host.lib; // the core's own viewport set needs a model library (attachDats in a host)
    const vp = a.viewports!.create({ rect: RECT });
    const h = vp.objects.create({ setupId: OPAQUE_GFX });
    vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [1, 2, 3], 90));
    expect(vp.render(TARGET).records).toBe(1);
    const recBefore = Array.from(vp.recordsForTest().opaque);
    const blockTex = (): FakeTexture[] => v.r.fake.textures.filter((t) => t.storage !== null && t.storage[3] === 64 && t.storage[4] === 1);
    const old = blockTex();
    expect(old).toHaveLength(1);
    a.restoreContext();
    expect(a.finishPrograms()).toBeNull();
    const from = v.r.fake.log.length;
    expect(vp.render(TARGET).records).toBe(1);
    const fresh = blockTex().filter((t) => t !== old[0]);
    expect(fresh).toHaveLength(1); // a new FrameUbos: the old handles died with the context
    expect(fresh[0].uploads.filter((u) => u.w === 64 && u.h === 1)).toHaveLength(1);
    const partsTex = a.parts!.tex.texture as unknown as FakeTexture;
    expect(callsOf(v.r.fake.since(from), 'texSubImage2D').length).toBeGreaterThan(1);
    expect(partsTex.uploads.length).toBeGreaterThan(0); // the part rows went up again from their CPU copy
    expect(Array.from(vp.recordsForTest().opaque).slice(0, 4)).toEqual(recBefore.slice(0, 4)); // same pipeline, bucket, part row and slot
  });

  it('hide draws nothing, remove frees the rows, dispose removes every object', () => {
    const { v, vp, h } = posed();
    const dyn = v.r.w.dyn!;
    expect(vp.render(TARGET).records).toBe(1);
    vp.objects.hide(h);
    expect(vp.render(TARGET).records).toBe(0);
    vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
    expect(vp.render(TARGET).records).toBe(1);
    expect(dyn.stats.objects).toBe(1);
    vp.dispose();
    expect(dyn.stats.objects).toBe(0);
    expect(dyn.stats.bandUsed).toBe(0);
    expect(() => vp.render(TARGET)).toThrow(/disposed/);
  });

  it('cullNone draws both sides (cull off); the default culls back faces', () => {
    for (const cullNone of [false, true]) {
      const v = viewportRig();
      const vp = v.make({ rect: RECT, cullNone });
      vp.setCamera([0, -3, 0]);
      vp.setLight([0, 1, 0], 1);
      vp.objects.setPose(vp.objects.create({ setupId: OPAQUE_GFX }), creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
      v.r.a.invalidateGlState();
      const from = v.r.fake.log.length;
      vp.render(TARGET);
      const cull = v.r.fake.since(from).filter((c) => (c.name === 'enable' || c.name === 'disable') && c.args[0] === CULL_FACE);
      expect(cull.length).toBeGreaterThan(0);
      expect(cull[cull.length - 1].name).toBe(cullNone ? 'disable' : 'enable');
    }
  });

  it('two viewports keep separate objects, cameras and Frame blocks', () => {
    const v = viewportRig();
    const a = v.make({ rect: RECT });
    const b = v.make({ rect: { x: 0, y: 0, width: 100, height: 100 } });
    a.setCamera([0, -3, 0]); b.setCamera([5, -3, 0]);
    a.objects.setPose(a.objects.create({ setupId: OPAQUE_GFX }), creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
    expect(a.render(TARGET).objects).toBe(1);
    expect(b.render(TARGET).objects).toBe(0);
    expect(b.lastFrame.cameraPos[0]).toBe(5);
    expect(a.lastFrame.cameraPos[0]).toBe(0);
    expect(a.lastFrame.aspect).toBe(2);
    expect(b.lastFrame.aspect).toBe(1);
  });

  it('a set refuses an empty rect and an Acgl2 without dats', () => {
    const v = viewportRig();
    const set = new ViewportSet(() => v.host);
    expect(() => set.create({ rect: { x: 0, y: 0, width: 0, height: 10 } })).toThrow(/positive/);
    expect(() => new ViewportSet(() => null).create({ rect: RECT })).toThrow(/attachDats/);
    expect(set.create({ rect: RECT })).toBeTruthy();
    expect(EPS).toBeGreaterThan(0);
  });
});
