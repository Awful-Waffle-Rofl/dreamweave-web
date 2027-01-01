/**
 * DreamWeave UI window snapping: the pure model. A window is stuck either to a screen
 * edge (ScreenSnap, with a gap) or to another window's edge (FollowSnap). Layouts are
 * stored as small JSON and re-resolved to pixels whenever sizes or the screen change.
 * No DOM, no network; all positions go through clampWindowPosition.
 */
import { PINS_WINDOW_ID, RETIRED_KILL_TASKS_WINDOW_ID, clampWindowPosition } from '../../../ui/FloatyWindowModel.ts';
import { parseWebRects, serializeWebRects, type WebRect } from './webRects.ts';

export const SNAP_THRESHOLD_PX = 12;
export const GUIDE_PX = 3;
export const LAYOUT_VERSION = 1;
/** The record that also carries the web client's own window rects. */
export const LAYOUT_VERSION_WITH_RECTS = 2;
export const LAYOUT_MAX_BYTES = 8192;
/** The Quests window: pinned to the screen's top-left, just under the HUD button row, by default. */
export const QUESTS_PINS_WINDOW_ID = 21;
/** The HUD icon row (AutoPlayHud) sits at top 36px with 36px icons, so its bottom edge is y = 72px. */
export const QUESTS_PINS_HUD_ROW_BOTTOM_PX = 72;
export const QUESTS_PINS_HUD_GAP_PX = 12;
export const QUESTS_PINS_DEFAULT_DX = 8;
export const QUESTS_PINS_DEFAULT_DY = QUESTS_PINS_HUD_ROW_BOTTOM_PX + QUESTS_PINS_HUD_GAP_PX;
/** The new default dock: a screen snap anchored at the top, so the window grows downward. */
export const QUESTS_PINS_DEFAULT_SNAP: ScreenSnap = { h: 'left', v: 'top', dx: QUESTS_PINS_DEFAULT_DX, dy: QUESTS_PINS_DEFAULT_DY };
/** The Pins window's default dock: under the radar, right edges aligned. */
export const PINS_DEFAULT_DOCK: FollowSnap = { to: 14, edge: 'bottom', align: 'right' };
/** An earlier default of Pins, under Quests (a saved entry exactly equal to it moves to the new default). */
export const PINS_OLD_DEFAULT_DOCKS: readonly FollowSnap[] = [{ to: QUESTS_PINS_WINDOW_ID, edge: 'bottom', align: 'left' }];
/** The revision of the default docks (and of the radar's default size). A character migrates once per step. */
export const DOCKS_REV = 2;
/** The earlier default (docked above the chat); a saved entry exactly equal to it migrates to the new default. */
export const QUESTS_PINS_OLD_DEFAULT_DOCK: FollowSnap = { to: 8, edge: 'top', align: 'left' };
/**
 * Windows added to the snap set after layouts were first saved: a saved layout with no entry for one of them (and no stored
 * position of its own) gets its default dock when it loads, so existing characters see the new window where new ones do.
 */
export const LATE_DEFAULT_DOCK_IDS: readonly number[] = [QUESTS_PINS_WINDOW_ID, PINS_WINDOW_ID];
export const SNAPPABLE_WINDOW_IDS: readonly number[] = [2, 3, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15, 17, 21, 22, 23];
/** Window 9 is never a follow leader; a stored `to: 9` resolves as a missing leader. */
export const NON_LEADER_WINDOW_IDS: readonly number[] = [9];
/** The panels the player opens and closes (Quests, Quest List, Pins): a dock to one of them is kept while it is closed. */
export const PLAYER_CLOSED_LEADER_IDS: readonly number[] = [QUESTS_PINS_WINDOW_ID, 22, PINS_WINDOW_ID];

