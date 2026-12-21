/**
 * text-zoom-sheet - the pure parts of tools/text-zoom-shots.ts: what is captured, the file names, the manifest, the contact-sheet layout and its HTML,
 * and the pixel comparison the A/A check uses. Nothing here touches a browser or a file, so the layout is testable on synthetic shots.
 *
 * The sheet has one row per surface x text mode and one column per device pixel ratio. A shot is drawn at its NATIVE pixel size (never scaled: a
 * scaled shot would hide the very softness the sheet exists to show), so a column is as wide as its widest shot and a row as tall as its tallest.
 */

import { TELEPORT_RE } from './perf-scenario.ts';

/** The device pixel ratios, in sheet column order. */
export const DPRS: readonly number[] = [1, 1.1, 1.25, 1.5, 2];
/** The text looks compared, in the order they stack inside each surface. */
export const MODES = ['sharp', 'classic'] as const;
export type SheetMode = (typeof MODES)[number];
/** Every mode the Text setting can hold (the run only compares Sharp and Classic, but must put a profile's Auto back). */
export type StoredMode = SheetMode | 'auto';

/** The profile's stored text mode as one of the three valid values, or null when none or an unknown one was stored. */
export function parseInitialMode(raw: unknown): StoredMode | null {
  return raw === 'sharp' || raw === 'classic' || raw === 'auto' ? raw : null;
}

export interface SurfaceDef { id: string; label: string; /** DAT panel art (icons, frames, scrollbars): it does not follow the Text setting, so the mode check skips it. */ art?: boolean }
/** The surfaces captured, in sheet order. */
export const SURFACES: readonly SurfaceDef[] = [
  { id: 'chat', label: 'Chat window' },
  { id: 'attributes', label: 'Attributes panel' },
  { id: 'tooltip', label: 'Hover tooltip' },
  { id: 'appraisal', label: 'Item appraisal' },
  { id: 'textfield', label: 'Focused text field' },
  { id: 'invgrid', label: 'Art: inventory grid (item icons)', art: true },
  { id: 'corner', label: 'Art: window frame corner', art: true },
  { id: 'spellbar', label: 'Art: spell bar', art: true },
  { id: 'radar', label: 'Art: disc radar', art: true },
  { id: 'scrollbar', label: 'Art: scrollbar (inventory)', art: true },
  { id: 'listbox', label: 'Art: tiled list box (stat rows)', art: true },
];

