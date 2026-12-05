/**
 * DreamWeave world map, the shared view model (pure, no DOM) for the Map panel (a small map, 1-24x) and the
 * pop-out World Map window. Both draw one baked 4080 x 4080 image (2 image px per landscape cell); this file
 * is only the math and state, in CELL space: x east, y south (the pixel y of coordsToPixel), 2040 cells a side.
 *
 * Band values are the owner-approved mockup's (panel: z = s / (mapW / 2040), z 1-24; pop-out: s 0.34-8).
 * Coordinates reuse landscapeMapModel (coordsToPixel / pixelToCoords, label candidates) and MapMarkers
 * (lcoordToGid) so a click resolves to the cell retail's math gives.
 */
import {
  TERRAIN_MAP_SIZE, coordsToPixel, labelCandidates, placeLabel,
  type LandscapeMarker, type LandscapeMarkerType,
} from '../../ui/maps/landscapeMapModel.ts';
import { lcoordToGid } from '../../ui/MapMarkers.ts';

export { TERRAIN_MAP_SIZE };

/** The baked image: 2 image px per cell. */
export const MAP_IMAGE_PX = 4080;
/** The overview image: 1020 px, 0.5 px per cell. */
export const OVERVIEW_IMAGE_PX = 1020;
/** The overview serves while screen px per cell (times the device pixel ratio) is at most this. */
export const OVERVIEW_MAX_SCALE = 0.5;
/** The panel's z = 1 view is centred here. */
export const PANEL_HOME_CELL = 1020;

export type MarkerKind = 'Town' | 'Outpost' | 'Lifestone' | 'Portal';

/** The panel's bands, in z (z = s / (mapW / 2040)). */
export const PANEL_BANDS = {
  zMin: 1,
  zMax: 24,
  buttonFactor: 1.5,
  wheelFactor: 1.25,
  /** The mockup's panel wheel zooms about the centre, not the cursor. */
  wheelAboutCursor: false,
  lockMinZ: 4,
  homeCell: PANEL_HOME_CELL,
  markerMinZ: { Town: 1, Outpost: 2, Lifestone: 4 } as Readonly<Partial<Record<MarkerKind, number>>>,
  townLabelMinZ: 3,
  iconPx: { town: 14, townZoomed: 17, other: 9 },
  labelFont: 10,
  labelCharW: 6.2,
  labelH: 12,
} as const;

/** The pop-out's bands, in s (screen px per cell). */
export const POPOUT_BANDS = {
  sMin: 0.34,
  sMax: 8,
  sDefault: 0.42,
  buttonFactor: 1.5,
  wheelFactor: 1.2,
  wheelAboutCursor: true,
  lockMinS: 1.6,
  markerMinS: { Town: 0, Outpost: 0.6, Lifestone: 1.4, Portal: 2.2 } as Readonly<Record<MarkerKind, number>>,
  labelMinS: { Town: 0.75, Outpost: 1.6, Lifestone: 4, Portal: 5 } as Readonly<Record<MarkerKind, number>>,
  pixelatedAboveS: 6,
  searchMinS: 2.5,
  iconPx: { Town: 20, Outpost: 11, Lifestone: 10, Portal: 10 } as Readonly<Record<MarkerKind, number>>,
} as const;

/** Search: at least this many characters, at most this many hits. */
export const SEARCH_MIN_CHARS = 2;
export const SEARCH_MAX_HITS = 5;

export interface Viewport { w: number; h: number }
/** Centre cell and scale (screen px per cell). */
export interface ViewState { cx: number; cy: number; s: number }
export interface MapView extends ViewState { locked: boolean }
export interface Cell { x: number; y: number }

/** Which window the view serves; the panel needs the drawn map width to turn z into s. */
export type ViewContext =
  | { mode: 'panel'; vp: Viewport; mapW: number }
  | { mode: 'popout'; vp: Viewport };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const finitePos = (n: number): boolean => Number.isFinite(n) && n > 0;
