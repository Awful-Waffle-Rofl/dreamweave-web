// @vitest-environment happy-dom
/**
 * Sharp text part 3, the dat-backed half (skipped when client_portal.dat is absent, as CI is): the real
 * Palatino_Linotype_16 font (DID 0x40000000) and three other families.
 *
 *  1. calibratePx golden values, hand-traced from the dat: the sum of the advances (horizontalOffsetBefore + width +
 *     horizontalOffsetAfter) of the 62 calibration characters, read from the charDescs directly (not through the renderer)
 *     and pinned as literals below.
 *  2. glyph pen positions of real text: layoutText x minus horizontalOffsetBefore, on the dat baseline.
 *  3. layout parity: VectorFontRenderer's layoutText / wrapLines / layoutWrappedRuns / ... deep-equal ACFontRenderer's.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { installRecordingContexts } from './_harness/recordingCanvas.ts';
import { ACFont } from '../packages/dat-parser/src/file-types/ACFont.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.ts';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.ts';
import type { VectorTextEnv } from '../packages/renderer/src/dreamweave/ui/vectorText/env.ts';
import { CALIBRATION_SAMPLE, VectorFontRenderer, calibratePx } from '../packages/renderer/src/dreamweave/ui/vectorText/VectorFontRenderer.ts';

const hasPortal = existsSync(DAT_PATHS.portal);

/** The sum of the 62 calibration characters' advances, read off the dat by hand (see the header): Palatino_Linotype_16 = 406. */
const DAT_SUMS: Record<number, number> = {
  0x40000000: 406,   // Palatino Linotype, line 16
  0x40000007: 351,   // Tahoma, line 12
  0x4000001a: 496,   // Courier New, line 16
  0x4000000e: 650,   // Stonehenge, line 24
};

function envWith(nativePerChar: number): VectorTextEnv {
  return {
    dpr: () => 1,
    watchDpr: () => () => {},
    facesReady: () => true,
    facesEpoch: () => 1,
    watchFaces: () => () => {},
    createCanvas: () => document.createElement('canvas'),
    nativeAdvance: (_font, text) => text.length * nativePerChar,
  };
}

