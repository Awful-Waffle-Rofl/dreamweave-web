/**
 * V4, the detail-level dither fade (packages/acgl2/src/world/DetailFade.ts): what a part's records, the executor and the shader receive when a part switches degrade level, with
 * the host's `detailFade` on and off.
 *
 * The expected values are derived by hand, not by the code under test: a two-level chain (level 0 below 6 m, level 1 beyond), a viewer that steps from 5 m to 8 m, and a fade
 * of 0.25 s in 32 steps, so the step at 0.1 s is floor(0.1 / 0.25 * 32) = 12. The "off" arm is the control for every "on" assertion: the same frames with the switch off draw
 * exactly one level, with a plain slot, which is retail's pop.
 */
import { describe, expect, it } from 'vitest';
import { ModelLib, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, REC_INTS, World } from '../packages/acgl2/src/index.js';
import { REC_SURFACE } from '../packages/acgl2/src/draw/Executor.js';
import { GLSL_DETAIL_FADE, GLSL_DRAW_SLOT } from '../packages/acgl2/src/shaders/common.js';
import { fadeProgramSources, programSources } from '../packages/acgl2/src/shaders/index.js';
import { preDistanceFog } from './_harness/preDistanceFog.ts';
import { preHighlight } from './_harness/preHighlight.ts';
import { preMpaDepthCut } from './_harness/preMpaDepthCut.ts';
import { createHash } from 'node:crypto';
import { DETAIL_FADE_S, DETAIL_FADE_SHIFT, DETAIL_FADE_STEPS, bayer8, detailFadeCode, detailFadeKeeps, detailFadeStep } from '../packages/acgl2/src/world/DetailFade.js';
import { createDetailFadeRecord } from '../packages/world-geom/src/records/detailFade.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { DetailFadeHost, enhancedActive } from '../packages/renderer/src/dreamweave/acgl2/detailFadeHost.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { preSoftShadow } from './_harness/preSoftShadow.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const OX = 60, OZ = 60;
/**
 * sha256/16 of `vertex + NUL + fragment` of the plain programs. Re-derived for batch B (E9, E14, V3, V5, E5 and E11 changed the program text after the first pins were taken at origin/acgl2 cbfa0f639):
 * computed from the batch B tip with ONLY V4's shader hunks reverted (git diff d6e36fc28 2d851d1fe -- packages/acgl2/src/shaders, reverse-applied in a scratch copy), never from this build's own output.
 */
const PARENT_PLAIN_HASHES: Record<string, string> = {
  'plain-false-mesh': 'a44c3e44df9c0072', 'plain-false-cell': 'e8f0bc119c3850d7', 'plain-true-mesh': 'a44c3e44df9c0072', 'plain-true-cell': 'e8f0bc119c3850d7', 'plain-true-meshMulti': '557ce6a35ede99df', 'plain-true-cellMulti': 'd94a1ff6e1dde896',
  'linear-false-mesh': '28e6c5f4bda97ca5', 'linear-false-cell': '972fbd9d8a0d065b', 'linear-true-mesh': '28e6c5f4bda97ca5', 'linear-true-cell': '972fbd9d8a0d065b', 'linear-true-meshMulti': 'feaee4d95a2c0a29', 'linear-true-cellMulti': '51767335ea5bccb5',
};
const NEAR_CAM: [number, number, number] = [OX, 0, OZ - 5]; // 5 m: level 0
const FAR_CAM: [number, number, number] = [OX, 0, OZ - 8]; // 8 m: level 1
const lod = (g: number, mode: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: mode, minDist: min, idealDist: ideal, maxDist: max }) as never;

interface Scene { r: Rig; part: number; near: number; far: number; first: (mesh: number) => number }

/** One landscape part on a two-level chain (near mesh: one opaque + one clip batch; far mesh: one opaque batch), degrade distance 0, bias 0: level 0 below 6 m. */
function scene(farMode = 1): Scene {
  const r = rig({ dynamicParts: 16 });
  const slot = r.w.addBlock(blockId(0, 0));
  const near = addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 0.5 });
  const far = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5, slotBase: 5 });
  const chain = addChain(r, [near, far], [lod(1, 1, 0, 6, 6), lod(2, farMode, 6, 1e9, 1e9)]);
  const part = r.w.addPart(slot, chain, matrix(OX, 0, OZ), OX, 0, OZ, 0);
  return { r, part, near, far, first: (mesh) => r.batches.first[r.meshes[mesh].batchStart] };
}

