/**
 * The CreatureMode view seam (dreamweave/acgl2/creatureViews.ts, A4.8c.2): what the viewport and the host receive, in what order, and every way a view says
 * "draw this with three.js instead" (a false from `draw`, a null from `open`). A recording fake stands in for the viewport, so the assertions are on the calls
 * the core would get, not on the seam's own state.
 */
import { describe, expect, it } from 'vitest';
import {
  CreatureViewsHost, viewKnobsFromSearch,
  type Acgl2ViewKnobs, type Acgl2ViewportLike, type CreatureViewHostDeps,
} from '../packages/renderer/src/dreamweave/acgl2/creatureViews.ts';

interface Rig {
  host: CreatureViewsHost;
  log: string[];
  logs: string[];
  state: { wanted: boolean; contextLost: boolean; hasInstance: boolean; hasViewports: boolean; hasDresser: boolean; knobs: Acgl2ViewKnobs; readOk: boolean; throwIn: string | null; complete: boolean; createdHandle: number };
  created: Array<Record<string, unknown>>;
  vp: Acgl2ViewportLike;
  reads: Array<Uint8Array | Uint8ClampedArray>;
  offscreens: Array<[number, number]>;
  canvas: (w: number, h: number) => HTMLCanvasElement;
  puts: ImageData[];
}

function rig(): Rig {
  const log: string[] = [], logs: string[] = [];
  const created: Array<Record<string, unknown>> = [];
  const reads: Array<Uint8Array | Uint8ClampedArray> = [];
  const offscreens: Array<[number, number]> = [];
  const puts: ImageData[] = [];
  const state: Rig['state'] = { wanted: true, contextLost: false, hasInstance: true, hasViewports: true, hasDresser: true, knobs: { paperdoll: true, examine: true, chargen: true, barber: true }, readOk: true, throwIn: null, complete: true, createdHandle: 7 };
  const maybeThrow = (where: string): void => { if (state.throwIn === where) throw new Error(`${where} broke`); };
  const target = { id: 'target' };
  const vp: Acgl2ViewportLike = {
    objects: {
      create: (init) => { created.push(init as unknown as Record<string, unknown>); log.push('create'); return state.createdHandle; },
      remove: (h) => { log.push(`remove ${h}`); return true; },
      setTranslucency: (h, p, t) => { log.push(`translucency ${h} ${p} ${t}`); return true; },
      setLuminosity: (h, p, v) => { log.push(`luminosity ${h} ${p} ${v}`); return true; },
      setDiffuse: (h, p, d) => { log.push(`diffuse ${h} ${p} ${d}`); return true; },
    },
    setCamera: (pos, roll) => { log.push(`camera ${pos.join(',')} ${roll}`); },
    setLight: (dir, i) => { log.push(`light ${dir.join(',')} ${i}`); },
    placeAtOrigin: (h, heading, frames) => { log.push(`place ${h} ${heading} ${frames ? 'frames' : 'rest'}`); return true; },
    offscreen: (w, h) => { log.push('offscreen'); offscreens.push([w, h]); return { target, read: (into) => { log.push('read'); maybeThrow('read'); reads.push(into); return state.readOk; } }; },
    render: (t, time) => { log.push(`render ${t === target} ${time}`); maybeThrow('render'); return null; },
    dispose: () => { log.push('dispose'); },
  };
  const deps: CreatureViewHostDeps = {
    instance: () => (state.hasInstance ? {
      viewports: state.hasViewports ? { create: (init) => { log.push('viewport'); created.push({ viewportInit: init }); return vp; } } : null,
      appearance: state.hasDresser ? { set: (h, input) => { log.push(`dress ${h} ${JSON.stringify(input)}`); return true; }, complete: () => state.complete } : null,
      invalidateGlState: () => { log.push('invalidate'); },
    } : null),
    wanted: () => state.wanted,
    contextLost: () => state.contextLost,
    knobs: () => state.knobs,
    disableViews: () => { log.push('disableViews'); const k = state.knobs; k.paperdoll = k.examine = k.chargen = k.barber = false; },
    resetState: () => { log.push('reset'); },
    log: (m) => { logs.push(m); },
  };
  const canvas = (w: number, h: number): HTMLCanvasElement => {
    const ctx = {
      createImageData: (cw: number, ch: number) => { log.push('createImageData'); return { width: cw, height: ch, data: new Uint8ClampedArray(cw * ch * 4) } as ImageData; },
      putImageData: (img: ImageData) => { log.push('put'); puts.push(img); },
    };
    return { width: w, height: h, getContext: () => ctx } as unknown as HTMLCanvasElement;
  };
  return { host: new CreatureViewsHost(deps), log, logs, state, created, vp, reads, offscreens, canvas, puts };
}