export type HEdge = 'left' | 'right';
export type VEdge = 'top' | 'bottom';
export type Side = 'top' | 'bottom' | 'left' | 'right';
export interface ScreenSnap { h?: HEdge; v?: VEdge; dx?: number; dy?: number }
export interface FollowSnap { to: number; edge: Side; align?: Side; o?: number }
export type WindowSnap = ScreenSnap | FollowSnap;
export const isFollow = (s: WindowSnap): s is FollowSnap => 'to' in s;
export interface UiLayout {
  windows: Map<number, WindowSnap>;
  /** The record's window rects (v2); null or absent: the record has none. */
  rects?: Map<number, WebRect> | null;
}
export interface Rect { x: number; y: number; w: number; h: number }
export interface Screen { w: number; h: number }
export interface SnapResult { snap: WindowSnap | null; rect: Rect; guides: Rect[] }
type Pos = { x: number; y: number };
type Size = { w: number; h: number };

const ID_RE = /^[1-9][0-9]{0,2}$/;
const MAX_WINDOWS = 32;
const MAX_GAP = 10000;
const SIDES: readonly string[] = ['top', 'bottom', 'left', 'right'];
const isVerticalEdge = (e: Side): boolean => e === 'top' || e === 'bottom';
const isNonLeader = (id: number): boolean => NON_LEADER_WINDOW_IDS.includes(id);

// ---------------------------------------------------------------- parse / serialize

const inRange = (n: unknown, lo: number, hi: number): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;

function parseSnap(id: number, raw: unknown): WindowSnap | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if ('to' in r) {
    if (typeof r.to !== 'string' || !ID_RE.test(r.to)) return null;
    // A window docked to the retired Kill Tasks window docks to Quests instead (which itself then has no dock).
    const to = Number(r.to) === RETIRED_KILL_TASKS_WINDOW_ID ? QUESTS_PINS_WINDOW_ID : Number(r.to);
    if (to === id) return null;
    if (typeof r.edge !== 'string' || !SIDES.includes(r.edge)) return null;
    const edge = r.edge as Side;
    const out: FollowSnap = { to, edge };
    if (r.align !== undefined) {
      if (typeof r.align !== 'string' || !SIDES.includes(r.align)) return null;
      const align = r.align as Side;
      if (isVerticalEdge(align) === isVerticalEdge(edge)) return null; // align runs along the parallel axis
      out.align = align;
    }
    if (r.o !== undefined) {
      if (!inRange(r.o, -MAX_GAP, MAX_GAP)) return null;
      out.o = r.o;
    }
    return out;
  }
  const out: ScreenSnap = {};
  if (r.h !== undefined) {
    if (r.h !== 'left' && r.h !== 'right') return null;
    out.h = r.h;
    if (r.dx !== undefined && !inRange(r.dx, 0, MAX_GAP)) return null;
    out.dx = (r.dx as number | undefined) ?? 0;
  } else if (r.dx !== undefined) return null;
  if (r.v !== undefined) {
    if (r.v !== 'top' && r.v !== 'bottom') return null;
    out.v = r.v;
    if (r.dy !== undefined && !inRange(r.dy, 0, MAX_GAP)) return null;
    out.dy = (r.dy as number | undefined) ?? 0;
  } else if (r.dy !== undefined) return null;
  if (out.h === undefined && out.v === undefined) return null;
  return out;
}

/** null on bad JSON, a version other than 1 or 2, a v2 without `rects`, or a non-object; drops only invalid entries. Never throws. */
export function parseUiLayout(json: string): UiLayout | null {
  let doc: unknown;
  try { doc = JSON.parse(json); } catch { return null; }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  let rects: Map<number, WebRect> | null = null;
  if (d.v === LAYOUT_VERSION_WITH_RECTS) {
    if (typeof d.rects !== 'object' || d.rects === null || Array.isArray(d.rects)) return null;
    rects = parseWebRects(d.rects as Record<string, unknown>);
  } else if (d.v !== LAYOUT_VERSION) return null;
  const ws = d.windows;
  const windows = new Map<number, WindowSnap>();
  if (typeof ws === 'object' && ws !== null && !Array.isArray(ws)) {
    const ids = Object.keys(ws).filter((k) => ID_RE.test(k)).map(Number).filter((id) => id !== RETIRED_KILL_TASKS_WINDOW_ID).sort((a, b) => a - b);
    for (const id of ids) {
      if (windows.size >= MAX_WINDOWS) break;
      const snap = parseSnap(id, (ws as Record<string, unknown>)[String(id)]);
      if (snap) windows.set(id, snap);
    }
  }
  return { windows, rects };
}

