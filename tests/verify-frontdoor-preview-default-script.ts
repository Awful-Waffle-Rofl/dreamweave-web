/**
 * DreamWeave front door preview: the figure's Setup DefaultScript plays
 * (preview/effects.ts). The Umbraen body is drawn partly by it: Setups
 * 0x0200196F (male) / 0x02001970 (female) have invisible leg parts
 * (GfxObj 0x010001EC) and their DefaultScript 0x33001256 hangs particle
 * emitters on the pelvis (0x320009D0, the smoke lower half) and the head
 * (0x320009CE / 0x320009CF, the eyes). The preview never played it, so the
 * Umbraen doll ended at the waist (owner report, 2026-11-29).
 *
 * The runner block drives the three-free script runner over synthetic PhysicsScripts (CreateParticle,
 * Stop, Destroy, CallPES ordering) against a recording view. The kit block drives the kit through its
 * seams with a fake effects player (no WebGL, no DATs). The DAT block plays the real Umbraen script
 * through the runner into a recording view.
 */
import { describe, expect, it, beforeAll, vi } from 'vitest';
import { existsSync } from 'node:fs';
import {
  createCharacterPreview, EFFECTS_FRAME_MS, type FrameScheduler, type PreviewAnimator,
} from '../packages/renderer/src/dreamweave/frontdoor/preview/kit.js';
import { PreviewController } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { createPreviewEffects, type EffectsView, type PreviewEffects } from '../packages/renderer/src/dreamweave/frontdoor/preview/effects.js';
import type { PreviewStage } from '../packages/renderer/src/dreamweave/frontdoor/preview/stage.js';
import type { CreatureView } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';

function fakeCanvas() {
  const c = new EventTarget() as EventTarget & Record<string, unknown>;
  Object.assign(c, { width: 300, height: 150, clientWidth: 300, clientHeight: 150, style: {}, parentElement: null, setPointerCapture: () => undefined });
  return c;
}

function fakeFrames() {
  const pending = new Map<number, (now: number) => void>();
  let next = 1, now = 0;
  const sched: FrameScheduler = {
    request: (cb) => { const id = next++; pending.set(id, cb); return id; },
    cancel: (id) => { pending.delete(id); },
  };
  return { sched, pending, step() { now += 16; const cbs = [...pending.values()]; pending.clear(); for (const cb of cbs) cb(now); } };
}

/** An animator that never plays (only the effects keep the loop running). */
const stillAnimator: PreviewAnimator = {
  bindHeritage: () => undefined, frames: () => [], start: () => true, stop: () => true, update: () => false, playing: false, currentMode: 'idle', dispose: () => undefined,
};

/** A recording effects player: live while it has an attached view and `live` is set. */
function fakeEffects() {
  const e = {
    attached: [] as Array<[unknown, number]>,
    detaches: 0,
    updates: [] as number[],
    live: true,
    disposed: 0,
    current: null as unknown,
    attach(view: unknown, setupId: number) { e.attached.push([view, setupId]); e.current = view; return true; },
    detach() { e.detaches++; e.current = null; },
    started: () => [] as never[],
    update(dt: number) { e.updates.push(dt); return e.live && e.current !== null; },
    dispose() { e.disposed++; },
  };
  return e;
}

/** A view that counts its draws. */
function fakeView() {
  const v = {
    draws: 0, steps: 0,
    setFigure: () => true, attachItem: () => true, setPose: () => true, setCamera: () => undefined, setLight: () => undefined, setPartLighting: () => true,
    draw: () => { v.draws++; return true; }, stepParticles: () => { v.steps++; },
    startEmitter: () => 0, stopEmitter: () => true, destroyEmitter: () => true, emitterLive: () => false,
    closed: false, close: () => undefined,
  };
  return v;
}

async function make() {
  const canvas = fakeCanvas();
  const view = fakeView();
  const stage: PreviewStage = { open: () => view as unknown as CreatureView, lost: false, dispose: () => undefined };
  const frames = fakeFrames();
  const effects = fakeEffects();
  let show!: (f: unknown) => unknown;
  const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
    fetch: vi.fn(), env: { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false },
    frames: frames.sched, ResizeObserver: null, devicePixelRatio: () => 1,
    createStage: () => Promise.resolve(stage),
    createAnimator: () => stillAnimator,
    createEffects: () => effects as PreviewEffects,
    createController: (figures, s, env) => { show = s as never; return new PreviewController(figures, s, env); },
  });
  await kit.debug.ready;
  frames.step(); // the first frame, then idle
  return { view, frames, effects, kit, show: (f: Partial<{ setupId: number }> = {}) => show({ figure: { setupId: 1 }, held: [], heritage: 5, gender: 1, kind: 'appearance', ...f }) as { ok: boolean }, canvas };
}