describe('acgl2views knob', () => {
  it.each([
    ['', true, true, true, true], ['?acgl2=1', true, true, true, true], ['?acgl2views=1', true, true, true, true],
    ['?acgl2views=0', false, false, false, false], ['?acgl2views=off', false, false, false, false],
    ['?acgl2views=paperdoll,examine', true, true, false, false], ['?acgl2views=Barber', false, false, false, true],
    ['?acgl2views=nonsense', false, false, false, false],
  ])('%s -> paperdoll %s examine %s chargen %s barber %s', (search, p, e, c, b) => {
    expect(viewKnobsFromSearch(search)).toEqual({ paperdoll: p, examine: e, chargen: c, barber: b });
  });
});

describe('the gate: open answers null whenever the caller should keep its three.js draw', () => {
  it('opens a viewport that clears to transparent and writes display-encoded colour, when everything allows it', () => {
    const r = rig();
    expect(r.host.open('paperdoll')).not.toBeNull();
    expect(r.created[0]).toEqual({ viewportInit: { rect: { x: 0, y: 0, width: 1, height: 1 }, clearColor: [0, 0, 0, 0], outputSrgb: true } });
    expect(r.host.openCount).toBe(1);
  });

  it.each([
    ['the switch is not wanted', (s: Rig['state']) => { s.wanted = false; }],
    ['there is no built instance', (s: Rig['state']) => { s.hasInstance = false; }],
    ['the instance has no viewports', (s: Rig['state']) => { s.hasViewports = false; }],
    ['the context is lost', (s: Rig['state']) => { s.contextLost = true; }],
    ['the kind\'s knob is off', (s: Rig['state']) => { s.knobs.examine = false; }],
  ])('%s', (_why, apply) => {
    const r = rig();
    apply(r.state);
    expect(r.host.open('examine')).toBeNull();
    expect(r.log).toEqual([]); // no viewport was made, nothing was drawn
  });

  it('does not need the world frame: nothing here reads whether acgl2 is drawing the world (chargen has none)', () => {
    const r = rig();
    expect(r.host.open('chargen')).not.toBeNull();
  });

  it('a viewport create that throws is a null, logs once, and turns every view off for the session', () => {
    const r = rig();
    const a = (r.host as unknown as { deps: CreatureViewHostDeps }).deps;
    const bad = new CreatureViewsHost({ ...a, instance: () => ({ viewports: { create: () => { throw new Error('band full'); } }, invalidateGlState() {} }) });
    expect(bad.open('paperdoll')).toBeNull();
    expect(r.state.knobs).toEqual({ paperdoll: false, examine: false, chargen: false, barber: false });
    expect(r.logs).toHaveLength(1);
    expect(r.host.open('barber')).toBeNull();
  });
});