/** Band thresholds are compared in z with this slack, so z = 3 built from a scale is not 2.9999999999999996. */
const Z_EPS = 1e-9;

/** Screen px per cell at z = 1 in the panel (the drawn width is floored at 1 px, so a zero width cannot divide). */
export const panelBase = (mapW: number): number => (Number.isFinite(mapW) ? Math.max(1, mapW) : 1) / TERRAIN_MAP_SIZE;
export const panelZ = (s: number, mapW: number): number => s / panelBase(mapW);
const atLeastZ = (s: number, mapW: number, minZ: number): boolean => panelZ(s, mapW) >= minZ - Z_EPS;
export const panelScale = (z: number, mapW: number): number => z * panelBase(mapW);

/** A context the math can run in: a positive finite viewport and, for the panel, a positive finite drawn width. */
export function validContext(ctx: ViewContext): boolean {
  return finitePos(ctx.vp.w) && finitePos(ctx.vp.h) && (ctx.mode === 'popout' || finitePos(ctx.mapW));
}
const validView = (ctx: ViewContext, v: MapView): boolean => validContext(ctx) && finitePos(v.s) && Number.isFinite(v.cx) && Number.isFinite(v.cy);

/** The scale limits of a context, in s. */
export function scaleLimits(ctx: ViewContext): { min: number; max: number } {
  if (ctx.mode === 'panel') {
    const b = panelBase(ctx.mapW);
    return { min: PANEL_BANDS.zMin * b, max: PANEL_BANDS.zMax * b };
  }
  return { min: POPOUT_BANDS.sMin, max: POPOUT_BANDS.sMax };
}

/** The scale a lock raises the view to at least. */
export function lockMinScale(ctx: ViewContext): number {
  return ctx.mode === 'panel' ? panelScale(PANEL_BANDS.lockMinZ, ctx.mapW) : POPOUT_BANDS.lockMinS;
}

/** The first view of a context: panel z = 1 at home, pop-out at its default scale on the map's centre. */
export function initialView(ctx: ViewContext): MapView {
  return ctx.mode === 'panel'
    ? { cx: PANEL_HOME_CELL, cy: PANEL_HOME_CELL, s: panelScale(PANEL_BANDS.zMin, ctx.mapW), locked: false }
    : { cx: PANEL_HOME_CELL, cy: PANEL_HOME_CELL, s: POPOUT_BANDS.sDefault, locked: false };
}

/**
 * Scale and centre clamped into the limits and the map. A non-finite s, cx or cy is replaced by `prev`'s value
 * (when given and finite) or the context's default view, so NaN never reaches the screen.
 */
export function clampView(ctx: ViewContext, v: MapView, prev?: MapView): MapView {
  const { min, max } = scaleLimits(ctx);
  const def = initialView(ctx);
  const pick = (n: number, p: number | undefined, d: number) => (Number.isFinite(n) ? n : p !== undefined && Number.isFinite(p) ? p : d);
  const s = pick(v.s, prev?.s, def.s);
  return { ...v, s: clamp(s > 0 ? s : def.s, min, max), cx: clamp(pick(v.cx, prev?.cx, def.cx), 0, TERRAIN_MAP_SIZE), cy: clamp(pick(v.cy, prev?.cy, def.cy), 0, TERRAIN_MAP_SIZE) };
}

/** The panel's z = 1 rule: back at the minimum it re-centres on home and unlocks. */
function applyPanelHome(ctx: ViewContext, v: MapView): MapView {
  if (ctx.mode !== 'panel') return v;
  const min = scaleLimits(ctx).min;
  return v.s <= min * (1 + Z_EPS) ? { cx: PANEL_HOME_CELL, cy: PANEL_HOME_CELL, s: min, locked: false } : v;
}

