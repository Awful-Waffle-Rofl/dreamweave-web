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
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACFont, type FontCharDesc } from '../packages/dat-parser/src/file-types/ACFont.ts';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.ts';
import { applyTextImageRendering, textCanvasCssSize } from '../packages/renderer/src/dreamweave/ui/vectorText/canvasCss.ts';
import type { VectorTextEnv } from '../packages/renderer/src/dreamweave/ui/vectorText/env.ts';
import { FAMILY_CSS_STACK } from '../packages/renderer/src/dreamweave/ui/vectorText/faces.ts';
import {
  disposeFontRenderer,
  makeFontRenderer,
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
} from '../packages/renderer/src/dreamweave/ui/vectorText/textMode.ts';
import { addTextModeRow } from '../packages/renderer/src/dreamweave/ui/vectorText/textModeRow.ts';
import { CALIBRATION_SAMPLE, VectorFontRenderer } from '../packages/renderer/src/dreamweave/ui/vectorText/VectorFontRenderer.ts';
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

let rec: ReturnType<typeof installRecordingContexts>;
beforeEach(() => { rec = installRecordingContexts(); document.body.innerHTML = ''; });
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

  it('Auto is bitmap at exactly ratio 1 and vector at any other ratio; Sharp always and Classic never', () => {
    for (const dpr of [0.75, 1, 1.0000001, 1.25, 1.5, 2, 3]) {
      expect(vectorWanted('sharp', dpr), `sharp ${dpr}`).toBe(true);
      expect(vectorWanted('classic', dpr), `classic ${dpr}`).toBe(false);
      expect(vectorWanted('auto', dpr), `auto ${dpr}`).toBe(dpr !== 1);
    }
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

  it('a vector font that is not active (Classic) takes the bitmap sizing path', () => {
    const f = fakeEnv({ dpr: 2 });
    const { r } = make(f, 'classic');
    const el = renderPatchText(r, 'AB', 0xffffff, 2) as HTMLCanvasElement;
    expect(el.dataset.dwVtext).toBeUndefined();
    expect(el.width).toBe(32);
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

describe('the Options row', () => {
  const buttons = (g: HTMLElement) => [...g.querySelectorAll('button')] as HTMLButtonElement[];

  it('shows Text: Sharp / Classic / Auto with the hint, lit on the current choice', () => {
    const host = document.createElement('div');
    const store = createTextModeStore(memoryStorage());
    const group = addTextModeRow(host, store);
    expect(host.querySelector('.dw-text-mode-label')?.textContent).toBe('Text:');
    expect(buttons(group).map((b) => b.textContent)).toEqual(['Sharp', 'Classic', 'Auto']);
    expect(host.querySelector('.dw-text-mode-hint')?.textContent).toBe(TEXT_MODE_HINT);
    expect(TEXT_MODE_HINT).toBe('Sharp stays crisp at any zoom');
    expect(buttons(group).map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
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