describe('draw: the call order the shared context needs, and what reaches the canvas', () => {
  function drawn(): { r: Rig; view: NonNullable<ReturnType<CreatureViewsHost['open']>>; canvas: HTMLCanvasElement } {
    const r = rig();
    const view = r.host.open('paperdoll')!;
    expect(view.setFigure({ setupId: 0x02000001, objScale: 1.2 })).toBe(true);
    r.log.length = 0;
    return { r, view, canvas: r.canvas(96, 64) };
  }

  it('resetState and invalidateGlState first, then the target, the render, the readback, resetState after, and only then the canvas is written', () => {
    const { r, view, canvas } = drawn();
    expect(view.draw(canvas)).toBe(true);
    expect(r.log).toEqual(['reset', 'invalidate', 'offscreen', 'render true 0', 'createImageData', 'read', 'reset', 'put']);
    expect(r.offscreens).toEqual([[96, 64]]);
    expect(r.reads[0]).toBe(r.puts[0].data); // the readback goes straight into the ImageData's bytes
  });

  it('a second draw of the same canvas reuses the target request and the ImageData; another size asks for another target', () => {
    const { r, view, canvas } = drawn();
    view.draw(canvas); r.log.length = 0;
    expect(view.draw(canvas)).toBe(true);
    expect(r.log).toEqual(['reset', 'invalidate', 'render true 0', 'read', 'reset', 'put']);
    expect(r.puts[1]).toBe(r.puts[0]);
    r.log.length = 0;
    expect(view.draw(r.canvas(48, 32))).toBe(true);
    expect(r.offscreens).toEqual([[96, 64], [48, 32]]);
    expect(r.log.filter((x) => x === 'createImageData')).toHaveLength(1);
  });

  it('a readback that answers false (a lost context) leaves the canvas untouched, still resets the host state, and does not turn the views off', () => {
    const { r, view, canvas } = drawn();
    r.state.readOk = false;
    expect(view.draw(canvas)).toBe(false);
    expect(r.log).toEqual(['reset', 'invalidate', 'offscreen', 'render true 0', 'createImageData', 'read', 'reset']);
    expect(r.state.knobs.paperdoll).toBe(true);
  });

  it.each([
    ['the context is lost', (s: Rig['state']) => { s.contextLost = true; }],
    ['the switch went off', (s: Rig['state']) => { s.wanted = false; }],
    ['the knob went off', (s: Rig['state']) => { s.knobs.paperdoll = false; }],
  ])('%s after open: draw is false and issues no GL work', (_why, apply) => {
    const { r, view, canvas } = drawn();
    apply(r.state);
    expect(view.draw(canvas)).toBe(false);
    expect(r.log).toEqual([]);
  });

  it('is false with no figure, for an empty canvas, and after close', () => {
    const r = rig();
    const view = r.host.open('paperdoll')!;
    expect(view.draw(r.canvas(8, 8))).toBe(false); // no figure yet
    view.setFigure({ setupId: 1 });
    r.log.length = 0;
    expect(view.draw(r.canvas(0, 8))).toBe(false);
    expect(r.log).toEqual([]);
    view.close();
    expect(view.draw(r.canvas(8, 8))).toBe(false);
  });

  it('a throw in the render is a false, restores the host state, logs once, closes the view and turns the views off', () => {
    const { r, view, canvas } = drawn();
    r.state.throwIn = 'render';
    expect(view.draw(canvas)).toBe(false);
    expect(r.log).toEqual(['reset', 'invalidate', 'offscreen', 'render true 0', 'reset', 'disableViews', 'remove 7', 'dispose']);
    expect(r.logs).toHaveLength(1);
    expect(r.host.openCount).toBe(0);
    expect(r.host.open('paperdoll')).toBeNull();
  });
});