const frameAt = (cam: [number, number, number], t: number, fade: boolean | undefined): ReturnType<typeof frame> & { timeSec: number; detailFade?: boolean; degradeDistance: number } => ({ ...frame(cam), degradeDistance: 0, timeSec: t, detailFade: fade });

interface Rec { first: number; slot: number }
/** The records of the frame's lists (opaque list then alpha list): the batch's first index and the raw surface field. */
function records(r: Rig): Rec[] {
  const out: Rec[] = [];
  const w = r.w;
  for (let i = 0; i < w.opaqueCount; i++) out.push({ first: w.opaqueList[i * REC_INTS + 4], slot: w.opaqueList[i * REC_INTS + REC_SURFACE] });
  for (let i = 0; i < w.alphaCount; i++) out.push({ first: w.alphaList[i * REC_INTS + 4], slot: w.alphaList[i * REC_INTS + REC_SURFACE] });
  return out;
}
const codeOf = (slot: number): number => slot >> DETAIL_FADE_SHIFT;
const plain = (slot: number): number => slot & ((1 << DETAIL_FADE_SHIFT) - 1);

describe('V4 detail fade: the pure rules', () => {
  it('bayer8 is a permutation of (k + 0.5) / 64: every threshold appears once in the 8 x 8 tile, so a coverage c keeps exactly round(64 c) pixels', () => {
    const seen = new Set<number>();
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) seen.add(Math.round(bayer8(x, y) * 64 - 0.5));
    expect([...seen].sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, k) => k));
    // the tile repeats
    expect(bayer8(11, 13)).toBe(bayer8(3, 5));
    // the dither is dispersed, not a ramp: the first quarter of the thresholds are not all in one corner (each 4 x 4 quadrant of the tile holds 4 of the 16 lowest)
    for (const [qx, qy] of [[0, 0], [4, 0], [0, 4], [4, 4]]) {
      let n = 0;
      for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) if (bayer8(qx + x, qy + y) < 16 / 64) n++;
      expect(n).toBe(4);
    }
  });

  it('the two levels of a fade are complementary at every pixel and every step: exactly one keeps it', () => {
    for (let step = 0; step < DETAIL_FADE_STEPS; step++) {
      let keptNew = 0;
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        const n = detailFadeKeeps(detailFadeCode(step, false), x, y), o = detailFadeKeeps(detailFadeCode(step, true), x, y);
        expect(n).not.toBe(o);
        if (n) keptNew++;
      }
      expect(keptNew).toBe(step * 2 + 1); // threshold (k + 0.5) / 64 < (step + 0.5) / 32 <=> k < 2 step + 1
    }
    expect(detailFadeKeeps(0, 3, 4)).toBe(true); // a record that is not fading keeps every pixel
  });

  it('the fade step follows the clock: 0 at the switch, floor(e / 0.25 * 32), and the fade is over at 0.25 s or when the clock ran backwards', () => {
    expect(detailFadeStep(0)).toBe(0);
    expect(detailFadeStep(0.1)).toBe(12);
    expect(detailFadeStep(DETAIL_FADE_S - 1e-9)).toBe(31);
    expect(detailFadeStep(DETAIL_FADE_S)).toBe(-1);
    expect(detailFadeStep(-0.5)).toBe(-1);
    expect(detailFadeStep(NaN)).toBe(-1);
  });
});

