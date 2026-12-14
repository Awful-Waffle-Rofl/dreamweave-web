/**
 * A4.8c.3 - the paperdoll drawn through acgl2's creature view (GameUI.renderPaperdollToElement -> UIHost.creatureViews, dreamweave/acgl2/creatureViews.ts).
 *
 * A recording fake stands in for the acgl2 viewport behind the real view seam, so the assertions are on what the core would receive: the figure's setup, scale and
 * dressing, the held doll frames and heading, the camera and light, the selection blink's levels on the right parts, and the restore. The other half is the
 * fallback: whenever acgl2 draws nothing (no view, a failed draw, no animation), the portrait area is left empty.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import type { AppearanceData } from '../packages/world-geom/src/appearance.js';
import { createExamineFigureSource, createPaperdollFigureSource } from '../packages/renderer/src/ui/PaperdollFigure.js';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { linkPartRecord } from '../packages/renderer/src/models/PartRecordLink.js';
import { refreshRecord, setObjectTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { CreatureViewsHost, type Acgl2ViewportLike, type CreatureViewHostDeps } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.ts';
import type { PaperdollFigureSource } from '../packages/renderer/src/ui/UIHost.js';
import { PAPERDOLL_AMBIENT, PAPERDOLL_DISTANT_LIGHT, PAPERDOLL_HEADING_DEG, PAPERDOLL_LIGHT_DIRECTION } from '../packages/renderer/src/ui/PaperdollFraming.js';
import { LIGHT_HIGH, LIGHT_LOW, SELECTION_FLIP_TIME } from '../packages/renderer/src/world/SelectionLighting.js';
import { CREATURE_MODE_AMBIENT } from '../packages/acgl2/src/world/Viewports.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1568, innerHeight: 775 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'Event', 'MouseEvent'] as const;

const W = 224, H = 214;
/** The doll animation's held frame, as the poser hands it (AC axes). */
const FRAMES = [
  { origin: { x: 0, y: 0, z: 0.9 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
  { origin: { x: 0.1, y: 0.2, z: 0.3 }, orientation: { x: 0, y: 0, z: 0.7071, w: 0.7071 } },
];

/** The player's model with `nParts` Setup parts (part_0 .. part_N-1, as the model builder names them; GameUI still holds it for the portrait canvas). */
function playerModel(nParts = 17): THREE.Group {
  const g = new THREE.Group();
  g.scale.setScalar(1.1);
  for (let i = 0; i < nParts; i++) {
    const part = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), applyRetailLighting(new THREE.MeshLambertMaterial(), 'object'));
    part.name = `part_${i}`;
    g.add(part);
  }
  return g;
}

/** The player's drawn ObjDesc, and its appearance as `ServerObjectManager.appearanceOf` would build it (a fixed stand-in: the test compares references). */
function lookOf(seed: number): PaperdollFigureSource {
  const desc = {
    basePalette: 0x04000000 + seed,
    subPalettes: [{ paletteId: 0x04000100 + seed, offset: 0, length: 8 }],
    textureChanges: [{ partIndex: 3, oldTexture: 0x05000001, newTexture: 0x05000002 + seed }],
    animPartChanges: [{ partIndex: 1, partId: 0x01000010 + seed }],
  };
  const appearance = { perPartTextureOverrides: new Map([[3, new Map([[0x05000001, 0x05000002 + seed]])]]), paletteColors: [seed, seed + 1] };
  return { setupId: 0x02000001, objScale: 1.1, desc, appearance };
}

interface Rig {
  host: CreatureViewsHost;
  log: string[];
  state: { wanted: boolean; throwIn: string | null; readOk: boolean; complete: boolean };
  created: Array<Record<string, unknown>>;
  placed: Array<{ h: number; heading: number; frames: unknown }>;
  dressed: Array<{ h: number; input: unknown }>;
  offscreens: Array<[number, number]>;
  viewportsMade: number;
  nextHandle: number;
}

