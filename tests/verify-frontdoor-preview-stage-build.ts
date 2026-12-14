/**
 * The front door stage's own construction (preview/stage.ts `buildStage` / `createStageCanvas`, which `createStandaloneStage` is a thin call of): what the hidden canvas is
 * asked for and what the doll then does with it. A fake document, context and core stand in, so the assertions are on what the runtime RECEIVES:
 *  - the context is requested with exactly alpha + antialias + depth + premultipliedAlpha (the direct draw depends on the last two);
 *  - a context that GRANTS antialias is drawn into directly (the viewport renders into the default framebuffer, the page canvas takes it with drawImage);
 *  - a context that does not grant it (the request is only a hint) takes the offscreen path and says so once;
 *  - no WebGL2 is a refusal the kit reports.
 */
import { describe, expect, it, vi, type Mock } from 'vitest';
import { buildStage, createStageCanvas, STAGE_CONTEXT_ATTRIBUTES } from '../packages/renderer/src/dreamweave/frontdoor/preview/stage.js';

interface Built {
  doc: { createElement: (tag: string) => HTMLCanvasElement };
  requested: Array<{ kind: string; attrs: unknown }>;
  hidden: { width: number; height: number };
  log: string[];
  core: () => Promise<never>;
  warn: Mock<(msg: string) => void>;
}

function fakes(opts: { granted: boolean | undefined; webgl2: boolean }): Built {
  const requested: Built['requested'] = [];
  const log: string[] = [];
  const hidden = { width: 0, height: 0 };
  const gl = {
    isContextLost: () => false,
    getExtension: () => null,
    getContextAttributes: opts.granted === undefined ? undefined : () => ({ antialias: opts.granted }),
  };
  const canvas = Object.assign(new EventTarget(), hidden, {
    getContext: (kind: string, attrs: unknown) => { requested.push({ kind, attrs }); return opts.webgl2 ? gl : null; },
  });
  // `hidden` is copied by Object.assign: keep the size on the canvas itself and read it back from there.
  const doc = { createElement: (tag: string) => { expect(tag).toBe('canvas'); return canvas as unknown as HTMLCanvasElement; } };
  const vp = {
    objects: { create: () => 5, remove: () => true, setTranslucency: () => true, setLuminosity: () => true, setDiffuse: () => true },
    setCamera: () => undefined, setLight: () => undefined, placeAtOrigin: () => true,
    offscreen: () => { log.push('offscreen'); return { target: {}, read: () => { log.push('read'); return true; } }; },
    render: (t: unknown) => { const x = t as { framebuffer: unknown; image?: boolean }; log.push(`render fb=${x.framebuffer === null} image=${x.image}`); return null; },
    dispose: () => undefined,
  };
  class Acgl2 {
    health = { ok: true };
    viewports = { create: () => vp };
    appearance = null; particles = null;
    finishPrograms() { return null; }
    attachDats() { return undefined; }
    restoreContext() { return undefined; }
    invalidateGlState() { return undefined; }
    dispose() { return undefined; }
  }
  return { doc, requested, hidden: canvas as unknown as { width: number; height: number }, log, core: async () => ({ Acgl2, RECOMMENDED_DYNAMIC_PARTS: {} }) as never, warn: vi.fn<(msg: string) => void>() };
}

const hooks = { onLost: () => undefined, onRestored: () => undefined };
const dats = { getFileData: () => null, hasFile: () => false };

function paintCanvas(w: number, h: number, log: string[]): HTMLCanvasElement {
  const ctx = {
    createImageData: (cw: number, ch: number) => ({ data: new Uint8ClampedArray(cw * ch * 4), width: cw, height: ch }),
    putImageData: () => { log.push('put'); },
    clearRect: () => { log.push('clear'); },
    drawImage: () => { log.push('drawImage'); },
  };
  return { width: w, height: h, getContext: () => ctx } as unknown as HTMLCanvasElement;
}

describe('the stage canvas: what the browser is asked for', () => {
  it('requests webgl2 with exactly alpha, antialias, depth and premultipliedAlpha, all true', () => {
    const f = fakes({ granted: true, webgl2: true });
    createStageCanvas(f.doc, f.warn);
    expect(f.requested).toEqual([{ kind: 'webgl2', attrs: { alpha: true, antialias: true, depth: true, premultipliedAlpha: true } }]);
    expect(STAGE_CONTEXT_ATTRIBUTES).toEqual({ alpha: true, antialias: true, depth: true, premultipliedAlpha: true });
  });

  it('a granted antialias hands the canvas back as `present`; a refused one, or a context that cannot say, does not (and warns once)', () => {
    const f = fakes({ granted: true, webgl2: true });
    const ok = createStageCanvas(f.doc, f.warn);
    expect(ok.present).toBe(ok.canvas);
    expect(f.warn).not.toHaveBeenCalled();
    for (const granted of [false, undefined]) {
      const g = fakes({ granted, webgl2: true });
      const r = createStageCanvas(g.doc, g.warn);
      expect(r.present).toBeUndefined();
      expect(g.warn).toHaveBeenCalledTimes(1);
    }
  });

  it('no WebGL2 is a refusal', () => {
    const f = fakes({ granted: true, webgl2: false });
    expect(() => createStageCanvas(f.doc, f.warn)).toThrow('WebGL2 is not available');
  });
});

describe('the built stage: the doll draws where the grant says', () => {
  it('antialias granted: the viewport renders into the default framebuffer and the page canvas takes it with drawImage (nothing is read back)', async () => {
    const f = fakes({ granted: true, webgl2: true });
    const stage = await buildStage(f.doc, f.core, dats, hooks, f.warn);
    const view = stage.open()!;
    expect(view.setFigure({ setupId: 0x02000001 })).toBe(true);
    const calls: string[] = [];
    expect(view.draw(paintCanvas(64, 48, calls))).toBe(true);
    expect(f.log).toEqual(['render fb=true image=true']);
    expect(calls).toEqual(['clear', 'drawImage']);
    expect(f.hidden.width).toBe(64); // the hidden canvas was sized to the doll canvas
    expect(f.hidden.height).toBe(48);
    stage.dispose();
  });

  it('antialias NOT granted: the offscreen target and its readback are used, and nothing is drawn into the default framebuffer', async () => {
    const f = fakes({ granted: false, webgl2: true });
    const stage = await buildStage(f.doc, f.core, dats, hooks, f.warn);
    const view = stage.open()!;
    expect(view.setFigure({ setupId: 0x02000001 })).toBe(true);
    const calls: string[] = [];
    expect(view.draw(paintCanvas(64, 48, calls))).toBe(true);
    expect(f.log).toEqual(['offscreen', 'render fb=false image=undefined', 'read']);
    expect(calls).toEqual(['put']);
    expect(f.warn).toHaveBeenCalledTimes(1);
    stage.dispose();
  });
});