describe('a fault closes every open view, and `closed` tells the caller to reopen', () => {
  it('a throw in one view gives every other open view its viewport and figure back (they hold band rows the world feed shares)', () => {
    const r = rig();
    const a = r.host.open('paperdoll')!, b = r.host.open('examine')!;
    a.setFigure({ setupId: 1 }); b.setFigure({ setupId: 2 });
    r.log.length = 0;
    r.state.throwIn = 'render';
    expect(b.draw(r.canvas(8, 8))).toBe(false);
    expect(r.log.filter((x) => x === 'dispose')).toHaveLength(2);
    expect(r.log.filter((x) => x === 'remove 7')).toHaveLength(2);
    expect(r.host.openCount).toBe(0);
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(true);
  });

  it('closed is true after close, after closeAll either way, and after a fault; a refusal leaves the view open', () => {
    const r = rig();
    const a = r.host.open('paperdoll')!;
    expect(a.closed).toBe(false);
    r.state.createdHandle = -1;
    expect(a.setFigure({ setupId: 1 })).toBe(false); // a full band: a refusal
    r.state.createdHandle = 7;
    r.state.complete = false;
    expect(a.setFigure({ setupId: 1, appearance: { paletteColors: [1] } })).toBe(false); // a partial dress
    expect(a.closed).toBe(false);
    r.state.complete = true;
    expect(a.setFigure({ setupId: 1 })).toBe(true); // still usable
    a.close();
    expect(a.closed).toBe(true);
    const b = r.host.open('chargen')!;
    r.host.closeAll(false);
    expect(b.closed).toBe(true);
    const c = r.host.open('barber')!;
    r.host.closeAll(true);
    expect(c.closed).toBe(true);
  });

  it('after the switch goes off and on, the held view is closed and a fresh open works (the caller\'s rule: reopen when `closed`)', () => {
    const r = rig();
    let view = r.host.open('paperdoll')!;
    view.setFigure({ setupId: 1 });
    r.host.closeAll(true); // what setEnabled(false) does
    expect(view.closed).toBe(true);
    expect(view.draw(r.canvas(8, 8))).toBe(false);
    if (view.closed) view = r.host.open('paperdoll')!;
    expect(view.closed).toBe(false);
    expect(view.setFigure({ setupId: 1 })).toBe(true);
    expect(view.draw(r.canvas(8, 8))).toBe(true);
  });

  it('after a fault the views are off for the session: open answers null, so the caller keeps three', () => {
    const r = rig();
    const v = r.host.open('paperdoll')!;
    v.setFigure({ setupId: 1 });
    r.state.throwIn = 'render';
    v.draw(r.canvas(8, 8));
    expect(v.closed).toBe(true);
    expect(r.host.open('paperdoll')).toBeNull();
  });
});

