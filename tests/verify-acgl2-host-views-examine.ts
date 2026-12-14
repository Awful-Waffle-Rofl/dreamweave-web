/**
 * A4.8c.4 - the examine portrait on acgl2's creature views (ui/ExamineCreatureView.ts, GameUI.renderExaminePreview). A recording fake stands in for the viewport
 * behind the real `CreatureViewsHost`, so the assertions are on what the core would receive: the figure the examined object has, a COPY of its part frames, the
 * camera `examineCameraPosition` gives for the figure's own box (`UIHost.figureBoundsOf`: figureBoundsAc over its Setup, part changes and the frames the view is posed with), and the empty canvas
 * a refused view leaves (there is no other draw).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import {
  CreatureViewsHost, type Acgl2ViewportLike, type CreatureViewHostDeps,
} from '../packages/renderer/src/dreamweave/acgl2/creatureViews.ts';
import type { FeedFrame } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { EXAMINE_HEADING_DEG, EXAMINE_LIGHT_DIRECTION, EXAMINE_LIGHT_INTENSITY, examineCameraPosition } from '../packages/renderer/src/ui/CreatureViewCamera.js';
import type { ExamineFigureSource } from '../packages/renderer/src/ui/ExamineCreatureView.ts';
import { createFigureBoundsSource } from '../packages/renderer/src/ui/ExamineFigureBounds.js';

const domWindow: any = await loadDomWindow({ innerWidth: 1568, innerHeight: 775 }); // eslint-disable-line @typescript-eslint/no-explicit-any
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'Event', 'MouseEvent'] as const;

const GUID = 0x80001234;
const SETUP = 0x02000123;
const APPEARANCE = { paletteColors: [0x11, 0x22], perPartTextureOverrides: new Map([[3, new Map([[0x0600aaaa, 0x0600bbbb]])]]) };
const DESC = { animPartChanges: [{ partIndex: 2, partId: 0x01000999 }] };

function frame(x: number): { origin: { x: number; y: number; z: number }; orientation: { x: number; y: number; z: number; w: number } } {
  return { origin: { x, y: x + 1, z: x + 2 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
}

interface Rig {
  host: CreatureViewsHost;
  wanted: boolean;
  /** The context is lost (`contextLost()` in the gate): every open and draw refuses. */
  lost: boolean;
  opens: number;
  created: Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
  dressed: Array<{ h: number; input: unknown }>;
  translucency: Array<[number, number, number]>;
  places: Array<{ heading: number; frames: ArrayLike<FeedFrame | null | undefined> | null | undefined }>;
  cameras: Array<{ pos: readonly number[]; roll: number | undefined }>;
  lights: Array<{ dir: readonly number[]; intensity: number }>;
  renders: number;
  closed: number;
  dressOk: boolean;
  placeOk: boolean;
}

function rig(): Rig {
  const r: Rig = {
    host: null as unknown as CreatureViewsHost, wanted: true, lost: false, opens: 0,
    created: [], dressed: [], translucency: [], places: [], cameras: [], lights: [], renders: 0, closed: 0, dressOk: true, placeOk: true,
  };
  const target = {};
  const vp: Acgl2ViewportLike = {
    objects: {
      create: (init) => { r.created.push(init as never); return 5; },
      remove: () => true,
      setTranslucency: (h, p, t) => { r.translucency.push([h, p, t]); return true; },
      setLuminosity: () => true,
      setDiffuse: () => true,
    },
    setCamera: (pos, roll) => { r.cameras.push({ pos, roll }); },
    setLight: (dir, intensity) => { r.lights.push({ dir, intensity }); },
    placeAtOrigin: (_h, heading, frames) => { r.places.push({ heading, frames }); return r.placeOk; },
    offscreen: () => ({ target, read: () => true }),
    render: () => { r.renders++; return null; },
    dispose: () => { r.closed++; },
  };
  const deps: CreatureViewHostDeps = {
    instance: () => ({
      viewports: { create: () => { r.opens++; return vp; } },
      appearance: { set: (h, input) => { r.dressed.push({ h, input }); return true; }, complete: () => r.dressOk },
      invalidateGlState: () => {},
    }),
    wanted: () => r.wanted,
    contextLost: () => r.lost,
    resetState: () => {},
    log: () => {},
  };
  r.host = new CreatureViewsHost(deps);
  return r;
}