describe('V4 detail fade: the GLSL text computes the same masks (evaluated, not pinned)', () => {
  /** Run the shipped GLSL helpers as JS: the integer subset they use maps one to one (int -> let, float(x) -> (x), ivec2(gl_FragCoord.xy) -> {x, y}). */
  function evalGlsl(): (slotCode: number, x: number, y: number) => boolean {
    const js = GLSL_DETAIL_FADE
      .replace(/float bayer8\( ivec2 p \)/, 'function bayer8(p)')
      .replace(/bool detailFadeDiscard\( int slotCode \)/, 'function detailFadeDiscard(slotCode)')
      .replace(/\bint /g, 'let ').replace(/\bbool /g, 'let ')
      .replace(/\bfloat\(/g, '(')
      .replace(/ivec2\( gl_FragCoord\.xy \)/g, '({ x: gl_FragCoord.x, y: gl_FragCoord.y })');
    expect(js).not.toMatch(/\b(ivec2|float|int|bool)\b/); // nothing left that JS would misread
    const make = new Function('gl_FragCoord', `${js}\nreturn detailFadeDiscard;`) as (fc: { x: number; y: number }) => (s: number) => boolean;
    return (slotCode, x, y) => make({ x: x + 0.5, y: y + 0.5 })(slotCode);
  }
  it('discard == !detailFadeKeeps for every code, in an 8 x 8 tile; a plain slot (code 0) never discards, whatever its low bits', () => {
    const discard = evalGlsl();
    for (let step = 0; step < DETAIL_FADE_STEPS; step += 3) for (const old of [false, true]) for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const code = detailFadeCode(step, old);
      expect(discard((code << DETAIL_FADE_SHIFT) | 1234, x, y), `step ${step} old ${old} (${x},${y})`).toBe(!detailFadeKeeps(code, x, y));
    }
    expect(discard(0xffffff, 5, 6)).toBe(false);
  });
  it('only the FADE variants of the mesh and cell programs carry the fade (both stages, gl_DrawID forms too); the plain programs have none of it', () => {
    const P = { partsPerRow: 64, surfacesPerRow: 64 };
    const fade = fadeProgramSources(P, true, true);
    expect(fade.map((x) => x.name).sort()).toEqual(['cellFade', 'cellMultiFade', 'meshFade', 'meshMultiFade']);
    for (const src of fade) {
      expect(src.fragment, src.name).toContain('detailFadeDiscard(v_slot)');
      expect(src.fragment, src.name).toContain('surfaceTexel(v_slot & 16777215)');
      expect(src.vertex, src.name).toContain('surfaceTexel(drawSlot())');
      expect(src.vertex, src.name).toContain(GLSL_DRAW_SLOT);
      expect(src.fragment.split('bool detailFadeDiscard').length, src.name).toBe(2);
    }
    expect(fadeProgramSources(P, true, false).map((x) => x.name)).toEqual(['meshFade', 'cellFade']);
    for (const src of programSources({ ...P, multiDraw: true })) {
      expect(src.vertex + src.fragment, src.name).not.toMatch(/detailFade|bayer8|drawSlot/);
    }
  });
  it('Classic and non-fading Enhanced run today\'s program text exactly: the plain mesh and cell programs hash to the values computed from the batch tip with the V4 hunks reverted', () => {
    const got: Record<string, string> = {};
    for (const [k, extra] of Object.entries({ plain: {}, linear: { linearTex: true } })) for (const multi of [false, true]) {
      for (const s of programSources({ partsPerRow: 64, surfacesPerRow: 64, multiDraw: multi, ...extra })) {
        if (['mesh', 'cell', 'meshMulti', 'cellMulti'].includes(s.name)) got[`${k}-${multi}-${s.name}`] = createHash('sha256').update(`${preDistanceFog(preHighlight(preMpaDepthCut(s.vertex)))}\u0000${preDistanceFog(preHighlight(preMpaDepthCut(preSoftShadow(s.fragment))))}`).digest('hex').slice(0, 16);
      }
    }
    expect(got).toEqual(PARENT_PLAIN_HASHES);
  });
});

