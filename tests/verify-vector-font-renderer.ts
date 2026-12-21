// @vitest-environment happy-dom
/**
 * Sharp text part 3: VectorFontRenderer (packages/renderer/src/dreamweave/ui/vectorText/), the renderer that draws
 * the dat's text with real fonts at devicePixelRatio. Nothing in the game constructs it yet.
 *
 * A recording 2D context (tests/_harness/recordingCanvas.ts) stands in for the canvas, and a fake env supplies the
 * device pixel ratio, the face-load state and the browser face's advances, so every number below is hand-traced
 * from the synthetic font in `makeFont`:
 *
 *   advance = horizontalOffsetBefore + width + horizontalOffsetAfter
 *   'A' = 2 + 6 + 1 = 9 (pen starts 2 before its glyph)   'B' = 0 + 5 + 2 = 7   every other letter/digit = 1 + 5 + 1 = 7
 *   ' ' = 0 + 4 + 0 = 4
 *
 * The dat-backed half (real Palatino, layout parity with ACFontRenderer) is tests/verify-vector-font-renderer-dat.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACFont, type FontCharDesc } from '../packages/dat-parser/src/file-types/ACFont.ts';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.ts';
import { textCanvasCssSize } from '../packages/renderer/src/dreamweave/ui/vectorText/canvasCss.ts';
import { createBrowserVectorTextEnv, type VectorTextEnv } from '../packages/renderer/src/dreamweave/ui/vectorText/env.ts';
import { makeFontRenderer } from '../packages/renderer/src/dreamweave/ui/vectorText/makeFontRenderer.ts';
import {
  CALIBRATION_SAMPLE,
  VectorFontRenderer,
  calibratePx,
} from '../packages/renderer/src/dreamweave/ui/vectorText/VectorFontRenderer.ts';
import { resetEdition, setEdition, vectorUiTextAvailable } from '../packages/renderer/src/dreamweave/edition.ts';
import { installRecordingContexts, type RecordingCtx } from './_harness/recordingCanvas.ts';

const PALATINO = 0x40000000;
const COURIER = 0x4000001a;
const UNKNOWN = 0x40000099;

function glyph(ch: string, before: number, width: number, after: number): FontCharDesc {
  return { unicode: ch.charCodeAt(0), offsetX: 0, offsetY: 0, width, height: 8, horizontalOffsetBefore: before, horizontalOffsetAfter: after, verticalOffsetBefore: 0 };
}

/** Every calibration-sample character, plus the space. See the header for the advances. */
function makeFont(id: number, border: number, numCharacters = 63): ACFont {
  const f = new ACFont();
  f.id = id;
  f.maxCharHeight = 16;
  f.baselineOffset = 12;
  f.numCharacters = numCharacters;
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

/** A fake env: dpr and face state the test moves by hand; the browser face draws every character 50 px wide at 100 px. */
function fakeEnv(opts: { dpr?: number; faces?: boolean; native?: number } = {}) {
  let dpr = opts.dpr ?? 1;
  let faces = opts.faces ?? true;
  const dprCbs = new Set<() => void>();
  const faceCbs = new Set<() => void>();
  const measured: string[] = [];
  const env: VectorTextEnv = {
    dpr: () => dpr,
    watchDpr: (cb) => { dprCbs.add(cb); return () => { dprCbs.delete(cb); }; },
    facesReady: () => faces,
    watchFaces: (cb) => { if (!faces) faceCbs.add(cb); return () => { faceCbs.delete(cb); }; },
    createCanvas: () => document.createElement('canvas'),
    nativeAdvance: (cssFont, text) => { measured.push(cssFont); return text.length * (opts.native ?? 50); },
  };
  return {
    env,
    measured,
    dprWatchers: () => dprCbs.size,
    faceWatchers: () => faceCbs.size,
    setDpr(v: number) { dpr = v; for (const cb of [...dprCbs]) cb(); },
    loadFaces() { faces = true; for (const cb of [...faceCbs]) cb(); faceCbs.clear(); },
  };
}

let rec: ReturnType<typeof installRecordingContexts>;
beforeEach(() => { rec = installRecordingContexts(); document.body.innerHTML = ''; });
afterEach(() => { rec.undo(); resetEdition(); });

const ctxOf = (c: HTMLCanvasElement): RecordingCtx => rec.ctxOf(c);
const texts = (c: HTMLCanvasElement) => ctxOf(c).of('fillText').map((o) => [o.args[0], o.args[1], o.args[2]]);

/** The calibrated size for the fake font and the 50-per-character face: 100 * 436 / (62 * 50). */
const FAKE_PX = (100 * 436) / 3100;

describe('calibratePx', () => {
  it('is 100 * datSum / nativeSum', () => {
    expect(calibratePx(436, 3100)).toBeCloseTo(14.064516129, 8);
    expect(calibratePx(300, 5000)).toBeCloseTo(6, 12);
    expect(calibratePx(100, 100)).toBe(100);
  });
  it('is 0 when there is nothing to calibrate on', () => {
    expect(calibratePx(0, 3100)).toBe(0);
    expect(calibratePx(436, 0)).toBe(0);
    expect(calibratePx(-1, 10)).toBe(0);
    expect(calibratePx(Number.NaN, 10)).toBe(0);
    expect(calibratePx(10, Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('VectorFontRenderer glyph placement', () => {
  it('draws each glyph at the dat pen position (layoutText x minus horizontalOffsetBefore), on the dat baseline', () => {
    const f = fakeEnv();
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const canvas = r.renderTextToCanvas('A B');
    // A: pen 0 (glyph at 2, advance 9). ' ': advance 4 (cursor 13), not inked. B: glyph at 13, pen 13. Baseline: baselineOffset 12.
    expect(texts(canvas)).toEqual([['A', 0, 12], ['B', 13, 12]]);
    // and against the layout the renderer itself reports
    const layout = r.layoutText('A B');
    expect(layout.glyphs.map((g) => g.x)).toEqual([2, 9, 13]);
  });

  it('shifts every pen and the baseline by the text origin passed to renderToCanvas', () => {
    const f = fakeEnv();
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const canvas = document.createElement('canvas');
    const ctx = ctxOf(canvas) as unknown as CanvasRenderingContext2D;
    r.renderToCanvas(ctx, 'AB', 10, 3, '#ff0000');
    expect(texts(canvas)).toEqual([['A', 10, 15], ['B', 19, 15]]);
  });

  it('sizes the face so its advances match the dat font: calibratePx over the sample, in the family stack', () => {
    const f = fakeEnv();
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const canvas = r.renderTextToCanvas('A');
    const op = ctxOf(canvas).of('fillText')[0];
    expect(op.font).toBe(`${FAKE_PX}px 'Palatino Linotype', 'DW Pagella', serif`);
    expect(op.textBaseline).toBe('alphabetic');
    // measured at 100px, once per sample character, in the same stack
    expect(f.measured).toHaveLength(62);
    expect(new Set(f.measured)).toEqual(new Set([`100px 'Palatino Linotype', 'DW Pagella', serif`]));
  });

  it('calibrates once, not per render', () => {
    const f = fakeEnv();
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    r.renderTextToCanvas('A');
    r.renderTextToCanvas('B');
    r.renderWrappedTextToCanvas('AB AB', 100);
    expect(f.measured).toHaveLength(62);
  });

  it('colours the text with fillStyle (white by default) and draws no tint sheets', () => {
    const f = fakeEnv();
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    expect(ctxOf(r.renderTextToCanvas('A', '#12ab34')).of('fillText')[0].fillStyle).toBe('#12ab34');
    expect(ctxOf(r.renderTextToCanvas('A')).of('fillText')[0].fillStyle).toBe('#ffffff');
    expect(r.prewarmTint('#ff0000', '#000000', 10)).toBe(0);
  });

  it('draws the runs of a wrapped text in their own colours at the layout positions', () => {
    const f = fakeEnv();
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const { canvas, layout } = r.renderWrappedRunsToCanvasWithLayout([{ text: 'A', color: '#ff0000' }, { text: 'B', color: '#00ff00' }], 100, 1, undefined, 0);
    expect(layout.segments.map((s) => [s.run, s.x])).toEqual([[0, 0], [1, 9]]);
    const ops = ctxOf(canvas).of('fillText');
    expect(ops.map((o) => [o.args[0], o.args[1], o.fillStyle])).toEqual([['A', 0, '#ff0000'], ['B', 9, '#00ff00']]);
  });

  it('underlines a run with a 1 CSS px rect, whatever the backing scale', () => {
    const f = fakeEnv({ dpr: 2 });
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const { canvas } = r.renderWrappedRunsToCanvasWithLayout([{ text: 'AB', color: '#ffffff', underline: true }], 100, 1, undefined, 0);
    const [rect] = ctxOf(canvas).of('fillRect');
    expect(rect.args).toEqual([0, 15, 16, 1]);
    expect(rect.matrix.a).toBe(2);
  });
});

describe('VectorFontRenderer outline', () => {
  it('a font with border pixels gets a soft halo in the outline colour under the text, its blur scaled to device px', () => {
    const f = fakeEnv({ dpr: 2 });
    const r = new VectorFontRenderer(makeFont(PALATINO, 4), f.env);
    const canvas = r.renderTextToCanvas('A', '#ffffff', 1, '#102030');
    const ops = ctxOf(canvas).of('fillText');
    // padded by the 4 px border on every side: the text sits at (4, 4)
    expect(textCanvasCssSize(canvas)).toEqual({ width: 9 + 8, height: 16 + 8 });
    const halo = ops.filter((o) => o.shadowBlur > 0);
    const fill = ops.filter((o) => o.shadowBlur === 0);
    expect(halo.length).toBe(2);
    for (const o of halo) {
      expect(o.shadowColor).toBe('#102030');
      expect(o.fillStyle).toBe('#102030');
      expect(o.shadowBlur).toBe(4 * 2);     // 4 CSS px of border at a 2x transform: shadows ignore the transform
      expect(o.args).toEqual(['A', 4, 16]);
    }
    expect(fill.map((o) => [o.args, o.fillStyle, o.shadowColor])).toEqual([[['A', 4, 16], '#ffffff', 'transparent']]);
    expect(ops.indexOf(fill[0])).toBeGreaterThan(ops.indexOf(halo[1]));
    expect(ctxOf(canvas).of('strokeText')).toHaveLength(0);
  });

  it('the halo blur follows the full transform: the dpr and a caller scale together', () => {
    const f = fakeEnv({ dpr: 1.5 });
    const r = new VectorFontRenderer(makeFont(PALATINO, 4), f.env);
    const canvas = r.renderTextToCanvas('A', '#ffffff', 2, '#000000');
    const halo = ctxOf(canvas).of('fillText').filter((o) => o.shadowBlur > 0);
    const k = halo[0].matrix.a;   // the caller's scale 2 times the backing ratio 51/34 = 1.5
    expect(k).toBeCloseTo(3, 12);
    expect(canvas.width / textCanvasCssSize(canvas).width).toBeCloseTo(1.5, 12);
    expect(halo[0].shadowBlur).toBeCloseTo(4 * k, 12);
  });

  it('a font with no border pixels gets a stroke in the outline colour, 1 CSS px past the glyph, under the text', () => {
    const f = fakeEnv();
    const r = new VectorFontRenderer(makeFont(COURIER, 0), f.env);
    const canvas = r.renderTextToCanvas('A', '#ffffff', 1, '#0000ff');
    const c = ctxOf(canvas);
    const [stroke] = c.of('strokeText');
    expect(stroke.args).toEqual(['A', 1, 13]);     // padded by 1 px: pen (1 + 0), baseline (1 + 12)
    expect(stroke.strokeStyle).toBe('#0000ff');
    expect(stroke.lineWidth).toBe(2);              // centred on the outline: 1 CSS px shows beyond the fill
    expect(c.ops.findIndex((o) => o.op === 'strokeText')).toBeLessThan(c.ops.findIndex((o) => o.op === 'fillText'));
    expect(c.of('fillText').every((o) => o.shadowBlur === 0)).toBe(true);
  });

  it('draws no outline pass without an outline colour', () => {
    const f = fakeEnv();
    const r = new VectorFontRenderer(makeFont(PALATINO, 4), f.env);
    const c = ctxOf(r.renderTextToCanvas('A', '#ffffff'));
    expect(c.of('strokeText')).toHaveLength(0);
    expect(c.of('fillText')).toHaveLength(1);
    expect(c.of('fillText')[0].shadowBlur).toBe(0);
  });
});

describe('VectorFontRenderer canvases', () => {
  for (const dpr of [1, 1.25, 1.5, 2]) {
    it(`at dpr ${dpr}: backing store is ceil(css * dpr), the CSS size is stamped and styled, the transform maps CSS px onto the backing`, () => {
      const f = fakeEnv({ dpr });
      const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
      const canvas = r.renderTextToCanvas('AAA');   // 27 x 16 CSS px
      expect(canvas.width).toBe(Math.ceil(27 * dpr));
      expect(canvas.height).toBe(Math.ceil(16 * dpr));
      expect(canvas.dataset.dwCssW).toBe('27');
      expect(canvas.dataset.dwCssH).toBe('16');
      expect(canvas.dataset.dwVtext).toBe('1');
      expect(canvas.style.width).toBe('27px');
      expect(canvas.style.height).toBe('16px');
      expect(textCanvasCssSize(canvas)).toEqual({ width: 27, height: 16 });
      const m = ctxOf(canvas).setTransformCalls[0];
      expect(m.a).toBeCloseTo(canvas.width / 27, 12);
      expect(m.d).toBeCloseTo(canvas.height / 16, 12);
      expect(m.a).toBeGreaterThanOrEqual(dpr);
      expect(m.a).toBeLessThan(dpr + 1 / 27 + 1e-9);
    });
  }

  it('a caller scale makes the CSS size ceil(layout * scale), as on the bitmap path, and composes with the dpr', () => {
    const f = fakeEnv({ dpr: 1.5 });
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const canvas = r.renderTextToCanvas('AAA', '#fff', 2);   // 54 x 32 CSS px
    expect(textCanvasCssSize(canvas)).toEqual({ width: 54, height: 32 });
    expect(canvas.width).toBe(81);
    expect(canvas.height).toBe(48);
    const draw = ctxOf(canvas).of('fillText')[0];
    expect(draw.matrix.a).toBeCloseTo(2 * 81 / 54, 12);
  });

  it('wrapped text gets the same treatment, padded out to maxWidth', () => {
    const f = fakeEnv({ dpr: 2 });
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const canvas = r.renderWrappedTextToCanvas('AB AB', 50, '#fff', 1, undefined, 0);
    expect(textCanvasCssSize(canvas)).toEqual({ width: 50, height: 16 });
    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(32);
    expect(canvas.dataset.dwVtext).toBe('1');
  });

  it('is ready without a glyph sheet (vector text needs none)', () => {
    const f = fakeEnv();
    expect(new VectorFontRenderer(makeFont(PALATINO, 0), f.env).isReady).toBe(true);
  });
});

describe('VectorFontRenderer redraw', () => {
  it('a dpr change redraws a connected canvas in place and drops a detached one, then fires onHeal', () => {
    const f = fakeEnv({ dpr: 1 });
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const attached = r.renderTextToCanvas('AAA', '#ff0000');
    const detached = r.renderTextToCanvas('AAA', '#00ff00');
    const removed = r.renderTextToCanvas('AAA', '#0000ff');
    document.body.append(attached, removed);
    removed.remove();
    attached.style.marginLeft = '-4px';
    let clicks = 0;
    attached.addEventListener('click', () => { clicks++; });
    let heals = 0;
    r.onHeal(() => { heals++; });
    expect(r.trackedCanvasCount).toBe(3);

    f.setDpr(2);

    // the very same element, resized and redrawn, with its style and listeners kept
    expect(document.body.firstElementChild).toBe(attached);
    expect(attached.width).toBe(54);
    expect(attached.height).toBe(32);
    expect(attached.dataset.dwCssW).toBe('27');
    expect(attached.dataset.dwVtext).toBe('1');
    expect(attached.style.width).toBe('27px');
    expect(attached.style.marginLeft).toBe('-4px');
    attached.dispatchEvent(new Event('click'));
    expect(clicks).toBe(1);
    const c = ctxOf(attached);
    expect(c.setTransformCalls.map((m) => m.a)).toEqual([1, 2]);
    expect(c.of('fillText').map((o) => [o.args[0], o.args[1], o.matrix.a, o.fillStyle])).toEqual([
      ['A', 0, 1, '#ff0000'], ['A', 9, 1, '#ff0000'], ['A', 18, 1, '#ff0000'],      // first draw, dpr 1
      ['A', 0, 2, '#ff0000'], ['A', 9, 2, '#ff0000'], ['A', 18, 2, '#ff0000'],      // redraw, dpr 2
    ]);
    // detached and removed canvases are left alone and forgotten
    expect(detached.width).toBe(27);
    expect(removed.width).toBe(27);
    expect(ctxOf(detached).of('fillText')).toHaveLength(3);
    expect(r.trackedCanvasCount).toBe(1);
    expect(heals).toBe(1);

    // a canvas that leaves the page is dropped by the next change
    attached.remove();
    f.setDpr(3);
    expect(attached.width).toBe(54);
    expect(r.trackedCanvasCount).toBe(0);
    expect(heals).toBe(2);
  });

  it('redraws a wrapped, multi-run canvas in place with the layout it was first made from', () => {
    const f = fakeEnv({ dpr: 1 });
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const runs = [{ text: 'AB ', color: '#ff0000' }, { text: 'AB', color: '#00ff00', underline: true }];
    const { canvas } = r.renderWrappedRunsToCanvasWithLayout(runs, 30, 1, undefined, 0);
    runs[0].color = '#999999';   // a caller reusing its array must not change the redraw
    document.body.append(canvas);
    const first = ctxOf(canvas).ops.map((o) => [o.op, o.args, o.fillStyle]);
    f.setDpr(2);
    expect(canvas.width).toBe(60);
    const all = ctxOf(canvas).ops.map((o) => [o.op, o.args, o.fillStyle]);
    expect(all).toEqual([...first, ...first]);
  });

  it('redraws in place at a caller scale', () => {
    const f = fakeEnv({ dpr: 1 });
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const canvas = r.renderTextToCanvas('AAA', '#fff', 2);
    document.body.append(canvas);
    f.setDpr(2);
    expect([canvas.width, canvas.height]).toEqual([108, 64]);
    expect(textCanvasCssSize(canvas)).toEqual({ width: 54, height: 32 });
    expect(ctxOf(canvas).of('fillText').at(-1)!.matrix.a).toBe(4);
  });

  it('a redraw that throws on one canvas does not stop the others', () => {
    const f = fakeEnv({ dpr: 1 });
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    const bad = r.renderTextToCanvas('A');
    const good = r.renderTextToCanvas('A');
    document.body.append(bad, good);
    ctxOf(bad).fillText = () => { throw new Error('context lost'); };
    const warn = console.warn;
    const warned: unknown[][] = [];
    console.warn = (...a: unknown[]) => { warned.push(a); };
    try { f.setDpr(2); } finally { console.warn = warn; }
    expect(warned).toHaveLength(1);
    expect(good.width).toBe(18);
    expect(ctxOf(good).of('fillText')).toHaveLength(2);
  });

  it('dispose stops the renderer listening', () => {
    const f = fakeEnv();
    const r = new VectorFontRenderer(makeFont(PALATINO, 0), f.env);
    expect(f.dprWatchers()).toBe(1);
    r.dispose();
    expect(f.dprWatchers()).toBe(0);
  });
});

describe('VectorFontRenderer before the faces load, and for an unknown family', () => {
  /** A renderer whose glyph sheet is "loaded", so the bitmap path has something to blit. */
  function withSheet(font: ACFont, env: VectorTextEnv): VectorFontRenderer {
    const r = new VectorFontRenderer(font, env);
    r.initSpritesheet(8, 8, new Uint8Array(8 * 8 * 4));
    return r;
  }

  it('draws the bitmap text on a plain canvas until the faces load, then redraws it in place as vector text', () => {
    const f = fakeEnv({ dpr: 2, faces: false });
    const r = withSheet(makeFont(PALATINO, 0), f.env);
    expect(r.vectorActive).toBe(false);
    expect(f.measured).toHaveLength(0);
    const canvas = r.renderTextToCanvas('AB', '#ff0000');
    document.body.append(canvas);
    // plain: 1 backing px per CSS px, no stamps, no style, glyphs blitted from the sheet
    expect([canvas.width, canvas.height]).toEqual([16, 16]);
    expect(canvas.dataset.dwCssW).toBeUndefined();
    expect(canvas.dataset.dwVtext).toBeUndefined();
    expect(canvas.style.width).toBe('');
    expect(ctxOf(canvas).of('fillText')).toHaveLength(0);
    expect(ctxOf(canvas).of('drawImage').length).toBeGreaterThan(0);
    expect(r.trackedCanvasCount).toBe(1);
    let heals = 0;
    r.onHeal(() => { heals++; });

    f.loadFaces();

    expect(r.vectorActive).toBe(true);
    expect([canvas.width, canvas.height]).toEqual([32, 32]);
    expect(canvas.dataset.dwCssW).toBe('16');
    expect(canvas.dataset.dwVtext).toBe('1');
    expect(canvas.style.width).toBe('16px');
    expect(texts(canvas)).toEqual([['A', 0, 12], ['B', 9, 12]]);
    expect(heals).toBe(1);
  });

  it('the bitmap path before the faces load is the ACFontRenderer path, byte for byte', () => {
    const f = fakeEnv({ dpr: 2, faces: false });
    const v = withSheet(makeFont(PALATINO, 0), f.env);
    const b = new ACFontRenderer(makeFont(PALATINO, 0));
    b.initSpritesheet(8, 8, new Uint8Array(8 * 8 * 4));
    const cv = v.renderTextToCanvas('A B', '#00ff00', 1, '#000000');
    const cb = b.renderTextToCanvas('A B', '#00ff00', 1, '#000000');
    expect([cv.width, cv.height]).toEqual([cb.width, cb.height]);
    const strip = (c: HTMLCanvasElement) => ctxOf(c).ops.map((o) => [o.op, o.args.map((a) => (typeof a === 'object' ? 'canvas' : a))]);
    expect(strip(cv)).toEqual(strip(cb));
  });

  it('a font whose family is unknown stays on the bitmap path whatever the dpr, and listens for nothing', () => {
    const f = fakeEnv({ dpr: 2, faces: true });
    const r = withSheet(makeFont(UNKNOWN, 0, 77), f.env);
    expect(r.vectorFamily).toBeNull();
    expect(r.vectorActive).toBe(false);
    const canvas = r.renderTextToCanvas('AB', '#fff');
    expect([canvas.width, canvas.height]).toEqual([16, 16]);
    expect(canvas.dataset.dwVtext).toBeUndefined();
    expect(ctxOf(canvas).of('fillText')).toHaveLength(0);
    expect(f.dprWatchers()).toBe(0);
    expect(f.faceWatchers()).toBe(0);
    expect(f.measured).toHaveLength(0);
  });

  it('a font the character count identifies is vector even for a DID the table lacks', () => {
    const f = fakeEnv();
    expect(new VectorFontRenderer(makeFont(UNKNOWN, 0, 1050), f.env).vectorFamily).toBe('palatino');
  });

  it('stays on the bitmap path when the browser face cannot be measured, and does not measure again on every draw', () => {
    const f = fakeEnv({ native: 0 });
    const r = withSheet(makeFont(PALATINO, 0), f.env);
    r.renderTextToCanvas('A');
    r.renderTextToCanvas('B');
    r.renderTextToCanvas('AB');
    expect(r.vectorActive).toBe(false);
    expect(f.measured).toHaveLength(62);
  });
});

describe('VectorFontRenderer keeps the retail layout (it overrides rasterisation only)', () => {
  it('overrides none of the layout or metric methods', () => {
    const own = Object.getOwnPropertyNames(VectorFontRenderer.prototype).sort();
    expect(own).toEqual([
      'constructor', 'createTextCanvas', 'dispose', 'drawOutline', 'isReady', 'plan', 'prewarmTint', 'redrawAll',
      'renderTextToCanvas', 'renderToCanvas', 'renderWrappedRunsToCanvasWithLayout', 'track', 'trackedCanvasCount',
      'vectorActive', 'vectorFamily',
    ]);
    for (const layoutMethod of ['layoutText', 'measureText', 'wrapText', 'wrapLines', 'layoutWrappedRuns', 'measureWrappedText', 'getChar',
      'lineHeight', 'outlinePadding', 'outlineGlyphRects', 'renderWrappedTextToCanvas', 'renderWrappedRunsToCanvas']) {
      expect(Object.prototype.hasOwnProperty.call(VectorFontRenderer.prototype, layoutMethod), layoutMethod).toBe(false);
    }
  });

  it('lays out, measures and wraps exactly as ACFontRenderer does on the same font', () => {
    const font = makeFont(PALATINO, 4);
    const f = fakeEnv({ dpr: 1.5 });
    const v = new VectorFontRenderer(font, f.env);
    const b = new ACFontRenderer(font);
    for (const text of ['', 'A', 'AB A', ' A  B ', 'AAAA BBBB\nAB\n\nA']) {
      expect(v.layoutText(text)).toEqual(b.layoutText(text));
      expect(v.measureText(text)).toBe(b.measureText(text));
      for (const w of [10, 20, 33, 100]) {
        expect(v.wrapLines(text, w)).toEqual(b.wrapLines(text, w));
        expect(v.measureWrappedText(text, w)).toEqual(b.measureWrappedText(text, w));
        const runs = [{ text: text.slice(0, 2), color: '#f00' }, { text: text.slice(2), underline: true }];
        for (const hJustify of [0, 1, 2, 3]) {
          for (const opts of [{}, { outline: true, scale: 2 }]) {
            expect(v.layoutWrappedRuns(runs, w, hJustify, opts)).toEqual(b.layoutWrappedRuns(runs, w, hJustify, opts));
          }
        }
      }
      expect(v.outlineGlyphRects(text)).toEqual(b.outlineGlyphRects(text));
    }
    expect(v.lineHeight).toBe(b.lineHeight);
    expect(v.outlinePadding).toEqual(b.outlinePadding);
  });
});

describe('makeFontRenderer and vectorUiTextAvailable', () => {
  it('gives the vector renderer in the DreamWeave edition and ACFontRenderer otherwise', () => {
    const f = fakeEnv();
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    expect(vectorUiTextAvailable()).toBe(true);
    expect(makeFontRenderer(makeFont(PALATINO, 0), f.env)).toBeInstanceOf(VectorFontRenderer);
    setEdition({ edition: 'webac', features: { automation: true } });
    expect(vectorUiTextAvailable()).toBe(false);
    const plain = makeFontRenderer(makeFont(PALATINO, 0), f.env);
    expect(plain).toBeInstanceOf(ACFontRenderer);
    expect(plain).not.toBeInstanceOf(VectorFontRenderer);
  });
});

describe('createBrowserVectorTextEnv', () => {
  /** A window with a matchMedia whose queries the test can flip. */
  function fakeWindow(dpr: number | undefined) {
    const queries: Array<{ query: string; listeners: Set<() => void> }> = [];
    const win = {
      devicePixelRatio: dpr as number | undefined,
      document: document,
      matchMedia(query: string) {
        const q = { query, listeners: new Set<() => void>() };
        queries.push(q);
        return {
          addEventListener: (_t: 'change', l: () => void) => { q.listeners.add(l); },
          removeEventListener: (_t: 'change', l: () => void) => { q.listeners.delete(l); },
        };
      },
    };
    return { win, queries };
  }

  it('reads the device pixel ratio, and calls anything unusable 1', () => {
    expect(createBrowserVectorTextEnv(fakeWindow(1.25).win).dpr()).toBe(1.25);
    for (const bad of [undefined, 0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(createBrowserVectorTextEnv(fakeWindow(bad).win).dpr()).toBe(1);
    }
  });

  it('watches (resolution: Ndppx) and arms it again with the new ratio after every change', () => {
    const { win, queries } = fakeWindow(1.5);
    const env = createBrowserVectorTextEnv(win);
    let n = 0;
    const off = env.watchDpr(() => { n++; });
    env.watchDpr(() => { n++; });
    expect(queries.map((q) => q.query)).toEqual(['(resolution: 1.5dppx)']);   // one query however many watchers
    win.devicePixelRatio = 2;
    for (const l of [...queries[0].listeners]) l();
    expect(n).toBe(2);
    expect(queries.map((q) => q.query)).toEqual(['(resolution: 1.5dppx)', '(resolution: 2dppx)']);
    expect(queries[0].listeners.size).toBe(0);
    off();
    win.devicePixelRatio = 1;
    for (const l of [...queries[1].listeners]) l();
    expect(n).toBe(3);
    expect(queries[2].query).toBe('(resolution: 1dppx)');
  });

  it('stops re-arming once nobody watches', () => {
    const { win, queries } = fakeWindow(1);
    const env = createBrowserVectorTextEnv(win);
    const off = env.watchDpr(() => {});
    off();
    for (const l of [...queries[0].listeners]) l();
    expect(queries).toHaveLength(1);
  });

  it('is quiet where matchMedia does not exist', () => {
    const win = { devicePixelRatio: 1, document };
    const env = createBrowserVectorTextEnv(win);
    expect(() => env.watchDpr(() => {})()).not.toThrow();
  });

  it('starts the face load when asked, reports ready after it settles, and never calls a late watcher', async () => {
    const env = createBrowserVectorTextEnv(fakeWindow(1).win);
    expect(env.facesReady()).toBe(false);
    let called = 0;
    env.watchFaces(() => { called++; });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(env.facesReady()).toBe(true);
    expect(called).toBe(1);
    env.watchFaces(() => { called++; });
    expect(called).toBe(1);
    expect(document.querySelectorAll('style#dw-vector-faces')).toHaveLength(1);
  });
});