/** The art zoom grid: the text grid plus 0.9 and 1.75. */
export const ART_DPRS: readonly number[] = [0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

export type SurfaceSet = 'text' | 'art' | 'all';
export const isArtSurface = (id: string): boolean => SURFACES.some((s) => s.id === id && s.art === true);

/** The default ratios, looks and surfaces of a set (`--set`); explicit --dprs / --modes / --surfaces override them. Art is shot in Sharp only: it does not follow the setting. */
export function setDefaults(set: SurfaceSet): { dprs: number[]; modes: SheetMode[]; surfaces: string[]; /** Each surface's own ratio grid: text on the text grid, art on the art grid. */ surfaceDprs: Record<string, number[]> } {
  const text = SURFACES.filter((s) => !s.art).map((s) => s.id);
  const art = SURFACES.filter((s) => s.art).map((s) => s.id);
  const per = (ids: string[]): Record<string, number[]> => Object.fromEntries(ids.map((id) => [id, isArtSurface(id) ? [...ART_DPRS] : [...DPRS]]));
  const union = (ids: string[]): number[] => [...new Set(ids.flatMap((id) => (isArtSurface(id) ? ART_DPRS : DPRS)))].sort((a, b) => a - b);
  const pick = (surfaces: string[], modes: SheetMode[]) => ({ dprs: union(surfaces), modes, surfaces, surfaceDprs: per(surfaces) });
  if (set === 'text') return pick(text, [...MODES]);
  if (set === 'art') return pick(art, ['sharp']);
  return pick([...text, ...art], [...MODES]);
}

/** One captured image and what the page said about the text in it. */
export interface ShotRecord {
  surface: string;
  mode: SheetMode;
  dpr: number;
  /** File name inside the output folder; empty when the surface could not be captured. */
  file: string;
  /** PNG size in device pixels (0 when missing). */
  width: number;
  height: number;
  /** `window.devicePixelRatio` read in the page just before the shot. */
  reportedDpr: number | null;
  /** Text canvases inside the surface, how many of them the vector renderer sized to the device ratio, and how many are plain bitmap. */
  canvases: number;
  vector: number;
  bitmap: number;
  /** Why a surface is missing, or a caveat about it. */
  note?: string;
  /** Set when the shot is not what was asked for (the page ratio or the image size does not match the requested ratio). */
  problem?: string;
}

/** `chat__sharp__1.25.png` */
export function shotFileName(surface: string, mode: string, dpr: number): string {
  return `${surface}__${mode}__${dprText(dpr)}.png`;
}

/** 1 -> "1", 1.25 -> "1.25": the ratio as it appears in names and labels. */
export function dprText(dpr: number): string {
  return String(Math.round(dpr * 1000) / 1000);
}

export interface Args {
  out: string;
  /** Every ratio any surface is shot at (the sheet's columns). */
  dprs: number[];
  /** The ratios of each surface: all of `dprs` when --dprs is given, else the surface's own grid (text vs art). */
  surfaceDprs: Record<string, number[]>;
  modes: SheetMode[];
  surfaces: string[];
  /** `surface@dpr` of the A/A pair, or null for none. */
  aa: { surface: string; dpr: number } | null;
  /** Keep the 3D world canvas visible behind the panels (default: hidden, so a still frame is deterministic). */
  world: boolean;
  /** Freeze the time of day at noon (a bright backdrop for the halo check). */
  noon: boolean;
  /** An `@teleloc ...` line to stand somewhere before the shots (e.g. an outdoor scene). */
  teleloc: string | null;
  label: string;
}

const DEFAULT_AA = { surface: 'attributes', dpr: 1.5 };
/** Under --set art the A/A runs on the inventory icons. */
const ART_AA = { surface: 'invgrid', dpr: 1.5 };

const KNOWN_FLAGS = ['--set', '--out', '--label', '--dprs', '--modes', '--surfaces', '--aa', '--world', '--noon', '--teleloc', '--attended', '--compose-only'];
const VALUE_FLAGS = ['--set', '--out', '--label', '--dprs', '--modes', '--surfaces', '--aa', '--teleloc', '--compose-only'];
const uniq = <T>(a: T[]): T[] => [...new Set(a)];
const dprOk = (d: number): boolean => Number.isFinite(d) && d >= 0.5 && d <= 4;

/** Parses the tool's flags. Throws an Error with a usage-style message on a bad or unknown flag or value. */
export function parseArgs(argv: readonly string[]): Args {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { if (i > 0 && VALUE_FLAGS.includes(argv[i - 1])) continue; throw new Error(`unexpected argument ${a}`); }
    if (!KNOWN_FLAGS.includes(a)) throw new Error(`unknown flag ${a}`);
    if (VALUE_FLAGS.includes(a) && (argv[i + 1] === undefined || argv[i + 1].startsWith('--'))) throw new Error(`${a} needs a value`);
  }
  const get = (k: string): string | undefined => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const out = get('--out') ?? 'verification/text-zoom';
  const label = get('--label') ?? 'run';
  if (!/^[\w.-]+$/.test(label)) throw new Error('--label: letters, digits, . _ - only');
  const dprsRaw = get('--dprs');
  const setRaw = get('--set') ?? 'text';
  if (setRaw !== 'text' && setRaw !== 'art' && setRaw !== 'all') throw new Error('--set: text, art or all');
  const def = setDefaults(setRaw);
  const dprs = uniq(dprsRaw === undefined ? def.dprs : dprsRaw.split(',').map(Number));
  if (dprs.length === 0 || dprs.some((d) => !dprOk(d))) throw new Error('--dprs: comma-separated ratios between 0.5 and 4');
  const modesRaw = get('--modes');
  const modes = uniq((modesRaw === undefined ? def.modes : modesRaw.split(',')) as SheetMode[]);
  if (modes.length === 0 || modes.some((m) => !(MODES as readonly string[]).includes(m))) throw new Error(`--modes: any of ${MODES.join(', ')}`);
  const surfRaw = get('--surfaces');
  const surfaces = uniq(surfRaw === undefined ? def.surfaces : surfRaw.split(','));
  const known = SURFACES.map((s) => s.id);
  if (surfaces.length === 0 || surfaces.some((s) => !known.includes(s))) throw new Error(`--surfaces: any of ${known.join(', ')}`);
  const surfaceDprs: Record<string, number[]> = Object.fromEntries(surfaces.map((id) => [id, dprsRaw === undefined ? def.surfaceDprs[id] ?? [...DPRS] : dprs]));
  const allDprs = dprsRaw === undefined ? [...new Set(surfaces.flatMap((id) => surfaceDprs[id]))].sort((a, b) => a - b) : dprs;
  let aa: Args['aa'] = setRaw === 'art' ? ART_AA : DEFAULT_AA;
  const aaRaw = get('--aa');
  if (aaRaw === 'off') aa = null;
  else if (aaRaw !== undefined) {
    const m = /^([a-z]+)@([\d.]+)$/.exec(aaRaw);
    if (!m || !known.includes(m[1]) || !dprOk(Number(m[2]))) throw new Error('--aa: <surface>@<dpr> (a ratio between 0.5 and 4, for example attributes@1.5) or off');
    aa = { surface: m[1], dpr: Number(m[2]) };
  }
  const teleloc = get('--teleloc') ?? null;
  if (teleloc !== null && !TELEPORT_RE.test(teleloc)) throw new Error('--teleloc: one `@teleloc 0xCELLID [x y z] qw qx qy qz` line (the form the perf scenarios use)');
  return { out, dprs: allDprs, surfaceDprs, modes, surfaces, aa, world: argv.includes('--world'), noon: argv.includes('--noon'), teleloc, label };
}

