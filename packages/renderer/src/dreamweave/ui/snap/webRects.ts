/**
 * DreamWeave: the web client's own window places, sizes and open floaty chats (`rects` of the stored UI layout v2).
 * The desktop client's layout is only ever read, to make the first copy. Pure: no DOM, no network.
 */
import { fitSize } from './fitWindow.ts';
import type { Screen } from './snapModel.ts';

export interface WebRect { x?: number; y?: number; w?: number; h?: number; open?: boolean }

/** The windows the web client draws: the ones a first copy takes from the desktop layout (or this browser's storage). */
export const WEB_LAYOUT_WINDOW_IDS: readonly number[] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17, 21, 22, 23];

/** The place and size of an entry, without its open flag. */
export function geometryOf(r: WebRect | undefined): { x?: number; y?: number; w?: number; h?: number } {
  const out: { x?: number; y?: number; w?: number; h?: number } = {};
  for (const k of SIDES) if (r?.[k] !== undefined) out[k] = r[k];
  return out;
}

/** The record's limits (ACE Docs/WebClient/ui-layout-v2.md). */
export const WEB_RECTS_MAX = 32;
const MAX_VALUE = 10000;
const KEYS = ['x', 'y', 'w', 'h', 'open'] as const;
const LEAST = { x: 0, y: 0, w: 1, h: 1 } as const;
const SIDES = ['x', 'y', 'w', 'h'] as const;
const ID_RE = /^[1-9][0-9]{0,2}$/;

/** An entry as the server takes it, or null: any unknown key or value outside the ranges refuses the whole entry. */
function parseWebRect(raw: unknown): WebRect | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const keys = Object.keys(r);
  if (keys.length === 0 || keys.some((k) => !(KEYS as readonly string[]).includes(k))) return null;
  const out: WebRect = {};
  for (const k of SIDES) {
    const v = r[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < LEAST[k] || v > MAX_VALUE) return null;
    out[k] = v;
  }
  if (r.open !== undefined) {
    if (typeof r.open !== 'boolean') return null;
    out.open = r.open;
  }
  return out;
}

/** The record's `rects` object; a bad entry is dropped alone, and no more than 32 are kept. */
export function parseWebRects(raw: Record<string, unknown>): Map<number, WebRect> {
  const out = new Map<number, WebRect>();
  const ids = Object.keys(raw).filter((k) => ID_RE.test(k)).map(Number).sort((a, b) => a - b);
  for (const id of ids) {
    if (out.size >= WEB_RECTS_MAX) break;
    const r = parseWebRect(raw[String(id)]);
    if (r) out.set(id, r);
  }
  return out;
}

/** Rounded into the record's ranges; non-numbers are dropped; null when nothing is left. */
function sanitize(r: WebRect): WebRect | null {
  const out: WebRect = {};
  for (const k of SIDES) {
    const v = r[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const n = Math.min(MAX_VALUE, Math.round(v));
    if (n < LEAST[k]) { if (k === 'x' || k === 'y') out[k] = 0; continue; }
    out[k] = n;
  }
  if (typeof r.open === 'boolean') out.open = r.open;
  return Object.keys(out).length > 0 ? out : null;
}

export function serializeWebRects(rects: ReadonlyMap<number, WebRect>): Record<string, WebRect> {
  const out: Record<string, WebRect> = {};
  let n = 0;
  for (const id of [...rects.keys()].sort((a, b) => a - b)) {
    const r = sanitize(rects.get(id)!);
    if (!r || id < 1 || id > 999) continue;
    out[String(id)] = r;
    if (++n >= WEB_RECTS_MAX) break;
  }
  return out;
}

/** The first copy of the desktop layout: sizes fitted to the screen, places on it. */
export function seedRects(desktop: ReadonlyMap<number, WebRect>, screen: Screen): Map<number, WebRect> {
  const out = new Map<number, WebRect>();
  for (const [id, from] of desktop) {
    const r = sanitize(from);
    if (!r) continue;
    Object.assign(r, fitSize({ w: r.w, h: r.h }, screen));
    if (r.x !== undefined) r.x = Math.max(0, Math.min(r.x, Math.floor(screen.w) - (r.w ?? 0)));
    if (r.y !== undefined) r.y = Math.max(0, Math.min(r.y, Math.floor(screen.h) - (r.h ?? 0)));
    const kept = sanitize(r);
    if (kept) out.set(id, kept);
  }
  return out;
}

export class WebRects {
  private map = new Map<number, WebRect>();
  private whole = false;
  /** Called after a player's change (patch or forget); loading and clearing are silent. */
  onChange: (() => void) | null = null;

  /** True once the layout has been replaced (loaded or reset): from then on the desktop layout is not read. */
  get loaded(): boolean { return this.whole; }

  get(id: number): WebRect | undefined {
    const r = this.map.get(id);
    return r ? { ...r } : undefined;
  }

  /** Writes the named values; a value left out (or undefined) stays. A patch that changes nothing is silent. */
  patch(id: number, p: WebRect): void {
    const cur = this.map.get(id) ?? {};
    const next: WebRect = { ...cur };
    let changed = false;
    for (const k of KEYS) {
      if (p[k] === undefined || p[k] === cur[k]) continue;
      Object.assign(next, { [k]: p[k] });
      changed = true;
    }
    if (!changed) return;
    this.map.set(id, next);
    this.onChange?.();
  }

  forget(id: number, keys: readonly (keyof WebRect)[]): void {
    const cur = this.map.get(id);
    if (!cur) return;
    const had = keys.filter((k) => cur[k] !== undefined);
    if (had.length === 0) return;
    for (const k of had) delete cur[k];
    if (Object.keys(cur).length === 0) this.map.delete(id);
    this.onChange?.();
  }

  replaceAll(m: ReadonlyMap<number, WebRect>): void {
    this.map = new Map([...m].map(([id, r]) => [id, { ...r }]));
    this.whole = true;
  }

  entries(): ReadonlyMap<number, WebRect> { return this.map; }

  clear(): void {
    this.map = new Map();
    this.whole = false;
  }
}
