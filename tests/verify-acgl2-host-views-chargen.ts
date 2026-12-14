/**
 * The chargen appearance and summary views and the barber draw through acgl2's creature views (A4.8c.5): what the viewport receives (the look, the pose, the
 * camera, the light), the frames per animator tick, every way a refused view leaves its canvas empty (there is no other draw), and the allocation of the 30 fps loop. The real `GameUI`
 * chargen draw and the real `barberPreviewRenderer` run over the real `CreatureViewsHost`; only the viewport behind it is a recording fake.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import {
  CreatureViewsHost,
  type Acgl2ViewKnobs, type Acgl2ViewportLike, type CreatureViewHostDeps,
} from '../packages/renderer/src/dreamweave/acgl2/creatureViews.ts';
import { lookToFigure } from '../packages/renderer/src/ui/CharacterLookFigure.ts';
import type { CharacterLook } from '../packages/renderer/src/models/CharacterModelBuilder.ts';
import { noteDatMiss, noteDatMissResolved, DAT_ARRIVAL_COALESCE_MS } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { CONTROL_MIN_BYTES_PER_FRAME, allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1568, innerHeight: 775 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

const LOOK: CharacterLook = {
  setupId: 0x02000001,
  partChanges: new Map([[1, 0x01000011], [3, 0x01000033]]),
  perPartTextureOverrides: new Map([[1, new Map([[0x08000001, 0x08000002]])]]),
  paletteColors: [0xff112233, 0xff445566],
};

const LOOK_B: CharacterLook = { ...LOOK, partChanges: new Map([[2, 0x01000077]]) };

interface Rig {
  host: CreatureViewsHost;
  log: string[];
  state: { knobs: Acgl2ViewKnobs; readOk: boolean; complete: boolean; opens: number; placeOk: boolean };
  created: Array<Record<string, unknown>>;
  dressed: unknown[];
  framesSeen: unknown[];
  canvas: () => HTMLCanvasElement;
}

/** `quiet` records nothing per call (the allocation probe measures the caller, not a log). */
function rig(quiet = false): Rig {
  const log: string[] = [];
  const created: Array<Record<string, unknown>> = [];
  const dressed: unknown[] = [];
  const framesSeen: unknown[] = [];
  const state: Rig['state'] = { knobs: { paperdoll: true, examine: true, chargen: true, barber: true }, readOk: true, complete: true, opens: 0, placeOk: true };
  const target = {};
  const vp: Acgl2ViewportLike = {
    objects: {
      create: (init) => { if (!quiet) created.push(init as unknown as Record<string, unknown>); if (!quiet) log.push('create'); return 7; },
      remove: (h) => { if (!quiet) log.push(`remove ${h}`); return true; },
      setTranslucency: () => true, setLuminosity: () => true, setDiffuse: () => true,
    },
    setCamera: (pos, roll) => { if (!quiet) log.push(`camera ${pos.join(',')} ${roll}`); },
    setLight: (dir, i) => { if (!quiet) log.push(`light ${dir.join(',')} ${i}`); },
    placeAtOrigin: (_h, heading, frames) => { if (!quiet) { framesSeen.push(frames ?? null); log.push(`place ${heading.toFixed(4)} ${frames ? 'frames' : 'rest'}`); } return state.placeOk; },
    offscreen: () => ({ target, read: () => state.readOk }),
    render: () => null,
    dispose: () => { if (!quiet) log.push('dispose'); },
  };
  const instance = {
    viewports: { create: () => { state.opens++; if (!quiet) log.push('viewport'); return vp; } },
    appearance: { set: (_h: number, input: unknown) => { if (!quiet) dressed.push(input); return true; }, complete: () => state.complete },
    invalidateGlState: () => {},
  };
  const deps: CreatureViewHostDeps = {
    instance: () => instance as never,
    wanted: () => true,
    contextLost: () => false,
    knobs: () => state.knobs,
    disableViews: () => { const k = state.knobs; k.paperdoll = k.examine = k.chargen = k.barber = false; },
    resetState: () => {},
    log: () => {},
  };
  const ctx = { createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }), putImageData: () => { if (!quiet) log.push('put'); }, clearRect: () => { if (!quiet) log.push('clear'); } };
  const canvas = (): HTMLCanvasElement => ({ width: 32, height: 24, isConnected: true, getContext: () => ctx }) as unknown as HTMLCanvasElement;
  return { host: new CreatureViewsHost(deps), log, state, created, dressed, framesSeen, canvas };
}

