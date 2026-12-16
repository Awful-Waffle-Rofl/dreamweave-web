/**
 * DreamWeave front door preview: the figure is drawn at the world's ObjScale.
 *
 * Owner report (2026-11-30): the Empyrean paper doll's eye glow sat on its
 * forehead. The Empyrean Setups' DefaultScripts (0x33001285 male, 0x33001284
 * female) hang emitter 0x320009E3 on the head part (16) at offsets such as
 * (+-0.041, -0.11, 0.138). In the world the player's model is drawn at its
 * ObjScale (ACE PlayerFactory.Create: DefaultScale = sex.Scale / 100, 1.2 for
 * an Empyrean male; world/LocalPlayerObject.ts initLocalPlayerObject), while
 * ParticleSystem applies the hook offset in the part's UNSCALED frame. The
 * offsets are therefore authored for the scaled body: on the head's own mesh
 * the glow sits at offset / 1.2. The preview drew the figure unscaled, so the
 * glow landed at 1.2x the eyes' distance from the head part's origin: up on
 * the forehead and wider apart.
 *
 * The kit block (no DATs, no WebGL) pins the wiring: the controller hands the
 * sex's scale over, the kit gives the view the figure at it, and the camera
 * scales with it so the body frames exactly as before. The DAT block plays the
 * real Empyrean scripts and checks what the view is asked for: the eye emitters
 * on the head part at the hook's own (unscaled) offsets, with the sex's ObjScale
 * on the figure. Where acgl2 then puts the glow on screen (the offset is applied
 * in the part's unscaled frame, the mesh at the ObjScale) is acgl2's own and is
 * the live front door check.
 */
import { describe, expect, it, beforeAll, vi } from 'vitest';
import { existsSync } from 'node:fs';
import {
  createCharacterPreview, type FrameScheduler, type PreviewAnimator,
} from '../packages/renderer/src/dreamweave/frontdoor/preview/kit.js';
import { PreviewController, type ShownFigure } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { sexObjScale, type CharacterLook, type PreviewFigures } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { createPreviewEffects, type PreviewEffects } from '../packages/renderer/src/dreamweave/frontdoor/preview/effects.js';
import type { PreviewStage } from '../packages/renderer/src/dreamweave/frontdoor/preview/stage.js';
import type { CreatureFigure, CreatureView } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.js';
import { appearanceZoomedInCamera, appearanceZoomedOutCamera } from '../packages/renderer/src/ui/ChargenAppearanceView.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

function fakeCanvas() {
  const c = new EventTarget() as EventTarget & Record<string, unknown>;
  Object.assign(c, { width: 300, height: 400, clientWidth: 300, clientHeight: 400, style: {}, parentElement: null, setPointerCapture: () => undefined });
  return c;
}

function fakeFrames() {
  const pending = new Map<number, (now: number) => void>();
  let next = 1, now = 0;
  const sched: FrameScheduler = {
    request: (cb) => { const id = next++; pending.set(id, cb); return id; },
    cancel: (id) => { pending.delete(id); },
  };
  return { sched, pending, step() { now += 40; const cbs = [...pending.values()]; pending.clear(); for (const cb of cbs) cb(now); } };
}

const stillAnimator: PreviewAnimator = {
  bindHeritage: () => undefined, frames: () => [], start: () => true, stop: () => true, update: () => false, playing: false, currentMode: 'idle', dispose: () => undefined,
};

const noEffects: PreviewEffects = { attach: () => false, detach: () => undefined, started: () => [], update: () => false, dispose: () => undefined };

/** A view that records the figures and cameras it is handed, and answers emitter starts. */
function fakeView() {
  const v = {
    figures: [] as CreatureFigure[], cameras: [] as number[][],
    starts: [] as Array<{ id: number; part: number; offset: { x: number; y: number; z: number } | null }>,
    setFigure(f: CreatureFigure) { v.figures.push(f); return true; },
    attachItem: () => true, setPose: () => true, setLight: () => undefined, setPartLighting: () => true,
    setCamera(p: readonly number[]) { v.cameras.push([...p]); },
    draw: () => true, stepParticles: () => undefined,
    startEmitter(id: number, part: number, offset: { x: number; y: number; z: number } | null) { v.starts.push({ id, part, offset }); return v.starts.length; },
    stopEmitter: () => true, destroyEmitter: () => true, emitterLive: () => true,
    closed: false, close: () => undefined,
  };
  return v;
}