function rig(): Rig {
  const log: string[] = [];
  const created: Rig['created'] = [], placed: Rig['placed'] = [], dressed: Rig['dressed'] = [], offscreens: Rig['offscreens'] = [];
  const state: Rig['state'] = { wanted: true, throwIn: null, readOk: true, complete: true };
  const r = { log, state, created, placed, dressed, offscreens, viewportsMade: 0, nextHandle: 7 } as unknown as Rig;
  const target = { id: 'target' };
  const vp: Acgl2ViewportLike = {
    objects: {
      create: (init) => { created.push(init as unknown as Record<string, unknown>); log.push('create'); return r.nextHandle++; },
      remove: (h) => { log.push(`remove ${h}`); return true; },
      setTranslucency: (h, p, t) => { log.push(`translucency ${h} ${p} ${t}`); return true; },
      setLuminosity: (h, p, v) => { log.push(`luminosity ${h} ${p} ${v}`); return true; },
      setDiffuse: (h, p, d) => { log.push(`diffuse ${h} ${p} ${d}`); return true; },
    },
    setCamera: (pos, roll) => { log.push(`camera ${pos.join(',')} ${roll}`); },
    setLight: (dir, i) => { log.push(`light ${dir.join(',')} ${i}`); },
    placeAtOrigin: (h, heading, frames) => { placed.push({ h, heading, frames }); log.push(`place ${h} ${heading}`); return true; },
    offscreen: (w, h) => { offscreens.push([w, h]); return { target, read: () => state.readOk }; },
    render: () => { log.push('render'); if (state.throwIn === 'render') throw new Error('render broke'); return null; },
    dispose: () => { log.push('dispose'); },
  };
  const deps: CreatureViewHostDeps = {
    instance: () => ({
      viewports: { create: () => { r.viewportsMade++; log.push('viewport'); return vp; } },
      appearance: { set: (h, input) => { dressed.push({ h, input }); return true; }, complete: () => state.complete },
      invalidateGlState: () => {},
    }),
    wanted: () => state.wanted,
    contextLost: () => false,
    resetState: () => {},
    log: () => {},
  };
  r.host = new CreatureViewsHost(deps);
  return r;
}