const CAM = { position: [0.1, 1.7, -0.65] as [number, number, number], target: [0.1, 1.7, 0.35] as [number, number, number], fov: 45, yaw: Math.PI };
const POSE = [{ origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }];

describe('GameUI chargen views through acgl2', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUICtor: any;
  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    if (typeof g.requestAnimationFrame !== 'function') { g.requestAnimationFrame = () => 0; g.cancelAnimationFrame = () => {}; }
    GameUICtor = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
  });
  afterAll(() => restoreDomGlobals(DOM_GLOBALS, saved));

  function makeUI(r: Rig, opts: { frames?: unknown[]; missing?: { on: boolean }; look?: { cur: CharacterLook } } = {}) {
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUICtor(container);
    const calls = { look: 0, model: 0 };
    const builder = {
      buildCharacterLook: () => { calls.look++; if (opts.missing?.on) noteDatMiss(); return opts.look?.cur ?? LOOK; },
      buildCharacterModel: () => { calls.model++; return null; },
      getSexCG: () => null,
    };
    ui.uiHost = { characterModelBuilder: builder, creatureViews: r.host };
    const frames = opts.frames ?? POSE;
    const binds: unknown[] = [];
    const bindHeritages: unknown[] = [];
    const animator = { bindHeritage(h: unknown) { binds.push(h); bindHeritages.push(h); }, clear() {}, dispose() {}, start: () => true, stop: () => true, update: () => true, frames: () => frames, currentMode: 'idle', playing: false };
    ui.chargenViewAnimator = animator;
    ui.chargenSummaryAnimator = animator;
    return { ui, calls, animator, binds, bindHeritages };
  }
  const anim = { view: 'appearance' as const, idle: true, key: 'appearance:0' };

  it('the figure that reaches the viewport is buildCharacterLook\'s output, with the camera, light and heading of the page, and no three.js model is built', () => {
    const r = rig();
    const { ui, calls } = makeUI(r);
    ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
    expect(calls).toEqual({ look: 1, model: 0 });
    expect(r.created[0]).toMatchObject({ setupId: LOOK.setupId, physicsState: 0 });
    expect(r.created[0].desc).toEqual({ animPartChanges: [{ partIndex: 1, partId: 0x01000011 }, { partIndex: 3, partId: 0x01000033 }] });
    expect(r.dressed).toEqual([{ perPartTextureOverrides: LOOK.perPartTextureOverrides, paletteColors: LOOK.paletteColors }]);
    // three.js axes (x, z, y) -> AC axes (x, y, z); the yaw in degrees
    expect(r.log).toContain('camera 0.1,-0.65,1.7 0');
    expect(r.log).toContain('light 0.3,1.9,0.65 2');
    expect(r.log).toContain('place 180.0000 frames');
  });

  it('every animator tick poses the figure with the animator\'s frames (a redraw without a rebuild): one view, no second look build', () => {
    const r = rig();
    const { ui, calls } = makeUI(r);
    ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
    const second = [{ origin: { x: 1, y: 2, z: 3 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }];
    ui.chargenViewAnimator.frames = () => second;
    for (let i = 0; i < 3; i++) ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
    expect(calls.look).toBe(1);
    expect(r.state.opens).toBe(1);
    expect(r.framesSeen).toHaveLength(4);
    expect(r.framesSeen[0]).toBe(POSE);
    expect(r.framesSeen.slice(1).every((f) => f === second)).toBe(true);
    expect(r.log.filter((x) => x.startsWith('create'))).toHaveLength(1);
  });

  it('an animator with nothing on the sequence poses the placement frame (no frames)', () => {
    const r = rig();
    const { ui } = makeUI(r, { frames: [] });
    ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
    expect(r.log).toContain('place 180.0000 rest');
  });

  it('a rebuild (another face) replaces the figure; the appearance and summary canvases get one view each; the session end closes both', () => {
    const r = rig();
    const { ui, calls } = makeUI(r);
    ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
    ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
    expect(calls.look).toBe(2);
    expect(r.log.filter((x) => x === 'create')).toHaveLength(2);
    expect(r.log).toContain('remove 7'); // the first figure went when the second came
    ui.renderChargenModelInto(r.canvas(), true, CAM, { view: 'summary', idle: true, key: 'summary' });
    expect(r.state.opens).toBe(2);
    r.log.length = 0;
    ui.endChargenSession();
    expect(r.log.filter((x) => x === 'dispose')).toHaveLength(2);
  });

  describe('a refused view leaves the canvas empty (no other draw)', () => {
    it.each([
      ['the knob is off (open answers null)', (r: Rig) => { r.state.knobs.chargen = false; }],
      ['the figure dresses only in part', (r: Rig) => { r.state.complete = false; }],
      ['the readback fails (a lost context)', (r: Rig) => { r.state.readOk = false; }],
    ])('%s', (_why, apply) => {
      const r = rig();
      apply(r);
      const { ui, calls } = makeUI(r);
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      expect(calls.model).toBe(0); // no three.js model is built
      expect(r.log).toContain('clear'); // the canvas was emptied
      if (r.state.knobs.chargen === false) expect(r.state.opens).toBe(0);
    });

    it('no creature views on the host: the canvas is emptied and nothing else happens', () => {
      const r = rig();
      const { ui, calls } = makeUI(r);
      ui.uiHost.creatureViews = undefined;
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      expect(calls).toEqual({ look: 0, model: 0 });
      expect(r.log).toContain('clear');
      expect(r.state.opens).toBe(0);
    });

    it('a view that closed (a fault) is asked for again by the reopen rule, and the figure comes back on the new one', () => {
      const r = rig();
      const { ui } = makeUI(r);
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      ui.chargenAcgl.appearance.view.close();
      r.log.length = 0;
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      expect(r.state.opens).toBe(2);
      expect(r.log.filter((x) => x === 'create')).toHaveLength(1);
    });
  });

  describe('the view going away under the caller, and the teardown paths', () => {
    it('a refused figure (a partial dress) is offered again later, at most once per 30 ticks, with no new viewport and no look rebuild', () => {
      const r = rig();
      r.state.complete = false;
      const { ui, calls } = makeUI(r);
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      for (let i = 0; i < 89; i++) ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      const offers = r.log.filter((x) => x === 'create').length;
      expect(offers).toBeGreaterThanOrEqual(3); // offered again, not once for ever
      expect(offers).toBeLessThanOrEqual(4); // 90 ticks: the first, then one per 31
      expect(calls.look).toBe(1);
      expect(calls.model).toBe(0); // nothing is ever built for three.js
      r.state.complete = true;
      r.log.length = 0;
      for (let i = 0; i < 31 && !r.log.includes('put'); i++) ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      expect(r.log).toContain('put'); // acgl2 draws it once an offer lands
      expect(r.state.opens).toBe(1);
    });

    it('the animator binds its heritage once when acgl2 takes the figure, and a failed pose and its recovery do not bind again', () => {
      const r = rig();
      const { ui, binds } = makeUI(r);
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      expect(binds).toHaveLength(1);
      r.state.placeOk = false;
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      r.state.placeOk = true;
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      expect(binds).toHaveLength(1);
    });

    it('a new look is offered at once even while a refusal is being throttled (the retry counter resets with the look)', () => {
      const r = rig();
      r.state.complete = false;
      const look = { cur: LOOK };
      const { ui } = makeUI(r, { look });
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      for (let i = 0; i < 5; i++) ui.renderChargenModelInto(r.canvas(), false, CAM, anim); // refused, 25 ticks of throttle left
      r.state.complete = true;
      look.cur = LOOK_B;
      r.log.length = 0;
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim); // the new look arrives on this very call
      expect(r.log).toContain('put');
      expect(r.created[r.created.length - 1].desc).toEqual({ animPartChanges: [{ partIndex: 2, partId: 0x01000077 }] });
    });

    it('a reopened view is offered the figure at once even while a refusal is being throttled (the retry counter resets with the reopen)', () => {
      const r = rig();
      r.state.complete = false;
      const { ui } = makeUI(r);
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      for (let i = 0; i < 5; i++) ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      r.state.complete = true;
      r.host.closeAll(true);
      r.log.length = 0;
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim); // reopens and offers on this call
      expect(r.state.opens).toBe(2);
      expect(r.log).toContain('put');
    });

    it('a second figure rebinds the animator, with the heritage then in force (a heritage change is followed)', () => {
      const r = rig();
      const look = { cur: LOOK };
      const { ui, binds, bindHeritages } = makeUI(r, { look });
      const first = ui.wizard.heritage;
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      expect(binds).toHaveLength(1);
      expect(bindHeritages[0]).toBe(first);
      ui.wizard.heritage = first === 2 ? 3 : 2;
      look.cur = LOOK_B;
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      expect(binds).toHaveLength(2);
      expect(bindHeritages[1]).toBe(ui.wizard.heritage);
    });

    it('a look still held when the session ends is dropped: the files arriving later do not bring it back', async () => {
      const r = rig();
      const missing = { on: true };
      const { ui, calls } = makeUI(r, { missing });
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      expect(ui.chargenAcgl.appearance.look).toBeNull(); // the build missed: held
      expect(r.state.opens).toBe(1);
      ui.endChargenSession();
      missing.on = false;
      noteDatMissResolved();
      await new Promise((res) => setTimeout(res, DAT_ARRIVAL_COALESCE_MS + 50));
      expect(ui.chargenAcgl.appearance.look).toBeNull();
      expect(calls.look).toBe(1);
    });

    it('a barber page open at a session reset or a logoff (closeAllPanels, showCharacterSelect) gives its view back', async () => {
      const { BarberPanel, barberPreviewRenderer } = await import('../packages/renderer/src/ui/BarberPanel.js');
      for (const leave of ['closeAllPanels', 'showCharacterSelect'] as const) {
        const r = rig();
        const { ui } = makeUI(r);
        const draw = barberPreviewRenderer({ characterModelBuilder: ui.uiHost.characterModelBuilder, creatureViews: r.host } as never);
        draw(r.canvas(), { viewRevision: 1, view: { heading: 180 }, heritage: 1, gender: 1, appearanceInfo: () => ({}), previewSetupId: 0, camera: [0, -0.65, 1.7] } as never);
        expect(r.host.openCount).toBe(1);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const panel: any = Object.create(BarberPanel.prototype);
        Object.assign(panel, { closed: false, tick: 0, handle: { close() {} }, deps: { renderPreview: draw, onClose: () => { ui.barberPanel = null; } } });
        ui.barberPanel = panel;
        ui[leave]();
        expect(r.host.openCount, leave).toBe(0);
        expect(ui.barberPanel).toBeNull();
      }
    });

    it('a view closed under the caller (closeAll(true), as the install does on a context restore) is reopened by the next draw, with its figure', () => {
      const r = rig();
      const { ui } = makeUI(r);
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      r.host.closeAll(true);
      expect(r.host.openCount).toBe(0);
      r.log.length = 0;
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      expect(r.state.opens).toBe(2);
      expect(r.log.filter((x) => x === 'create')).toHaveLength(1);
      expect(r.log).toContain('put');
      expect(r.host.openCount).toBe(1);
    });

    it.each([['character-select'], ['game'], ['disconnected'], ['loading']])('leaving the character-create screen for %s gives both views back', (screen) => {
      const r = rig();
      const { ui } = makeUI(r);
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      ui.renderChargenModelInto(r.canvas(), true, CAM, { view: 'summary', idle: true, key: 'summary' });
      expect(r.host.openCount).toBe(2);
      ui.uiManager.setScreen(screen);
      expect(r.host.openCount).toBe(0);
      expect(r.log.filter((x) => x === 'dispose')).toHaveLength(2);
    });

    it('a new chargen session (a new gmCharGenMainUI) gives the old views back too', () => {
      const r = rig();
      const { ui } = makeUI(r);
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      ui.endChargenSession();
      expect(r.host.openCount).toBe(0);
    });

    it('a setPose that answers false empties the canvas for that call only: the next call uses the view again, with no new viewport', () => {
      const r = rig();
      const { ui, calls } = makeUI(r);
      ui.renderChargenModelInto(r.canvas(), true, CAM, anim);
      expect(r.log).not.toContain('clear');
      r.state.placeOk = false;
      r.log.length = 0;
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      expect(r.log).toContain('clear'); // this call left the canvas empty
      expect(calls.model).toBe(0);
      r.state.placeOk = true;
      r.log.length = 0;
      ui.renderChargenModelInto(r.canvas(), false, CAM, anim);
      expect(r.log).not.toContain('clear');
      expect(r.log).toContain('put'); // acgl2 again
      expect(r.state.opens).toBe(1);
    });
  });

  // The caller's own allocation measured 128 B/tick while its look request closures sat inside the per-tick method (V8 allocates the function context on every
  // call); with them in a method of their own it reads 0. The ceiling is only the probe's noise, so a new per-tick object or array fails it. The probe's fake
  // viewport is quiet, and the seam's own draw, setPose, setCamera and setLight each read 0 on their own.
  const CEILING = 8;
  it('the 30 fps loop stays under its allocation ceiling per tick', () => {
    const r = rig(true);
    const { ui } = makeUI(r);
    const canvas = r.canvas();
    ui.renderChargenModelInto(canvas, true, CAM, anim); // the figure, the viewport, the target and the ImageData are made once
    const step = (): void => { ui.renderChargenModelInto(canvas, false, CAM, anim); };
    const control = positiveControl();
    expect(control.bytesPerFrame, `the probe is blind: ${describeAlloc(control)}`).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    const got = allocPerFrame(step, { frames: 1000, windows: 10 });
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(CEILING);
  });
});