describe('V4 detail fade: the records a degrade switch produces', () => {
  /** Frames: 5 m at t = 0 (level 0), then 8 m (level 1) at t = 0.05, 0.15, 0.35. */
  it('on: the switch frame draws BOTH levels (new with the new code, old with the old code), the fade steps with the clock, and a single plain record remains after 0.25 s', () => {
    const s = scene();
    const nearFirst = s.first(s.near), farFirst = s.first(s.far);
    s.r.w.cull(frameAt(NEAR_CAM, 0, true));
    let rec = records(s.r);
    expect(rec.length).toBe(2); // level 0: its opaque and its clip batch
    expect(rec.every((x) => codeOf(x.slot) === 0)).toBe(true);
    expect(s.r.w.fadingParts).toBe(0);

    s.r.w.cull(frameAt(FAR_CAM, 0.05, true)); // the switch: elapsed 0 -> step 0
    rec = records(s.r);
    const newRecs = rec.filter((x) => x.first === farFirst), oldRecs = rec.filter((x) => x.first !== farFirst);
    expect(newRecs.length).toBe(1);
    expect(oldRecs.length).toBe(2);
    expect(codeOf(newRecs[0].slot)).toBe(detailFadeCode(0, false));
    expect(oldRecs.map((x) => codeOf(x.slot))).toEqual([detailFadeCode(0, true), detailFadeCode(0, true)]);
    expect(plain(newRecs[0].slot)).toBe(5); // the far mesh's own surface slot survives under the code
    expect(oldRecs.map((x) => plain(x.slot)).sort()).toEqual([0, 1]);
    expect(oldRecs.some((x) => x.first === nearFirst)).toBe(true);
    expect(s.r.w.fadingParts).toBe(1);
    expect(s.r.w.listStats.fadeRows).toBe(2);

    s.r.w.cull(frameAt(FAR_CAM, 0.15, true)); // 0.1 s into the fade -> step 12
    rec = records(s.r);
    expect(rec.length).toBe(3);
    expect(new Set(rec.map((x) => codeOf(x.slot)))).toEqual(new Set([detailFadeCode(12, false), detailFadeCode(12, true)]));

    s.r.w.cull(frameAt(FAR_CAM, 0.35, true)); // 0.3 s: over
    rec = records(s.r);
    expect(rec.length).toBe(1);
    expect(rec[0].first).toBe(farFirst);
    expect(codeOf(rec[0].slot)).toBe(0);
    expect(s.r.w.fadingParts).toBe(0);
    expect(s.r.w.listStats.fadeRows).toBe(0);
  });

  it('the world\'s inlined step equals detailFadeStep over the whole fade (the world writes it out to avoid a boxed double)', () => {
    for (let e = 0; e < 0.26; e += 0.01) {
      const s = scene();
      s.r.w.cull(frameAt(NEAR_CAM, 0, true));
      s.r.w.cull(frameAt(FAR_CAM, 0.05, true));
      s.r.w.cull(frameAt(FAR_CAM, 0.05 + e, true));
      const want = detailFadeStep(0.05 + e - 0.05);
      const codes = new Set(records(s.r).map((x) => codeOf(x.slot)));
      if (want < 0) expect(codes).toEqual(new Set([0]));
      else expect(codes).toEqual(new Set([detailFadeCode(want, false), detailFadeCode(want, true)]));
    }
  });

  it('control, off: the same frames draw one level with a plain slot at every frame (retail\'s pop), and the list is the same bytes whether the switch is false or omitted', () => {
    const run = (fade: boolean | undefined): number[][] => {
      const s = scene();
      const out: number[][] = [];
      for (const [cam, t] of [[NEAR_CAM, 0], [FAR_CAM, 0.05], [FAR_CAM, 0.15], [FAR_CAM, 0.35]] as const) {
        s.r.w.cull(frameAt(cam, t, fade));
        out.push(Array.from(s.r.w.opaqueList.subarray(0, s.r.w.opaqueCount * REC_INTS)), Array.from(s.r.w.alphaList.subarray(0, s.r.w.alphaCount * REC_INTS)));
        for (const x of records(s.r)) expect(codeOf(x.slot)).toBe(0);
        expect(s.r.w.fadingParts).toBe(0);
        expect(s.r.w.listStats.fadeRows).toBe(0);
      }
      return out;
    };
    const off = run(false);
    expect(run(undefined)).toEqual(off);
    // and the pop is real: level 0 draws 2 records at 5 m, level 1 draws 1 at 8 m, with nothing between
    expect(off[0].length / REC_INTS + off[1].length / REC_INTS).toBe(2);
    expect(off[2].length / REC_INTS + off[3].length / REC_INTS).toBe(1);
  });

  it('on but no frame clock: no fade (the fade needs time), the pop stays', () => {
    const s = scene();
    s.r.w.cull({ ...frame(NEAR_CAM), degradeDistance: 0, detailFade: true });
    s.r.w.cull({ ...frame(FAR_CAM), degradeDistance: 0, detailFade: true });
    expect(records(s.r).length).toBe(1);
    expect(s.r.w.fadingParts).toBe(0);
  });

  it('a part that was out of view (last drawn more than 0.25 s ago) comes back at its new level without a fade', () => {
    const s = scene();
    s.r.w.cull(frameAt(NEAR_CAM, 0, true));
    s.r.w.cull(frameAt(FAR_CAM, 1.0, true));
    expect(records(s.r).length).toBe(1);
    expect(s.r.w.fadingParts).toBe(0);
  });

  it('the level moving again mid-fade restarts the fade from the level last drawn; the clock running backwards ends it', () => {
    const s = scene();
    s.r.w.cull(frameAt(NEAR_CAM, 0, true));
    s.r.w.cull(frameAt(FAR_CAM, 0.05, true));
    s.r.w.cull(frameAt(FAR_CAM, 0.10, true));
    expect(s.r.w.fadingParts).toBe(1);
    s.r.w.cull(frameAt(NEAR_CAM, 0.15, true)); // back to level 0 at 0.1 s into the first fade: a new fade, from level 1, step 0
    const rec = records(s.r);
    expect(rec.length).toBe(3);
    expect(new Set(rec.map((x) => codeOf(x.slot)))).toEqual(new Set([detailFadeCode(0, false), detailFadeCode(0, true)]));
    expect(rec.filter((x) => codeOf(x.slot) === detailFadeCode(0, true)).length).toBe(1); // the old level is now the far mesh: its one batch
    s.r.w.cull(frameAt(NEAR_CAM, 0.0, true)); // a host clock wrap: the gap is negative, the fade ends instead of running for 10000 s
    expect(s.r.w.fadingParts).toBe(0);
  });

  it('a billboard level never fades (its matrix row is posed for its own level only): the pop stays', () => {
    const s = scene(2);
    s.r.w.cull(frameAt(NEAR_CAM, 0, true));
    s.r.w.cull(frameAt(FAR_CAM, 0.05, true));
    expect(s.r.w.fadingParts).toBe(0);
    expect(records(s.r).every((x) => codeOf(x.slot) === 0)).toBe(true);
  });

  it('with reuseStatic on (H12) a fade keeps running while the camera stands still, then the part is reused again', () => {
    const s = scene();
    s.r.w.reuseStatic = true;
    s.r.w.cull(frameAt(NEAR_CAM, 0, true));
    s.r.w.cull(frameAt(FAR_CAM, 0.05, true)); // the switch
    expect(s.r.w.fadingParts).toBe(1);
    s.r.w.cull(frameAt(FAR_CAM, 0.15, true)); // the camera has not moved: the fade still advances
    expect(s.r.w.fadingParts).toBe(1);
    expect(new Set(records(s.r).map((x) => codeOf(x.slot)))).toEqual(new Set([detailFadeCode(12, false), detailFadeCode(12, true)]));
    s.r.w.cull(frameAt(FAR_CAM, 0.35, true)); // over
    expect(s.r.w.fadingParts).toBe(0);
    const hits = s.r.w.reuseHits;
    s.r.w.cull(frameAt(FAR_CAM, 0.40, true));
    expect(s.r.w.reuseHits).toBeGreaterThan(hits); // reuse resumed
    expect(records(s.r).length).toBe(1);
  });

  it('a dynamic part (a creature\'s limb) fades the same way', () => {
    const r = rig({ dynamicParts: 16 });
    r.w.addBlock(blockId(0, 0));
    const near = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 });
    const far = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5, slotBase: 5 });
    const chain = addChain(r, [near, far], [lod(1, 1, 0, 6, 6), lod(2, 1, 6, 1e9, 1e9)]);
    const h = r.w.dyn!.addObject(makeRec(900, [chain]));
    expect(r.w.dyn!.setObjectPose(h, matrix(OX, 0, OZ))).toBe(true);
    r.w.cull(frameAt(NEAR_CAM, 0, true));
    expect(records(r).length).toBe(1);
    r.w.cull(frameAt(FAR_CAM, 0.05, true));
    expect(records(r).map((x) => codeOf(x.slot)).sort()).toEqual([detailFadeCode(0, false), detailFadeCode(0, true)].sort());
    r.w.cull(frameAt(FAR_CAM, 0.4, true));
    expect(records(r).length).toBe(1);
  });
});

