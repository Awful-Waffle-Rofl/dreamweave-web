// @vitest-environment happy-dom
/**
 * Sharp text part 4: the wiring. makeFontRenderer and the Sharp / Classic / Auto setting (textMode.ts), the
 * image-rendering rule for text canvases, one heal repaint per event, the splash size, dispose on swap, the chat
 * selection layer's family and the options row.
 *
 * The renderer itself is tests/verify-vector-font-renderer.ts. Here a fake env (device pixel ratio and face state the
 * test moves by hand) and a recording 2D context stand in for the browser, as there. The synthetic font makes
 * 'AB' 16 CSS px wide: 'A' advances 9, 'B' 7.
 */
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACFont, type FontCharDesc } from '../packages/dat-parser/src/file-types/ACFont.ts';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.ts';
import { applyTextImageRendering, textCanvasCssSize } from '../packages/renderer/src/dreamweave/ui/vectorText/canvasCss.ts';
import type { VectorTextEnv } from '../packages/renderer/src/dreamweave/ui/vectorText/env.ts';
import { FAMILY_CSS_STACK } from '../packages/renderer/src/dreamweave/ui/vectorText/faces.ts';
import {
  disposeFontRenderer,
  makeFontRenderer,
  prepareReadoutCanvas,
  selectionFontFamily,
} from '../packages/renderer/src/dreamweave/ui/vectorText/makeFontRenderer.ts';
import {
  DEFAULT_TEXT_MODE,
  TEXT_MODES,
  TEXT_MODE_HINT,
  TEXT_MODE_STORAGE_KEY,
  createTextModeStore,
  parseTextMode,
  vectorWanted,
  type TextMode,
  type TextModeSource,
} from '../packages/renderer/src/dreamweave/ui/vectorText/textMode.ts';
import { addTextModeRow } from '../packages/renderer/src/dreamweave/ui/vectorText/textModeRow.ts';
import { CALIBRATION_SAMPLE, VectorFontRenderer, releaseWatchers, watcherRegistry } from '../packages/renderer/src/dreamweave/ui/vectorText/VectorFontRenderer.ts';
import { nativeWidth, wrapChatRun } from '../packages/renderer/src/dreamweave/ui/chatTextLayer.ts';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.ts';
import { renderPatchText } from '../packages/renderer/src/ui/PatchScreen.ts';
import { installRecordingContexts } from './_harness/recordingCanvas.ts';

const PALATINO = 0x40000000;
const TAHOMA = 0x40000007;
const COURIER = 0x4000001a;

function glyph(ch: string, before: number, width: number, after: number): FontCharDesc {
  return { unicode: ch.charCodeAt(0), offsetX: 0, offsetY: 0, width, height: 8, horizontalOffsetBefore: before, horizontalOffsetAfter: after, verticalOffsetBefore: 0 };
}

/** 'A' advances 9, 'B' 7, every other sample character 7, ' ' 4. */
function makeFont(id: number, border = 0): ACFont {
  const f = new ACFont();
  f.id = id;
  f.maxCharHeight = 16;
  f.baselineOffset = 12;
  f.numCharacters = 63;
  f.numHorizontalBorderPixels = border;
  f.numVerticalBorderPixels = border;
  f.backgroundSurfaceDataId = border > 0 ? 0x06000002 : 0;
  f.foregroundSurfaceDataId = 0x06000001;
  f.charDescs = [...CALIBRATION_SAMPLE].map((ch) => {
    if (ch === 'A') return glyph(ch, 2, 6, 1);
    if (ch === 'B') return glyph(ch, 0, 5, 2);
    return glyph(ch, 1, 5, 1);
  });
  f.charDescs.push(glyph(' ', 0, 4, 0));
  return f;
}

/** A fake env whose ratio and faces the test moves by hand; its watchers are counted. */
function fakeEnv(opts: { dpr?: number; faces?: boolean } = {}) {
  let dpr = opts.dpr ?? 1;
  let faces = opts.faces ?? true;
  let epoch = faces ? 1 : 0;
  const dprCbs = new Set<() => void>();
  const faceCbs = new Set<() => void>();
  const env: VectorTextEnv = {
    dpr: () => dpr,
    watchDpr: (cb) => { dprCbs.add(cb); return () => { dprCbs.delete(cb); }; },
    facesReady: () => faces,
    facesEpoch: () => epoch,
    watchFaces: (cb) => { faceCbs.add(cb); return () => { faceCbs.delete(cb); }; },
    createCanvas: () => document.createElement('canvas'),
    nativeAdvance: (_font, text) => text.length * 50,
  };
  return {
    env,
    dprWatchers: () => dprCbs.size,
    faceWatchers: () => faceCbs.size,
    setDpr(v: number) { dpr = v; for (const cb of [...dprCbs]) cb(); },
    loadFaces() { faces = true; epoch++; for (const cb of [...faceCbs]) cb(); },
  };
}

/** An in-memory Storage. */
function memoryStorage(initial: Record<string, string> = {}): Storage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: (k: string) => data.get(k) ?? null,
    key: (i: number) => [...data.keys()][i] ?? null,
    removeItem: (k: string) => { data.delete(k); },
    setItem: (k: string, v: string) => { data.set(k, v); },
  };
}

/** A gc function for this process: the runner is not started with --expose-gc, so switch it on at runtime and take it from a fresh context. */
function gcFn(): () => void {
  v8.setFlagsFromString('--expose-gc');
  return vm.runInNewContext('gc') as () => void;
}

let rec: ReturnType<typeof installRecordingContexts>;
beforeEach(() => {
  rec = installRecordingContexts();
  document.body.innerHTML = '';
  setEdition({ edition: 'dreamweave', features: { automation: false } });   // the renderer and its consumers are DreamWeave code
});
afterEach(() => { rec.undo(); resetEdition(); });

