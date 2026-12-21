/**
 * tools/lib/text-zoom-sheet.ts: the contact-sheet layout, the manifest and the pixel comparison of the Sharp text zoom tool, on synthetic shots.
 */
import { describe, it, expect } from 'vitest';
import { PNG } from 'pngjs';
import {
  DPRS, SHEET_LABEL_W, SHEET_MIN_CELL, SHEET_PAD, SHEET_HEAD_H, buildManifest, layoutSheet, modeMismatches, parseArgs, pixelDiff, pngSize,
  ART_DPRS, SURFACES, isArtSurface, setDefaults, describeFatal, exitCodeOf, failedShot, parseInitialMode, shotProblem,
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

  it('rejects unknown flags, stray words, a missing value, an out-of-range --aa ratio, and drops duplicate ratios and surfaces', () => {
    expect(() => parseArgs(['--dpr', '2'])).toThrow(/unknown flag --dpr/);
    expect(() => parseArgs(['chat'])).toThrow(/unexpected argument/);
    expect(() => parseArgs(['--dprs'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--aa', 'chat@0'])).toThrow(/--aa/);
    expect(() => parseArgs(['--aa', 'chat@99'])).toThrow(/--aa/);
    const d = parseArgs(['--dprs', '1,1,2', '--surfaces', 'chat,chat', '--modes', 'sharp,sharp']);
    expect(d.dprs).toEqual([1, 2]);
    expect(d.surfaces).toEqual(['chat']);
    expect(d.modes).toEqual(['sharp']);
    expect(parseArgs(['--attended', '--noon', '--teleloc', '@teleloc 0xA9B40019 [84 7 94] 0 0 0 -1']).teleloc).toBe('@teleloc 0xA9B40019 [84 7 94] 0 0 0 -1');
    expect(() => parseArgs(['--teleloc', '@smite all'])).toThrow(/--teleloc/);
    expect(() => parseArgs(['--teleloc', 'teleloc 0xA9B40019 [84 7 94] 0 0 0 -1'])).toThrow(/--teleloc/);
    expect(() => parseArgs(['--teleloc', '@teleloc 0xA9B40019 [84 7 94] 0 0 0 -1\n@smite all'])).toThrow(/--teleloc/);
  });

  it('keeps all three stored text modes for the restore and treats anything else as none', () => {
    expect(parseInitialMode('auto')).toBe('auto');
    expect(parseInitialMode('classic')).toBe('classic');
    expect(parseInitialMode('sharp')).toBe('sharp');
    expect(parseInitialMode(null)).toBeNull();
    expect(parseInitialMode('bold')).toBeNull();
  });

  it('flags a shot whose page ratio or image size is not the requested one', () => {
    expect(shotProblem(2, 2, 100, 50, 200, 100)).toBeNull();
    expect(shotProblem(1.25, 1.25, 101, 41, 126, 51)).toBeNull(); // rounding within a pixel
    expect(shotProblem(2, 1, 100, 50, 200, 100)).toMatch(/page ratio/);
    expect(shotProblem(2, 2, 100, 50, 100, 50)).toMatch(/not 100x50 CSS px at ratio 2/);
    expect(shotProblem(2, null, 100, 50, 200, 100)).toMatch(/page ratio null/);
  });

  it('exits 3 on a missing surface, a wrong-looking shot, a mode that could not be set, a bad ratio, or no contact sheet; 0 otherwise', () => {
    const ok = { surfaces: ['chat'], shots: [shot('chat', 'sharp', 1, 10, 10)], missing: [] as string[], modeMismatches: [] as string[], modeFailures: [] as string[], shotProblems: [] as string[] };
    expect(exitCodeOf(ok, ['contact-sheet.png'])).toBe(0);
    expect(exitCodeOf(ok, [])).toBe(3);
    expect(exitCodeOf({ ...ok, shots: [failedShot('chat', 'sharp', 1, 'x')] }, ['contact-sheet.png'])).toBe(3);
    expect(exitCodeOf({ ...ok, modeMismatches: ['chat/classic/1 (vector 1, bitmap 0)'] }, ['contact-sheet.png'])).toBe(3);
    expect(exitCodeOf({ ...ok, modeFailures: ['classic'] }, ['contact-sheet.png'])).toBe(3);
    expect(exitCodeOf({ ...ok, shotProblems: ['chat/sharp/1: page ratio 1 is not the requested 2'] }, ['contact-sheet.png'])).toBe(3);
  });

  it('builds the manifest lists from shot problems and mode failures, and a failed shot record is empty with its note', () => {
    const bad = shot('chat', 'sharp', 2, 100, 50, { problem: 'image is the wrong size' });
    const m = buildManifest({ args: { dprs: [2], modes: ['sharp'], surfaces: ['chat'], world: false }, viewport: { width: 1, height: 1 }, initialMode: 'auto', shots: [bad], aa: null, modeFailures: ['classic'] });
    expect(m.shotProblems).toEqual(['chat/sharp/2: image is the wrong size']);
    expect(m.modeFailures).toEqual(['classic']);
    expect(m.initialMode).toBe('auto');
    expect(failedShot('tooltip', 'classic', 1.5, 'gone')).toMatchObject({ file: '', width: 0, note: 'gone', surface: 'tooltip' });
  });

  it('passes a fatal error through the redactor before it is printed', () => {
    const redact = (t: string): string => t.replace(/(pass)(word)=[^&"\s]+/g, '$1$2=***');
    const secret = ['hunt', 'er2'].join('');
    const e = new Error(`page.goto: Timeout navigating to "http://h/?ace&account=a&${['pass', 'word'].join('')}=${secret}"`);
    const text = describeFatal(e, redact);
    expect(text).toContain('password=***');
    expect(text).not.toContain(secret);
    expect(describeFatal('plain', redact)).toBe('plain');
  });

  it('--set picks the surfaces, ratios and looks: text is the default and unchanged, art adds 0.9 and 1.75 and is Sharp only, all joins them', () => {
    const t = parseArgs([]);
    expect(t.surfaces.some(isArtSurface)).toBe(false);
    expect(parseArgs(['--set', 'text'])).toMatchObject({ dprs: [1, 1.1, 1.25, 1.5, 2], modes: ['sharp', 'classic'], surfaces: t.surfaces });
    const a = parseArgs(['--set', 'art']);
    expect(a.dprs).toEqual([0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]);
    expect(a.dprs).toEqual([...ART_DPRS]);
    expect(a.modes).toEqual(['sharp']);
    expect(a.surfaces).toEqual(['invgrid', 'corner', 'spellbar', 'radar', 'scrollbar', 'listbox']);
    expect(a.aa).toEqual({ surface: 'invgrid', dpr: 1.5 }); // the A/A runs on the inventory icons, not skipped
    expect(parseArgs(['--set', 'art', '--aa', 'off']).aa).toBeNull();
    expect(parseArgs(['--set', 'art', '--aa', 'radar@2']).aa).toEqual({ surface: 'radar', dpr: 2 });
    const all = parseArgs(['--set', 'all']);
    expect(all.surfaces.length).toBe(SURFACES.length);
    expect(all.modes).toEqual(['sharp', 'classic']);
    expect(all.dprs).toEqual([0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]);
    expect(all.surfaceDprs.chat).toEqual([1, 1.1, 1.25, 1.5, 2]); // text stays on the text grid
    expect(all.surfaceDprs.radar).toEqual([0.9, 1, 1.1, 1.25, 1.5, 1.75, 2]); // art on the art grid
    expect(all.aa).toEqual({ surface: 'attributes', dpr: 1.5 });
    expect(parseArgs(['--set', 'all', '--dprs', '1,2']).surfaceDprs).toMatchObject({ chat: [1, 2], radar: [1, 2] });
    expect(parseArgs(['--set', 'art', '--dprs', '1,2', '--modes', 'sharp,classic', '--surfaces', 'radar']))
      .toMatchObject({ dprs: [1, 2], modes: ['sharp', 'classic'], surfaces: ['radar'] });
    expect(() => parseArgs(['--set', 'icons'])).toThrow(/--set/);
    expect(setDefaults('art').dprs).toContain(1.75);
  });

  it('does not report art surfaces in the mode mismatch list: their canvases ignore the Text setting', () => {
    const art = shot('radar', 'sharp', 1, 10, 10, { canvases: 1, vector: 0, bitmap: 1 });
    expect(modeMismatches([art, shot('chat', 'sharp', 1, 10, 10, { canvases: 1, vector: 0, bitmap: 1 })])).toEqual(['chat/sharp/1 (vector 0, bitmap 1)']);
    expect(sheetRows(['radar', 'chat'], ['sharp']).map((r) => r.surface)).toEqual(['chat', 'radar']);
  });

  it('does not call a ratio a surface is not shot at a missing shot: the manifest and the sheet use each surface\'s own grid', () => {
    const args = { dprs: [1, 1.75], modes: ['sharp' as const], surfaces: ['chat', 'radar'], world: false, surfaceDprs: { chat: [1], radar: [1, 1.75] } };
    const shots = [shot('chat', 'sharp', 1, 10, 10), shot('radar', 'sharp', 1, 10, 10), shot('radar', 'sharp', 1.75, 18, 18)];
    expect(buildManifest({ args, viewport: { width: 1, height: 1 }, initialMode: null, shots, aa: null }).missing).toEqual([]);
    const L = layoutSheet(shots, sheetRows(['chat', 'radar'], ['sharp']), [1, 1.75], (s, d) => args.surfaceDprs[s as 'chat' | 'radar'].includes(d));
    expect(L.missing).toEqual([]);
    expect(L.cells.length).toBe(3);
    expect(layoutSheet(shots, sheetRows(['chat', 'radar'], ['sharp']), [1, 1.75]).missing).toEqual([{ row: 0, col: 1 }]);
  });

  it('still reports a shot that is absent at a ratio the surface IS shot at: missing in the manifest, exit 3, and a flagged cell in the layout', () => {
    const surfaceDprs = { chat: [1], radar: [1, 1.75] };
    const args = { dprs: [1, 1.75], modes: ['sharp' as const], surfaces: ['chat', 'radar'], world: false, surfaceDprs };
    const applies = (s: string, d: number): boolean => surfaceDprs[s as 'chat' | 'radar'].includes(d);
    const rows = sheetRows(['chat', 'radar'], ['sharp']);
    // radar at 1.75 was never captured.
    const absentRadar = [shot('chat', 'sharp', 1, 10, 10), shot('radar', 'sharp', 1, 10, 10)];
    const m1 = buildManifest({ args, viewport: { width: 1, height: 1 }, initialMode: null, shots: absentRadar, aa: null });
    expect(m1.missing).toEqual(['radar/sharp/1.75']);
    expect(exitCodeOf(m1, ['contact-sheet.png'])).toBe(3);
    expect(layoutSheet(absentRadar, rows, [1, 1.75], applies).missing).toEqual([{ row: 1, col: 1 }]);
    // chat at 1 was never captured (chat has no other ratio, so the surface is absent everywhere).
    const absentChat = [shot('radar', 'sharp', 1, 10, 10), shot('radar', 'sharp', 1.75, 18, 18)];
    const m2 = buildManifest({ args, viewport: { width: 1, height: 1 }, initialMode: null, shots: absentChat, aa: null });
    expect(m2.missing).toEqual(['chat/sharp/1']);
    expect(exitCodeOf(m2, ['contact-sheet.png'])).toBe(3);
    expect(layoutSheet(absentChat, rows, [1, 1.75], applies).missing).toEqual([{ row: 0, col: 0 }]);
    // a surface at a ratio it is not shot at is not flagged (chat at 1.75), and exit is 0 when nothing else is wrong.
    const complete = [shot('chat', 'sharp', 1, 10, 10), shot('radar', 'sharp', 1, 10, 10), shot('radar', 'sharp', 1.75, 18, 18)];
    expect(exitCodeOf(buildManifest({ args, viewport: { width: 1, height: 1 }, initialMode: null, shots: complete, aa: null }), ['contact-sheet.png'])).toBe(0);
  });
});