/** A recording view for the real runner: an emitter is live until stopped or destroyed. */
function recordingView() {
  const starts: Array<{ id: number; part: number; offset: unknown; h: number }> = [];
  const live = new Set<number>();
  const log: string[] = [];
  let next = 1;
  const v: EffectsView & { starts: typeof starts; live: Set<number>; log: string[] } = {
    starts, live, log,
    startEmitter(id, part, offset) { const h = next++; starts.push({ id, part, offset, h }); live.add(h); log.push(`start ${id.toString(16)}`); return h; },
    stopEmitter(h) { live.delete(h); log.push(`stop ${h}`); return true; },
    destroyEmitter(h) { live.delete(h); log.push(`destroy ${h}`); return true; },
    emitterLive(h) { return live.has(h); },
  };
  return v;
}

/** A synthetic PhysicsScript file body: hooks as `[time, kind, ...args]`. */
type StepSpec =
  | { t: number; create: { info: number; part: number; id: number; at?: [number, number, number] } }
  | { t: number; stop: number }
  | { t: number; destroy: number }
  | { t: number; pes: number; pause: number }
  | { t: number; sound: number };
function scriptBytes(id: number, steps: StepSpec[]): ArrayBuffer {
  const size = 8 + steps.reduce((n, s) => n + 8 + 8 + ('create' in s ? 4 + 4 + 28 + 4 : 'pes' in s ? 8 : 4), 0);
  const b = new DataView(new ArrayBuffer(size));
  let o = 0;
  const u32 = (v: number) => { b.setUint32(o, v >>> 0, true); o += 4; };
  const i32 = (v: number) => { b.setInt32(o, v, true); o += 4; };
  const f32 = (v: number) => { b.setFloat32(o, v, true); o += 4; };
  u32(id); u32(steps.length);
  for (const s of steps) {
    b.setFloat64(o, s.t, true); o += 8;
    if ('create' in s) {
      u32(13); i32(0); u32(s.create.info); u32(s.create.part);
      const at = s.create.at ?? [0, 0, 0];
      f32(at[0]); f32(at[1]); f32(at[2]); f32(1); f32(0); f32(0); f32(0);
      u32(s.create.id);
    } else if ('stop' in s) { u32(15); i32(0); u32(s.stop); }
    else if ('destroy' in s) { u32(14); i32(0); u32(s.destroy); }
    else if ('pes' in s) { u32(19); i32(0); u32(s.pes); f32(s.pause); }
    else { u32(1); i32(0); u32(s.sound); }
  }
  return b.buffer;
}

function runner(scripts: Record<number, StepSpec[]>, rollDice?: (max: number) => number) {
  const db = { getFileData: (id: number) => (scripts[id >>> 0] ? scriptBytes(id >>> 0, scripts[id >>> 0]) : null) };
  return createPreviewEffects({ db, setupDefaultScript: (setupId) => (setupId === 7 ? 0x33000001 : undefined), rollDice });
}