const fillTexts = (c: HTMLCanvasElement) => rec.ctxOf(c).of('fillText').length;
const drawImages = (c: HTMLCanvasElement) => rec.ctxOf(c).of('drawImage').length;

/** A vector renderer with a glyph sheet (so its bitmap path draws), on `mode`. */
function make(fe: ReturnType<typeof fakeEnv>, mode: 'sharp' | 'classic' | 'auto', font = makeFont(PALATINO)) {
  const store = createTextModeStore(memoryStorage({ [TEXT_MODE_STORAGE_KEY]: mode }));
  const r = new VectorFontRenderer(font, fe.env, store);
  r.initSpritesheet(8, 8, new Uint8Array(8 * 8 * 4));
  return { r, store };
}

describe('the text setting: Sharp (default) / Classic / Auto', () => {
  it('is Sharp when nothing is stored, and for a stored value that is not a mode', () => {
    expect(DEFAULT_TEXT_MODE).toBe('sharp');
    expect(createTextModeStore(memoryStorage()).get()).toBe('sharp');
    for (const junk of ['', 'SHARP', 'vector', '{"mode":"classic"}', 'null']) {
      expect(parseTextMode(junk)).toBe('sharp');
      expect(createTextModeStore(memoryStorage({ [TEXT_MODE_STORAGE_KEY]: junk })).get()).toBe('sharp');
    }
    expect(parseTextMode(null)).toBe('sharp');
    expect(parseTextMode(undefined)).toBe('sharp');
  });

  it('persists a choice under the dw namespace, and a later store over the same storage reads it', () => {
    const storage = memoryStorage();
    const a = createTextModeStore(storage);
    a.set('classic');
    expect(TEXT_MODE_STORAGE_KEY).toBe('dw.text.v1');
    expect(storage.data.get('dw.text.v1')).toBe('classic');
    expect(createTextModeStore(storage).get()).toBe('classic');
    a.set('auto');
    expect(createTextModeStore(storage).get()).toBe('auto');
    expect(TEXT_MODES).toEqual(['sharp', 'classic', 'auto']);
  });

  it('survives blocked storage: reads as Sharp, and a choice still holds for the page', () => {
    const blocked = {
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('blocked'); },
    } as unknown as Storage;
    const s = createTextModeStore(blocked);
    expect(s.get()).toBe('sharp');
    s.set('classic');
    expect(s.get()).toBe('classic');
    expect(createTextModeStore(null).get()).toBe('sharp');
  });

  it('tells its watchers about a real change only, and an unknown value changes nothing', () => {
    const s = createTextModeStore(memoryStorage());
    let n = 0;
    const off = s.watch(() => { n++; });
    s.set('sharp');                       // already Sharp
    expect(n).toBe(0);
    s.set('classic');
    expect(n).toBe(1);
    s.set('bogus' as TextMode);
    expect(s.get()).toBe('classic');
    expect(n).toBe(1);
    off();
    s.set('auto');
    expect(n).toBe(1);
  });

  it('Auto is bitmap at ratio 1 (to within a thousandth) and vector at any other ratio; Sharp always and Classic never', () => {
    for (const dpr of [0.75, 0.9, 0.9989, 0.9999, 1, 1.0004, 1.0009, 1.0011, 1.25, 1.5, 2, 3]) {
      expect(vectorWanted('sharp', dpr), `sharp ${dpr}`).toBe(true);
      expect(vectorWanted('classic', dpr), `classic ${dpr}`).toBe(false);
      expect(vectorWanted('auto', dpr), `auto ${dpr}`).toBe(Math.abs(dpr - 1) >= 1e-3);
    }
    // a browser that reports 0.9999 or 1.0004 at an unscaled 100% stays on the bitmap; a real zoom step does not
    expect([0.9999, 1.0004].map((d) => vectorWanted('auto', d))).toEqual([false, false]);
    expect([0.9, 1.1, 1.25].map((d) => vectorWanted('auto', d))).toEqual([true, true, true]);
    expect(createTextModeStore(memoryStorage({ [TEXT_MODE_STORAGE_KEY]: 'auto' })).vectorWanted(1)).toBe(false);
    expect(createTextModeStore(memoryStorage({ [TEXT_MODE_STORAGE_KEY]: 'auto' })).vectorWanted(1.25)).toBe(true);
  });
});

