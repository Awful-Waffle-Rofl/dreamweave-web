/**
 * The scene view seam (dreamweave/acgl2/sceneViews.ts, C11): what the viewport and the host receive, in what order, and every way a view says "nothing was drawn"
 * (a null from `open`, a false from `draw`). A recording fake stands in for the viewport, so the assertions are on the calls the core would get. There is no other draw:
 * a refusal is a blank view for the caller, never a three.js one.
 */
import { describe, expect, it } from 'vitest';
import * as Acgl2Markers from '../packages/acgl2/src/world/Markers.ts';
import {
  SCENE_BLEND_NORMAL, SCENE_CULL_NONE, SCENE_DEPTH_DEFAULT, SCENE_DEPTH_OFF, SCENE_DEPTH_WRITE, SCENE_SHADE_COLOR, SCENE_SHADE_LIT,
  SceneViewsHost, type SceneViewHostDeps, type SceneViewportLike,
} from '../packages/renderer/src/dreamweave/acgl2/sceneViews.ts';

interface Rig {
  host: SceneViewsHost;
  log: string[];
  logs: string[];
  state: { wanted: boolean; contextLost: boolean; hasInstance: boolean; hasViewports: boolean; readOk: boolean; throwIn: string | null; createThrows: boolean };
  created: Array<Record<string, unknown>>;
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
  const state: Rig['state'] = { wanted: true, contextLost: false, hasInstance: true, hasViewports: true, readOk: true, throwIn: null, createThrows: false };
  const maybeThrow = (where: string): void => { if (state.throwIn === where) throw new Error(`${where} broke`); };
  const target = { id: 'target' };
  const vp: SceneViewportLike = {
    markers: {
      defineMesh: () => true, removeMesh: () => true, setHemisphere: () => {}, begin: () => { log.push('begin'); },
      next: () => ({}) as never,
      stats: { meshes: 2, items: 3, draws: 1, skipped: 2, meshUploads: 2 },
    },
    setLookAt: (eye, tgt, fov, near, far) => { log.push(`lookAt ${eye.join(',')} ${tgt.join(',')} ${fov} ${near} ${far}`); maybeThrow('setLookAt'); },
    setLight: (dir, i) => { log.push(`light ${dir.join(',')} ${i}`); maybeThrow('setLight'); },
    setAmbient: (a) => { log.push(`ambient ${a}`); },
    offscreen: (w, h) => { log.push('offscreen'); offscreens.push([w, h]); return { target, read: (into) => { log.push('read'); maybeThrow('read'); reads.push(into); return state.readOk; } }; },
    render: (t, time) => { log.push(`render ${t === target} ${time}`); maybeThrow('render'); return null; },
    dispose: () => { log.push('dispose'); },
  };
  const deps: SceneViewHostDeps = {
    instance: () => (state.hasInstance ? {
      viewports: state.hasViewports ? { create: (init) => { log.push('viewport'); created.push({ viewportInit: init }); if (state.createThrows) throw new Error('create broke'); return vp; } } : null,
      invalidateGlState: () => { log.push('invalidate'); },
    } : null),
    wanted: () => state.wanted,
    contextLost: () => state.contextLost,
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
  return { host: new SceneViewsHost(deps), log, logs, state, created, reads, offscreens, canvas, puts };
}

describe('the scene view constants repeat the MarkerPass\'s (the acgl2 module is loaded lazily)', () => {
  it('blend, shade, cull and depth', () => {
    expect([SCENE_BLEND_NORMAL, SCENE_SHADE_COLOR, SCENE_SHADE_LIT, SCENE_CULL_NONE]).toEqual([Acgl2Markers.MARKER_BLEND_NORMAL, Acgl2Markers.MARKER_SHADE_COLOR, Acgl2Markers.MARKER_SHADE_LIT, Acgl2Markers.MARKER_CULL_NONE]);
    expect([SCENE_DEPTH_DEFAULT, SCENE_DEPTH_WRITE, SCENE_DEPTH_OFF]).toEqual([Acgl2Markers.MARKER_DEPTH_DEFAULT, Acgl2Markers.MARKER_DEPTH_WRITE, Acgl2Markers.MARKER_DEPTH_OFF]);
  });
});

describe('the gate: open answers null whenever acgl2 cannot draw a view', () => {
  it('opens an opaque-black, both-sides, display-encoded viewport when everything allows it', () => {
    const r = rig();
    expect(r.host.open()).not.toBeNull();
    expect(r.created[0]).toEqual({ viewportInit: { rect: { x: 0, y: 0, width: 1, height: 1 }, clearColor: [0, 0, 0, 1], cullNone: true, outputSrgb: true } });
    expect(r.host.openCount).toBe(1);
  });

  it.each([
    ['the switch is not wanted', (s: Rig['state']) => { s.wanted = false; }],
    ['there is no built instance', (s: Rig['state']) => { s.hasInstance = false; }],
    ['the instance has no viewports', (s: Rig['state']) => { s.hasViewports = false; }],
    ['the context is lost', (s: Rig['state']) => { s.contextLost = true; }],
  ])('%s', (_why, apply) => {
    const r = rig();
    apply(r.state);
    expect(r.host.open()).toBeNull();
    expect(r.created).toEqual([]);
    expect(r.host.openCount).toBe(0);
  });

  it('a viewport that cannot be created (a full band, no dats yet) is a null and a log line, never a throw', () => {
    const r = rig();
    r.state.createThrows = true;
    expect(r.host.open()).toBeNull();
    expect(r.logs.length).toBe(1);
    expect(r.host.openCount).toBe(0);
  });
});

describe('draw', () => {
  it('brackets the render with the GL-state calls, makes the target once per size and reads it into the canvas image', () => {
    const r = rig();
    const v = r.host.open()!;
    const canvas = r.canvas(64, 32);
    r.log.length = 0;
    expect(v.draw(canvas)).toBe(true);
    expect(r.log).toEqual(['reset', 'invalidate', 'offscreen', 'render true 0', 'createImageData', 'read', 'reset', 'put']);
    expect(r.offscreens).toEqual([[64, 32]]);
    expect(r.reads[0]!.length).toBe(64 * 32 * 4);
    r.log.length = 0;
    expect(v.draw(canvas)).toBe(true);
    expect(r.log).toEqual(['reset', 'invalidate', 'render true 0', 'read', 'reset', 'put']); // same size: the target and the image are kept
    expect(v.draw(r.canvas(80, 40))).toBe(true);
    expect(r.offscreens).toEqual([[64, 32], [80, 40]]);
  });

  it('is false and untouched for an empty canvas, a lost context and a failed read (the canvas keeps its last good frame)', () => {
    const r = rig();
    const v = r.host.open()!;
    expect(v.draw(r.canvas(0, 10))).toBe(false);
    expect(r.puts.length).toBe(0);
    r.state.readOk = false;
    expect(v.draw(r.canvas(8, 8))).toBe(false);
    expect(r.puts.length).toBe(0);
    expect(v.closed).toBe(false); // a failed read is not a fault
    r.state.readOk = true;
    r.state.contextLost = true;
    expect(v.draw(r.canvas(8, 8))).toBe(false);
  });

  it('a throw logs once, closes that view for good, gives its viewport back and leaves the GL state reset', () => {
    const r = rig();
    const v = r.host.open()!;
    const other = r.host.open()!;
    r.state.throwIn = 'render';
    r.log.length = 0;
    expect(v.draw(r.canvas(8, 8))).toBe(false);
    expect(v.closed).toBe(true);
    expect(r.logs.length).toBe(1);
    expect(r.log.filter((l) => l === 'dispose').length).toBe(1);
    expect(r.log.slice(-2)).toEqual(['reset', 'dispose']); // reset again after the throw, then the viewport goes
    expect(other.closed).toBe(false); // one view's fault does not take the others
    expect(r.host.openCount).toBe(1);
    r.state.throwIn = null;
    expect(v.draw(r.canvas(8, 8))).toBe(false); // closed for good
    expect(v.closed).toBe(true);
  });

  it('a throw from setLookAt or setLight closes the view too', () => {
    for (const where of ['setLookAt', 'setLight']) {
      const r = rig();
      const v = r.host.open()!;
      r.state.throwIn = where;
      if (where === 'setLookAt') v.setLookAt([0, 0, 0], [0, 0, 1], 45, 0.5, 600); else v.setLight([0, 0, -1], 1);
      expect(v.closed).toBe(true);
      expect(r.logs.length).toBe(1);
    }
  });

  it('setLight also zeroes the viewport ambient: the scene is lit by its own hemisphere and sun only', () => {
    const r = rig();
    const v = r.host.open()!;
    v.setLight([30, -20, -80], 1.2);
    expect(r.log).toContain('light 30,-20,-80 1.2');
    expect(r.log).toContain('ambient 0');
  });
});

describe('a closed view', () => {
  it('answers an inert marker pass: reading and writing it throws nothing, defines nothing, and the report skips the view', () => {
    const r = rig();
    const v = r.host.open()!;
    v.close();
    const m = v.markers;
    expect(() => { m.begin(); m.next(); m.setHemisphere([0, 0, 0], [0, 0, 0]); }).not.toThrow();
    expect(m.defineMesh(1, [0, 0, 0, 1, 0, 0, 0, 1, 0], [0, 1, 2])).toBe(false);
    expect(m.removeMesh(1)).toBe(false);
    expect(r.host.report()).toEqual([]);
  });
});

describe('the debug report', () => {
  it('lists the marker pass books of every open view and nothing for a closed one', () => {
    const r = rig();
    expect(r.host.report()).toEqual([]);
    const a = r.host.open()!;
    r.host.open();
    expect(r.host.report()).toEqual([{ meshes: 2, items: 3, draws: 1, skipped: 2, meshUploads: 2 }, { meshes: 2, items: 3, draws: 1, skipped: 2, meshUploads: 2 }]);
    a.close();
    expect(r.host.report().length).toBe(1);
  });
});

describe('close and the switch', () => {
  it('close gives the viewport back once and is safe twice', () => {
    const r = rig();
    const v = r.host.open()!;
    v.close(); v.close();
    expect(r.log.filter((l) => l === 'dispose').length).toBe(1);
    expect(v.closed).toBe(true);
    expect(r.host.openCount).toBe(0);
  });

  it('closeAll(true) gives every viewport back; closeAll(false) (the instance died) only closes the views', () => {
    const r = rig();
    const a = r.host.open()!, b = r.host.open()!;
    r.host.closeAll(true);
    expect(a.closed && b.closed).toBe(true);
    expect(r.log.filter((l) => l === 'dispose').length).toBe(2);
    const c = r.host.open()!;
    r.log.length = 0;
    r.host.closeAll(false);
    expect(c.closed).toBe(true);
    expect(r.log.filter((l) => l === 'dispose').length).toBe(0);
  });

  it('a view whose switch went off answers false without touching the viewport', () => {
    const r = rig();
    const v = r.host.open()!;
    r.state.wanted = false;
    r.log.length = 0;
    expect(v.draw(r.canvas(8, 8))).toBe(false);
    v.setLookAt([0, 0, 0], [0, 0, 1], 45, 0.5, 600);
    expect(r.log).toEqual([]);
  });
});
