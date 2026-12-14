/**
 * The front door preview's stage (preview/stage.ts `wrapInstance`): the browser's context-loss protocol and what the doll does through it, over a hand-built
 * instance and viewport (no DAT) plus, where the client dats are present, the REAL standalone acgl2 on the fake GL context.
 *  - `webglcontextlost` is cancelled (without `preventDefault` the browser never restores the context) and the kit hears it;
 *  - while the context is lost a draw reads nothing and leaves the 2D canvas as it was (the last good frame stays on the page);
 *  - `webglcontextrestored` rebuilds the instance (`restoreContext`, `finishPrograms`) and the next draw puts pixels on the canvas again;
 *  - a restore that throws leaves the doll absent for good: the open view is closed, no new one opens, the kit is told to redraw (and then reports unavailable);
 *  - dispose is idempotent and takes its listeners away.
 */
import { describe, expect, it, vi } from 'vitest';
import { wrapInstance, type StageHooks } from '../packages/renderer/src/dreamweave/frontdoor/preview/stage.js';
import type { Acgl2ViewportLike } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.js';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { standaloneDoll } from './_harness/standaloneDoll.ts';
import { existsSync } from 'node:fs';

interface Rig {
  stage: ReturnType<typeof wrapInstance>;
  events: EventTarget;
  hooks: { lost: number; restored: number };
  state: { lost: boolean; restoreThrows: boolean; linkFails: boolean };
  calls: string[];
  canvas: { width: number; height: number; puts: number; getContext: () => unknown };
}

function rig(): Rig {
  const calls: string[] = [];
  const state = { lost: false, restoreThrows: false, linkFails: false };
  const hooks = { lost: 0, restored: 0 };
  const vp: Acgl2ViewportLike = {
    objects: { create: () => 5, remove: () => true, setTranslucency: () => true, setLuminosity: () => true, setDiffuse: () => true },
    setCamera: () => undefined, setLight: () => undefined, placeAtOrigin: () => true,
    offscreen: () => ({ target: {}, read: () => !state.lost }), render: () => null, dispose: () => { calls.push('vp.dispose'); },
  };
  const inst = {
    health: { ok: true }, viewports: { create: () => vp }, appearance: null, particles: null,
    finishPrograms: () => { calls.push('finishPrograms'); return state.linkFails ? 'link failed' : null; },
    attachDats: () => undefined,
    restoreContext: () => { calls.push('restoreContext'); if (state.restoreThrows) throw new Error('restore broke'); },
    invalidateGlState: () => undefined,
    dispose: () => { calls.push('instance.dispose'); },
  };
  const events = new EventTarget();
  const gl = { isContextLost: () => state.lost, getExtension: () => ({ loseContext: () => { calls.push('loseContext'); } }) } as never;
  const h: StageHooks = { onLost: () => { hooks.lost++; }, onRestored: () => { hooks.restored++; } };
  const stage = wrapInstance(inst as never, gl, events, h);
  const canvas = {
    width: 8, height: 8, puts: 0,
    getContext: () => ({ createImageData: (w: number, hh: number) => ({ data: new Uint8ClampedArray(w * hh * 4), width: w, height: hh }), putImageData: () => { canvas.puts++; } }),
  };
  return { stage, events, hooks, state, calls, canvas };
}

const fire = (events: EventTarget, type: string): Event => { const e = new Event(type, { cancelable: true }); events.dispatchEvent(e); return e; };