describe('makeFontRenderer follows the edition and the setting', () => {
  const dw = () => setEdition({ edition: 'dreamweave', features: { automation: false } });

  it('gives plain ACFontRenderers outside DreamWeave, whatever the setting', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    const f = fakeEnv({ dpr: 2 });
    const store = createTextModeStore(memoryStorage({ [TEXT_MODE_STORAGE_KEY]: 'sharp' }));
    const r = makeFontRenderer(makeFont(PALATINO), f.env, store);
    expect(r).not.toBeInstanceOf(VectorFontRenderer);
    expect(f.dprWatchers()).toBe(0);
  });

  it('Sharp draws vector text at dpr 1; Classic and Auto-at-1 draw the bitmap', () => {
    dw();
    const draw = (mode: 'sharp' | 'classic' | 'auto', dpr: number) => {
      const f = fakeEnv({ dpr });
      const store = createTextModeStore(memoryStorage({ [TEXT_MODE_STORAGE_KEY]: mode }));
      const r = makeFontRenderer(makeFont(PALATINO), f.env, store);
      expect(r).toBeInstanceOf(VectorFontRenderer);
      r.initSpritesheet(8, 8, new Uint8Array(8 * 8 * 4));
      const c = r.renderTextToCanvas('AB', '#fff');
      return { vector: c.dataset.dwVtext === '1', c, f };
    };
    expect(draw('sharp', 1).vector).toBe(true);
    expect(draw('sharp', 1.25).vector).toBe(true);
    expect(draw('classic', 1).vector).toBe(false);
    expect(draw('classic', 2).vector).toBe(false);
    expect(draw('auto', 1).vector).toBe(false);
    expect(draw('auto', 1.25).vector).toBe(true);
    const classic = draw('classic', 2);
    expect(classic.c.width).toBe(16);                 // one backing px per CSS px
    expect(fillTexts(classic.c)).toBe(0);
    expect(drawImages(classic.c)).toBeGreaterThan(0);
    const sharp = draw('sharp', 2);
    expect(sharp.c.width).toBe(32);
    expect(fillTexts(sharp.c)).toBe(2);
  });

  it('Auto flips with the ratio: the same canvas goes vector at 1.25 and back to bitmap at 1, with a heal each time', () => {
    const f = fakeEnv({ dpr: 1 });
    const { r } = make(f, 'auto');
    const c = r.renderTextToCanvas('AB', '#fff');
    document.body.append(c);
    applyTextImageRendering(c);
    expect(c.dataset.dwVtext).toBeUndefined();
    expect(c.style.imageRendering).toBe('pixelated');
    let heals = 0;
    r.onHeal(() => { heals++; });

    f.setDpr(1.25);
    expect(r.vectorActive).toBe(true);
    expect(c.dataset.dwVtext).toBe('1');
    expect([c.width, c.height]).toEqual([20, 20]);    // ceil(16 * 1.25)
    expect(fillTexts(c)).toBe(2);
    expect(c.style.imageRendering).toBe('auto');
    expect(heals).toBe(1);

    f.setDpr(1);
    expect(r.vectorActive).toBe(false);
    expect(c.dataset.dwVtext).toBeUndefined();
    expect([c.width, c.height]).toEqual([16, 16]);
    expect(c.dataset.dwCssW).toBeUndefined();
    expect(c.style.imageRendering).toBe('pixelated');
    expect(heals).toBe(2);
    expect(r.trackedCanvasCount).toBe(1);

    f.setDpr(1);                                      // no change in what is drawn: nothing to redraw
    expect(heals).toBe(2);
  });

  it('changing the setting redraws attached text in place with no new renderer: Sharp -> Classic -> Auto -> Sharp', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r, store } = make(f, 'sharp');
    const c = r.renderTextToCanvas('AB', '#fff');
    document.body.append(c);
    applyTextImageRendering(c);
    expect(c.dataset.dwVtext).toBe('1');
    expect(c.style.imageRendering).toBe('auto');
    let heals = 0;
    r.onHeal(() => { heals++; });

    store.set('classic');
    expect(c.dataset.dwVtext).toBeUndefined();
    expect([c.width, c.height]).toEqual([16, 16]);
    expect(c.style.imageRendering).toBe('pixelated');
    expect(heals).toBe(1);

    store.set('auto');                                // ratio 2: vector
    expect(c.dataset.dwVtext).toBe('1');
    expect([c.width, c.height]).toEqual([32, 32]);
    expect(c.style.imageRendering).toBe('auto');
    expect(heals).toBe(2);

    store.set('sharp');                               // vector before and after: nothing changes, but the text is drawn again
    expect(c.dataset.dwVtext).toBe('1');
    f.setDpr(1);
    expect(c.dataset.dwVtext).toBe('1');              // Sharp at ratio 1 is still vector
    expect([c.width, c.height]).toEqual([16, 16]);
  });

  it('Classic never asks for the bundled faces; choosing Sharp does, and dispose lets every listener go', () => {
    const f = fakeEnv({ dpr: 1, faces: false });
    const { r, store } = make(f, 'classic');
    expect(f.dprWatchers()).toBe(1);
    expect(f.faceWatchers()).toBe(0);
    store.set('sharp');
    expect(f.faceWatchers()).toBe(1);
    store.set('classic');
    store.set('sharp');
    expect(f.faceWatchers()).toBe(1);                 // asked once
    r.dispose();
    expect(f.dprWatchers()).toBe(0);
    expect(f.faceWatchers()).toBe(0);
    // and a setting change after dispose reaches nobody
    let heals = 0;
    r.onHeal(() => { heals++; });
    store.set('classic');
    store.set('sharp');
    expect(heals).toBe(0);
  });

  it('Auto at ratio 1 does not ask for the faces until the ratio moves', () => {
    const f = fakeEnv({ dpr: 1, faces: false });
    make(f, 'auto');
    expect(f.faceWatchers()).toBe(0);
    f.setDpr(1.5);
    expect(f.faceWatchers()).toBe(1);
  });

  it('disposeFontRenderer stops a vector renderer and ignores a plain one or null', () => {
    const f = fakeEnv();
    const { r } = make(f, 'sharp');
    expect(f.dprWatchers()).toBe(1);
    disposeFontRenderer(r);
    expect(f.dprWatchers()).toBe(0);
    expect(() => disposeFontRenderer(new ACFontRenderer(makeFont(PALATINO)))).not.toThrow();
    expect(() => disposeFontRenderer(null)).not.toThrow();
    expect(() => disposeFontRenderer(undefined)).not.toThrow();
  });
});