describe('front door preview effects: the DefaultScript runner (synthetic scripts)', () => {
  it('time-zero CreateParticle hooks run on attach, later ones at their time; a whole-object part is -1 and the offset is the hook\'s', () => {
    const fx = runner({ 0x33000001: [
      { t: 0, create: { info: 0x32000001, part: 3, id: 0, at: [0.5, 1, 2] } },
      { t: 0.5, create: { info: 0x32000002, part: 0xffffffff, id: 0 } },
    ] });
    const v = recordingView();
    expect(fx.attach(v, 7)).toBe(true);
    expect(v.starts.map((s) => [s.id, s.part])).toEqual([[0x32000001, 3]]);
    expect(v.starts[0].offset).toEqual({ x: 0.5, y: 1, z: 2 });
    expect(fx.update(0.4)).toBe(true);
    expect(v.starts).toHaveLength(1);
    expect(fx.update(0.2)).toBe(true);
    expect(v.starts.map((s) => [s.id, s.part])).toEqual([[0x32000001, 3], [0x32000002, -1]]);
    fx.dispose();
  });

  it('a non-zero emitter id replaces the emitter holding it; Stop and Destroy address it by id', () => {
    const fx = runner({ 0x33000001: [
      { t: 0, create: { info: 0x32000001, part: 0, id: 5 } },
      { t: 0.1, create: { info: 0x32000002, part: 0, id: 5 } },
      { t: 0.2, stop: 5 },
      { t: 0.3, create: { info: 0x32000003, part: 0, id: 6 } },
      { t: 0.4, destroy: 6 },
    ] });
    const v = recordingView();
    fx.attach(v, 7);
    fx.update(0.15);
    expect(v.log).toEqual(['start 32000001', 'destroy 1', 'start 32000002']);
    fx.update(0.1);
    expect(v.log.at(-1)).toBe('stop 2');
    fx.update(0.1);
    fx.update(0.1);
    expect(v.log.slice(-2)).toEqual(['start 32000003', 'destroy 3']);
    expect(v.live.size).toBe(0);
    expect(fx.update(0.1)).toBe(false); // nothing live, no script left
    fx.dispose();
  });

  it('CallPES plays the nested script after RollDice(0, pause); a pause under F_EPSILON plays it at once', () => {
    const rolls: number[] = [];
    const fx = runner({
      0x33000001: [{ t: 0, pes: 0x33000002, pause: 1 }, { t: 0, pes: 0x33000003, pause: 0.0001 }],
      0x33000002: [{ t: 0, create: { info: 0x32000002, part: 0, id: 0 } }],
      0x33000003: [{ t: 0, create: { info: 0x32000003, part: 0, id: 0 } }],
    }, (max) => { rolls.push(max); return max / 2; });
    const v = recordingView();
    fx.attach(v, 7);
    expect(rolls).toEqual([1]); // only the real pause is rolled
    expect(v.starts.map((s) => s.id)).toEqual([0x32000003]);
    fx.update(0.4);
    expect(v.starts).toHaveLength(1);
    fx.update(0.2);
    expect(v.starts.map((s) => s.id)).toEqual([0x32000003, 0x32000002]);
    fx.dispose();
  });

  it('a script that calls itself with no pause stops at the hook budget instead of spinning', () => {
    const fx = runner({ 0x33000001: [{ t: 0, pes: 0x33000001, pause: 0 }] });
    const v = recordingView();
    expect(fx.attach(v, 7)).toBe(true); // returns (bounded)
    fx.dispose();
  });

  it('a setup with no default script, a missing script and a hook the doll cannot show all do nothing; detach forgets the view', () => {
    const fx = runner({ 0x33000001: [{ t: 0, sound: 0x0a000001 }] });
    const v = recordingView();
    expect(fx.attach(v, 9)).toBe(false); // no script for the setup
    expect(fx.attach(v, 7)).toBe(true); // a Sound hook: nothing starts, nothing throws
    expect(v.starts).toEqual([]);
    expect(createPreviewEffects({ db: { getFileData: () => null }, setupDefaultScript: () => 0x33000009 }).attach(v, 7)).toBe(false);
    fx.detach();
    expect(fx.update(0.1)).toBe(false);
    fx.dispose();
    expect(fx.attach(v, 7)).toBe(false);
  });
});