describe.skipIf(!hasPortal)('VectorFontRenderer on the real dat fonts', () => {
  const fonts = new Map<number, ACFont>();
  beforeAll(() => {
    const db = openDat(DAT_PATHS.portal);
    for (const did of Object.keys(DAT_SUMS).map(Number)) {
      const data = db.getFileData(did);
      if (!data) throw new Error(`font ${did.toString(16)} missing from client_portal.dat`);
      fonts.set(did, ACFont.read(new DatReader(data)));
    }
  });

  let rec: ReturnType<typeof installRecordingContexts>;
  beforeEach(() => { rec = installRecordingContexts(); });
  afterEach(() => { rec.undo(); });

  it('the calibration sample really sums to the hand-traced advance per font', () => {
    for (const [did, expected] of Object.entries(DAT_SUMS)) {
      const font = fonts.get(Number(did))!;
      let sum = 0;
      let n = 0;
      for (const ch of CALIBRATION_SAMPLE) {
        const d = font.charDescs.find((c) => c.unicode === ch.charCodeAt(0));
        if (!d) continue;
        sum += d.horizontalOffsetBefore + d.width + d.horizontalOffsetAfter;
        n++;
      }
      expect(n, `${did}`).toBe(62);
      expect(sum, `${did}`).toBe(expected);
      expect(new ACFontRenderer(font).measureText(CALIBRATION_SAMPLE), `${did}`).toBe(expected);
    }
  });

  it('Palatino_Linotype_16: a few advances traced by hand', () => {
    // advance = before + width + after: 'a' 0+5+0, 'g' 1+5+1, 'A' 0+9+0, 'B' 0+6+1, 'W' 0+11+0, '0' 0+5+1
    const r = new ACFontRenderer(fonts.get(0x40000000)!);
    expect(['a', 'g', 'A', 'B', 'W', '0'].map((c) => r.measureText(c))).toEqual([5, 7, 9, 7, 11, 6]);
  });

  it('calibratePx golden: Palatino_Linotype_16 against a face 50/100 em wide, and the size the renderer draws with', () => {
    // a face whose 62 characters average 50 px at 100 px: 100 * 406 / 3100
    expect(calibratePx(406, 62 * 50)).toBeCloseTo(13.096774193548388, 12);
    // one averaging 40 px: 100 * 406 / 2480
    expect(calibratePx(406, 62 * 40)).toBeCloseTo(16.370967741935484, 12);
    const r = new VectorFontRenderer(fonts.get(0x40000000)!, envWith(50));
    const canvas = r.renderTextToCanvas('Ag', '#fff');
    const op = rec.ctxOf(canvas).of('fillText')[0];
    expect(op.font).toBe(`13.096774193548388px 'Palatino Linotype', 'DW Pagella', serif`);
  });

  it('Palatino_Linotype_16: pens of "AgW0" are 0, 9, 16, 27 on baseline 12 (advances 9, 7, 11, 6; g starts 1 in)', () => {
    const r = new VectorFontRenderer(fonts.get(0x40000000)!, envWith(50));
    expect(r.layoutText('AgW0').glyphs.map((g) => g.x)).toEqual([0, 10, 16, 27]);
    const canvas = r.renderTextToCanvas('AgW0', '#fff');
    expect(rec.ctxOf(canvas).of('fillText').map((o) => [o.args[0], o.args[1], o.args[2]])).toEqual([
      ['A', 0, 12], ['g', 9, 12], ['W', 16, 12], ['0', 27, 12],
    ]);
  });

  it('every real text draws each inked glyph at layoutText x minus horizontalOffsetBefore', () => {
    for (const did of Object.keys(DAT_SUMS).map(Number)) {
      const font = fonts.get(did)!;
      const r = new VectorFontRenderer(font, envWith(50));
      const text = 'The Quick, brown fox (jumps) over 12 lazy dogs!';
      const canvas = r.renderTextToCanvas(text, '#fff');
      const drawn = rec.ctxOf(canvas).of('fillText');
      const expected = r.layoutText(text).glyphs
        .filter((g) => g.charDesc.unicode !== 32)
        .map((g) => [String.fromCharCode(g.charDesc.unicode), g.x - g.charDesc.horizontalOffsetBefore, font.baselineOffset]);
      expect(drawn.map((o) => [o.args[0], o.args[1], o.args[2]]), did.toString(16)).toEqual(expected);
    }
  });

  it('layout parity with ACFontRenderer: layoutText, measureText, wrapping and wrapped-run layout are identical', () => {
    const strings = [
      '',
      'Hello, World!',
      '  leading and  double spaces ',
      'The quick brown fox jumps over the lazy dog',
      'one\ntwo words here\n\nafter a blank line',
      'Mixed Case WITH Digits 0123456789 and (punctuation)!?',
    ];
    for (const did of Object.keys(DAT_SUMS).map(Number)) {
      const font = fonts.get(did)!;
      const v = new VectorFontRenderer(font, envWith(50));
      const b = new ACFontRenderer(font);
      const tag = did.toString(16);
      expect(v.lineHeight, tag).toBe(b.lineHeight);
      expect(v.outlinePadding, tag).toEqual(b.outlinePadding);
      for (const text of strings) {
        expect(v.layoutText(text), `${tag} ${text}`).toEqual(b.layoutText(text));
        expect(v.measureText(text), `${tag} ${text}`).toBe(b.measureText(text));
        for (const width of [40, 90, 160, 400]) {
          expect(v.wrapLines(text, width), `${tag} ${width}`).toEqual(b.wrapLines(text, width));
          expect(v.measureWrappedText(text, width), `${tag} ${width}`).toEqual(b.measureWrappedText(text, width));
          const runs = [{ text: text.slice(0, 7), color: '#f00' }, { text: text.slice(7), color: '#0f0', underline: true }];
          for (const hJustify of [1, 2, 3]) {
            expect(v.layoutWrappedRuns(runs, width, hJustify, { outline: true, scale: 1.5 }), `${tag} ${width} ${hJustify}`)
              .toEqual(b.layoutWrappedRuns(runs, width, hJustify, { outline: true, scale: 1.5 }));
          }
        }
        expect(v.outlineGlyphRects(text), `${tag} ${text}`).toEqual(b.outlineGlyphRects(text));
      }
    }
  });
});