/** What is wrong with a shot, or null: the page must have run at the requested ratio, and the image must be the clip's CSS size times the ratio (+-1 px). */
export function shotProblem(dpr: number, reportedDpr: number | null, clipW: number, clipH: number, pngW: number, pngH: number): string | null {
  if (reportedDpr === null || Math.abs(reportedDpr - dpr) > 1e-3) return `page ratio ${reportedDpr} is not the requested ${dprText(dpr)}`;
  if (Math.abs(pngW - clipW * dpr) > 1.5 || Math.abs(pngH - clipH * dpr) > 1.5) return `image ${pngW}x${pngH} is not ${clipW}x${clipH} CSS px at ratio ${dprText(dpr)}`;
  return null;
}

/** The record for a surface that could not be captured. */
export function failedShot(surface: string, mode: SheetMode, dpr: number, note: string): ShotRecord {
  return { surface, mode, dpr, file: '', width: 0, height: 0, reportedDpr: null, canvases: 0, vector: 0, bitmap: 0, note };
}

/** An error as a log line, with credentials removed by `redact` (the page URL carries them and a navigation error quotes it). */
export function describeFatal(e: unknown, redact: (s: string) => string): string {
  return redact(String((e as { stack?: string } | null)?.stack ?? e));
}

/** A PNG's pixel size from its IHDR chunk, or null when the bytes are not a PNG. */
export function pngSize(buf: Uint8Array): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

export interface PixelDiff { sameSize: boolean; differing: number; maxChannelDelta: number }

/** Compares two RGBA buffers (same width x height): how many pixels differ and the largest per-channel difference. Different sizes: sameSize false. */
export function pixelDiff(a: { width: number; height: number; data: Uint8Array }, b: { width: number; height: number; data: Uint8Array }): PixelDiff {
  if (a.width !== b.width || a.height !== b.height) return { sameSize: false, differing: -1, maxChannelDelta: -1 };
  let differing = 0, max = 0;
  for (let i = 0; i < a.width * a.height * 4; i += 4) {
    let d = 0;
    for (let c = 0; c < 4; c++) d = Math.max(d, Math.abs(a.data[i + c] - b.data[i + c]));
    if (d > 0) { differing++; if (d > max) max = d; }
  }
  return { sameSize: true, differing, maxChannelDelta: max };
}

// -- The contact sheet --------------------------------------------------------------------------------------------------------------------------------

export const SHEET_PAD = 10;
export const SHEET_LABEL_W = 170;
export const SHEET_HEAD_H = 34;
/** A column or row is never narrower or shorter than this, so an empty one still shows its label. */
export const SHEET_MIN_CELL = 60;
/** Chromium cannot screenshot a page larger than this on a side. */
export const SHEET_MAX_SIDE = 16000;

export interface SheetRow { surface: string; mode: SheetMode; label: string }
export interface SheetCell { x: number; y: number; w: number; h: number; file: string; row: number; col: number }
export interface SheetLayout {
  width: number;
  height: number;
  dprs: number[];
  rows: Array<SheetRow & { y: number; h: number }>;
  cols: Array<{ dpr: number; x: number; w: number; label: string }>;
  cells: SheetCell[];
  /** Grid positions with no shot (the surface could not be captured there). */
  missing: Array<{ row: number; col: number }>;
}