/** The cell under a screen point; on an unusable viewport or scale it answers the view's own centre. */
export function screenToCell(ctx: ViewContext, v: ViewState, sx: number, sy: number): Cell {
  if (!validContext(ctx) || !finitePos(v.s)) return { x: Number.isFinite(v.cx) ? v.cx : PANEL_HOME_CELL, y: Number.isFinite(v.cy) ? v.cy : PANEL_HOME_CELL };
  return { x: v.cx + (sx - ctx.vp.w / 2) / v.s, y: v.cy + (sy - ctx.vp.h / 2) / v.s };
}

export function cellToScreen(ctx: ViewContext, v: ViewState, x: number, y: number): { x: number; y: number } {
  return { x: ctx.vp.w / 2 + (x - v.cx) * v.s, y: ctx.vp.h / 2 + (y - v.cy) * v.s };
}

/** A map coordinate pair (EW, NS) as a cell-space point. */
export function coordsToCell(ew: number, ns: number): Cell { return coordsToPixel(ew, ns); }

/**
 * The landscape cell id under a cell-space point (null off the map): lcoord x is the cell column, lcoord y
 * counts from the SOUTH (2039 - the row), and lcoordToGid is retail's LandDefs::lcoord_to_gid.
 */
export function cellToGid(x: number, y: number): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const lx = Math.floor(x);
  const ly = TERRAIN_MAP_SIZE - 1 - Math.floor(y);
  if (lx < 0 || ly < 0 || lx >= TERRAIN_MAP_SIZE || ly >= TERRAIN_MAP_SIZE) return null;
  const gid = lcoordToGid(lx, ly);
  return gid === 0 ? null : gid;
}

/** The landscape cell id under a screen point. */
export function screenToGid(ctx: ViewContext, v: ViewState, sx: number, sy: number): number | null {
  if (!validContext(ctx) || !finitePos(v.s) || !Number.isFinite(sx) || !Number.isFinite(sy)) return null;
  const c = screenToCell(ctx, v, sx, sy);
  return cellToGid(c.x, c.y);
}

/**
 * Zoom by a factor, keeping the cell under (sx, sy) fixed. When locked, with no point, or in the panel (whose
 * wheel zooms about the centre, PANEL_BANDS.wheelAboutCursor), it zooms about the centre and ignores the point.
 * The fixed point is guaranteed only for points on the map: the centre is clamped to the map's edges, so a
 * cursor over the margin beyond the edge can move. The panel's z = 1 rule applies after. An unusable viewport,
 * scale or factor returns the view unchanged.
 */
export function zoomAt(ctx: ViewContext, v: MapView, factor: number, sx?: number, sy?: number): MapView {
  if (!validView(ctx, v) || !finitePos(factor)) return v;
  const { min, max } = scaleLimits(ctx);
  const s = clamp(v.s * factor, min, max);
  let out: MapView;
  const aboutCursor = ctx.mode === 'popout' && POPOUT_BANDS.wheelAboutCursor;
  if (v.locked || !aboutCursor || sx === undefined || sy === undefined || !Number.isFinite(sx) || !Number.isFinite(sy)) {
    out = { ...v, s };
  } else {
    const c = screenToCell(ctx, v, sx, sy);
    out = { ...v, s, cx: c.x - (sx - ctx.vp.w / 2) / s, cy: c.y - (sy - ctx.vp.h / 2) / s };
  }
  return applyPanelHome(ctx, clampView(ctx, out, v));
}

/** Set an absolute scale (a slider), about the centre. */
export function setScale(ctx: ViewContext, v: MapView, s: number): MapView {
  if (!validView(ctx, v)) return v;
  return applyPanelHome(ctx, clampView(ctx, { ...v, s }, v));
}

/**
 * The panel was resized from `oldMapW` to ctx.mapW: keep its z (not its s), so the zoom the player sees does not
 * jump; a view at z = 1 re-homes (the panel's z = 1 rule).
 */
export function rescalePanel(oldMapW: number, ctx: ViewContext, v: MapView): MapView {
  if (ctx.mode !== 'panel' || !validView(ctx, v) || !finitePos(oldMapW)) return v;
  const z = panelZ(v.s, oldMapW);
  return applyPanelHome(ctx, clampView(ctx, { ...v, s: panelScale(z, ctx.mapW) }, v));
}