export function serializeUiLayout(layout: UiLayout): string {
  const windows: Record<string, unknown> = {};
  const ids = [...layout.windows.keys()].sort((a, b) => a - b);
  for (const id of ids) {
    const s = layout.windows.get(id)!;
    if (isFollow(s)) {
      const o: Record<string, unknown> = { to: String(s.to), edge: s.edge };
      if (s.align !== undefined) o.align = s.align;
      if (s.o !== undefined) o.o = s.o;
      windows[String(id)] = o;
    } else {
      const o: Record<string, unknown> = {};
      if (s.h !== undefined) { o.h = s.h; }
      if (s.v !== undefined) { o.v = s.v; }
      if (s.h !== undefined) o.dx = s.dx ?? 0;
      if (s.v !== undefined) o.dy = s.dy ?? 0;
      windows[String(id)] = o;
    }
  }
  return JSON.stringify(layout.rects
    ? { v: LAYOUT_VERSION_WITH_RECTS, windows, rects: serializeWebRects(layout.rects) }
    : { v: LAYOUT_VERSION, windows });
}

export function defaultLayout(): UiLayout {
  return {
    windows: new Map<number, WindowSnap>([
      [8, { h: 'left', v: 'bottom', dx: 0, dy: 0 }],
      [9, { to: 10, edge: 'top', align: 'right' }],
      [10, { h: 'right', v: 'bottom', dx: 0, dy: 0 }],
      [12, { h: 'left', v: 'top', dx: 0, dy: 0 }],
      [14, { h: 'right', v: 'top', dx: 0, dy: 0 }],
      [QUESTS_PINS_WINDOW_ID, { ...QUESTS_PINS_DEFAULT_SNAP }],
      // The Pins window docks under the radar (it is closed until opened).
      [PINS_WINDOW_ID, { ...PINS_DEFAULT_DOCK }],
    ]),
  };
}

/** True when `s` is exactly the dock `o` (no extra offset, same leader, edge and alignment). */
export function isExactDock(s: WindowSnap | undefined, o: FollowSnap): boolean {
  return !!s && isFollow(s) && s.to === o.to && s.edge === o.edge && s.align === o.align && (s.o === undefined || s.o === 0);
}

// ---------------------------------------------------------------- loops

/** True when making `follower` follow `leader` would close a loop (walking `to` from leader reaches follower). */
export function wouldLoop(layout: UiLayout, follower: number, leader: number): boolean {
  let cur = leader;
  for (let i = 0; i <= layout.windows.size + 1; i++) {
    if (cur === follower) return true;
    const s = layout.windows.get(cur);
    if (!s || !isFollow(s)) return false;
    cur = s.to;
  }
  return true; // a chain longer than the layout can only be a cycle
}

// ---------------------------------------------------------------- shared geometry

interface ScreenCands { h?: { edge: HEdge; gap: number }; v?: { edge: VEdge; gap: number } }

function screenCandidates(rect: Rect, screen: Screen, t: number): ScreenCands {
  const out: ScreenCands = {};
  const gapL = rect.x, gapR = screen.w - (rect.x + rect.w);
  if (Math.min(gapL, gapR) <= t) out.h = gapL <= gapR ? { edge: 'left', gap: gapL } : { edge: 'right', gap: gapR };
  const gapT = rect.y, gapB = screen.h - (rect.y + rect.h);
  if (Math.min(gapT, gapB) <= t) out.v = gapT <= gapB ? { edge: 'top', gap: gapT } : { edge: 'bottom', gap: gapB };
  return out;
}