/** The sheet's rows: each surface in `SURFACES` order, one row per mode of `modes`, keeping only `surfaces`. */
export function sheetRows(surfaces: readonly string[], modes: readonly SheetMode[]): SheetRow[] {
  const rows: SheetRow[] = [];
  for (const s of SURFACES) {
    if (!surfaces.includes(s.id)) continue;
    for (const m of modes) rows.push({ surface: s.id, mode: m, label: `${s.label} - ${m === 'sharp' ? 'Sharp' : 'Classic'}` });
  }
  return rows;
}

/** Lays the shots out: a column per ratio of `dprs`, a row per entry of `rows`, every shot at native size, top-left of its cell. */
export function layoutSheet(shots: readonly ShotRecord[], rows: readonly SheetRow[], dprs: readonly number[], applies: (surface: string, dpr: number) => boolean = () => true): SheetLayout {
  const find = (r: SheetRow, d: number): ShotRecord | undefined => shots.find((s) => s.surface === r.surface && s.mode === r.mode && s.dpr === d && s.file !== '');
  const colW = dprs.map((d) => Math.max(SHEET_MIN_CELL, ...rows.map((r) => find(r, d)?.width ?? 0)));
  const rowH = rows.map((r) => Math.max(SHEET_MIN_CELL, ...dprs.map((d) => find(r, d)?.height ?? 0)));
  const colX: number[] = [];
  let x = SHEET_PAD + SHEET_LABEL_W + SHEET_PAD;
  for (const w of colW) { colX.push(x); x += w + SHEET_PAD; }
  const width = x;
  const rowY: number[] = [];
  let y = SHEET_PAD + SHEET_HEAD_H;
  for (const h of rowH) { rowY.push(y); y += h + SHEET_PAD; }
  const height = y;
  const cells: SheetCell[] = [];
  const missing: Array<{ row: number; col: number }> = [];
  rows.forEach((r, ri) => dprs.forEach((d, ci) => {
    const s = find(r, d);
    if (!applies(r.surface, d)) return; // this surface is not shot at this ratio: an empty cell, not a missing shot
    if (s) cells.push({ x: colX[ci], y: rowY[ri], w: s.width, h: s.height, file: s.file, row: ri, col: ci });
    else missing.push({ row: ri, col: ci });
  }));
  return {
    width, height, dprs: [...dprs],
    rows: rows.map((r, i) => ({ ...r, y: rowY[i], h: rowH[i] })),
    cols: dprs.map((d, i) => ({ dpr: d, x: colX[i], w: colW[i], label: `DPR ${dprText(d)}` })),
    cells, missing,
  };
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The sheet as a self-contained HTML page (absolute positions, native-size images). `src` maps a shot file name to its image URL (a data: URI in the tool). */
export function sheetHtml(layout: SheetLayout, src: (file: string) => string, title: string): string {
  const parts: string[] = [];
  parts.push(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>`
    + 'html,body{margin:0;background:#1d1d22;}body{position:relative;font:13px/1.2 Consolas,Menlo,monospace;color:#e8e8e8;}'
    + '.l{position:absolute;white-space:nowrap;}.c{position:absolute;image-rendering:auto;outline:1px solid #444;}'
    + '.m{position:absolute;color:#c66;border:1px dashed #644;box-sizing:border-box;padding:4px;}</style></head>'
    + `<body style="width:${layout.width}px;height:${layout.height}px">`);
  parts.push(`<div class="l" style="left:${SHEET_PAD}px;top:6px;color:#e8c766">${esc(title)}</div>`);
  for (const c of layout.cols) parts.push(`<div class="l" style="left:${c.x}px;top:${SHEET_PAD + 14}px;color:#9cf">${esc(c.label)}</div>`);
  for (const r of layout.rows) parts.push(`<div class="l" style="left:${SHEET_PAD}px;top:${r.y}px;width:${SHEET_LABEL_W}px;white-space:normal">${esc(r.label)}</div>`);
  for (const c of layout.cells) parts.push(`<img class="c" alt="" src="${esc(src(c.file))}" style="left:${c.x}px;top:${c.y}px;width:${c.w}px;height:${c.h}px">`);
  for (const m of layout.missing) {
    parts.push(`<div class="m" style="left:${layout.cols[m.col].x}px;top:${layout.rows[m.row].y}px;width:${layout.cols[m.col].w}px;height:${layout.rows[m.row].h}px">not captured</div>`);
  }
  parts.push('</body></html>');
  return parts.join('');
}

/** The sheet is too large for the browser to screenshot: the message, or null when it fits. */
export function sheetSizeProblem(layout: SheetLayout): string | null {
  return layout.width > SHEET_MAX_SIDE || layout.height > SHEET_MAX_SIDE
    ? `the sheet would be ${layout.width}x${layout.height} px (limit ${SHEET_MAX_SIDE} per side): capture fewer ratios or surfaces per run` : null;
}

// -- The manifest ---------------------------------------------------------------------------------------------------------------------------------

export interface AaResult { surface: string; mode: SheetMode; dpr: number; backToBack: PixelDiff | null; afterRoundTrip: PixelDiff | null }

export interface Manifest {
  tool: 'text-zoom-shots';
  version: 1;
  dprs: number[];
  surfaceDprs?: Record<string, number[]>;
  modes: SheetMode[];
  surfaces: string[];
  worldHidden: boolean;
  viewport: { width: number; height: number };
  /** The mode the profile held before the run (restored at the end), or null when none was stored. */
  initialMode: string | null;
  shots: ShotRecord[];
  /** Surfaces with no shot at some ratio and mode, as `surface/mode/dpr`. */
  missing: string[];
  /** Shots where Sharp left canvases as bitmap, or Classic drew vector ones: `surface/mode/dpr (vector n, bitmap m)`. */
  modeMismatches: string[];
  aa: AaResult | null;
  /** Modes the Options row could not be set to (every shot of such a mode shows the wrong look). */
  modeFailures: string[];
  /** Shots whose ratio or size is not the requested one, as `surface/mode/dpr: why`. */
  shotProblems: string[];
}

/** Shots whose text canvases do not match the mode asked for. A surface with no text canvases at all reports nothing here (it is DOM text or empty). */
export function modeMismatches(shots: readonly ShotRecord[]): string[] {
  const out: string[] = [];
  for (const s of shots) {
    if (s.file === '' || s.canvases === 0 || isArtSurface(s.surface)) continue;
    const bad = s.mode === 'sharp' ? s.bitmap > 0 : s.vector > 0;
    if (bad) out.push(`${s.surface}/${s.mode}/${dprText(s.dpr)} (vector ${s.vector}, bitmap ${s.bitmap})`);
  }
  return out;
}

export function buildManifest(a: {
  args: Pick<Args, 'dprs' | 'modes' | 'surfaces' | 'world'> & { surfaceDprs?: Record<string, number[]> };
  viewport: { width: number; height: number };
  initialMode: string | null;
  shots: ShotRecord[];
  aa: AaResult | null;
  modeFailures?: string[];
}): Manifest {
  const missing: string[] = [];
  for (const s of a.args.surfaces) for (const m of a.args.modes) for (const d of a.args.surfaceDprs?.[s] ?? a.args.dprs) {
    if (!a.shots.some((x) => x.surface === s && x.mode === m && x.dpr === d && x.file !== '')) missing.push(`${s}/${m}/${dprText(d)}`);
  }
  return {
    tool: 'text-zoom-shots', version: 1,
    dprs: [...a.args.dprs], surfaceDprs: a.args.surfaceDprs, modes: [...a.args.modes], surfaces: [...a.args.surfaces],
    worldHidden: !a.args.world, viewport: a.viewport, initialMode: a.initialMode,
    shots: a.shots, missing, modeMismatches: modeMismatches(a.shots), aa: a.aa,
    modeFailures: a.modeFailures ?? [],
    shotProblems: a.shots.filter((x) => x.problem).map((x) => `${x.surface}/${x.mode}/${dprText(x.dpr)}: ${x.problem}`),
  };
}

/**
 * The tool's exit code: 3 when any surface was never captured, any shot shows the wrong look or ratio, a mode could not be set, or the contact sheet
 * was not written; else 0. (Sheet and text mismatches are never exit 0: the sheet would be a wrong comparison.)
 */
export function exitCodeOf(m: Pick<Manifest, 'surfaces' | 'shots' | 'missing' | 'modeMismatches' | 'modeFailures' | 'shotProblems'>, sheets: readonly string[]): number {
  const surfaceNowhere = m.surfaces.some((sf) => !m.shots.some((x) => x.surface === sf && x.file !== ''));
  const bad = m.missing.length > 0 || m.modeMismatches.length > 0 || m.modeFailures.length > 0 || m.shotProblems.length > 0;
  return surfaceNowhere || bad || !sheets.includes('contact-sheet.png') ? 3 : 0;
}