/** Drag by a screen delta: the map follows the pointer, and any pan releases the lock. The panel at z = 1 does not pan. */
export function panBy(ctx: ViewContext, v: MapView, dx: number, dy: number): MapView {
  if (!validView(ctx, v) || !Number.isFinite(dx) || !Number.isFinite(dy)) return v;
  if (ctx.mode === 'panel' && v.s <= scaleLimits(ctx).min * (1 + Z_EPS)) return v;
  return clampView(ctx, { ...v, locked: false, cx: v.cx - dx / v.s, cy: v.cy - dy / v.s }, v);
}

/** Lock on: centre on the pose and raise the scale to the lock minimum. Lock off: just release. */
export function toggleLock(ctx: ViewContext, v: MapView, pose: Cell): MapView {
  if (v.locked) return { ...v, locked: false };
  if (!Number.isFinite(pose.x) || !Number.isFinite(pose.y)) return v;
  return clampView(ctx, { cx: pose.x, cy: pose.y, s: Math.max(v.s, lockMinScale(ctx)), locked: true });
}

/** A pose update: when locked the centre tracks the player. */
export function follow(ctx: ViewContext, v: MapView, pose: Cell): MapView {
  if (!Number.isFinite(pose.x) || !Number.isFinite(pose.y)) return v;
  return v.locked ? clampView(ctx, { ...v, cx: pose.x, cy: pose.y }) : v;
}

/** Centre on a cell (a search hit or a marker click): releases the lock; the pop-out raises s to its search minimum. */
export function centerOn(ctx: ViewContext, v: MapView, cell: Cell, minS?: number): MapView {
  if (!Number.isFinite(cell.x) || !Number.isFinite(cell.y)) return v;
  const floor = minS ?? (ctx.mode === 'popout' ? POPOUT_BANDS.searchMinS : 0);
  return clampView(ctx, { cx: cell.x, cy: cell.y, s: Math.max(v.s, floor), locked: false });
}

/** Which baked image serves: the 1020 px overview while s * dpr <= 0.5, else the full 4080 px. */
export function imageLevel(s: number, dpr = 1): 'overview' | 'full' {
  const d = finitePos(dpr) ? dpr : 1;
  return s * d <= OVERVIEW_MAX_SCALE ? 'overview' : 'full';
}

/** The pop-out draws pixelated above s 6. */
export const isPixelated = (s: number): boolean => s > POPOUT_BANDS.pixelatedAboveS;

/** Where the baked image's top-left lands on screen, and its drawn width (image px = 2 per cell). */
export function imageRect(ctx: ViewContext, v: ViewState): { x: number; y: number; w: number } {
  return { x: ctx.vp.w / 2 - v.cx * v.s, y: ctx.vp.h / 2 - v.cy * v.s, w: TERRAIN_MAP_SIZE * v.s };
}

/** The part of the baked image on screen: a source rect in image px and its destination rect in screen px. */
export interface ImageSourceRect { sx: number; sy: number; sw: number; sh: number; dx: number; dy: number; dw: number; dh: number }

/**
 * The visible part of an `imagePx`-square baked image, for the 9-argument drawImage: the image's screen rect
 * (imageRect) clipped to the viewport, with the matching source rect. The destination stays inside the viewport
 * (a fractional source rect is exact; rounding it out would draw past the edge by up to a source pixel, 4 screen
 * px at the pop-out's top zoom). Null when none of the image is visible or an input is unusable.
 */