describe('preview stage: context loss and restore', () => {
  it('webglcontextlost is cancelled (the browser only restores a cancelled loss), the kit is told, and `lost` follows the context', () => {
    const r = rig();
    r.state.lost = true;
    const e = fire(r.events, 'webglcontextlost');
    expect(e.defaultPrevented).toBe(true);
    expect(r.hooks.lost).toBe(1);
    expect(r.stage.lost).toBe(true);
  });

  it('while the context is lost a draw leaves the canvas alone (the last good frame stays); after the restore it draws again', () => {
    const r = rig();
    const view = r.stage.open()!;
    expect(view.setFigure({ setupId: 0x02000001 })).toBe(true);
    expect(view.draw(r.canvas as never)).toBe(true);
    expect(r.canvas.puts).toBe(1);
    r.state.lost = true;
    fire(r.events, 'webglcontextlost');
    expect(view.draw(r.canvas as never)).toBe(false);
    expect(r.canvas.puts).toBe(1); // nothing written
    r.state.lost = false;
    fire(r.events, 'webglcontextrestored');
    expect(r.calls).toEqual(expect.arrayContaining(['restoreContext', 'finishPrograms']));
    expect(r.hooks.restored).toBe(1);
    expect(view.closed).toBe(false);
    expect(view.draw(r.canvas as never)).toBe(true);
    expect(r.canvas.puts).toBe(2);
  });

  it('a restore that throws leaves the doll absent for good: the view is closed, none opens again, and the kit is still told the device is back (it then reports unavailable)', () => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const view = r.stage.open()!;
    view.setFigure({ setupId: 0x02000001 });
    r.state.restoreThrows = true;
    fire(r.events, 'webglcontextlost');
    fire(r.events, 'webglcontextrestored');
    warn.mockRestore();
    expect(view.closed).toBe(true);
    expect(r.stage.open()).toBeNull();
    expect(r.hooks.restored).toBe(1);
    expect(view.draw(r.canvas as never)).toBe(false);
  });

  it('a restore whose programs do not link is the same failure', () => {
    const r = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const view = r.stage.open()!;
    r.state.linkFails = true;
    fire(r.events, 'webglcontextrestored');
    warn.mockRestore();
    expect(view.closed).toBe(true);
    expect(r.stage.open()).toBeNull();
  });

  it('dispose frees the views and the instance once, loses the context, and stops listening: a later event does nothing', () => {
    const r = rig();
    const view = r.stage.open()!;
    view.setFigure({ setupId: 0x02000001 });
    r.stage.dispose();
    r.stage.dispose();
    expect(r.calls.filter((c) => c === 'instance.dispose')).toHaveLength(1);
    expect(r.calls.filter((c) => c === 'loseContext')).toHaveLength(1);
    expect(view.closed).toBe(true);
    const e = fire(r.events, 'webglcontextlost');
    expect(e.defaultPrevented).toBe(false); // the listener is gone
    expect(r.hooks.lost).toBe(0);
    fire(r.events, 'webglcontextrestored');
    expect(r.calls.filter((c) => c === 'restoreContext')).toHaveLength(0);
    expect(r.stage.open()).toBeNull();
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('preview stage over the REAL standalone acgl2 on the fake GL (client dats)', () => {
  it('draws a real body, reads nothing while the fake context is lost, and draws again after a restore', async () => {
    const db = openDat(DAT_PATHS.portal);
    const dats = { getFileData: (id: number) => db.getFileData(id), hasFile: (id: number) => !!db.getFileData(id) };
    const doll = standaloneDoll(dats);
    try {
      const { fake, events } = doll.context;
      const putsBefore = doll.canvas.puts;
      const body = { setupId: 0x02000001 };
      doll.view.setFigure(body);
      doll.view.setCamera([0, -4, 1.2]);
      doll.view.setLight([-0.5, 0.5, -0.7], 2);
      doll.view.setPose(null, 180);
      expect(doll.view.draw(doll.canvas as never)).toBe(true);
      expect(doll.canvas.puts).toBe(putsBefore + 1);
      fake.setOptions({ contextLost: true });
      fire(events, 'webglcontextlost');
      expect(doll.view.draw(doll.canvas as never)).toBe(false);
      expect(doll.canvas.puts).toBe(putsBefore + 1);
      fake.setOptions({ contextLost: false });
      fire(events, 'webglcontextrestored');
      expect(doll.view.closed).toBe(false);
      doll.view.setFigure(body); // a restored context holds no objects: the doll is shown again, as the kit does on `onRestored`
      expect(doll.view.draw(doll.canvas as never)).toBe(true);
      expect(doll.canvas.puts).toBe(putsBefore + 2);
    } finally {
      doll.dispose();
    }
  });
});

describe('preview stage: the hidden GL canvas the doll is drawn into', () => {
  function presented(): { stage: ReturnType<typeof wrapInstance>; present: { width: number; height: number }; log: string[]; paint: { width: number; height: number; getContext: () => unknown } } {
    const log: string[] = [];
    const present = { width: 1, height: 1 };
    const vp: Acgl2ViewportLike = {
      objects: { create: () => 5, remove: () => true, setTranslucency: () => true, setLuminosity: () => true, setDiffuse: () => true },
      setCamera: () => undefined, setLight: () => undefined, placeAtOrigin: () => true,
      offscreen: () => { log.push('offscreen'); return { target: {}, read: () => true }; },
      render: (t) => { const x = t as { framebuffer: unknown; image?: boolean; width?: number; height?: number }; log.push(`render ${x.framebuffer === null} ${x.image} ${x.width}x${x.height} gl=${present.width}x${present.height}`); return null; },
      dispose: () => undefined,
    };
    const inst = {
      health: { ok: true }, viewports: { create: () => vp }, appearance: null, particles: null,
      finishPrograms: () => null, attachDats: () => undefined, restoreContext: () => undefined, invalidateGlState: () => undefined, dispose: () => undefined,
    };
    const gl = { isContextLost: () => false, getExtension: () => null } as never;
    const stage = wrapInstance(inst as never, gl, new EventTarget(), { onLost: () => undefined, onRestored: () => undefined }, present as never);
    const ctx = {
      createImageData: () => { log.push('createImageData'); return { data: new Uint8ClampedArray(4) }; },
      putImageData: () => { log.push('put'); },
      clearRect: () => { log.push('clear'); },
      drawImage: (src: unknown) => { log.push(`drawImage ${src === present}`); },
    };
    return { stage, present, log, paint: { width: 120, height: 80, getContext: () => ctx } };
  }

  it('the hidden canvas is sized to the doll canvas BEFORE the render, the viewport draws into its default framebuffer, and the doll canvas takes it with drawImage', () => {
    const t = presented();
    const view = t.stage.open()!;
    expect(view.setFigure({ setupId: 0x02000001 })).toBe(true);
    expect(view.draw(t.paint as never)).toBe(true);
    expect(t.log).toEqual(['render true true 120x80 gl=120x80', 'clear', 'drawImage true']);
    expect(t.present).toEqual({ width: 120, height: 80 });
    t.paint.width = 240; t.paint.height = 160; // a dpr change
    t.log.length = 0;
    expect(view.draw(t.paint as never)).toBe(true);
    expect(t.log[0]).toBe('render true true 240x160 gl=240x160');
  });

  it('without a hidden canvas (a test, or a host that cannot draw into it) the doll reads an offscreen target back', () => {
    const r = rig();
    const view = r.stage.open()!;
    view.setFigure({ setupId: 0x02000001 });
    expect(view.draw(r.canvas as never)).toBe(true);
    expect(r.canvas.puts).toBe(1);
  });
});