describe('A4.8c.3 paperdoll through acgl2 creature views (happy-dom, recording fake viewport)', () => {
  const saved: Record<string, unknown> = {};
  let savedGetContext: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUI: any;

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const proto = domWindow.HTMLCanvasElement.prototype;
    savedGetContext = proto.getContext;
    proto.getContext = () => ({
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => {},
    });
    ({ GameUI } = await import('../packages/renderer/src/ui/GameUI.js'));
  });

  afterAll(() => {
    domWindow.HTMLCanvasElement.prototype.getContext = savedGetContext;
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  let look: PaperdollFigureSource;
  beforeEach(() => { look = lookOf(1); });
  afterEach(() => { vi.useRealTimers(); });

  function setup(opts: { views?: boolean; frames?: boolean; parts?: number } = {}) {
    const r = rig();
    const blanks = { n: 0 };
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUI(container);
    // The Setup the figure is built from has `parts` parts (the blink lights only the Setup's own: resolveSetupParts over `UIHost.loadSetup`).
    const nParts = opts.parts ?? 17;
    const fakeSetup = { parts: Array.from({ length: nParts }, (_, i) => 0x01000100 + i), placementFrames: new Map(), defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map() };
    ui.setUIHost({
      playerModel: playerModel(opts.parts),
      ...(opts.views === false ? {} : { creatureViews: r.host }),
      paperdollFigure: () => look,
      loadSetup: (id: number) => (id === look.setupId ? fakeSetup : null),
    } as never);
    // The poser's dat read is not under test: it answers the held doll frame, or none (the animation not resident).
    ui.paperdollPoser = { framesFor: () => (opts.frames === false ? null : FRAMES), pose: () => false };
    const el = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(el);
    ui.paperdollPortraitEl = el;
    // A draw acgl2 refused leaves the portrait area empty: no canvas in the element.
    const draw = (partLighting?: unknown) => {
      ui.renderPaperdollToElement(el, W, H, partLighting);
      if (!el.querySelector('canvas[data-paperdoll-portrait]')) blanks.n++;
    };
    return { r, ui, el, draw, blanks };
  }

  it('hands the viewport the player\'s setup and scale, its appearance, the held doll frames at the retail heading, the heritage camera and the doll light', () => {
    const { r, draw, blanks, el } = setup();
    draw();
    expect(blanks.n).toBe(0); // acgl2 drew it
    expect(r.viewportsMade).toBe(1);
    expect(r.created).toHaveLength(1); // the one object
    const obj = r.created[0] as Record<string, unknown>;
    expect(obj.setupId).toBe(look.setupId);
    expect(obj.objScale).toBe(1.1);
    expect(obj.desc).toBe(look.desc);
    expect(r.dressed).toHaveLength(1);
    expect(r.dressed[0].input).toBe(look.appearance); // appearanceOf(player), by reference
    expect(r.placed).toHaveLength(1);
    expect(r.placed[0].frames).toBe(FRAMES);
    expect(r.placed[0].heading).toBe(PAPERDOLL_HEADING_DEG);
    expect(PAPERDOLL_HEADING_DEG).toBe(191.3679);
    expect(r.log).toContain('camera 0.12,-2.4,0.88 0'); // gmPaperDollUI::PostInit's default position, no roll
    expect(r.log).toContain(`light ${PAPERDOLL_LIGHT_DIRECTION.join(',')} ${PAPERDOLL_DISTANT_LIGHT}`);
    expect(PAPERDOLL_LIGHT_DIRECTION).toEqual([0.3, 1.9, 0.65]);
    expect(PAPERDOLL_DISTANT_LIGHT).toBe(2.0);
    // The viewport's own ambient is the doll's (the seam has no setter): both are CreatureMode's 0.3.
    expect(PAPERDOLL_AMBIENT).toBe(CREATURE_MODE_AMBIENT);
    expect(r.offscreens).toEqual([[W * 2, H * 2]]); // the 2x portrait
    expect(r.log.indexOf('render')).toBeGreaterThan(r.log.indexOf(`place 7 ${PAPERDOLL_HEADING_DEG}`));
    const canvas = el.querySelector(':scope > canvas[data-paperdoll-portrait]') as HTMLCanvasElement;
    expect(canvas.width).toBe(W * 2);
    expect(canvas.height).toBe(H * 2);
  });

  it('a draw acgl2 refuses AFTER a good one drops the previous portrait and its cache: a panel rebuild shows nothing', () => {
    const { r, ui, el, draw, blanks } = setup();
    draw();
    expect(el.querySelector('canvas[data-paperdoll-portrait]')).not.toBeNull();
    expect(ui.paperdollCanvasCache).not.toBeNull();
    r.state.readOk = false;
    draw();
    expect(blanks.n).toBe(1);
    expect(el.querySelector('canvas[data-paperdoll-portrait]')).toBeNull();
    expect(ui.paperdollCanvasCache).toBeNull();
    ui.showPaperdollPortrait(el); // the rebuild: no cached canvas to put back, and the redraw is refused too
    expect(el.querySelector('canvas[data-paperdoll-portrait]')).toBeNull();
  });

  it('the same for a refused selection-blink frame (the plain portrait before it goes too)', () => {
    const { r, ui, el, draw } = setup();
    draw();
    r.state.readOk = false;
    draw({ parts: [1], levels: LIGHT_HIGH });
    expect(el.querySelector('canvas[data-paperdoll-portrait]')).toBeNull();
    expect(ui.paperdollCanvasCache).toBeNull();
  });

  it('no player model (a relog tears it down) clears a previous portrait too', () => {
    const { ui, el, draw } = setup();
    draw();
    expect(el.querySelector('canvas[data-paperdoll-portrait]')).not.toBeNull();
    ui.uiHost.playerModel = null;
    ui.renderPaperdollToElement(el, W, H);
    expect(el.querySelector('canvas[data-paperdoll-portrait]')).toBeNull();
    expect(ui.paperdollCanvasCache).toBeNull();
  });

  it.each([[6, '0.12,-3', 0.88], [8, '0.12,-3.4', 1]])('heritage %i frames the figure with UpdateForRace\'s camera', (heritage, xy, z) => {
    const { r, ui, draw } = setup();
    ui.paperdollHeritage = heritage;
    draw();
    expect(r.log).toContain(`camera ${xy},${z} 0`);
  });

  it('a redraw of the same look keeps the figure (one create, one dress) and draws again into the same canvas', () => {
    const { r, draw, el } = setup();
    draw();
    const first = el.querySelector('canvas') as HTMLCanvasElement;
    r.log.length = 0;
    draw();
    expect(r.log).toEqual(['render']);
    expect(r.created).toHaveLength(1);
    expect(r.dressed).toHaveLength(1);
    expect(el.querySelectorAll('canvas')).toHaveLength(1);
    expect(el.querySelector('canvas')).toBe(first);
  });

  it('a new look (or heritage) replaces the figure: the old one is removed, the new one dressed and posed', () => {
    const { r, ui, draw } = setup();
    draw();
    look = lookOf(2);
    r.log.length = 0;
    draw();
    expect(r.log.slice(0, 3)).toEqual(['remove 7', 'create', expect.stringMatching(/^camera /)]);
    expect(r.dressed).toHaveLength(2);
    expect(r.dressed[1].input).toBe(look.appearance);
    expect((r.created[1] as Record<string, unknown>).desc).toBe(look.desc);
    ui.paperdollHeritage = 8;
    r.log.length = 0;
    draw();
    expect(r.log[0]).toBe('remove 8');
    expect(r.placed).toHaveLength(3);
  });

  it('the selection blink is HIGH, then LOW, then the restore, on the selected regions\' parts only, drawn each step', () => {
    vi.useFakeTimers();
    const { r, ui, draw, blanks } = setup();
    draw();
    r.log.length = 0;
    // The blink of the chest region (mask 0x404 -> part 0), as beginPaperdollPartSelection arms it.
    ui.paperdollBlink = { mask: 0x404, flipCount: 1, timer: null };
    ui.stepPaperdollPartSelection();
    vi.advanceTimersByTime(SELECTION_FLIP_TIME * 1000 + 1);
    vi.advanceTimersByTime(SELECTION_FLIP_TIME * 1000 + 1);
    const lighting = r.log.filter((l) => /^(luminosity|diffuse|render)/.test(l));
    expect(lighting).toEqual([
      `luminosity 7 0 ${LIGHT_HIGH.luminosity}`, `diffuse 7 0 ${LIGHT_HIGH.diffuse}`, 'render',
      `luminosity 7 0 ${LIGHT_LOW.luminosity}`, `diffuse 7 0 ${LIGHT_LOW.diffuse}`, 'render',
      'luminosity 7 0 0', 'diffuse 7 0 1', 'render', // RestoreLighting on the same part
    ]);
    expect(LIGHT_HIGH).toEqual({ luminosity: 0.99, diffuse: 1.0 });
    expect(LIGHT_LOW).toEqual({ luminosity: 0.0, diffuse: 0.35 });
    expect(r.created).toHaveLength(1); // the blink never rebuilt the figure
    expect(blanks.n).toBe(0);
    expect(ui.paperdollBlink).toBeNull();
  });

  it('a whole-figure blink lights and restores every part (-1)', () => {
    const { r, draw } = setup();
    draw();
    r.log.length = 0;
    draw({ parts: null, levels: LIGHT_HIGH });
    draw();
    expect(r.log.filter((l) => /^(luminosity|diffuse)/.test(l))).toEqual([
      `luminosity 7 -1 ${LIGHT_HIGH.luminosity}`, `diffuse 7 -1 ${LIGHT_HIGH.diffuse}`, 'luminosity 7 -1 0', 'diffuse 7 -1 1',
    ]);
  });

  describe('every way acgl2 does not draw leaves the portrait area empty', () => {
    it('no creatureViews on the host: the portrait is empty, no viewport', () => {
      const { r, draw, blanks } = setup({ views: false });
      draw();
      expect(blanks.n).toBe(1);
      expect(r.viewportsMade).toBe(0);
    });

    it('open answers null (the switch is off): the portrait is empty and no viewport is made', () => {
      const { r, draw, blanks } = setup();
      r.state.wanted = false;
      draw();
      expect(blanks.n).toBe(1);
      expect(r.viewportsMade).toBe(0);
      expect(r.created).toEqual([]);
    });

    it('draw answers false (a lost context reads nothing): the portrait is empty', () => {
      const { r, draw, blanks } = setup();
      r.state.readOk = false;
      draw();
      expect(blanks.n).toBe(1);
    });

    it('a partly dressed figure is never shown undressed: the portrait is empty, and the half-made figure is removed', () => {
      const { r, draw, blanks } = setup();
      r.state.complete = false;
      draw();
      expect(blanks.n).toBe(1);
      expect(r.log).toContain('remove 7');
      expect(r.log).not.toContain('render');
    });

    it('the doll animation is not resident: the portrait is empty, and no viewport is made', () => {
      const { r, draw, blanks } = setup({ frames: false });
      draw();
      expect(blanks.n).toBe(1);
      expect(r.viewportsMade).toBe(0);
    });

    it('a throw in the core turns the views off for the session: that draw and every later one are empty, and the view is not re-opened', () => {
      const { r, draw, blanks } = setup();
      r.state.throwIn = 'render';
      draw();
      expect(blanks.n).toBe(1);
      r.state.throwIn = null;
      draw(); draw();
      expect(blanks.n).toBe(3);
      expect(r.viewportsMade).toBe(1);
    });

    it('the host has no figure yet (the model is not built): the portrait is empty', () => {
      const { r, ui, draw, blanks } = setup();
      ui.uiHost.paperdollFigure = () => null;
      draw();
      expect(blanks.n).toBe(1);
      expect(r.viewportsMade).toBe(0);
    });
  });

  it('one view per canvas: it is opened lazily, closed (figure removed, viewport disposed) with the portrait, and asked for again on the next draw', () => {
    const { r, ui, draw } = setup();
    expect(r.viewportsMade).toBe(0);
    draw(); draw();
    expect(r.viewportsMade).toBe(1);
    r.log.length = 0;
    ui.closePaperdollView();
    expect(r.log).toEqual(['remove 7', 'dispose']);
    expect(r.host.openCount).toBe(0);
    draw();
    expect(r.viewportsMade).toBe(2);
    expect(r.host.openCount).toBe(1);
  });

  it('a view the host closed under the caller (the switch went off and on) is asked for again on the next draw', () => {
    const { r, draw, blanks } = setup();
    draw();
    r.host.closeAll(true); // what setEnabled(false) does to every open view
    expect(r.host.openCount).toBe(0);
    draw();
    expect(r.viewportsMade).toBe(2);
    expect(r.host.openCount).toBe(1);
    expect(blanks.n).toBe(0);
    expect(r.created).toHaveLength(2); // the figure was made again on the new view
  });

  it('hiding the inventory closes the view: the figure is removed and the viewport disposed', () => {
    const { r, ui, draw } = setup();
    draw();
    r.log.length = 0;
    ui.setInventoryShown(false);
    expect(r.log).toEqual(['remove 7', 'dispose']);
    expect(r.host.openCount).toBe(0);
  });

  it('the inventory frame\'s own close (its onClose) closes the view', () => {
    const { r, ui, draw } = setup();
    let opts: { onClose?: () => void } | null = null;
    ui.layoutRenderer = { renderPanel: (_layout: unknown, _into: unknown, o: { onClose?: () => void }) => { opts = o; return null; } };
    ui.renderInventoryPanelFresh();
    expect(opts).not.toBeNull();
    draw();
    expect(r.host.openCount).toBe(1);
    r.log.length = 0;
    opts!.onClose!();
    expect(r.log).toContain('remove 7');
    expect(r.log).toContain('dispose');
    expect(r.host.openCount).toBe(0);
    ui.layoutRenderer = null;
  });

  it('returning to character select (logout) closes the view', () => {
    const { r, ui, draw } = setup();
    draw();
    r.log.length = 0;
    ui.showCharacterSelect([], 0);
    expect(r.log).toContain('remove 7');
    expect(r.log).toContain('dispose');
    expect(r.host.openCount).toBe(0);
  });

  it('a change of the ObjDesc alone, or of the appearance alone, replaces the figure', () => {
    const { r, draw } = setup();
    draw();
    look = { ...look, desc: { ...look.desc } }; // a new desc object, the same appearance
    draw();
    expect(r.created).toHaveLength(2);
    expect(r.dressed).toHaveLength(2);
    look = { ...look, appearance: { ...look.appearance!, paletteColors: [9] } }; // a new appearance object, the same desc
    draw();
    expect(r.created).toHaveLength(3);
    expect(r.dressed).toHaveLength(3);
    expect(r.dressed[2].input).toBe(look.appearance);
  });

  it('a blink on parts the Setup does not have lights only the ones it has, and the step still draws with acgl2', () => {
    const { r, draw, blanks } = setup({ parts: 3 }); // part_0 .. part_2
    draw();
    r.log.length = 0;
    draw({ parts: [2, 6], levels: LIGHT_HIGH }); // the arms: parts 2 and 6; this Setup has no part 6
    draw();
    expect(r.log.filter((l) => /^(luminosity|diffuse)/.test(l))).toEqual([
      `luminosity 7 2 ${LIGHT_HIGH.luminosity}`, `diffuse 7 2 ${LIGHT_HIGH.diffuse}`, 'luminosity 7 2 0', 'diffuse 7 2 1',
    ]);
    expect(blanks.n).toBe(0);
  });

  it('a Setup the host cannot read now (a streamed file not resident) lights nothing, and the step still draws with acgl2', () => {
    const { r, ui, draw, blanks } = setup();
    draw();
    ui.uiHost.loadSetup = () => null;
    r.log.length = 0;
    draw({ parts: [1, 2], levels: LIGHT_HIGH });
    expect(r.log.filter((l) => /^(luminosity|diffuse)/.test(l))).toEqual([]);
    expect(blanks.n).toBe(0);
  });

  it('a blink on parts the Setup has none of lights nothing and still draws with acgl2', () => {
    const { r, draw, blanks } = setup({ parts: 3 });
    draw();
    r.log.length = 0;
    draw({ parts: [10, 13], levels: LIGHT_HIGH });
    expect(r.log.filter((l) => /^(luminosity|diffuse)/.test(l))).toEqual([]);
    expect(blanks.n).toBe(0);
  });
});

