/**
 * tools/lib/text-zoom-sheet.ts: the contact-sheet layout, the manifest and the pixel comparison of the Sharp text zoom tool, on synthetic shots.
 */
import { describe, it, expect } from 'vitest';
import { PNG } from 'pngjs';
import {
  DPRS, SHEET_LABEL_W, SHEET_MIN_CELL, SHEET_PAD, SHEET_HEAD_H, buildManifest, layoutSheet, modeMismatches, parseArgs, pixelDiff, pngSize,
  sheetHtml, sheetRows, sheetSizeProblem, shotFileName, type ShotRecord,
} from '../tools/lib/text-zoom-sheet.ts';

const shot = (surface: string, mode: 'sharp' | 'classic', dpr: number, w: number, h: number, extra: Partial<ShotRecord> = {}): ShotRecord => ({
  surface, mode, dpr, file: shotFileName(surface, mode, dpr), width: w, height: h, reportedDpr: dpr, canvases: 2, vector: mode === 'sharp' ? 2 : 0, bitmap: mode === 'sharp' ? 0 : 2, ...extra,
});

describe('text zoom sheet', () => {
  it('names a shot by surface, mode and ratio', () => {
    expect(shotFileName('chat', 'sharp', 1.25)).toBe('chat__sharp__1.25.png');
    expect(shotFileName('tooltip', 'classic', 1)).toBe('tooltip__classic__1.png');
    expect(shotFileName('chat', 'sharp', 1.1)).toBe('chat__sharp__1.1.png');
  });

  it('makes one row per surface and mode, in the fixed surface order whatever order they are asked in', () => {
    const rows = sheetRows(['tooltip', 'chat'], ['sharp', 'classic']);
    expect(rows.map((r) => `${r.surface}/${r.mode}`)).toEqual(['chat/sharp', 'chat/classic', 'tooltip/sharp', 'tooltip/classic']);
    expect(rows[0].label).toBe('Chat window - Sharp');
  });

  it('sizes a column by its widest shot and a row by its tallest, and puts every shot top-left in its cell at native size', () => {
    const rows = sheetRows(['chat'], ['sharp', 'classic']);
    const shots = [shot('chat', 'sharp', 1, 100, 50), shot('chat', 'classic', 1, 120, 40), shot('chat', 'sharp', 2, 200, 100), shot('chat', 'classic', 2, 240, 80)];
    const L = layoutSheet(shots, rows, [1, 2]);
    expect(L.cols.map((c) => c.w)).toEqual([120, 240]);
    expect(L.rows.map((r) => r.h)).toEqual([100, 80]);
    const x0 = SHEET_PAD + SHEET_LABEL_W + SHEET_PAD;
    expect(L.cols.map((c) => c.x)).toEqual([x0, x0 + 120 + SHEET_PAD]);
    const y0 = SHEET_PAD + SHEET_HEAD_H;
    expect(L.rows.map((r) => r.y)).toEqual([y0, y0 + 100 + SHEET_PAD]);
    const c = L.cells.find((q) => q.file === 'chat__classic__2.png')!;
    expect(c).toMatchObject({ x: x0 + 120 + SHEET_PAD, y: y0 + 100 + SHEET_PAD, w: 240, h: 80, row: 1, col: 1 });
    expect(L.width).toBe(x0 + 120 + SHEET_PAD + 240 + SHEET_PAD);
    expect(L.missing).toEqual([]);
  });

  it('keeps an empty column visible, and lists a shot that was not captured as missing instead of dropping its row', () => {
    const rows = sheetRows(['chat', 'tooltip'], ['sharp']);
    const shots = [shot('chat', 'sharp', 1, 100, 50), shot('tooltip', 'sharp', 1, 0, 0, { file: '', note: 'the tooltip did not appear' })];
    const L = layoutSheet(shots, rows, [1, 1.5]);
    expect(L.cols[1].w).toBe(SHEET_MIN_CELL);
    expect(L.rows[1].h).toBe(SHEET_MIN_CELL);
    expect(L.missing).toEqual([{ row: 0, col: 1 }, { row: 1, col: 0 }, { row: 1, col: 1 }]);
    expect(L.cells.length).toBe(1);
  });

  it('writes a page with a label per row and column, an image per shot at its native size, and a marker where a shot is missing', () => {
    const rows = sheetRows(['chat'], ['sharp', 'classic']);
    const shots = [shot('chat', 'sharp', 1, 100, 50), shot('chat', 'sharp', 2, 200, 100), shot('chat', 'classic', 1, 100, 50)];
    const L = layoutSheet(shots, rows, [1, 2]);
    const html = sheetHtml(L, (f) => `u/${f}`, 'a <title> & more');
    expect(html).toContain('a &lt;title&gt; &amp; more');
    expect(html).toContain('DPR 1<');
    expect(html).toContain('DPR 2<');
    expect(html).toContain('Chat window - Classic');
    expect(html).toMatch(/src="u\/chat__sharp__2\.png" style="left:\d+px;top:\d+px;width:200px;height:100px"/);
    expect(html.match(/<img /g)?.length).toBe(3);
    expect(html.match(/not captured/g)?.length).toBe(1);
  });

  it('flags a sheet too large for the browser to screenshot', () => {
    const rows = sheetRows(['chat'], ['sharp']);
    expect(sheetSizeProblem(layoutSheet([shot('chat', 'sharp', 1, 100, 50)], rows, [1]))).toBeNull();
    expect(sheetSizeProblem(layoutSheet([shot('chat', 'sharp', 1, 17000, 50)], rows, [1]))).toMatch(/limit 16000/);
  });

  it('reads a PNG size from the header', () => {
    const png = new PNG({ width: 7, height: 3 });
    expect(pngSize(PNG.sync.write(png))).toEqual({ width: 7, height: 3 });
    expect(pngSize(new Uint8Array(40))).toBeNull();
  });

  it('counts differing pixels and the largest channel delta, and says when the sizes differ', () => {
    const mk = (w: number, h: number): { width: number; height: number; data: Uint8Array } => ({ width: w, height: h, data: new Uint8Array(w * h * 4).fill(10) });
    const a = mk(4, 4), b = mk(4, 4);
    expect(pixelDiff(a, b)).toEqual({ sameSize: true, differing: 0, maxChannelDelta: 0 });
    b.data[8] = 40; b.data[9] = 25; // pixel 2: deltas 30 and 15
    b.data[7 * 4 + 3] = 9; // pixel 7: alpha delta 1
    expect(pixelDiff(a, b)).toEqual({ sameSize: true, differing: 2, maxChannelDelta: 30 });
    expect(pixelDiff(a, mk(4, 5)).sameSize).toBe(false);
  });

  it('reports a shot whose canvases do not match its mode: Sharp with a bitmap canvas, Classic with a vector one; DOM-only surfaces report nothing', () => {
    const shots = [
      shot('chat', 'sharp', 1, 10, 10, { canvases: 3, vector: 2, bitmap: 1 }),
      shot('chat', 'classic', 1, 10, 10, { canvases: 3, vector: 1, bitmap: 2 }),
      shot('textfield', 'sharp', 1, 10, 10, { canvases: 0, vector: 0, bitmap: 0 }),
      shot('tooltip', 'sharp', 1, 10, 10),
      shot('tooltip', 'sharp', 2, 0, 0, { file: '', canvases: 1, vector: 0, bitmap: 1 }),
    ];
    expect(modeMismatches(shots)).toEqual(['chat/sharp/1 (vector 2, bitmap 1)', 'chat/classic/1 (vector 1, bitmap 2)']);
  });

  it('lists the surface, mode and ratio combinations that have no image in the manifest', () => {
    const args = { dprs: [1, 2], modes: ['sharp' as const], surfaces: ['chat', 'tooltip'], world: false };
    const m = buildManifest({ args, viewport: { width: 1280, height: 800 }, initialMode: null, shots: [shot('chat', 'sharp', 1, 10, 10), shot('chat', 'sharp', 2, 10, 10), shot('tooltip', 'sharp', 1, 10, 10)], aa: null });
    expect(m.missing).toEqual(['tooltip/sharp/2']);
    expect(m.worldHidden).toBe(true);
    expect(m.shots.length).toBe(3);
  });

  it('parses the flags, with the five ratios, both looks and attributes@1.5 as the A/A pair by default', () => {
    const d = parseArgs([]);
    expect(d.dprs).toEqual([...DPRS]);
    expect(d.dprs).toEqual([1, 1.1, 1.25, 1.5, 2]);
    expect(d.modes).toEqual(['sharp', 'classic']);
    expect(d.surfaces).toEqual(['chat', 'attributes', 'tooltip', 'appraisal', 'textfield']);
    expect(d.aa).toEqual({ surface: 'attributes', dpr: 1.5 });
    expect(d.world).toBe(false);
    const c = parseArgs(['--dprs', '1,2', '--modes', 'sharp', '--surfaces', 'chat', '--aa', 'chat@2', '--world', '--label', 'x1']);
    expect(c).toMatchObject({ dprs: [1, 2], modes: ['sharp'], surfaces: ['chat'], aa: { surface: 'chat', dpr: 2 }, world: true, label: 'x1' });
    expect(parseArgs(['--aa', 'off']).aa).toBeNull();
  });

  it('rejects bad flags with a message', () => {
    expect(() => parseArgs(['--dprs', '1,abc'])).toThrow(/--dprs/);
    expect(() => parseArgs(['--modes', 'auto'])).toThrow(/--modes/);
    expect(() => parseArgs(['--surfaces', 'nope'])).toThrow(/--surfaces/);
    expect(() => parseArgs(['--aa', 'chat'])).toThrow(/--aa/);
    expect(() => parseArgs(['--label', '../x'])).toThrow(/--label/);
  });
});