function resolveScreen(s: ScreenSnap, size: Size, screen: Screen, fb: Pos | undefined): Pos | null {
  const x = s.h === 'left' ? (s.dx ?? 0) : s.h === 'right' ? screen.w - size.w - (s.dx ?? 0) : fb?.x;
  const y = s.v === 'top' ? (s.dy ?? 0) : s.v === 'bottom' ? screen.h - size.h - (s.dy ?? 0) : fb?.y;
  if (x === undefined || y === undefined) return null;
  return clampWindowPosition(x, y, size.w, size.h, screen.w, screen.h);
}

function resolveFollow(s: FollowSnap, size: Size, lead: Rect, screen: Screen): Pos {
  let x: number, y: number;
  if (isVerticalEdge(s.edge)) {
    y = s.edge === 'bottom' ? lead.y + lead.h : lead.y - size.h;
    x = s.align === 'left' ? lead.x : s.align === 'right' ? lead.x + lead.w - size.w : lead.x + (s.o ?? 0);
  } else {
    x = s.edge === 'right' ? lead.x + lead.w : lead.x - size.w;
    y = s.align === 'top' ? lead.y : s.align === 'bottom' ? lead.y + lead.h - size.h : lead.y + (s.o ?? 0);
  }
  return clampWindowPosition(x, y, size.w, size.h, screen.w, screen.h);
}

/** The edge of a window that its layout entry holds, and where that edge is. */
export type HeightAnchor = { top: number } | { bottom: number };

/** null when the entry holds neither edge, or it follows a window that is not on screen. */
export function heightAnchor(s: WindowSnap, leader: Rect | undefined, screen: Screen): HeightAnchor | null {
  if (!isFollow(s)) return s.v === 'bottom' ? { bottom: screen.h - (s.dy ?? 0) } : s.v === 'top' ? { top: s.dy ?? 0 } : null;
  if (!leader || isNonLeader(s.to)) return null;
  if (s.edge === 'top') return { bottom: leader.y };
  if (s.edge === 'bottom') return { top: leader.y + leader.h };
  if (s.align === 'bottom') return { bottom: leader.y + leader.h };
  return { top: Math.max(0, leader.y + (s.align === 'top' ? 0 : s.o ?? 0)) };
}

// ---------------------------------------------------------------- detect

interface WinCand { id: number; lead: Rect; edge: Side; gap: number }