/** A kit over fakes. */
async function makeKit(createEffects?: () => PreviewEffects) {
  const canvas = fakeCanvas();
  const view = fakeView();
  const stage: PreviewStage = { open: () => view as unknown as CreatureView, lost: false, dispose: () => undefined };
  const frames = fakeFrames();
  let show!: (f: ShownFigure) => unknown;
  const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
    fetch: vi.fn(), env: { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false },
    frames: frames.sched, ResizeObserver: null, devicePixelRatio: () => 1,
    createStage: () => Promise.resolve(stage),
    createAnimator: () => stillAnimator,
    createEffects: () => (createEffects ? createEffects() : noEffects),
    createController: (figures, s, env) => { show = s as never; return new PreviewController(figures, s, env); },
  });
  await kit.debug.ready;
  frames.step();
  return { kit, frames, view, show: (f: Partial<ShownFigure> & { figure?: CreatureFigure }) => show({ figure: { setupId: 1 }, held: [], heritage: 9, gender: 1, kind: 'appearance', ...f }) };
}

describe('front door preview: the figure is drawn at the world ObjScale (no DATs)', () => {
  it('sexObjScale is the chargen sex scale as a fraction (ACE PlayerFactory: DefaultScale = Scale / 100)', () => {
    expect(sexObjScale({ scale: 120 })).toBeCloseTo(1.2, 9);
    expect(sexObjScale({ scale: 115 })).toBeCloseTo(1.15, 9);
    expect(sexObjScale({ scale: 100 })).toBe(1);
    expect(sexObjScale({ scale: 0 })).toBe(1);
    expect(sexObjScale(null)).toBe(1);
  });

  it('the controller hands the heritage + sex scale to the view, for a creator appearance and for a summary look', async () => {
    const shown: ShownFigure[] = [];
    const built = { figure: { setupId: 5 }, misses: [], unknownReads: [] };
    const figures = {
      fetcher: { pack: async () => ({}), ensure: async () => ({ fetched: [], unknownRoots: [] }) },
      sex: (h: number, g: number) => (h === 9 ? { scale: g === 1 ? 120 : 115, setupId: g === 1 ? 0x02001a16 : 0x02001a10, hairStyleList: [] } : { scale: 100, setupId: 0x02000001, hairStyleList: [] }),
      appearanceRoots: () => [], optionRoots: () => [],
      prepareAppearance: async () => [],
      buildAppearance: () => built,
      prepareLook: async (look: CharacterLook) => ({ look, dropped: 0, fetched: [] }),
      buildLook: () => built,
    };
    const c = new PreviewController(figures as unknown as PreviewFigures, (f) => { shown.push(f); }, { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false });
    await c.setAppearance(9, 1, {} as never);
    await c.setAppearance(9, 2, {} as never);
    await c.setAppearance(1, 1, {} as never);
    const look = { setup: 0x02001a16, motion: 0, palette: 0, sub_palettes: [], texture_changes: [], anim_parts: [] } as CharacterLook;
    await c.setLook(look, { heritage: 9, gender: 1 });
    await c.setLook(null, { heritage: 9, gender: 2 });
    expect(shown.map((f) => [f.kind, f.objScale, f.figure.objScale])).toEqual([
      ['appearance', 1.2, 1.2], ['appearance', 1.15, 1.15], ['appearance', 1, 1], ['look', 1.2, 1.2], ['look', 1.15, 1.15],
    ]);
    c.dispose();
  });

  it('a scaled figure is handed to the view at its ObjScale, and the retail camera scales with it (the body frames exactly as unscaled)', async () => {
    const plain = await makeKit();
    plain.show({ heritage: 9 });
    plain.frames.step();
    const scaled = await makeKit();
    scaled.show({ heritage: 9, objScale: 1.2 });
    scaled.frames.step();
    expect(plain.view.figures.at(-1)!.objScale).toBe(1);
    expect(scaled.view.figures.at(-1)!.objScale).toBe(1.2);
    const out = appearanceZoomedOutCamera(9);
    expect(plain.view.cameras.at(-1)).toEqual([out[0], out[1], out[2]]);
    for (let i = 0; i < 3; i++) expect(scaled.view.cameras.at(-1)![i]).toBeCloseTo(out[i] * 1.2, 12);
    // The zoomed-in face camera too.
    plain.kit.zoom(10); scaled.kit.zoom(10);
    for (let i = 0; i < 200 && (plain.frames.pending.size || scaled.frames.pending.size); i++) { plain.frames.step(); scaled.frames.step(); }
    const inn = appearanceZoomedInCamera(9);
    for (let i = 0; i < 3; i++) {
      expect(plain.view.cameras.at(-1)![i]).toBeCloseTo(inn[i], 9);
      expect(scaled.view.cameras.at(-1)![i]).toBeCloseTo(inn[i] * 1.2, 9);
    }
    // The next figure (unscaled) is drawn at 1 again.
    scaled.show({ heritage: 1 });
    expect(scaled.view.figures.at(-1)!.objScale).toBe(1);
    plain.kit.dispose(); scaled.kit.dispose();
  });
});