describe('the barber through acgl2', () => {
  function model(revision = 1) {
    return { viewRevision: revision, view: { heading: 180 }, heritage: 1, gender: 1, appearanceInfo: () => ({}), previewSetupId: 0x02000099, camera: [0, -0.65, 1.7] } as never;
  }
  async function renderer(r: Rig, calls: { look: number; model: number }, getLook: () => CharacterLook = () => LOOK) {
    const { barberPreviewRenderer } = await import('../packages/renderer/src/ui/BarberPanel.js');
    const host = {
      characterModelBuilder: { buildCharacterLook: () => { calls.look++; return getLook(); }, buildCharacterModel: () => { calls.model++; return null; } },
      creatureViews: r.host,
    } as never;
    return barberPreviewRenderer(host);
  }

  it('the look reaches the viewport over the page\'s alternate setup, with the page\'s camera and heading, and no three.js model is built', async () => {
    const r = rig();
    const calls = { look: 0, model: 0 };
    const draw = await renderer(r, calls);
    draw(r.canvas(), model());
    expect(calls).toEqual({ look: 1, model: 0 });
    expect(r.created[0]).toMatchObject({ setupId: 0x02000099, desc: lookToFigure(LOOK).desc });
    expect(r.dressed).toEqual([{ perPartTextureOverrides: LOOK.perPartTextureOverrides, paletteColors: LOOK.paletteColors }]);
    expect(r.log).toContain('camera 0,-0.65,1.7 0');
    expect(r.log).toContain('place 180.0000 rest'); // the barber never calls StartAnimation
    draw(r.canvas(), model()); // same revision: no second build, no second figure
    expect(calls.look).toBe(1);
    expect(r.log.filter((x) => x === 'create')).toHaveLength(1);
  });

  it('closing the page gives the viewport back; a refusal leaves the canvas empty', async () => {
    const r = rig();
    const calls = { look: 0, model: 0 };
    const draw = await renderer(r, calls) as ((c: HTMLCanvasElement, m: never) => void) & { close(): void };
    draw(r.canvas(), model());
    r.log.length = 0;
    draw.close();
    expect(r.log).toEqual(['remove 7', 'dispose']);

    const r2 = rig();
    r2.state.complete = false;
    const calls2 = { look: 0, model: 0 };
    const draw2 = await renderer(r2, calls2);
    r2.log.length = 0;
    draw2(r2.canvas(), model());
    expect(calls2.model).toBe(0);
    expect(r2.log).toContain('clear');
  });

  it('a view closed under the page (closeAll(true)) is reopened by the next draw, with its figure', async () => {
    const r = rig();
    const calls = { look: 0, model: 0 };
    const draw = await renderer(r, calls);
    draw(r.canvas(), model());
    r.host.closeAll(true);
    r.log.length = 0;
    draw(r.canvas(), model());
    expect(r.state.opens).toBe(2);
    expect(r.log.filter((x) => x === 'create')).toHaveLength(1);
    expect(r.log).toContain('put');
  });

  it('a refused figure is offered again later, at most once per 30 redraws', async () => {
    const r = rig();
    r.state.complete = false;
    const calls = { look: 0, model: 0 };
    const draw = await renderer(r, calls);
    for (let i = 0; i < 90; i++) draw(r.canvas(), model());
    const offers = r.log.filter((x) => x === 'create').length;
    expect(offers).toBeGreaterThanOrEqual(3);
    expect(offers).toBeLessThanOrEqual(4);
    expect(calls.look).toBe(1);
    r.state.complete = true;
    r.log.length = 0;
    for (let i = 0; i < 31 && !r.log.includes('put'); i++) draw(r.canvas(), model());
    expect(r.log).toContain('put');
    expect(r.state.opens).toBe(1);
  });

  it('a new look (the face changed) is offered to the view, so the new face is what draws', async () => {
    const r = rig();
    let cur = LOOK;
    const draw = await renderer(r, { look: 0, model: 0 }, () => cur);
    draw(r.canvas(), model(1));
    expect(r.created).toHaveLength(1);
    cur = LOOK_B;
    r.log.length = 0;
    draw(r.canvas(), model(2));
    expect(r.created).toHaveLength(2);
    expect(r.created[1].desc).toEqual({ animPartChanges: [{ partIndex: 2, partId: 0x01000077 }] });
    expect(r.log).toContain('put');
  });

  it('a setPose that answers false empties the canvas for that call only', async () => {
    const r = rig();
    const calls = { look: 0, model: 0 };
    const draw = await renderer(r, calls);
    draw(r.canvas(), model());
    r.state.placeOk = false;
    r.log.length = 0;
    draw(r.canvas(), model());
    expect(calls.model).toBe(0);
    expect(r.log).toContain('clear');
    r.state.placeOk = true;
    r.log.length = 0;
    draw(r.canvas(), model());
    expect(r.log).toContain('put');
    expect(r.state.opens).toBe(1);
  });

  it('the page\'s close (Apply, Cancel, a reopen: all end in BarberPanel.close) gives the view back', async () => {
    const { BarberPanel } = await import('../packages/renderer/src/ui/BarberPanel.js');
    const r = rig();
    const draw = await renderer(r, { look: 0, model: 0 });
    draw(r.canvas(), model());
    expect(r.host.openCount).toBe(1);
    // The real close(), on a panel built without its layout (the layout needs the DATs).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const panel: any = Object.create(BarberPanel.prototype);
    Object.assign(panel, { closed: false, tick: 0, handle: { close() {} }, deps: { renderPreview: draw } });
    panel.close();
    expect(r.host.openCount).toBe(0);
  });
});