describe('image-rendering on text canvases', () => {
  it('a bitmap canvas is pixelated, a vector canvas is auto, and the canvas remembers what its consumer wanted', () => {
    const bitmap = document.createElement('canvas');
    applyTextImageRendering(bitmap);
    expect(bitmap.style.imageRendering).toBe('pixelated');
    expect(bitmap.dataset.dwPix).toBe('1');
    const vector = document.createElement('canvas');
    vector.dataset.dwVtext = '1';
    applyTextImageRendering(vector);
    expect(vector.style.imageRendering).toBe('auto');
    expect(vector.dataset.dwPix).toBe('1');
  });

  it('outside DreamWeave the canvas gets no data-dw-pix stamp (upstream DOM is unchanged), and still its image-rendering', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    const bitmap = document.createElement('canvas');
    applyTextImageRendering(bitmap);
    expect(bitmap.style.imageRendering).toBe('pixelated');
    expect(bitmap.dataset.dwPix).toBeUndefined();
    expect(Object.keys(bitmap.dataset)).toEqual([]);
  });

  it('LayoutRenderer labels: pixelated for the bitmap, auto for a vector canvas', async () => {
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.ts');
    for (const [mode, expected] of [['classic', 'pixelated'], ['sharp', 'auto']] as const) {
      const f = fakeEnv({ dpr: 2 });
      const { r } = make(f, mode);
      const lr = new LayoutRenderer({} as never, {} as never, r);
      const el = document.createElement('div');
      document.body.appendChild(el);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (lr as any).renderTextInto(el, 'AB', '#ffffff', null);
      const canvas = el.querySelector('.layout-text > canvas') as HTMLCanvasElement;
      expect(canvas, mode).not.toBeNull();
      expect(canvas.style.imageRendering, mode).toBe(expected);
      expect(canvas.dataset.dwVtext === '1', mode).toBe(mode === 'sharp');
      // the label's CSS size is the layout size, not the backing size
      expect(canvas.style.width).toBe('16px');
    }
  });
});

describe('one label repaint per event, not one per renderer', () => {
  it('outside DreamWeave a heal repaints the labels at once, as upstream always did', async () => {
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.ts');
    setEdition({ edition: 'webac', features: { automation: true } });
    const f = fakeEnv({ dpr: 1 });
    const { r } = make(f, 'sharp');
    const lr = new LayoutRenderer({} as never, {} as never, r);
    const spy = vi.spyOn(lr, 'repaintAllLabels');
    f.setDpr(2);
    expect(spy).toHaveBeenCalledTimes(1);             // no deferral to the end of the task
  });

  it('three renderers on one env healing in one ratio change repaint the labels once', async () => {
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.ts');
    const f = fakeEnv({ dpr: 1 });
    const a = make(f, 'sharp', makeFont(PALATINO)).r;
    const b = make(f, 'sharp', makeFont(TAHOMA)).r;
    const c = make(f, 'sharp', makeFont(COURIER)).r;
    const lr = new LayoutRenderer({} as never, {} as never, a);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const priv = lr as any;
    priv.watchHeal(b);
    priv.watchHeal(c);
    const spy = vi.spyOn(lr, 'repaintAllLabels');
    f.setDpr(2);
    expect(spy).not.toHaveBeenCalled();               // queued for the end of the task
    await Promise.resolve();
    expect(spy).toHaveBeenCalledTimes(1);
    f.setDpr(1.5);
    await Promise.resolve();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('a setting change repaints once too (Sharp to Classic and back)', async () => {
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.ts');
    const f = fakeEnv({ dpr: 2 });
    const store = createTextModeStore(memoryStorage());
    const mk = (id: number) => { const r = new VectorFontRenderer(makeFont(id), f.env, store); r.initSpritesheet(8, 8, new Uint8Array(256)); return r; };
    const a = mk(PALATINO);
    const b = mk(TAHOMA);
    const lr = new LayoutRenderer({} as never, {} as never, a);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (lr as any).watchHeal(b);
    for (const r of [a, b]) document.body.append(r.renderTextToCanvas('AB', '#fff'));   // text that is on screen
    const spy = vi.spyOn(lr, 'repaintAllLabels');
    store.set('classic');
    expect(spy).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(spy).toHaveBeenCalledTimes(1);
    store.set('sharp');
    await Promise.resolve();
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('the splash does not count the ratio twice', () => {
  it('a bitmap font at dpr 2: drawn at scale 2, shown at the layout width', () => {
    const font = new ACFontRenderer(makeFont(PALATINO));
    font.initSpritesheet(8, 8, new Uint8Array(256));
    const el = renderPatchText(font, 'AB', 0xffffff, 2) as HTMLCanvasElement;
    expect(el.width).toBe(32);
    expect(el.style.width).toBe(`${font.layoutText('AB').width}px`);
    expect(el.style.width).toBe('16px');
  });

  it('a vector font at dpr 2 (active): asked for scale 1, backing sized by the renderer, shown at the layout width', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r } = make(f, 'sharp');
    expect(r.vectorActive).toBe(true);
    const el = renderPatchText(r, 'AB', 0xffffff, 2) as HTMLCanvasElement;
    expect(el.dataset.dwVtext).toBe('1');
    expect(el.width).toBe(32);                        // 16 CSS px at ratio 2, not 32 CSS px at ratio 2
    expect(textCanvasCssSize(el).width).toBe(16);
    expect(el.style.width).toBe(`${r.layoutText('AB').width}px`);
    expect(el.style.width).toBe('16px');
  });

  it('a vector font that is not active yet (faces loading) is asked for scale 1 as well, so its in-place redraw keeps the layout width', () => {
    const f = fakeEnv({ dpr: 2, faces: false });
    const { r } = make(f, 'sharp');
    expect(r.vectorActive).toBe(false);
    const el = renderPatchText(r, 'AB', 0xffffff, 2) as HTMLCanvasElement;
    document.body.append(el);
    expect(el.dataset.dwVtext).toBeUndefined();
    expect(el.width).toBe(16);                        // bitmap until the faces settle, never a dpr-scaled one
    expect(el.style.width).toBe('16px');
    f.loadFaces();                                    // the faces arrive: the same canvas is drawn again, sharp
    expect(el.dataset.dwVtext).toBe('1');
    expect(el.width).toBe(32);
    expect(el.style.width).toBe('16px');
    expect(textCanvasCssSize(el).width).toBe(16);
  });

  it('a vector font on Classic draws the bitmap at its layout size', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r } = make(f, 'classic');
    const el = renderPatchText(r, 'AB', 0xffffff, 2) as HTMLCanvasElement;
    expect(el.dataset.dwVtext).toBeUndefined();
    expect(el.width).toBe(16);
    expect(el.style.width).toBe('16px');
  });
});

describe('the chat selection layer takes the vector family', () => {
  const canvasFor = (r: VectorFontRenderer) => r.renderWrappedTextToCanvas('AB', 100, '#fff', 1);

  it('selectionFontFamily: the family stack while vector text is drawn, nothing for the bitmap', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r, store } = make(f, 'sharp');
    expect(selectionFontFamily(r)).toBe(FAMILY_CSS_STACK.palatino);
    expect(selectionFontFamily(make(f, 'sharp', makeFont(TAHOMA)).r)).toBe(FAMILY_CSS_STACK.tahoma);
    store.set('classic');
    expect(selectionFontFamily(r)).toBeUndefined();
    expect(selectionFontFamily(new ACFontRenderer(makeFont(PALATINO)))).toBeUndefined();
    expect(selectionFontFamily(null)).toBeUndefined();
  });

  it('wrapChatRun sets that family on every span; without one the stylesheet default stands', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r } = make(f, 'sharp');
    const withFamily = wrapChatRun(canvasFor(r), {
      text: 'AB', scale: 1, wrapWidth: 100, metrics: r, fontFamily: selectionFontFamily(r), measureNative: () => 16,
    });
    const spans = [...withFamily.querySelectorAll('.dw-tl-p')] as HTMLElement[];
    expect(spans.length).toBeGreaterThan(0);
    for (const s of spans) expect(s.style.fontFamily).toContain('Palatino Linotype');
    const without = wrapChatRun(canvasFor(r), {
      text: 'AB', scale: 1, wrapWidth: 100, metrics: r, measureNative: () => 16,
    });
    for (const s of [...without.querySelectorAll('.dw-tl-p')] as HTMLElement[]) expect(s.style.fontFamily).toBe('');
  });

  it('measures in that family: nativeWidth sets the 2D context font to the stack, and to the default family without one', () => {
    const stack = FAMILY_CSS_STACK.courier;
    nativeWidth(document.implementation.createHTMLDocument('a'), 'AB', 12, stack);
    expect(rec.created[rec.created.length - 1].font).toBe(`12px ${stack}`);
    nativeWidth(document.implementation.createHTMLDocument('b'), 'AB', 12);
    expect(rec.created[rec.created.length - 1].font).toBe('12px Arial, Helvetica, sans-serif');
  });
});