const datPresent = existsSync(DAT_PATHS.portal);

describe.skipIf(!datPresent)('front door preview: the Empyrean eye glow is asked for as the world asks (needs DAT files)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let dat: any;

  beforeAll(async () => {
    const { DatSetupModels } = await import('../packages/renderer/src/dreamweave/frontdoor/preview/figure.js');
    const { ClothingTables } = await import('../packages/renderer/src/models/ClothingTables.js');
    const { AppearanceManager } = await import('../packages/renderer/src/models/AppearanceManager.js');
    const { CharacterModelBuilder } = await import('../packages/renderer/src/models/CharacterModelBuilder.js');
    const db = openDat(DAT_PATHS.portal);
    const setups = new DatSetupModels(db);
    const builder = new CharacterModelBuilder(db, setups, new ClothingTables(db), new AppearanceManager(db));
    dat = { db, setups, builder, setupDefaultScript: (id: number) => setups.loadSetupModel(id)?.defaultScript };
  }, 120_000);

  for (const [gender, setupId, script, scale] of [[1, 0x02001a16, 0x33001285, 120], [2, 0x02001a10, 0x33001284, 115]] as const) {
    it(`Empyrean ${gender === 1 ? 'male' : 'female'}: setup 0x${setupId.toString(16)} plays 0x${script.toString(16)}, scale ${scale}; two eye emitters on the head part at the hook offsets, the figure at the ObjScale`, async () => {
      const sex = dat.builder.getSexCG(9, gender);
      expect(sex.setupId >>> 0).toBe(setupId);
      expect(sex.scale).toBe(scale);
      expect(dat.setupDefaultScript(setupId)).toBe(script);
      const k = await makeKit(() => createPreviewEffects({ db: dat.db, setupDefaultScript: dat.setupDefaultScript }));
      k.show({ figure: { setupId }, heritage: 9, gender, setupId, objScale: sexObjScale(sex) });
      k.frames.step();
      expect(k.view.figures.at(-1)).toMatchObject({ setupId, objScale: scale / 100 });
      // The two eyes: emitter 0x320009E3 on the head part (16), at the script's own offsets (the part's unscaled frame).
      expect(k.view.starts.map((s) => [s.id, s.part])).toEqual([[0x320009e3, 16], [0x320009e3, 16]]);
      const hookZ = gender === 1 ? 0.138 : 0.128;
      for (const s of k.view.starts) expect(s.offset!.z).toBeCloseTo(hookZ, 3);
      expect(Math.abs(k.view.starts[0].offset!.x)).toBeCloseTo(Math.abs(k.view.starts[1].offset!.x), 6);
      k.kit.dispose();
    });
  }
});
