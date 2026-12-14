/**
 * The direct draw of a host that owns its GL context (dreamweave/acgl2/creatureViews.ts, `CreatureViewHostDeps.presentCanvas`): the front door's standalone stage.
 * The view renders into the host's own canvas as an image target and the 2D canvas takes it with `drawImage` in the same task. A recording fake stands in for the
 * viewport and the canvases, so the assertions are on the calls the core and the canvas would get: no offscreen target, no `readPixels`-style read and no
 * `putImageData` on this path, and a context lost during the render leaves the last good frame.
 */
import { describe, expect, it } from 'vitest';
import { CreatureViewsHost, type Acgl2ViewportLike, type CreatureViewHostDeps } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.ts';

interface Rig {
  host: CreatureViewsHost;
  log: string[];
  state: { contextLost: boolean; lostAfterRender: boolean; presented: boolean };
  sizes: Array<[number, number]>;
  glCanvas: HTMLCanvasElement;
  canvas: (w: number, h: number) => HTMLCanvasElement;
}

function rig(withPresent: boolean): Rig {
  const log: string[] = [];
  const sizes: Array<[number, number]> = [];
  const state: Rig['state'] = { contextLost: false, lostAfterRender: false, presented: true };
  const glCanvas = { id: 'gl' } as unknown as HTMLCanvasElement;
  const vp: Acgl2ViewportLike = {
    objects: {
      create: () => { log.push('create'); return 7; },
      remove: () => true,
      setTranslucency: () => true, setLuminosity: () => true, setDiffuse: () => true,
    },
    setCamera: () => undefined, setLight: () => undefined, placeAtOrigin: () => true,
    offscreen: () => { log.push('offscreen'); return { target: {}, read: () => { log.push('read'); return true; } }; },
    render: (t, time) => {
      const x = t as { framebuffer?: unknown; image?: boolean; width?: number; height?: number };
      log.push(`render fb=${x.framebuffer === null ? 'null' : 'other'} image=${x.image} ${x.width}x${x.height} t=${time}`);
      if (state.lostAfterRender) state.contextLost = true;
      return null;
    },
    dispose: () => undefined,
  };
  const deps: CreatureViewHostDeps = {
    instance: () => ({
      viewports: { create: () => vp },
      appearance: { set: () => true, complete: () => true },
      invalidateGlState: () => { log.push('invalidate'); },
    }),
    wanted: () => true,
    contextLost: () => state.contextLost,
    resetState: () => { log.push('reset'); },
    presentCanvas: withPresent ? (w, h) => { sizes.push([w, h]); return state.presented ? glCanvas : null; } : undefined,
    log: () => undefined,
  };
  const canvas = (w: number, h: number): HTMLCanvasElement => {
    const ctx = {
      createImageData: (cw: number, ch: number) => { log.push('createImageData'); return { width: cw, height: ch, data: new Uint8ClampedArray(cw * ch * 4) } as ImageData; },
      putImageData: () => { log.push('put'); },
      clearRect: (x: number, y: number, cw: number, ch: number) => { log.push(`clear ${x},${y},${cw},${ch}`); },
      drawImage: (src: unknown, x: number, y: number) => { log.push(`drawImage ${src === glCanvas ? 'gl' : 'other'} ${x},${y}`); },
    };
    return { width: w, height: h, getContext: () => ctx } as unknown as HTMLCanvasElement;
  };
  return { host: new CreatureViewsHost(deps), log, state, sizes, glCanvas, canvas };
}

function open(r: Rig) {
  const view = r.host.open('chargen')!;
  expect(view.setFigure({ setupId: 0x02000001 })).toBe(true);
  r.log.length = 0;
  return view;
}

describe('a host with a presentCanvas draws straight into it and the 2D canvas takes it with drawImage', () => {
  it('reset, invalidate, then the image-target render into the default framebuffer at the canvas size, reset, clear, drawImage: nothing is read back', () => {
    const r = rig(true);
    const view = open(r);
    expect(view.draw(r.canvas(96, 64))).toBe(true);
    expect(r.log).toEqual(['reset', 'invalidate', 'render fb=null image=true 96x64 t=0', 'reset', 'clear 0,0,96,64', 'drawImage gl 0,0']);
    expect(r.sizes).toEqual([[96, 64]]);
    expect(r.log).not.toContain('offscreen');
    expect(r.log).not.toContain('read');
    expect(r.log).not.toContain('put');
    expect(r.log).not.toContain('createImageData');
  });

  it('every draw asks the host for its canvas at the size of the one it paints (a resize is the host\'s to apply)', () => {
    const r = rig(true);
    const view = open(r);
    view.draw(r.canvas(96, 64));
    r.log.length = 0;
    expect(view.draw(r.canvas(192, 128))).toBe(true);
    expect(r.sizes).toEqual([[96, 64], [192, 128]]);
    expect(r.log[2]).toBe('render fb=null image=true 192x128 t=0');
  });

  it('a context lost during the render leaves the 2D canvas as it was (no clear, no drawImage) and still resets the host state', () => {
    const r = rig(true);
    const view = open(r);
    r.state.lostAfterRender = true;
    expect(view.draw(r.canvas(96, 64))).toBe(false);
    expect(r.log).toEqual(['reset', 'invalidate', 'render fb=null image=true 96x64 t=0', 'reset']);
  });

  it('a host that answers no canvas (null) takes the offscreen path', () => {
    const r = rig(true);
    const view = open(r);
    r.state.presented = false;
    expect(view.draw(r.canvas(96, 64))).toBe(true);
    expect(r.log).toEqual(['reset', 'invalidate', 'offscreen', 'render fb=other image=undefined undefinedxundefined t=0', 'createImageData', 'read', 'reset', 'put']);
  });

  it('a host without presentCanvas (the in-game host) keeps the offscreen path and its readback', () => {
    const r = rig(false);
    const view = open(r);
    expect(view.draw(r.canvas(96, 64))).toBe(true);
    expect(r.log).toEqual(['reset', 'invalidate', 'offscreen', 'render fb=other image=undefined undefinedxundefined t=0', 'createImageData', 'read', 'reset', 'put']);
    expect(r.log).not.toContain('drawImage gl 0,0');
  });
});