describe('front door preview: the figure plays its Setup DefaultScript', () => {
  it('a shown figure starts its setup\'s default script, on the view the kit draws', async () => {
    const { effects, show, kit, view } = await make();
    show({ setupId: 0x0200196f });
    expect(effects.attached).toEqual([[view, 0x0200196f]]);
    kit.dispose();
  });

  it('keeps the loop running while the effects are live, and idles when they are not', async () => {
    const { effects, frames, show, kit } = await make();
    show({ setupId: 0x0200196f });
    for (let i = 0; i < 20; i++) {
      expect(frames.pending.size, `frame ${i}`).toBe(1);
      frames.step();
    }
    expect(effects.updates.length).toBeGreaterThanOrEqual(20); // the emitters advance every frame
    effects.live = false;
    frames.step();
    expect(frames.pending.size).toBe(0);
    kit.dispose();
  });

  it('effects alone redraw at about 30 fps, not every 16 ms frame; each drawn frame steps the view\'s particles', async () => {
    const { frames, view, show, kit } = await make();
    show({ setupId: 0x0200196f });
    frames.step(); // the new figure's own draw
    const before = view.draws;
    const stepsBefore = view.steps;
    for (let i = 0; i < 60; i++) frames.step(); // 960 ms of 16 ms frames
    const drawn = view.draws - before;
    expect(EFFECTS_FRAME_MS).toBeGreaterThan(16);
    expect(drawn).toBeGreaterThanOrEqual(28);
    expect(drawn).toBeLessThanOrEqual(31);
    expect(view.steps - stepsBefore).toBe(drawn);
    kit.dispose();
  });

  it('the frame the effects end on is drawn, even inside the frame cap (a finite script\'s last particles go)', async () => {
    const { effects, frames, view, show, kit } = await make();
    show({ setupId: 0x0200196f });
    frames.step(); // drawn: the new figure
    const before = view.draws;
    effects.live = false; // the script ends 16 ms later, inside EFFECTS_FRAME_MS
    frames.step();
    expect(view.draws).toBe(before + 1);
    expect(frames.pending.size).toBe(0);
    kit.dispose();
  });

  it('a replaced figure\'s effects stop with it; dispose stops the last and frees the player', async () => {
    const { effects, show, kit } = await make();
    show({ setupId: 0x0200196f });
    const d0 = effects.detaches;
    show({ setupId: 0x02001970 });
    expect(effects.detaches).toBeGreaterThan(d0);
    expect(effects.attached.map(([, id]) => id)).toEqual([0x0200196f, 0x02001970]);
    kit.dispose();
    expect(effects.current).toBeNull();
    expect(effects.disposed).toBe(1);
  });

  it('a figure without a setup id plays nothing', async () => {
    const { effects, show, kit } = await make();
    show({ setupId: undefined });
    expect(effects.attached).toEqual([]);
    kit.dispose();
  });
});

const datPresent = existsSync(DAT_PATHS.portal);

describe.skipIf(!datPresent)('front door preview: the Umbraen smoke body (needs DAT files)', () => {
  let setupId: number;
  let defaultScript: number | undefined;
  let partCount: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let dat: any;

  beforeAll(async () => {
    const { DatSetupModels, defaultAppearanceFor } = await import('../packages/renderer/src/dreamweave/frontdoor/preview/figure.js');
    const { CharacterModelBuilder } = await import('../packages/renderer/src/models/CharacterModelBuilder.js');
    const { ClothingTables } = await import('../packages/renderer/src/models/ClothingTables.js');
    const { AppearanceManager } = await import('../packages/renderer/src/models/AppearanceManager.js');
    const db = openDat(DAT_PATHS.portal);
    const setups = new DatSetupModels(db);
    const builder = new CharacterModelBuilder(db, setups, new ClothingTables(db), new AppearanceManager(db));
    const sex = builder.getSexCG(5 as never, 1 as never)!;
    setupId = sex.setupId;
    defaultScript = setups.loadSetupModel(setupId)?.defaultScript;
    partCount = setups.loadSetupModel(setupId)?.parts.length ?? 0;
    void defaultAppearanceFor;
    dat = { db, setups, setupDefaultScript: (id: number) => setups.loadSetupModel(id)?.defaultScript };
  }, 120_000);

  it('the Umbraen male setup is 0x0200196F with DefaultScript 0x33001256', () => {
    expect(setupId).toBe(0x0200196f);
    expect(defaultScript).toBe(0x33001256);
  });

  it('attaching starts its five emitters on the pelvis and head parts; they last, and detaching stops asking', () => {
    const fx = createPreviewEffects({ db: dat.db, setupDefaultScript: dat.setupDefaultScript });
    const v = recordingView();
    expect(fx.attach(v, setupId)).toBe(true);
    // 2 x 0x320009CF, 2 x 0x320009CE (eyes), 1 x 0x320009D0 (pelvis smoke): started by attach itself, before any update.
    expect(v.starts.map((s) => s.id).sort()).toEqual([0x320009ce, 0x320009ce, 0x320009cf, 0x320009cf, 0x320009d0]);
    for (const s of v.starts) expect(s.part === -1 || (s.part >= 0 && s.part < partCount), `part ${s.part} of ${partCount}`).toBe(true);
    for (let i = 0; i < 30; i++) expect(fx.update(1 / 30)).toBe(true);
    expect(v.starts).toHaveLength(5);
    // Still live seconds later: the smoke is a standing emitter, not a burst.
    for (let i = 0; i < 90; i++) fx.update(1 / 30);
    expect(v.live.size).toBe(5);
    fx.detach();
    expect(fx.update(1 / 30)).toBe(false);
    fx.dispose();
  });

  it('100 rounds of attach / update / detach start five emitters each and keep nothing', () => {
    const fx = createPreviewEffects({ db: dat.db, setupDefaultScript: dat.setupDefaultScript });
    for (let round = 0; round < 100; round++) {
      const v = recordingView();
      expect(fx.attach(v, setupId)).toBe(true);
      for (let i = 0; i < 5; i++) fx.update(1 / 30);
      expect(v.starts, `round ${round}`).toHaveLength(5);
      fx.detach();
      expect(fx.update(1 / 30)).toBe(false);
    }
    fx.dispose();
  });

  it('a solid-colour emitter still plays: Setup 0x02000BA6 (script 0x33000453, emitter 0x320002C2)', () => {
    expect(dat.setupDefaultScript(0x02000ba6)).toBe(0x33000453);
    const fx = createPreviewEffects({ db: dat.db, setupDefaultScript: dat.setupDefaultScript });
    const v = recordingView();
    expect(fx.attach(v, 0x02000ba6)).toBe(true);
    expect(v.starts.map((s) => s.id)).toEqual([0x320002c2]);
    expect(fx.update(1 / 30)).toBe(true);
    fx.dispose();
  });
});

