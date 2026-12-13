/**
 * A4.8c.4 - the examine portrait on acgl2's creature views (ui/ExamineCreatureView.ts, GameUI.renderExaminePreview). A recording fake stands in for the viewport
 * behind the real `CreatureViewsHost`, so the assertions are on what the core would receive: the figure the examined object has, a COPY of its part frames, the
 * camera `examineCameraPosition` gives for the headed clone's box, and the three.js draw that still runs whenever acgl2 does not draw.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import {
  CreatureViewsHost, type Acgl2ViewKnobs, type Acgl2ViewportLike, type CreatureViewHostDeps,
} from '../packages/renderer/src/dreamweave/acgl2/creatureViews.ts';
import type { FeedFrame } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { EXAMINE_HEADING_DEG, EXAMINE_LIGHT_DIRECTION, EXAMINE_LIGHT_INTENSITY, examineCameraPosition, headingToModelYaw, threeBoxToAc } from '../packages/renderer/src/ui/CreatureViewCamera.js';
import type { ExamineFigureSource } from '../packages/renderer/src/ui/ExamineCreatureView.ts';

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
  knobs: Acgl2ViewKnobs;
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
    host: null as unknown as CreatureViewsHost, knobs: { paperdoll: true, examine: true, chargen: true, barber: true }, opens: 0,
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
    wanted: () => true,
    contextLost: () => false,
    knobs: () => r.knobs,
    disableViews: () => {},
    resetState: () => {},
    log: () => {},
  };
  r.host = new CreatureViewsHost(deps);
  return r;
}

/** A headed-figure stand-in with real extent: a body box in three's (x, z, y) mapping. */
function figure(): THREE.Group {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.7, 1.8, 0.3));
  body.position.set(0, 0.9, 0);
  g.add(body);
  return g;
}