describe('detached canvases, collected renderers and a Classic switch with no usable sheet', () => {
  it('a canvas detached at the event is drawn too and kept, so it is right when it is put back', () => {
    const f = fakeEnv({ dpr: 1 });
    const { r, store } = make(f, 'sharp');
    const c = r.renderTextToCanvas('AB', '#fff');
    expect(r.trackedCanvasCount).toBe(1);               // never attached (a hidden panel's)
    f.setDpr(2);
    expect(c.width).toBe(32);
    expect(fillTexts(c)).toBe(4);
    expect(r.trackedCanvasCount).toBe(1);
    store.set('classic');                               // a setting change reaches it as well
    expect(c.dataset.dwVtext).toBeUndefined();
    expect(c.width).toBe(16);
    document.body.append(c);                            // put back: already the Classic picture
    expect(drawImages(c)).toBeGreaterThan(0);
  });

  it('a renderer that is collected without dispose() unhooks its listeners: the registry holds the unsubscribe list', () => {
    const f = fakeEnv();
    const registered: Array<{ target: object; held: Array<() => void> }> = [];
    const spy = vi.spyOn(watcherRegistry!, 'register').mockImplementation((target, held) => { registered.push({ target, held }); });
    try {
      const { r } = make(f, 'sharp');
      expect(registered).toHaveLength(1);
      expect(registered[0].target).toBe(r);
      expect(f.dprWatchers()).toBe(1);
      expect(f.faceWatchers()).toBe(1);
      // what the registry's cleanup runs when the renderer is collected
      releaseWatchers(registered[0].held);
      expect(f.dprWatchers()).toBe(0);
      expect(f.faceWatchers()).toBe(0);
      expect(registered[0].held).toHaveLength(0);
      releaseWatchers(registered[0].held);              // twice is harmless
      // the held list does not point back at the renderer (it would keep it alive for ever)
      expect(registered[0].held.includes(r as never)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('renderers nobody holds are really collected, and their dpr, face and setting watchers go with them', async () => {
    const gc = gcFn();
    const f = fakeEnv();
    const store = createTextModeStore(memoryStorage());
    let modeWatchers = 0;
    const counted: TextModeSource = {
      ...store,
      get: () => store.get(),
      vectorWanted: (d: number) => store.vectorWanted(d),
      watch: (cb: () => void) => { modeWatchers++; const off = store.watch(cb); return () => { modeWatchers--; off(); }; },
    } as TextModeSource;
    const N = 20;
    // built in a scope of their own so nothing here still points at them; each also drew a canvas, as a live one does
    const build = (): Array<WeakRef<VectorFontRenderer>> => {
      const refs: Array<WeakRef<VectorFontRenderer>> = [];
      for (let i = 0; i < N; i++) {
        const r = new VectorFontRenderer(makeFont(PALATINO), f.env, counted);
        r.renderTextToCanvas('AB', '#fff');
        refs.push(new WeakRef(r));
      }
      return refs;
    };
    const refs = build();
    expect(f.dprWatchers()).toBe(N);
    expect(f.faceWatchers()).toBe(N);
    expect(modeWatchers).toBe(N);
    const alive = (): number => refs.filter((w) => w.deref() !== undefined).length;
    for (let i = 0; i < 40 && (alive() > 0 || f.dprWatchers() > 0 || f.faceWatchers() > 0 || modeWatchers > 0); i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      gc();
    }
    expect(alive()).toBe(0);
    expect(f.dprWatchers()).toBe(0);
    expect(f.faceWatchers()).toBe(0);
    expect(modeWatchers).toBe(0);
  });

  it('a renderer with no known family registers nothing', () => {
    const f = fakeEnv();
    const registered: unknown[] = [];
    const spy = vi.spyOn(watcherRegistry!, 'register').mockImplementation((t) => { registered.push(t); });
    try {
      new VectorFontRenderer(makeFont(0x40000099), f.env, createTextModeStore(memoryStorage()));
      expect(registered).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('Classic with a glyph sheet that is not usable keeps the vector pixels, then draws the bitmap when the sheet arrives', () => {
    const f = fakeEnv({ dpr: 2 });
    const store = createTextModeStore(memoryStorage());
    const r = new VectorFontRenderer(makeFont(PALATINO), f.env, store);   // no initSpritesheet: the bitmap has no sheet
    const c = r.renderTextToCanvas('AB', '#fff');
    document.body.append(c);
    expect(c.dataset.dwVtext).toBe('1');
    const opsBefore = rec.ctxOf(c).ops.length;
    let heals = 0;
    r.onHeal(() => { heals++; });

    store.set('classic');
    expect(c.dataset.dwVtext).toBe('1');                 // untouched: not cleared, not resized
    expect([c.width, c.height]).toEqual([32, 32]);
    expect(rec.ctxOf(c).ops.length).toBe(opsBefore);
    expect(heals).toBe(0);

    r.initSpritesheet(8, 8, new Uint8Array(8 * 8 * 4));  // the sheet arrives: the held-back redraw goes ahead
    expect(c.dataset.dwVtext).toBeUndefined();
    expect([c.width, c.height]).toEqual([16, 16]);
    expect(drawImages(c)).toBeGreaterThan(0);
    expect(heals).toBe(1);
  });
});

describe('HUD readouts drawn with renderToCanvas', () => {
  const readout = (w = 120, h = 18) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    Object.assign(c.style, { width: `${w}px`, height: `${h}px`, imageRendering: 'pixelated' });
    return c;
  };

  it('prepareReadoutCanvas: dpr-sized backing under Sharp, css px again under Classic, pixelated restored', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r, store } = make(f, 'sharp');
    const c = readout();
    expect(prepareReadoutCanvas(r, c)).toEqual({ width: 120, height: 18 });
    expect([c.width, c.height]).toEqual([240, 36]);
    expect(c.dataset.dwVtext).toBe('1');
    expect(c.dataset.dwCssW).toBe('120');
    expect(c.style.imageRendering).toBe('auto');
    expect(c.style.width).toBe('120px');
    expect(rec.ctxOf(c).setTransformCalls.map((m) => [m.a, m.d])).toEqual([[2, 2]]);
    // drawn again at the same size: cleared, not resized (an FPS line is redrawn every update)
    prepareReadoutCanvas(r, c);
    expect([c.width, c.height]).toEqual([240, 36]);
    expect(rec.ctxOf(c).of('clearRect')).toHaveLength(1);
    expect(rec.ctxOf(c).setTransformCalls.map((m) => m.a)).toEqual([2, 1, 2]);
    store.set('classic');
    expect(prepareReadoutCanvas(r, c)).toEqual({ width: 120, height: 18 });
    expect([c.width, c.height]).toEqual([120, 18]);
    expect(c.dataset.dwVtext).toBeUndefined();
    expect(c.style.imageRendering).toBe('pixelated');
  });

  it('prepareReadoutCanvas leaves a canvas drawn by a plain renderer alone', () => {
    const c = readout(220, 18);
    expect(prepareReadoutCanvas(new ACFontRenderer(makeFont(PALATINO)), c)).toEqual({ width: 220, height: 18 });
    expect(prepareReadoutCanvas(null, c)).toEqual({ width: 220, height: 18 });
    expect([c.width, c.height]).toEqual([220, 18]);
    expect(c.dataset.dwVtext).toBeUndefined();
    expect(c.style.imageRendering).toBe('pixelated');
  });

  it('the real SquareRadar paints its strip again after invalidateStrip even when text and width are unchanged', async () => {
    const { SquareRadar } = await import('../packages/renderer/src/ui/radar/SquareRadar.ts');
    const painted: string[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const radar = new SquareRadar(host, {
      storage: memoryStorage(), loadGeometry: () => ({ x: 10, y: 10, w: 180 }), saveGeometry: () => {},
      isLocked: () => false, toggleLock: () => {}, onSelect: () => {}, onHover: () => {},
      screen: () => ({ w: 1280, h: 800 }),
      renderCoords: (_c: HTMLCanvasElement, text: string) => { painted.push(text); },
    } as never);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const draw = (t: string | null) => (radar as any).drawStrip(t);
      draw('12.3N, 45.6E');
      draw('12.3N, 45.6E');
      expect(painted).toEqual(['12.3N, 45.6E']);
      radar.invalidateStrip();
      draw('12.3N, 45.6E');
      expect(painted).toEqual(['12.3N, 45.6E', '12.3N, 45.6E']);
    } finally {
      radar.dispose();
    }
  });

  it('the real SquareRadar leaves a vector strip canvas at the size its painter gave it (no second allocation per text change)', async () => {
    const { SquareRadar } = await import('../packages/renderer/src/ui/radar/SquareRadar.ts');
    const host = document.createElement('div');
    document.body.append(host);
    let paints = 0;
    const radar = new SquareRadar(host, {
      storage: memoryStorage(), loadGeometry: () => ({ x: 10, y: 10, w: 180 }), saveGeometry: () => {},
      isLocked: () => false, toggleLock: () => {}, onSelect: () => {}, onHover: () => {},
      screen: () => ({ w: 1280, h: 800 }),
      renderCoords: (c: HTMLCanvasElement) => { paints++; c.dataset.dwVtext = '1'; c.width = 360; },
    } as never);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const strip = (radar as any).stripCanvas as HTMLCanvasElement;
      let widthWrites = 0;
      let w = strip.width;
      Object.defineProperty(strip, 'width', { get: () => w, set: (v: number) => { widthWrites++; w = v; }, configurable: true });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const draw = (t: string | null) => (radar as any).drawStrip(t);
      draw('1N, 1E');                       // first paint: the radar sizes the bitmap-sized canvas, then the painter makes it a vector one
      const before = widthWrites;
      draw('2N, 2E');
      draw('3N, 3E');
      expect(paints).toBe(3);
      expect(widthWrites - before).toBe(2); // the painter's own write per paint, none from the radar
      expect(strip.width).toBe(360);
    } finally {
      radar.dispose();
    }
  });
});

describe('the Options row', () => {
  const buttons = (g: HTMLElement) => [...g.querySelectorAll('button')] as HTMLButtonElement[];

  it('shows Text and art: Sharp / Classic / Auto with the hint, lit on the current choice', () => {
    const host = document.createElement('div');
    const store = createTextModeStore(memoryStorage());
    const group = addTextModeRow(host, store);
    expect(host.querySelector('.dw-text-mode-label')?.textContent).toBe('Text and art:');
    expect(buttons(group).map((b) => b.textContent)).toEqual(['Sharp', 'Classic', 'Auto']);
    expect(host.querySelector('.dw-text-mode-hint')?.textContent).toBe(TEXT_MODE_HINT);
    expect(TEXT_MODE_HINT).toBe('Sharp and Auto keep text and panel art crisp at any zoom; Classic is the original look');
    expect(host.querySelector('.dw-text-mode-wrap')?.getAttribute('title')).toBe(TEXT_MODE_HINT);
    expect(buttons(group).map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
  });

  it('gives the hint a colour of its own: the panel is near black', () => {
    const host = document.createElement('div');
    addTextModeRow(host, createTextModeStore(memoryStorage()));
    const hint = host.querySelector('.dw-text-mode-hint') as HTMLElement;
    expect(hint.style.color).toBe('#e5e5e5');
    expect(hint.style.opacity).toBe('');
  });

  it('a click stores the choice (saved, watchers told) and relights the buttons', () => {
    const storage = memoryStorage();
    const store = createTextModeStore(storage);
    const group = addTextModeRow(document.createElement('div'), store);
    let told = 0;
    store.watch(() => { told++; });
    buttons(group)[1].click();
    expect(store.get()).toBe('classic');
    expect(storage.data.get(TEXT_MODE_STORAGE_KEY)).toBe('classic');
    expect(told).toBe(1);
    expect(buttons(group).map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
    buttons(group)[2].click();
    expect(store.get()).toBe('auto');
    expect(buttons(group).map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true']);
  });

  it('a saved choice is lit when the row is built', () => {
    const store = createTextModeStore(memoryStorage({ [TEXT_MODE_STORAGE_KEY]: 'auto' }));
    const group = addTextModeRow(document.createElement('div'), store);
    expect(buttons(group).map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true']);
  });
});

describe('GameUI wiring', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUICtor: any;
  beforeAll(async () => {
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.ts');
    ({ GameUI: GameUICtor } = await import('../packages/renderer/src/ui/GameUI.ts'));
    const lr = new LayoutRenderer({} as never, {} as never);
    const container = document.createElement('div');
    document.body.appendChild(container);
    ui = new GameUICtor(container, {}, { getFileData: () => null } as never, {} as never, undefined, undefined, null, lr);
  });

  it('adoptUiFontRenderer disposes the vector renderer it replaces (and nothing else)', () => {
    const f = fakeEnv();
    const old = make(f, 'sharp').r;
    const next = make(f, 'sharp').r;
    expect(f.dprWatchers()).toBe(2);
    ui['adoptUiFontRenderer'](old, next);
    expect(f.dprWatchers()).toBe(1);                  // old stopped listening, next still does
    ui['adoptUiFontRenderer'](next, next);            // the same instance again: not disposed
    expect(f.dprWatchers()).toBe(1);
    ui['adoptUiFontRenderer'](null, next);
    expect(f.dprWatchers()).toBe(1);
    ui['adoptUiFontRenderer'](new ACFontRenderer(makeFont(PALATINO)), next);   // a plain renderer: no error
    expect(f.dprWatchers()).toBe(1);
  });

  it('renderACText and renderDatTextRuns: auto on a vector canvas, pixelated on a bitmap one', () => {
    for (const [mode, expected] of [['classic', 'pixelated'], ['sharp', 'auto']] as const) {
      const f = fakeEnv({ dpr: 2 });
      const { r } = make(f, mode);
      const plain = ui['renderACText']('AB', '#fff', 1, undefined, r) as HTMLCanvasElement;
      expect(plain.tagName, mode).toBe('CANVAS');
      expect(plain.style.imageRendering, `renderACText ${mode}`).toBe(expected);
      const wrapped = ui['renderACText']('AB AB', '#fff', 1, 12, r) as HTMLCanvasElement;
      expect(wrapped.style.imageRendering, `renderACText wrapped ${mode}`).toBe(expected);
      const saved = ui['fontRenderer'];
      ui['fontRenderer'] = r;
      try {
        const runs = ui['renderDatTextRuns']([{ text: 'AB' }], 'noSuchRef', 100) as HTMLCanvasElement;
        expect(runs.tagName, mode).toBe('CANVAS');
        expect(runs.style.imageRendering, `renderDatTextRuns ${mode}`).toBe(expected);
      } finally {
        ui['fontRenderer'] = saved;
      }
    }
  });

  it('renderACTextToCanvas draws a readout sharp under Sharp (centred in its CSS width) and as bitmap under Classic', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r, store } = make(f, 'sharp');
    const saved = ui['fontRenderer'];
    ui['fontRenderer'] = r;
    try {
      const c = document.createElement('canvas');
      c.width = 120; c.height = 18;
      Object.assign(c.style, { width: '120px', height: '18px', imageRendering: 'pixelated' });
      ui['renderACTextToCanvas'](c, 'AB', '#fff', 'center');
      expect([c.width, c.height]).toEqual([240, 36]);
      // 'AB' is 16 wide: centred in 120 css px the first pen is at floor((120 - 16) / 2) = 52
      expect(rec.ctxOf(c).of('fillText').map((o) => [o.args[0], o.args[1], o.matrix.a])).toEqual([['A', 52, 2], ['B', 61, 2]]);
      expect(c.style.imageRendering).toBe('auto');
      store.set('classic');
      r.initSpritesheet(8, 8, new Uint8Array(8 * 8 * 4));
      ui['renderACTextToCanvas'](c, 'AB', '#fff', 'center');
      expect([c.width, c.height]).toEqual([120, 18]);
      expect(c.style.imageRendering).toBe('pixelated');
      expect(drawImages(c)).toBeGreaterThan(0);
    } finally {
      ui['fontRenderer'] = saved;
    }
  });

  it('a Classic switch repaints the radar coordinate strip although its text is unchanged', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r, store } = make(f, 'sharp');
    const saved = ui['fontRenderer'];
    ui['fontRenderer'] = r;
    ui['adoptUiFontRenderer'](null, r);
    ui['buildSquareRadar']();
    const radar = ui['squareRadar'];
    expect(radar).not.toBeNull();
    try {
      const strip = radar.stripCanvas as HTMLCanvasElement;
      const draw = () => radar['drawStrip']('12.3N, 45.6E');
      draw();
      expect(strip.dataset.dwVtext).toBe('1');
      expect(strip.width).toBeGreaterThan(Number(strip.dataset.dwCssW) - 1);   // dpr sized
      const fills = rec.ctxOf(strip).of('fillText').length;
      expect(fills).toBeGreaterThan(0);
      draw();                                                  // same text, same width: nothing repaints
      expect(rec.ctxOf(strip).of('fillText')).toHaveLength(fills);

      store.set('classic');
      r.initSpritesheet(8, 8, new Uint8Array(8 * 8 * 4));      // so the bitmap path has glyphs to blit
      draw();                                                  // the readout's text has NOT changed
      expect(strip.dataset.dwVtext).toBeUndefined();
      expect(drawImages(strip)).toBeGreaterThan(0);
    } finally {
      radar.dispose();
      ui['squareRadar'] = null;
      ui['fontRenderer'] = saved;
    }
  });

  it('the readout heal watch belongs to the DreamWeave edition only', () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    const f = fakeEnv({ dpr: 2 });
    const { r, store } = make(f, 'sharp');
    const saved = ui['fontRenderer'];
    ui['fontRenderer'] = r;
    ui['lastCoordText'] = 'kept';
    try {
      ui['adoptUiFontRenderer'](null, r);
      r.renderTextToCanvas('AB');
      store.set('classic');                        // heals r, which is the UI font
      expect(ui['lastCoordText']).toBe('kept');
    } finally {
      ui['fontRenderer'] = saved;
    }
  });

  it('a heal of the UI font makes the next HUD update paint the coordinate canvas again, text unchanged', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r, store } = make(f, 'sharp');
    const saved = { fr: ui['fontRenderer'], cc: ui['coordCanvas'], sr: ui['squareRadar'] };
    ui['fontRenderer'] = r;
    ui['adoptUiFontRenderer'](null, r);
    ui['squareRadar'] = null;
    const canvas = document.createElement('canvas');
    canvas.width = 120; canvas.height = 18;
    Object.assign(canvas.style, { width: '120px', height: '18px' });
    ui['coordCanvas'] = canvas;
    ui['renderACTextToCanvas'](canvas, '12.3N, 45.6E', '#fff', 'center');   // drawn sharp once
    ui['lastCoordText'] = '12.3N, 45.6E';
    try {
      store.set('classic');
      expect(ui['lastCoordText']).toBe('');         // forgotten: the next update compares against nothing
    } finally {
      ui['fontRenderer'] = saved.fr; ui['coordCanvas'] = saved.cc; ui['squareRadar'] = saved.sr;
    }
  });

  it('a chat run drawn with a vector renderer carries its family on the selection spans', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const f = fakeEnv({ dpr: 2 });
    const { r, store } = make(f, 'sharp');
    const saved = { fr: ui['fontRenderer'], chat: ui['chatFontRenderer'] };
    ui['fontRenderer'] = r;
    ui['chatFontRenderer'] = null;
    try {
      const run = ui['renderChatText']('AB', '#fff', 1, 100) as HTMLElement;
      expect(run.classList.contains('dw-chat-run')).toBe(true);
      const span = run.querySelector('.dw-tl-p') as HTMLElement;
      expect(span.style.fontFamily).toContain('Palatino Linotype');
      store.set('classic');
      const bitmapRun = ui['renderChatText']('AB', '#fff', 1, 100) as HTMLElement;
      expect((bitmapRun.querySelector('.dw-tl-p') as HTMLElement).style.fontFamily).toBe('');
    } finally {
      ui['fontRenderer'] = saved.fr;
      ui['chatFontRenderer'] = saved.chat;
    }
  });
});
