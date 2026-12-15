/**
 * V4, the detail-level dither fade (packages/acgl2/src/world/DetailFade.ts): what a part's records, the executor and the shader receive when a part switches degrade level, with
 * the host's `detailFade` on and off.
 *
 * The expected values are derived by hand, not by the code under test: a two-level chain (level 0 below 6 m, level 1 beyond), a viewer that steps from 5 m to 8 m, and a fade
 * of 0.25 s in 32 steps, so the step at 0.1 s is floor(0.1 / 0.25 * 32) = 12. The "off" arm is the control for every "on" assertion: the same frames with the switch off draw
 * exactly one level, with a plain slot, which is retail's pop.
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, REC_INTS, World } from '../packages/acgl2/src/index.js';
import { REC_SURFACE } from '../packages/acgl2/src/draw/Executor.js';
import { GLSL_DETAIL_FADE, GLSL_DRAW_SLOT } from '../packages/acgl2/src/shaders/common.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { DETAIL_FADE_S, DETAIL_FADE_SHIFT, DETAIL_FADE_STEPS, bayer8, detailFadeCode, detailFadeKeeps, detailFadeStep } from '../packages/acgl2/src/world/DetailFade.js';
import { createDetailFadeRecord } from '../packages/world-geom/src/records/detailFade.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { DetailFadeHost, enhancedActive } from '../packages/renderer/src/dreamweave/acgl2/detailFadeHost.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, describeAlloc, positiveControl, CONTROL_MIN_BYTES_PER_FRAME } from './_harness/allocProbe.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const OX = 60, OZ = 60;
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
  it('the mesh and cell programs call it and mask the slot in both stages, and the program text declares the helpers once', () => {
    const all = programSources({ partsPerRow: 64, surfacesPerRow: 64, multiDraw: true });
    for (const name of ['mesh', 'cell', 'meshMulti', 'cellMulti'] as const) { // the gl_DrawID variants carry the same change
      const src = all.find((x) => x.name === name)!;
      expect(src, name).toBeDefined();
      expect(src.fragment).toContain('detailFadeDiscard(v_slot)');
      expect(src.fragment).toContain('surfaceTexel(v_slot & 16777215)');
      expect(src.vertex).toContain('surfaceTexel(drawSlot())');
      expect(src.vertex).toContain(GLSL_DRAW_SLOT);
      expect(src.fragment.split('bool detailFadeDiscard').length).toBe(2);
    }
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

describe('V4 detail fade: allocation', () => {
  it('culling a part that fades in and out every few frames allocates nothing once warm (bytes per frame under the probe\'s noise floor + 1); the positive control reads far above', () => {
    const s = scene();
    const clock = new Float64Array(1); // a typed-array slot: a `let t` double in a closure context is re-boxed (a heap number) on every assignment, which is the test's own allocation
    const k = new Int32Array(1), fading = new Int32Array(1);
    const fN = frameAt(NEAR_CAM, 0.001, true), fF = frameAt(FAR_CAM, 0.001, true); // a non-Smi clock from the start, so the field is a double field (in-place stores); built once: a frame object per call would be the allocation under test
    const once = (): void => {
      clock[0] += 0.05; k[0]++;
      const f = (k[0] >> 3) & 1 ? fF : fN;
      f.timeSec = clock[0];
      s.r.w.cull(f); // a switch every 8 frames (0.4 s): each one a fade of 5 frames
    };
    s.r.fake.setQuiet(true);
    try {
      fN.detailFade = false; fF.detailFade = false; // the same loop with the fade off: where the loop's own cost sits
      const base = allocPerFrame(once, { frames: 2000 });
      fN.detailFade = true; fF.detailFade = true;
      expect(base.bytesPerFrame, 'fade OFF: ' + describeAlloc(base)).toBeLessThan(base.noiseFloor + 1);
      const res = allocPerFrame(once, { frames: 2000 });
      for (let i = 0; i < 64; i++) { once(); if (s.r.w.fadingParts > 0) fading[0]++; } // outside the probe: the loop really fades (read here, a read in the measured step was itself the allocation under suspicion)
      expect(fading[0]).toBeGreaterThan(10);
      expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(res.noiseFloor + 1);
      const control = positiveControl();
      expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    } finally {
      s.r.fake.setQuiet(false);
    }
  }, 120_000);
});

void World;