describe('the paperdoll figure source (UIHost.paperdollFigure)', () => {
  function source() {
    const state = { setupId: 0x02000001, scale: 1.1 as number | null, drawn: lookOf(1).desc as unknown as AppearanceData | null, rebuilds: 0, appearanceCalls: 0 };
    const get = createPaperdollFigureSource({
      setupId: () => state.setupId,
      modelScale: () => state.scale,
      drawn: () => state.drawn,
      rebuilds: () => state.rebuilds,
      appearanceOf: () => { state.appearanceCalls++; return { paletteColors: [state.appearanceCalls] }; },
    });
    return { state, get };
  }

  it('reads the setup, the scale and the drawn look; the same inputs give the same appearance object', () => {
    const { state, get } = source();
    const a = get()!;
    expect(a.setupId).toBe(0x02000001);
    expect(a.objScale).toBe(1.1);
    expect(a.desc).toBe(state.drawn);
    const first = a.appearance;
    expect(get()!.appearance).toBe(first);
    expect(state.appearanceCalls).toBe(1);
  });

  it('a Hidden (translucency 1) or faded local player at login is still the figure the doll shows: the source carries no translucency, whatever the model\'s record says', () => {
    const { get } = source();
    const model = playerModel(3);
    const rec = new ObjectRecord();
    linkPartRecord(model, rec); refreshRecord(model);
    setObjectTranslucency(model, 1); // the Jake case: the player logged in Hidden
    expect(rec.liveTranslucency).toBe(1);
    expect(rec.partHidden[0]).toBe(1);
    const fig = get()!;
    expect(fig.translucency).toBeUndefined();
    expect('translucency' in fig).toBe(false);
  });

  it('a model rebuilt in place under the same look (streamed files landed) gets its appearance made again', () => {
    const { state, get } = source();
    const first = get()!.appearance;
    state.rebuilds++;
    const second = get()!.appearance;
    expect(second).not.toBe(first);
    expect(state.appearanceCalls).toBe(2);
  });

  it('another drawn look gets its appearance made again; no model, no look or no setup is no figure', () => {
    const { state, get } = source();
    const first = get()!.appearance;
    state.drawn = lookOf(2).desc as unknown as AppearanceData;
    expect(get()!.appearance).not.toBe(first);
    state.scale = null;
    expect(get()).toBeNull();
    state.scale = 1; state.drawn = null;
    expect(get()).toBeNull();
    state.drawn = lookOf(2).desc as unknown as AppearanceData; state.setupId = 0;
    expect(get()).toBeNull();
  });
});