export function imageSourceRect(ctx: ViewContext, v: ViewState, imagePx: number): ImageSourceRect | null {
  if (!validContext(ctx) || !finitePos(v.s) || !finitePos(imagePx) || !Number.isFinite(v.cx) || !Number.isFinite(v.cy)) return null;
  const r = imageRect(ctx, v);
  const x0 = Math.max(0, r.x);
  const y0 = Math.max(0, r.y);
  const x1 = Math.min(ctx.vp.w, r.x + r.w);
  const y1 = Math.min(ctx.vp.h, r.y + r.w);
  if (!(x1 > x0) || !(y1 > y0)) return null;
  const k = imagePx / r.w;
  return { sx: (x0 - r.x) * k, sy: (y0 - r.y) * k, sw: (x1 - x0) * k, sh: (y1 - y0) * k, dx: x0, dy: y0, dw: x1 - x0, dh: y1 - y0 };
}

// ---- markers ----

const KIND_OF: Partial<Record<LandscapeMarkerType, MarkerKind>> = { Town: 'Town', Outpost: 'Outpost', Lifestone: 'Lifestone', Portal: 'Portal' };

/** A marker the window can show, with its cell-space point. */
export interface MapMarker { kind: MarkerKind; name: string; ns: number; ew: number; cell: Cell }

/** Keep the four kinds the map shows, with cell points, from an era table's markers. */
export function mapMarkers(markers: readonly LandscapeMarker[]): MapMarker[] {
  const out: MapMarker[] = [];
  for (const m of markers) {
    const kind = KIND_OF[m.type];
    if (kind) out.push({ kind, name: m.name, ns: m.ns, ew: m.ew, cell: coordsToCell(m.ew, m.ns) });
  }
  return out;
}

/** Whether a kind's icon shows at this view. */
export function markerVisible(ctx: ViewContext, s: number, kind: MarkerKind): boolean {
  if (ctx.mode === 'panel') {
    const minZ = PANEL_BANDS.markerMinZ[kind];
    return minZ !== undefined && atLeastZ(s, ctx.mapW, minZ);
  }
  return s >= POPOUT_BANDS.markerMinS[kind];
}

/** Whether a kind's name shows at this view (the panel labels towns only). */
export function labelVisible(ctx: ViewContext, s: number, kind: MarkerKind): boolean {
  if (ctx.mode === 'panel') return kind === 'Town' && atLeastZ(s, ctx.mapW, PANEL_BANDS.townLabelMinZ);
  return s >= POPOUT_BANDS.labelMinS[kind];
}

/** The icon's side in px (the mockup's: panel town 14, 17 from z 3, others 9; pop-out Town 20, Outpost 11, Lifestone 10, Portal 10). */
export function iconSize(ctx: ViewContext, s: number, kind: MarkerKind): number {
  if (ctx.mode === 'panel') {
    if (kind !== 'Town') return PANEL_BANDS.iconPx.other;
    return atLeastZ(s, ctx.mapW, PANEL_BANDS.townLabelMinZ) ? PANEL_BANDS.iconPx.townZoomed : PANEL_BANDS.iconPx.town;
  }
  return POPOUT_BANDS.iconPx[kind];
}

/** Label font px: the panel's is 10; the pop-out's is 13 + min(4, s) for towns, else 11. */
export function labelFont(ctx: ViewContext, s: number, kind: MarkerKind): number {
  if (ctx.mode === 'panel') return PANEL_BANDS.labelFont;
  return kind === 'Town' ? 13 + Math.min(4, s) : 11;
}

/** The label's box: the panel's is 6.2 px per character by 12 px; the pop-out's 0.58 * font per character by font + 4. */
function labelSize(ctx: ViewContext, font: number, name: string): { w: number; h: number } {
  return ctx.mode === 'panel' ? { w: PANEL_BANDS.labelCharW * name.length, h: PANEL_BANDS.labelH } : { w: 0.58 * font * name.length, h: font + 4 };
}

export interface ScreenLabel { x: number; y: number; w: number; h: number; size: number }
export interface ScreenMarker { marker: MapMarker; x: number; y: number; size: number; label: ScreenLabel | null }

/** Draw order: towns last (on top). */
const KIND_ORDER: readonly MarkerKind[] = ['Portal', 'Lifestone', 'Outpost', 'Town'];