describe('A4.8c.4 examine on acgl2 creature views (GameUI.renderExaminePreview, happy-dom, fake renderer and viewport)', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let savedGetContext: unknown;
  let threeRenders = 0;
  let source: ExamineFigureSource | null = null;
  let r: Rig = rig();
  let srcFrames: Array<ReturnType<typeof frame> | null> = [];
  let views: { open: (k: 'examine') => unknown } | null = null;

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const proto = domWindow.HTMLCanvasElement.prototype;
    savedGetContext = proto.getContext;
    proto.getContext = () => ({ createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }), putImageData: () => {} });
    const renderer = {
      getRenderTarget: () => null, setRenderTarget: () => {}, getClearAlpha: () => 1, setClearAlpha: () => {},
      clear: () => {}, readRenderTargetPixels: () => {}, render: () => { threeRenders++; }, getContext: () => null,
    };
    const { GameUI } = await import('../packages/renderer/src/ui/GameUI.js');
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new GameUI(container);
    ui.setUIHost({
      renderer: renderer as never,
      get creatureViews() { return views as never; },
      examineFigureOf: (guid: number) => (guid === GUID ? source : null),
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
    threeRenders = 0;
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

  it('draws the examined object\'s own figure through acgl2 and runs no three.js draw', () => {
    const c = canvas();
    ui.renderExaminePreview(c, figure());
    expect(r.opens).toBe(1);
    expect(r.created).toEqual([{ setupId: SETUP, objScale: 1.25, desc: DESC, physicsState: 0 }]);
    expect(r.dressed).toEqual([{ h: 5, input: APPEARANCE }]);
    expect(r.translucency).toEqual([[5, -1, 0.4]]); // the object's own translucencyOriginal
    expect(r.renders).toBe(1);
    expect(threeRenders).toBe(0);
    expect(r.places).toHaveLength(1);
    expect(r.places[0].heading).toBe(EXAMINE_HEADING_DEG);
    expect(r.lights).toEqual([{ dir: EXAMINE_LIGHT_DIRECTION, intensity: EXAMINE_LIGHT_INTENSITY }]);
  });

  it('the part frames the view receives are a copy: changing the host\'s array afterwards does not change them', () => {
    ui.renderExaminePreview(canvas(), figure());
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
    ui.renderExaminePreview(canvas(), figure());
    expect(r.places[0].frames).toBeNull();
  });

  it('the camera is examineCameraPosition of the headed clone\'s bounding box, seeded at the origin, at the canvas size', () => {
    const fig = figure();
    ui.renderExaminePreview(canvas(), fig);
    const copy = figure();
    copy.rotation.set(0, headingToModelYaw(EXAMINE_HEADING_DEG), 0);
    copy.updateMatrixWorld(true);
    const { min, max } = threeBoxToAc(new THREE.Box3().setFromObject(copy).expandByPoint(new THREE.Vector3(0, 0, 0)));
    const expected = examineCameraPosition(min, max, 120, 140);
    expect(r.cameras).toHaveLength(1);
    expect(Array.from(r.cameras[0].pos)).toEqual(expected);
    expect(r.cameras[0].roll).toBe(0);
  });

  it('a null view (the knob is off) runs the three.js draw, unchanged, and makes no viewport', () => {
    r.knobs.examine = false;
    ui.renderExaminePreview(canvas(), figure());
    expect(r.opens).toBe(0);
    expect(r.created).toEqual([]);
    expect(threeRenders).toBe(1);
  });

  it('no creatureViews on the host (acgl2 off) runs the three.js draw', () => {
    views = null;
    ui.renderExaminePreview(canvas(), figure());
    expect(threeRenders).toBe(1);
  });

  it('an object with no figure source (the local player, a gone object) runs the three.js draw', () => {
    ui.examineCurrentGuid = 0x50000001;
    ui.renderExaminePreview(canvas(), figure());
    expect(r.created).toEqual([]);
    expect(threeRenders).toBe(1);
  });

  it('a view whose draw is false (here: a throw inside the GL-state call) runs the three.js draw', () => {
    const base = (r.host as unknown as { deps: CreatureViewHostDeps }).deps;
    const lost = new CreatureViewsHost({ ...base, contextLost: () => false, instance: () => ({ ...base.instance()!, invalidateGlState: () => { throw new Error('boom'); } }) });
    views = lost;
    ui.renderExaminePreview(canvas(), figure());
    expect(threeRenders).toBe(1);
  });

  it('one view per panel: a redraw reuses it, closing the panel gives the viewport back, the next draw opens one again', () => {
    ui.renderExaminePreview(canvas(), figure());
    ui.renderExaminePreview(canvas(), figure());
    expect(r.opens).toBe(1);
    ui.hideExaminePanel();
    expect(r.closed).toBe(1);
    ui.renderExaminePreview(canvas(), figure());
    expect(r.opens).toBe(2);
  });

  it('a null open is asked again on the next draw, and a closed view is reopened (the documented rule)', () => {
    r.knobs.examine = false;
    ui.renderExaminePreview(canvas(), figure());
    expect(r.opens).toBe(0);
    r.knobs.examine = true;
    ui.renderExaminePreview(canvas(), figure());
    expect(r.opens).toBe(1);
    expect(threeRenders).toBe(1); // only the first, refused, draw
  });

  it('a view closed under the caller (the switch went off: closeAll) is replaced by a new one on the next draw', () => {
    ui.renderExaminePreview(canvas(), figure());
    expect(r.opens).toBe(1);
    r.host.closeAll(true);
    expect(r.closed).toBe(1);
    ui.renderExaminePreview(canvas(), figure());
    expect(r.opens).toBe(2);
    expect(r.created).toHaveLength(2);
    expect(r.renders).toBe(2);
    expect(threeRenders).toBe(0);
  });

  it('the examination window\'s own close (its onClose) gives the viewport back', () => {
    let opts: { onClose?: () => void } | null = null;
    ui.layoutRenderer = { renderPanel: (_layout: unknown, _into: unknown, o: { onClose?: () => void }) => { opts = o; return null; } };
    ui.showExaminationWindow({ guid: GUID, title: 't', page: 'item' });
    expect(opts).not.toBeNull();
    ui.renderExaminePreview(canvas(), figure());
    expect(r.opens).toBe(1);
    expect(r.closed).toBe(0);
    opts!.onClose!();
    expect(r.closed).toBe(1);
    ui.layoutRenderer = null;
  });

  it('a partly dressed figure (setFigure false) draws nothing in acgl2 and runs the three.js draw', () => {
    r.dressOk = false;
    ui.renderExaminePreview(canvas(), figure());
    expect(r.renders).toBe(0);
    expect(threeRenders).toBe(1);
  });

  it('a pose the view refuses (setPose false) draws nothing in acgl2 and runs the three.js draw', () => {
    r.placeOk = false;
    ui.renderExaminePreview(canvas(), figure());
    expect(r.renders).toBe(0);
    expect(threeRenders).toBe(1);
  });
});