export function detectSnap(
  windowId: number, rect: Rect, others: ReadonlyMap<number, Rect>, screen: Screen, layout: UiLayout,
  threshold: number = SNAP_THRESHOLD_PX,
): SnapResult {
  const t = threshold;
  const sc = screenCandidates(rect, screen, t);

  let best: WinCand | null = null;
  const ids = [...others.keys()].sort((a, b) => a - b);
  for (const id of ids) {
    if (id === windowId || isNonLeader(id) || wouldLoop(layout, windowId, id)) continue;
    const l = others.get(id)!;
    const hOverlap = rect.x < l.x + l.w && rect.x + rect.w > l.x;
    const vOverlap = rect.y < l.y + l.h && rect.y + rect.h > l.y;
    const tries: Array<[Side, number, boolean]> = [
      ['bottom', Math.abs(rect.y - (l.y + l.h)), hOverlap],
      ['top', Math.abs(rect.y + rect.h - l.y), hOverlap],
      ['right', Math.abs(rect.x - (l.x + l.w)), vOverlap],
      ['left', Math.abs(rect.x + rect.w - l.x), vOverlap],
    ];
    for (const [edge, gap, ok] of tries) {
      if (ok && gap <= t && (best === null || gap < best.gap)) best = { id, lead: l, edge, gap };
    }
  }

  const fallback: Pos = { x: rect.x, y: rect.y };
  const size: Size = { w: rect.w, h: rect.h };

  if (best) {
    const vertical = isVerticalEdge(best.edge);
    const axisHasScreen = vertical ? sc.v !== undefined : sc.h !== undefined;
    if (!axisHasScreen) {
      const l = best.lead;
      const snap: FollowSnap = { to: best.id, edge: best.edge };
      let alignGap = Infinity;
      let align: Side | undefined;
      if (vertical) {
        const gl = Math.abs(rect.x - l.x), gr = Math.abs(rect.x + rect.w - (l.x + l.w));
        if (gl <= t && gl <= gr) { align = 'left'; alignGap = gl; } else if (gr <= t) { align = 'right'; alignGap = gr; }
      } else {
        const gt = Math.abs(rect.y - l.y), gb = Math.abs(rect.y + rect.h - (l.y + l.h));
        if (gt <= t && gt <= gb) { align = 'top'; alignGap = gt; } else if (gb <= t) { align = 'bottom'; alignGap = gb; }
      }
      if (align !== undefined && alignGap <= t) snap.align = align;
      else snap.o = vertical ? rect.x - l.x : rect.y - l.y;
      const pos = resolveFollow(snap, size, l, screen);
      const guides: Rect[] = [contactBar(l, best.edge)];
      if (snap.align) guides.push(contactBar(l, snap.align));
      return { snap, rect: { ...pos, w: rect.w, h: rect.h }, guides };
    }
  }

  const snap: ScreenSnap = {};
  if (sc.h) { snap.h = sc.h.edge; snap.dx = 0; }
  if (sc.v) { snap.v = sc.v.edge; snap.dy = 0; }
  if (snap.h === undefined && snap.v === undefined) return { snap: null, rect: { ...rect }, guides: [] };
  const pos = resolveScreen(snap, size, screen, fallback)!;
  const guides: Rect[] = [];
  if (snap.h) guides.push({ x: snap.h === 'left' ? 0 : screen.w - GUIDE_PX, y: 0, w: GUIDE_PX, h: screen.h });
  if (snap.v) guides.push({ x: 0, y: snap.v === 'top' ? 0 : screen.h - GUIDE_PX, w: screen.w, h: GUIDE_PX });
  return { snap, rect: { ...pos, w: rect.w, h: rect.h }, guides };
}

/** A 3 px bar along one edge of the leader, spanning the leader. */
function contactBar(l: Rect, side: Side): Rect {
  switch (side) {
    case 'top': return { x: l.x, y: l.y, w: l.w, h: GUIDE_PX };
    case 'bottom': return { x: l.x, y: l.y + l.h - GUIDE_PX, w: l.w, h: GUIDE_PX };
    case 'left': return { x: l.x, y: l.y, w: GUIDE_PX, h: l.h };
    default: return { x: l.x + l.w - GUIDE_PX, y: l.y, w: GUIDE_PX, h: l.h };
  }
}

// ---------------------------------------------------------------- resolve