/** The host's figure box, recorded: the arguments the view passed, and the fixed AC-axes box it answers (null: it has none). */
interface BoundsCall { figure: unknown; frames: unknown; heading: number }
const BOX = [-0.4, -0.3, 0, 0.5, 0.4, 1.9];

describe('A4.8c.4 examine on acgl2 creature views (GameUI.renderExaminePreview, happy-dom, fake renderer and viewport)', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let savedGetContext: unknown;
  let clears = 0;
  let source: ExamineFigureSource | null = null;
  let r: Rig = rig();
  let srcFrames: Array<ReturnType<typeof frame> | null> = [];
  let views: { open: (k: 'examine') => unknown } | null = null;
  let boundsCalls: BoundsCall[] = [];
  let bounds: number[] | null = BOX;
  let boundsOf: ((...a: never[]) => boolean) | null = null;

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const proto = domWindow.HTMLCanvasElement.prototype;
    savedGetContext = proto.getContext;
    proto.getContext = () => ({ clearRect: () => { clears++; }, createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }), putImageData: () => {} });
    const { GameUI } = await import('../packages/renderer/src/ui/GameUI.js');
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new GameUI(container);
    ui.setUIHost({
      get creatureViews() { return views as never; },
      examineFigureOf: (guid: number) => (guid === GUID ? source : null),
      get figureBoundsOf() { return boundsOf as never; },
    } as never);
  });

  afterAll(() => {
    domWindow.HTMLCanvasElement.prototype.getContext = savedGetContext;
    delete domWindow.__ac;
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  beforeEach(() => {
    r = rig();
    views = r.host;
    clears = 0;
    boundsCalls = [];
    bounds = BOX;
    boundsOf = ((figure: unknown, frames: unknown, heading: number, out: number[]) => {
      boundsCalls.push({ figure, frames, heading });
      if (!bounds) return false;
      for (let i = 0; i < 6; i++) out[i] = bounds[i];
      return true;
    }) as never;
    srcFrames = [frame(1), null, frame(3)];
    source = {
      figure: { setupId: SETUP, objScale: 1.25, desc: DESC, appearance: APPEARANCE, translucency: 0.4 },
      frames: srcFrames as never,
    };
    ui.examineCurrentGuid = GUID;
    ui.examineAcgl2?.close();
    ui.examineAcgl2 = null;
  });

  const canvas = (): HTMLCanvasElement => { const c = domWindow.document.createElement('canvas'); c.width = 120; c.height = 140; return c; };

  it('a figure with no translucency (the local player\'s, even while it is Hidden or faded at login) is drawn with no setTranslucency call', () => {
    const src = source!;
    const { translucency: _own, ...plain } = src.figure as unknown as Record<string, unknown>;
    source = { figure: plain as never, frames: src.frames };
    ui.renderExaminePreview(canvas());
    expect(r.created).toHaveLength(1);
    expect(r.translucency).toEqual([]);
  });

  it('draws the examined object\'s own figure through acgl2 and clears nothing', () => {
    const c = canvas();
    ui.renderExaminePreview(c);
    expect(r.opens).toBe(1);
    expect(r.created).toEqual([{ setupId: SETUP, objScale: 1.25, desc: DESC, physicsState: 0 }]);
    expect(r.dressed).toEqual([{ h: 5, input: APPEARANCE }]);
    expect(r.translucency).toEqual([[5, -1, 0.4]]); // the object's own translucencyOriginal
    expect(r.renders).toBe(1);
    expect(clears).toBe(0);
    expect(r.places).toHaveLength(1);
    expect(r.places[0].heading).toBe(EXAMINE_HEADING_DEG);
    expect(r.lights).toEqual([{ dir: EXAMINE_LIGHT_DIRECTION, intensity: EXAMINE_LIGHT_INTENSITY }]);
  });

  it('the part frames the view receives are a copy: changing the host\'s array afterwards does not change them', () => {
    ui.renderExaminePreview(canvas());
    const got = r.places[0].frames as ArrayLike<FeedFrame | null>;
    expect(got).not.toBe(source!.frames);
    expect(got.length).toBe(3);
    expect(got[1]).toBeNull();
    expect(got[0]).toEqual(frame(1));
    expect(got[0]).not.toBe(srcFrames[0]);
    srcFrames[0]!.origin.x = 999; srcFrames[2]!.orientation.w = -5;
    expect(got[0]).toEqual(frame(1));
    expect(got[2]).toEqual(frame(3));
  });

  it('no part frames (a rest-pose figure) are passed on as none', () => {
    source!.frames = null;
    ui.renderExaminePreview(canvas());
    expect(r.places[0].frames).toBeNull();
  });

  it('the camera is examineCameraPosition of the figure\'s own box at the canvas size; the box is asked for the figure, the frames the view got, and the examine heading', () => {
    ui.renderExaminePreview(canvas());
    expect(Array.from(r.cameras[0].pos)).toEqual(examineCameraPosition([BOX[0], BOX[1], BOX[2]], [BOX[3], BOX[4], BOX[5]], 120, 140));
    expect(r.cameras).toHaveLength(1);
    expect(r.cameras[0].roll).toBe(0);
    expect(boundsCalls).toHaveLength(1);
    expect(boundsCalls[0].figure).toBe(source!.figure);
    expect(boundsCalls[0].frames).toBe(r.places[0].frames); // the same snapshot the figure is posed with
    expect(boundsCalls[0].heading).toBe(EXAMINE_HEADING_DEG);
  });

  it('with the real box source: the camera frames the figure\'s parts at its frames, headed, scaled by ObjScale, seeded at the origin', () => {
    // One part, a 0.7 x 0.3 x 1.8 body standing on the origin, posed 2 m along AC +x by the frame the view receives.
    const BODY = 0x01000001;
    const setup = { parts: [BODY], placementFrames: new Map([[0x65, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }] }]]), defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map() };
    boundsOf = createFigureBoundsSource({
      loadSetup: (id) => (id === SETUP ? (setup as never) : null),
      geometryOf: (id) => (id === BODY ? { positions: Float32Array.from([-0.35, 0, -0.15, 0.35, 1.8, 0.15]), indices: [0, 1, 0] } : null),
      degrade: null,
    }) as never;
    source!.figure = { setupId: SETUP, objScale: 2 };
    source!.frames = [{ origin: { x: 2, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }] as never;
    ui.renderExaminePreview(canvas());
    // Expected from first principles, not from figureBoundsAc: the eight corners of the part's box, moved by the frame (x + 2), scaled by 2 about the origin, turned by the heading about the vertical.
    const yaw = (EXAMINE_HEADING_DEG * Math.PI) / 180;
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (const x of [-0.35, 0.35]) for (const y of [0, 1.8]) for (const z of [-0.15, 0.15]) {
      const p = [(x + 2) * 2, y * 2, z * 2]; // three axes
      const w = [p[0] * Math.cos(yaw) + p[2] * Math.sin(yaw), p[1], -p[0] * Math.sin(yaw) + p[2] * Math.cos(yaw)];
      for (let i = 0; i < 3; i++) { mn[i] = Math.min(mn[i], w[i]); mx[i] = Math.max(mx[i], w[i]); }
    }
    const min: [number, number, number] = [Math.min(mn[0], 0), Math.min(mn[2], 0), Math.min(mn[1], 0)], max: [number, number, number] = [Math.max(mx[0], 0), Math.max(mx[2], 0), Math.max(mx[1], 0)];
    const want = examineCameraPosition(min, max, 120, 140);
    Array.from(r.cameras[0].pos).forEach((v, i) => expect(v).toBeCloseTo(want[i], 6)); // the part box is float32 geometry
  });

  it('a figure with no box (no Setup, no geometry), or no figureBoundsOf on the host, leaves the canvas empty and draws nothing', () => {
    bounds = null;
    ui.renderExaminePreview(canvas());
    expect(r.renders).toBe(0);
    expect(clears).toBe(1);
    bounds = BOX;
    boundsOf = null;
    ui.renderExaminePreview(canvas());
    expect(r.renders).toBe(0);
    expect(clears).toBe(2);
  });

  it('a null view (the switch is not wanted) leaves the canvas empty and makes no viewport', () => {
    r.wanted = false;
    ui.renderExaminePreview(canvas());
    expect(r.opens).toBe(0);
    expect(r.created).toEqual([]);
    expect(clears).toBe(1);
  });

  it('no creatureViews on the host (acgl2 off) leaves the canvas empty', () => {
    views = null;
    ui.renderExaminePreview(canvas());
    expect(clears).toBe(1);
  });

  it('an object with no figure source (a gone object) leaves the canvas empty', () => {
    ui.examineCurrentGuid = 0x50000001;
    ui.renderExaminePreview(canvas());
    expect(r.created).toEqual([]);
    expect(clears).toBe(1);
  });

  it('a view whose draw is false (here: a throw inside the GL-state call) leaves the canvas empty', () => {
    const base = (r.host as unknown as { deps: CreatureViewHostDeps }).deps;
    const lost = new CreatureViewsHost({ ...base, contextLost: () => false, instance: () => ({ ...base.instance()!, invalidateGlState: () => { throw new Error('boom'); } }) });
    views = lost;
    ui.renderExaminePreview(canvas());
    expect(clears).toBe(1);
  });

  it('one view per panel: a redraw reuses it, closing the panel gives the viewport back, the next draw opens one again', () => {
    ui.renderExaminePreview(canvas());
    ui.renderExaminePreview(canvas());
    expect(r.opens).toBe(1);
    ui.hideExaminePanel();
    expect(r.closed).toBe(1);
    ui.renderExaminePreview(canvas());
    expect(r.opens).toBe(2);
  });

  it('a null open is asked again on the next draw, and a closed view is reopened (the documented rule)', () => {
    r.wanted = false;
    ui.renderExaminePreview(canvas());
    expect(r.opens).toBe(0);
    r.wanted = true;
    ui.renderExaminePreview(canvas());
    expect(r.opens).toBe(1);
    expect(clears).toBe(1); // only the first, refused, draw cleared the canvas
  });

  it('context restore: lost -> the redraw is refused (canvas emptied) -> restored -> redrawRendererViews draws the examine view again', () => {
    const c = canvas();
    ui.renderExaminePreview(c);
    expect(r.renders).toBe(1);
    // Attached, as the open examine panel's portrait is.
    domWindow.document.body.appendChild(c);
    r.lost = true;
    r.host.closeAll(true); // acgl2's context loss gives the views back
    ui.redrawRendererViews(); // anything that redraws before acgl2 has restored finds the views refusing
    expect(clears).toBe(1);
    expect(r.renders).toBe(1);
    r.lost = false; // acgl2 has restored: its install now calls UIHost's onRestored -> gameUI.redrawRendererViews()
    ui.redrawRendererViews();
    expect(r.renders).toBe(2);
    expect(clears).toBe(1);
    c.remove();
  });

  it('a view closed under the caller (the switch went off: closeAll) is replaced by a new one on the next draw', () => {
    ui.renderExaminePreview(canvas());
    expect(r.opens).toBe(1);
    r.host.closeAll(true);
    expect(r.closed).toBe(1);
    ui.renderExaminePreview(canvas());
    expect(r.opens).toBe(2);
    expect(r.created).toHaveLength(2);
    expect(r.renders).toBe(2);
    expect(clears).toBe(0);
  });

  it('the examination window\'s own close (its onClose) gives the viewport back', () => {
    let opts: { onClose?: () => void } | null = null;
    ui.layoutRenderer = { renderPanel: (_layout: unknown, _into: unknown, o: { onClose?: () => void }) => { opts = o; return null; } };
    ui.showExaminationWindow({ guid: GUID, title: 't', page: 'item' });
    expect(opts).not.toBeNull();
    ui.renderExaminePreview(canvas());
    expect(r.opens).toBe(1);
    expect(r.closed).toBe(0);
    opts!.onClose!();
    expect(r.closed).toBe(1);
    ui.layoutRenderer = null;
  });

  it('a partly dressed figure (setFigure false) draws nothing and leaves the canvas empty', () => {
    r.dressOk = false;
    ui.renderExaminePreview(canvas());
    expect(r.renders).toBe(0);
    expect(clears).toBe(1);
  });

  it('a pose the view refuses (setPose false) draws nothing and leaves the canvas empty', () => {
    r.placeOk = false;
    ui.renderExaminePreview(canvas());
    expect(r.renders).toBe(0);
    expect(clears).toBe(1);
  });
});