describe('V4 detail fade: dynamic rows are recycled', () => {
  it('a new object on a recycled band row starts with no fade history (the dead object\'s fade does not carry over)', () => {
    const r = rig({ dynamicParts: 16 });
    r.w.addBlock(blockId(0, 0));
    const near = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 });
    const far = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5, slotBase: 5 });
    const chain = addChain(r, [near, far], [lod(1, 1, 0, 6, 6), lod(2, 1, 6, 1e9, 1e9)]);
    const h = r.w.dyn!.addObject(makeRec(900, [chain]));
    expect(r.w.dyn!.setObjectPose(h, matrix(OX, 0, OZ))).toBe(true);
    r.w.cull(frameAt(NEAR_CAM, 0, true));
    r.w.cull(frameAt(FAR_CAM, 0.05, true));
    expect(records(r).length).toBe(2); // the fade is running
    r.w.dyn!.removeObject(h);
    const h2 = r.w.dyn!.addObject(makeRec(901, [chain])); // the freed row is reused
    expect(r.w.dyn!.setObjectPose(h2, matrix(OX, 0, OZ))).toBe(true);
    r.w.cull(frameAt(FAR_CAM, 0.10, true));
    const recs = records(r);
    expect(recs.length).toBe(1);
    expect(codeOf(recs[0].slot)).toBe(0);
  });
});