/**
 * Markers visible in the viewport (kinds in `layers` only; all when omitted; culled at 0 px in the panel, 20 px in
 * the pop-out), each with a collision-free label. A label sits centred BELOW its icon (top edge 9 px below the
 * point in the panel, 12 px in the pop-out, the mockup's translate(-50%, N)); when that box is taken it falls back
 * through UB's candidate rects (labelCandidates) via placeLabel, else it has none. Labels claim space in
 * `labelPriority` order, Town first by default (a deliberate choice: towns matter most), so a town's label wins a clash.
 * The result is in draw order (towns last).
 */
export function layoutMarkers(ctx: ViewContext, v: ViewState, markers: readonly MapMarker[], layers?: ReadonlySet<MarkerKind>, labelPriority: readonly MarkerKind[] = ['Town', 'Outpost', 'Lifestone', 'Portal']): ScreenMarker[] {
  if (!validContext(ctx) || !finitePos(v.s)) return [];
  const pad = ctx.mode === 'panel' ? 0 : 20;
  const below = ctx.mode === 'panel' ? 9 : 12;
  const shown: ScreenMarker[] = [];
  for (const m of markers) {
    if (layers && !layers.has(m.kind)) continue;
    if (!markerVisible(ctx, v.s, m.kind)) continue;
    const p = cellToScreen(ctx, v, m.cell.x, m.cell.y);
    if (p.x < -pad || p.y < -pad || p.x > ctx.vp.w + pad || p.y > ctx.vp.h + pad) continue;
    shown.push({ marker: m, x: p.x, y: p.y, size: iconSize(ctx, v.s, m.kind), label: null });
  }
  const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (const kind of labelPriority) {
    for (const sm of shown) {
      if (sm.marker.kind !== kind || !labelVisible(ctx, v.s, kind)) continue;
      const font = labelFont(ctx, v.s, kind);
      const { w, h } = labelSize(ctx, font, sm.marker.name);
      const primary = { x: sm.x - w / 2, y: sm.y + below, w, h };
      const box = placeLabel([primary, ...labelCandidates(Math.round(sm.x), Math.round(sm.y), Math.ceil(w), Math.ceil(h))], placed);
      if (box) sm.label = { ...box, size: font };
    }
  }
  return shown.sort((a, b) => KIND_ORDER.indexOf(a.marker.kind) - KIND_ORDER.indexOf(b.marker.kind));
}

/** The topmost marker whose icon centre is within `radius` px of the screen point (nearest wins; towns win ties). */
export function hitTestMarker(shown: readonly ScreenMarker[], sx: number, sy: number, radius: number): ScreenMarker | null {
  let best: ScreenMarker | null = null;
  let bestD = Infinity;
  for (const sm of shown) {
    const d = Math.hypot(sm.x - sx, sm.y - sy);
    if (d > radius) continue;
    if (d < bestD || (d === bestD && best && KIND_ORDER.indexOf(sm.marker.kind) > KIND_ORDER.indexOf(best.marker.kind))) { best = sm; bestD = d; }
  }
  return best;
}

/** The town nearest a cell-space point (null when there are none). */
export function nearestTown(markers: readonly MapMarker[], x: number, y: number): MapMarker | null {
  let best: MapMarker | null = null;
  let bestD = Infinity;
  for (const m of markers) {
    if (m.kind !== 'Town') continue;
    const d = (m.cell.x - x) ** 2 + (m.cell.y - y) ** 2;
    if (d < bestD) { bestD = d; best = m; }
  }
  return best;
}

/** Town search: case-insensitive substring, at least 2 characters (trimmed), at most 5 hits, in table order. */
export function searchTowns(markers: readonly MapMarker[], query: string): MapMarker[] {
  const q = query.trim().toLowerCase();
  if (q.length < SEARCH_MIN_CHARS) return [];
  const hits: MapMarker[] = [];
  for (const m of markers) {
    if (m.kind === 'Town' && m.name.toLowerCase().includes(q)) {
      hits.push(m);
      if (hits.length >= SEARCH_MAX_HITS) break;
    }
  }
  return hits;
}