export function resolveLayout(
  layout: UiLayout,
  sizes: ReadonlyMap<number, Size>,
  fallback: ReadonlyMap<number, Pos>,
  screen: Screen,
): Map<number, Pos> {
  const n = layout.windows.size;
  const clampedFallback = (id: number): Pos | undefined => {
    const fb = fallback.get(id);
    const sz = sizes.get(id);
    if (!fb) return undefined;
    return sz ? clampWindowPosition(fb.x, fb.y, sz.w, sz.h, screen.w, screen.h) : { x: Math.round(fb.x), y: Math.round(fb.y) };
  };

  // Windows on a follow cycle use their fallback.
  const onCycle = new Set<number>();
  for (const [id, s] of layout.windows) {
    if (!isFollow(s)) continue;
    let cur = s.to;
    for (let i = 0; i <= n; i++) {
      if (cur === id) { onCycle.add(id); break; }
      const next = layout.windows.get(cur);
      if (!next || !isFollow(next)) break;
      cur = next.to;
    }
  }

  const out = new Map<number, Pos>();
  const done = new Set<number>();
  const stack = new Set<number>();

  const resolveOne = (id: number): Pos | undefined => {
    if (done.has(id)) return out.get(id);
    const s = layout.windows.get(id);
    const size = sizes.get(id);
    let pos: Pos | undefined;
    if (!s || !size || stack.has(id) || stack.size > n) {
      pos = undefined;
    } else if (!isFollow(s)) {
      pos = resolveScreen(s, size, screen, fallback.get(id)) ?? undefined;
    } else if (!onCycle.has(id) && !isNonLeader(s.to) && sizes.has(s.to)) {
      stack.add(id);
      const lp = layout.windows.has(s.to) ? resolveOne(s.to) : clampedFallback(s.to);
      stack.delete(id);
      const ls = sizes.get(s.to)!;
      if (lp) pos = resolveFollow(s, size, { x: lp.x, y: lp.y, w: ls.w, h: ls.h }, screen);
    }
    if (!pos && s) pos = clampedFallback(id);
    done.add(id);
    if (pos) out.set(id, pos);
    return pos;
  };

  for (const id of layout.windows.keys()) resolveOne(id);
  return out;
}

// ---------------------------------------------------------------- orphans / derivation

/**
 * Followers whose leader is not in `visible` become a single screen-edge snap, keeping the current gap. A leader the player
 * opens and closes (PLAYER_CLOSED_LEADER_IDS) keeps its followers' entries: they use their fallback until it is back.
 * A follower that is itself not in `visible` is kept unchanged: resolveLayout falls back while the leader
 * is missing, and a later run with the follower visible converts it.
 */
export function convertOrphans(layout: UiLayout, visible: ReadonlyMap<number, Rect>, screen: Screen): UiLayout {
  const windows = new Map<number, WindowSnap>();
  for (const [id, s] of layout.windows) {
    if (!isFollow(s) || ((visible.has(s.to) || PLAYER_CLOSED_LEADER_IDS.includes(s.to)) && !isNonLeader(s.to))) { windows.set(id, s); continue; }
    const r = visible.get(id);
    if (!r) { windows.set(id, s); continue; }
    const gaps: Array<[Side, number]> = [
      ['left', r.x], ['right', screen.w - (r.x + r.w)], ['top', r.y], ['bottom', screen.h - (r.y + r.h)],
    ];
    let pick = gaps[0];
    for (const g of gaps) if (g[1] < pick[1]) pick = g;
    const gap = Math.min(MAX_GAP, Math.max(0, Math.round(pick[1])));
    windows.set(id, pick[0] === 'left' || pick[0] === 'right' ? { h: pick[0], dx: gap } : { v: pick[0], dy: gap });
  }
  return { windows };
}

/** First-rollout layout from saved positions: screen snaps only, with the actual gaps. */
export function deriveFromPositions(
  rects: ReadonlyMap<number, Rect>, screen: Screen, threshold: number = SNAP_THRESHOLD_PX,
): UiLayout {
  const windows = new Map<number, WindowSnap>();
  const ids = [...rects.keys()].sort((a, b) => a - b);
  for (const id of ids) {
    const sc = screenCandidates(rects.get(id)!, screen, threshold);
    const snap: ScreenSnap = {};
    if (sc.h) { snap.h = sc.h.edge; snap.dx = Math.max(0, Math.round(sc.h.gap)); }
    if (sc.v) { snap.v = sc.v.edge; snap.dy = Math.max(0, Math.round(sc.v.gap)); }
    if (snap.h !== undefined || snap.v !== undefined) windows.set(id, snap);
  }
  return { windows };
}