describe('the examine portrait\'s figure source (UIHost.examineFigureOf): the local player is the paperdoll\'s figure', () => {
  const SELF = 0x50000001;
  const OTHER = 0x80000002;
  const REST = [null, null] as never;
  function make(selfGuid: number | null, paperdoll: PaperdollFigureSource | null) {
    const calls: string[] = [];
    const LIVE = [null, null, null] as never;
    const otherFigure = { setupId: 0x02000099, objScale: 2, desc: {} as never, appearance: null };
    const otherSource = { figure: otherFigure, motionTableId: 0x09000042, liveFrames: LIVE };
    let rest: unknown = REST;
    const get = createExamineFigureSource({
      selfGuid: () => selfGuid,
      paperdollFigure: () => paperdoll,
      restFrames: (id) => { calls.push(`rest ${id}`); return rest as never; },
      selfMotionTableId: () => 0x09000007,
      other: (g) => { calls.push(`other ${g}`); return otherSource; },
    });
    return { get, calls, otherSource, otherFigure, LIVE, setRest: (r: unknown) => { rest = r; } };
  }

  it('guid === self: the paperdoll figure (setup, scale, drawn look, appearance) posed with the player\'s motion table rest frames', () => {
    const fig = lookOf(1);
    const { get, calls } = make(SELF, fig);
    const src = get(SELF)!;
    expect(src.figure).toEqual({ setupId: fig.setupId, objScale: fig.objScale, desc: fig.desc, appearance: fig.appearance });
    expect(src.figure.desc).toBe(fig.desc);
    expect(src.frames).toBe(REST);
    expect(calls).toEqual([`rest ${0x09000007}`]);
  });

  it('guid === self before the model is built: no figure (the portrait is empty), and nobody else is asked', () => {
    const { get, calls } = make(SELF, null);
    expect(get(SELF)).toBeNull();
    expect(calls).toEqual([]);
  });

  it('another guid: the ServerObject path answers with its figure, posed at its own motion table\'s rest frames; the paperdoll is not read', () => {
    const { get, calls, otherFigure } = make(SELF, lookOf(1));
    const src = get(OTHER)!;
    expect(src.figure).toBe(otherFigure);
    expect(src.frames).toBe(REST);
    expect(calls).toEqual([`other ${OTHER}`, `rest ${0x09000042}`]);
  });

  it('another guid: the rest frames beat the live frames; the live frames stand in only when the table has none', () => {
    const { get, LIVE, setRest } = make(SELF, lookOf(1));
    expect(get(OTHER)!.frames).not.toBe(LIVE);
    setRest(null);
    expect(get(OTHER)!.frames).toBe(LIVE);
  });

  it('another guid that is gone: no figure', () => {
    const get = createExamineFigureSource({ selfGuid: () => SELF, paperdollFigure: () => null, restFrames: () => REST, selfMotionTableId: () => 0, other: () => null });
    expect(get(OTHER)).toBeNull();
  });

  it('before login (no self guid) every guid is another object\'s', () => {
    const { get, otherFigure } = make(null, lookOf(1));
    expect(get(SELF)!.figure).toBe(otherFigure);
  });
});