describe('the figure', () => {
  it('create receives the Setup, the scale and the part changes (and no physics state); a figure with nothing to dress makes no appearance call', () => {
    const r = rig();
    const view = r.host.open('paperdoll')!;
    const desc = { animPartChanges: [{ partIndex: 3, partId: 0x01000abc }] };
    expect(view.setFigure({ setupId: 0x02000123, objScale: 1.5, desc, appearance: { paletteColors: [] } })).toBe(true);
    expect(r.created[1]).toEqual({ setupId: 0x02000123, objScale: 1.5, desc, physicsState: 0 });
    expect(r.log.some((x) => x.startsWith('dress'))).toBe(false);
  });

  it('dresses through the appearance layer with exactly the appearance given', () => {
    const r = rig();
    const view = r.host.open('paperdoll')!;
    const ap = { paletteColors: [1, 2, 3], perPartTextureOverrides: new Map([[2, new Map([[10, 11]])]]) };
    expect(view.setFigure({ setupId: 1, appearance: ap })).toBe(true);
    const dress = r.log.find((x) => x.startsWith('dress'))!;
    expect(dress.startsWith('dress 7 ')).toBe(true);
    expect(dress).toContain('"paletteColors":[1,2,3]');
  });

  it.each([
    ['a partial dress (complete is false)', (s: Rig['state']) => { s.complete = false; }],
    ['no appearance layer', (s: Rig['state']) => { s.hasDresser = false; }],
  ])('%s: the figure is taken back out and the view says false, so three draws that figure and never an undressed one', (_why, apply) => {
    const r = rig();
    const view = r.host.open('paperdoll')!;
    apply(r.state);
    expect(view.setFigure({ setupId: 1, appearance: { paletteColors: [1] } })).toBe(false);
    expect(r.log).toContain('remove 7');
    expect(r.logs).toEqual([]); // a refusal, not a fault: the views stay on
    expect(r.state.knobs.paperdoll).toBe(true);
    expect(view.draw(r.canvas(8, 8))).toBe(false);
  });

  it('a refused create (a full band) is a false and draw is false', () => {
    const r = rig();
    const view = r.host.open('paperdoll')!;
    r.state.createdHandle = -1;
    expect(view.setFigure({ setupId: 1 })).toBe(false);
    expect(view.draw(r.canvas(8, 8))).toBe(false);
  });

  it('a new figure removes the old one first; a translucency is applied to every part only when it is not 0', () => {
    const r = rig();
    const view = r.host.open('examine')!;
    view.setFigure({ setupId: 1 });
    r.log.length = 0;
    view.setFigure({ setupId: 2, translucency: 0.4 });
    expect(r.log).toEqual(['remove 7', 'create', 'translucency 7 -1 0.4']);
    r.log.length = 0;
    view.setFigure({ setupId: 3, translucency: 0 });
    expect(r.log).toEqual(['remove 7', 'create']);
  });

  it('pose, camera, light and part lighting reach the viewport as given; part lighting restores luminosity 0 and diffuse 1', () => {
    const r = rig();
    const view = r.host.open('paperdoll')!;
    expect(view.setPose(null, 191.3679)).toBe(false); // no figure yet
    view.setFigure({ setupId: 1 });
    r.log.length = 0;
    const frames = [null];
    expect(view.setPose(frames, 191.3679)).toBe(true);
    expect(view.setPose(null, 0)).toBe(true);
    view.setCamera([0.2, -2.7, 0.9], 5);
    view.setLight([0.3, 1.9, 0.65], 2);
    expect(view.setPartLighting([3, 4], { luminosity: 0.99, diffuse: 1 })).toBe(true);
    expect(view.setPartLighting(null, { luminosity: 0, diffuse: 0.35 })).toBe(true);
    expect(view.setPartLighting(null, null)).toBe(true);
    expect(r.log).toEqual([
      'place 7 191.3679 frames', 'place 7 0 rest', 'camera 0.2,-2.7,0.9 5', 'light 0.3,1.9,0.65 2',
      'luminosity 7 3 0.99', 'diffuse 7 3 1', 'luminosity 7 4 0.99', 'diffuse 7 4 1',
      'luminosity 7 -1 0', 'diffuse 7 -1 0.35',
      'luminosity 7 -1 0', 'diffuse 7 -1 1',
    ]);
  });
});

describe('closing', () => {
  it('close removes the figure and disposes the viewport once; a second close does nothing', () => {
    const r = rig();
    const view = r.host.open('barber')!;
    view.setFigure({ setupId: 1 });
    r.log.length = 0;
    view.close(); view.close();
    expect(r.log).toEqual(['remove 7', 'dispose']);
    expect(r.host.openCount).toBe(0);
  });

  it('closeAll(false) (the instance is gone) forgets every view without touching the dead viewports; closeAll(true) gives them back', () => {
    const r = rig();
    r.host.open('paperdoll')!.setFigure({ setupId: 1 });
    r.host.open('chargen')!.setFigure({ setupId: 1 });
    r.log.length = 0;
    r.host.closeAll(false);
    expect(r.log).toEqual([]);
    expect(r.host.openCount).toBe(0);
    r.host.open('paperdoll')!.setFigure({ setupId: 1 });
    r.log.length = 0;
    r.host.closeAll(true);
    expect(r.log).toEqual(['remove 7', 'dispose']);
  });
});