describe('V4 detail fade: the surface slot stays under the code bits', () => {
  it('ModelLib refuses a slot at 2^24 (it would read as a fade code), and hands out the last legal one', () => {
    const r = rig();
    const lib = new ModelLib({ portal: { getFileData: () => null, hasFile: () => false } }, r.a.arena!, r.a.textures!, r.a.surfaces!);
    const priv = lib as unknown as { nextSlot: number; takeSlot(): number };
    priv.nextSlot = (1 << DETAIL_FADE_SHIFT) - 1;
    expect(priv.takeSlot()).toBe((1 << DETAIL_FADE_SHIFT) - 1);
    expect(() => priv.takeSlot()).toThrow(/does not fit under the detail-fade code/);
  });
});

describe('V4 detail fade: what the executor and the GL receive', () => {
  it('the code reaches u_draw: a fade frame sets surface slots with the code in bits 24..30, and the off arm never sets one', () => {
    const slotsSet = (fade: boolean): number[] => {
      const s = scene();
      s.r.a.beginFrame(frameAt(NEAR_CAM, 0, fade)); s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET);
      s.r.a.invalidateGlState(); // forget the executor's last (part, slot): every draw's uniform is in the log
      const from = s.r.fake.log.length;
      s.r.a.beginFrame(frameAt(FAR_CAM, 0.05, fade)); s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET);
      return s.r.fake.log.slice(from).filter((c) => c.name === 'uniform2i').map((c) => c.args[2] as number);
    };
    const on = slotsSet(true), off = slotsSet(false);
    expect(on.some((v) => (v >> DETAIL_FADE_SHIFT) === detailFadeCode(0, false))).toBe(true);
    expect(on.some((v) => (v >> DETAIL_FADE_SHIFT) === detailFadeCode(0, true))).toBe(true);
    expect(off.length).toBeGreaterThan(0);
    expect(off.every((v) => v >> DETAIL_FADE_SHIFT === 0)).toBe(true);
    // draw calls: the fade frame costs the old level's batches on top of the new level's (3 here instead of 1)
  });

  it('the fade program variants are compiled only when a frame asks for the fade: Classic never links them, and the asking frame is drawn plain', () => {
    const classic = scene();
    classic.r.a.beginFrame(frameAt(NEAR_CAM, 0, false)); classic.r.a.drawOpaque(TARGET); classic.r.a.drawAlpha(TARGET);
    classic.r.a.beginFrame(frameAt(FAR_CAM, 0.05, undefined)); classic.r.a.drawOpaque(TARGET); classic.r.a.drawAlpha(TARGET);
    expect(classic.r.fake.shaderSources().some((x) => x.includes('bayer8'))).toBe(false);
    const enh = scene();
    const from = enh.r.fake.log.length;
    enh.r.a.beginFrame(frameAt(NEAR_CAM, 0, true)); enh.r.a.drawOpaque(TARGET); enh.r.a.drawAlpha(TARGET);
    expect(enh.r.fake.shaderSources().some((x) => x.includes('bayer8'))).toBe(true);
    expect(enh.r.fake.log.slice(from).filter((c) => c.name === 'uniform2i').every((c) => (c.args[2] as number) >> DETAIL_FADE_SHIFT === 0)).toBe(true);
  });
  it('the asking frame records level history (track only): a switch in the very next frame already fades, and the asking frame itself carries no code', () => {
    const s = scene();
    s.r.a.beginFrame(frameAt(NEAR_CAM, 0, true)); s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET); // asking frame, level 0
    expect(s.r.a.world!.fadingParts).toBe(0);
    s.r.a.invalidateGlState();
    const from = s.r.fake.log.length;
    s.r.a.beginFrame(frameAt(FAR_CAM, 0.05, true)); s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET); // level 1: fades
    expect(s.r.a.world!.fadingParts).toBe(1);
    expect(s.r.fake.log.slice(from).filter((c) => c.name === 'uniform2i').some((c) => (c.args[2] as number) >> DETAIL_FADE_SHIFT !== 0)).toBe(true);
  });
  it('linking the fade variants never goes through the standard programs: the shadow pass object is the same before and after the asking frame, and the asking frame reads no link status', () => {
    const s = scene();
    s.r.a.beginFrame(frameAt(NEAR_CAM, -0.1, false)); s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET);
    const before = (s.r.a as unknown as { shadowPass: unknown }).shadowPass;
    expect(before).not.toBeNull();
    const reads = s.r.fake.linkStatusReads();
    s.r.a.beginFrame(frameAt(NEAR_CAM, 0, true)); // the asking frame: compiles
    expect(s.r.fake.linkStatusReads()).toBe(reads); // no link resolved in the asking frame (the variants link in the background)
    expect(s.r.a.drawShadowCasters(1024, new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]))).toBeGreaterThanOrEqual(0);
    s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET);
    expect((s.r.a as unknown as { shadowPass: unknown }).shadowPass).toBe(before);
    s.r.a.beginFrame(frameAt(NEAR_CAM, 0.05, true)); // the links resolve at this frame boundary, still without replacing the pass
    expect((s.r.a as unknown as { shadowPass: unknown }).shadowPass).toBe(before);
  });
  it('with KHR_parallel_shader_compile the variants are not resolved until the driver says the links are complete (no frame waits on them)', () => {
    let done = false;
    const r = rig({ dynamicParts: 16 }, { extensions: ['KHR_parallel_shader_compile'], completion: () => done });
    expect(r.a.programsReady()).toBe(true); // the standard set resolved in rig()
    const slot = r.w.addBlock(blockId(0, 0));
    const near = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 }), far = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5, slotBase: 5 });
    const chain = addChain(r, [near, far], [lod(1, 1, 0, 6, 6), lod(2, 1, 6, 1e9, 1e9)]);
    r.w.addPart(slot, chain, matrix(OX, 0, OZ), OX, 0, OZ, 0);
    const reads0 = r.fake.linkStatusReads();
    done = false;
    for (const [cam, t] of [[NEAR_CAM, 0], [NEAR_CAM, 0.05], [NEAR_CAM, 0.10]] as const) { r.a.beginFrame(frameAt(cam, t, true)); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); expect(r.a.world!.fadingParts).toBe(0); }
    expect(r.fake.linkStatusReads()).toBe(reads0); // still pending: nothing was read
    done = true;
    r.a.beginFrame(frameAt(FAR_CAM, 0.15, true)); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    expect(r.a.world!.fadingParts).toBe(1); // resolved at the frame boundary; the level history was kept the whole time, so a switch now fades
  });
  it('a fade variant that fails to link turns off only the fade: the renderer stays healthy, the failure is recorded once, and no coded record is ever filed', () => {
    const r = rig({ dynamicParts: 16 }, { failLinkContaining: 'bayer8' });
    const warn = console.warn; const warned: string[] = [];
    console.warn = (m: unknown): void => { warned.push(String(m)); };
    try {
      const slot = r.w.addBlock(blockId(0, 0));
      const near = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 }), far = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5, slotBase: 5 });
      const chain = addChain(r, [near, far], [lod(1, 1, 0, 6, 6), lod(2, 1, 6, 1e9, 1e9)]);
      r.w.addPart(slot, chain, matrix(OX, 0, OZ), OX, 0, OZ, 0);
      r.a.invalidateGlState();
      const from = r.fake.log.length;
      for (const [cam, t] of [[NEAR_CAM, 0], [FAR_CAM, 0.05], [FAR_CAM, 0.10], [FAR_CAM, 0.15]] as const) {
        r.a.beginFrame(frameAt(cam, t, true)); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
        expect(r.a.world!.fadingParts).toBe(0);
      }
      expect(r.a.health.ok).toBe(true);
      expect(r.a.fadeFailure).toMatch(/failed to link/);
      expect(warned.length).toBe(1);
      expect(r.fake.log.slice(from).filter((c) => c.name === 'uniform2i').every((c) => (c.args[2] as number) >> DETAIL_FADE_SHIFT === 0)).toBe(true);
      expect(r.fake.log.slice(from).filter((c) => c.name === 'drawElements').length).toBeGreaterThan(0);
    } finally { console.warn = warn; }
  });
  it('a fading part keeps its shadow: the fade mesh programs receive the sun-shadow uniforms like the plain mesh program', () => {
    const s = scene();
    s.r.a.beginFrame(frameAt(NEAR_CAM, -0.1, true)); s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET); // asking frame
    s.r.a.beginFrame(frameAt(NEAR_CAM, 0, true)); s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET); // links resolved
    const sp = (s.r.a as unknown as { shadowPass: { locsOf: (p: { name: string }) => unknown } }).shadowPass;
    const seen: string[] = []; const orig = sp.locsOf.bind(sp);
    sp.locsOf = (p) => { seen.push(p.name); return orig(p); };
    s.r.a.beginFrame(frameAt(FAR_CAM, 0.05, true));
    s.r.a.setShadowReceiver({ map: new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]), sun: [0, 1, 0], strength: 1, offset: 0, bias: 0 });
    s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET);
    expect(s.r.a.world!.fadingParts).toBe(1);
    expect(seen).toContain('meshFade');
    expect(seen).not.toContain('cellFade');
  });
  it('draw calls over a walk-in: the fade adds the old level\'s draws for 0.25 s and nothing before or after', () => {
    const counts = (fade: boolean): number[] => {
      const s = scene();
      const out: number[] = [];
      for (const [cam, t] of [[NEAR_CAM, 0], [FAR_CAM, 0.05], [FAR_CAM, 0.15], [FAR_CAM, 0.25], [FAR_CAM, 0.35], [FAR_CAM, 0.45]] as const) {
        s.r.a.beginFrame(frameAt(cam, t, fade));
        s.r.a.invalidateGlState();
        const from = s.r.fake.log.length;
        s.r.a.drawOpaque(TARGET); s.r.a.drawAlpha(TARGET);
        out.push(s.r.fake.log.slice(from).filter((c) => c.name === 'drawElements').length);
      }
      return out;
    };
    expect(counts(false)).toEqual([2, 1, 1, 1, 1, 1]);
    expect(counts(true)).toEqual([2, 3, 3, 3, 1, 1]); // 0.05 + 0.25 = 0.30 s is where the fade that began at 0.05 ends: the t = 0.25 frame is still inside it
  });
});

describe('V4 detail fade: the host', () => {
  const ctx = (effects: Partial<typeof NO_EFFECTS>) => ({ effects: { ...NO_EFFECTS, ...effects } }) as never;
  it('on while any Graphics effect key is in force, off for Classic (NO_EFFECTS), and cleared after the frame', () => {
    const record = createDetailFadeRecord();
    const h = new DetailFadeHost({ record });
    h.frame(ctx({}));
    expect(record.on).toBe(false);
    h.frame(ctx({ aniso: true })); // Low: any key
    expect(record.on).toBe(true);
    h.frame(ctx({ shadows: true }));
    expect(record.on).toBe(true);
    h.frame(ctx({}));
    expect(record.on).toBe(false);
    h.frame(ctx({ hemi: true }));
    h.endFrame();
    expect(record.on).toBe(false);
    expect(enhancedActive(NO_EFFECTS)).toBe(false);
  });
  it('the frame input carries the record as FrameInput.detailFade (the consumer the world reads)', () => {
    const record = createDetailFadeRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), detailFade: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    record.on = true;
    expect(b.build(true).detailFade).toBe(true);
    record.on = false;
    expect(b.build(true).detailFade).toBe(false);
  });
});

void World;