describe('front door preview kit with the real script runner: what a replaced or refused figure leaves behind', () => {
  /** A kit over the REAL runner (synthetic scripts) and a view that records every emitter call; `refuse` makes the next setFigure answer false. */
  async function makeReal(scripts: Record<number, StepSpec[]>) {
    const canvas = fakeCanvas();
    const rec = recordingView();
    const view = Object.assign(fakeView(), { refuse: false }, rec) as unknown as ReturnType<typeof fakeView> & typeof rec & { refuse: boolean };
    view.setFigure = (() => !view.refuse) as never;
    const stage: PreviewStage = { open: () => view as unknown as CreatureView, lost: false, dispose: () => undefined };
    const frames = fakeFrames();
    const effects = runner(scripts);
    let show!: (f: unknown) => unknown;
    const kit = createCharacterPreview(canvas as unknown as HTMLCanvasElement, {
      fetch: vi.fn(), env: { setTimer: () => 0, clearTimer: () => undefined, intentAllowed: () => false },
      frames: frames.sched, ResizeObserver: null, devicePixelRatio: () => 1,
      createStage: () => Promise.resolve(stage),
      createAnimator: () => stillAnimator,
      createEffects: () => effects,
      createController: (figures, s, env) => { show = s as never; return new PreviewController(figures, s, env); },
    });
    await kit.debug.ready;
    frames.step();
    const showFig = (setupId: number) => show({ figure: { setupId }, held: [], heritage: 5, gender: 1, kind: 'appearance', setupId }) as { ok: boolean };
    return { kit, view, frames, effects, showFig };
  }

  const SCRIPT = { 0x33000001: [{ t: 0, create: { info: 0x32000001, part: 3, id: 0 } }, { t: 0.5, create: { info: 0x32000002, part: 3, id: 0 } }] as StepSpec[] };

  it('a replaced figure takes its script with it: a hook the old script had still pending never fires on the new figure', async () => {
    const { kit, view, frames, showFig } = await makeReal(SCRIPT);
    expect(showFig(7).ok).toBe(true);
    expect(view.starts.map((s) => s.id)).toEqual([0x32000001]); // the time-zero hook; the 0.5 s one is pending
    expect(showFig(8).ok).toBe(true); // a figure with no script
    for (let i = 0; i < 60; i++) frames.step(); // a second of frames
    expect(view.starts.map((s) => s.id)).toEqual([0x32000001]); // the pending hook did not fire on the new figure
    kit.dispose();
  });

  it('a figure the view refuses leaves the previous figure and its script running: the doll keeps drawing and the pending hook still fires', async () => {
    const { kit, view, frames, showFig } = await makeReal(SCRIPT);
    expect(showFig(7).ok).toBe(true);
    const draws = view.draws;
    view.refuse = true;
    expect(showFig(8).ok).toBe(false);
    for (let i = 0; i < 60; i++) frames.step();
    expect(view.draws).toBeGreaterThan(draws); // still drawn: not frozen, not blank
    expect(view.starts.map((s) => s.id)).toEqual([0x32000001, 0x32000002]); // the old script ran on
    view.refuse = false;
    expect(showFig(8).ok).toBe(true); // and a later good show replaces it normally
    kit.dispose();
  });
});
