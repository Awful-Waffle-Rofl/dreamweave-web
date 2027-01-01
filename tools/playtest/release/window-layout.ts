/**
 * Release check B-16 (web window layout): the pure half. The desktop layout the case gives a character, the comparison of what the
 * database holds against it, the stored web record and the rules a measured window must meet. No DOM, no server
 * (tests/verify-release-window-layout.ts).
 */
import { basename, dirname } from 'node:path';
import { BinaryReader } from '../../../packages/network/src/MessageSerializer.ts';
import { parseGameplayOptions, serializeGameplayOptions, type ChatWindowOptions } from '../../../packages/network/src/PlayerModuleOptions.ts';

/** A window id the web client draws no window for. */
export const UNDRAWN_ID = 16;

/** A 1920x1080 desktop client's saved places and sizes, by window id. */
export const DESKTOP: Readonly<Record<number, Required<Pick<ChatWindowOptions, 'x' | 'y' | 'w' | 'h' | 'visible'>>>> = {
  2: { x: 60, y: 300, w: 350, h: 160, visible: true }, // floaty chat 1, open, free
  3: { x: 500, y: 500, w: 320, h: 140, visible: false }, // floaty chat 2, closed
  7: { x: 850, y: 100, w: 1800, h: 900, visible: false }, // assess, wider and taller than any page the case opens
  8: { x: 0, y: 780, w: 700, h: 300, visible: true }, // main chat, bottom left
  9: { x: 1610, y: 0, w: 310, h: 1000, visible: false }, // panels, right edge, above the toolbar
  10: { x: 1610, y: 980, w: 310, h: 100, visible: true }, // toolbar, bottom right
  11: { x: 880, y: 0, w: 160, h: 58, visible: true }, // stacked vitals
  13: { x: 655, y: 930, w: 610, h: 25, visible: true }, // power bar
  14: { x: 1770, y: 0, w: 150, h: 150, visible: true }, // radar, top right
  15: { x: 655, y: 970, w: 610, h: 90, visible: true }, // combat
  [UNDRAWN_ID]: { x: 123, y: 456, w: 222, h: 111, visible: false },
};

const KEYS = ['x', 'y', 'w', 'h', 'visible'] as const;

/** The GameplayOptions column's bytes: the client's blob, padded to four bytes as the client's own save is. */
export function desktopBlob(windows: Readonly<Record<number, ChatWindowOptions>> = DESKTOP): Uint8Array {
  const bytes = serializeGameplayOptions({ chatWindows: new Map(Object.entries(windows).map(([id, o]) => [Number(id), { ...o }])) });
  const out = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
  out.set(bytes);
  return out;
}

export const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export function fromHex(hex: string): Uint8Array {
  const h = hex.trim();
  if (h.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(h)) throw new Error('not a hex string');
  return Uint8Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
}

/** Every difference in x, y, w, h and visible between `want` and the blob, for every window id either holds. Empty: the same. */
export function desktopDiffs(blob: Uint8Array, want: Readonly<Record<number, ChatWindowOptions>> = DESKTOP): string[] {
  const parsed = parseGameplayOptions(new BinaryReader(blob));
  if (!parsed) return ['the stored blob does not parse'];
  const ids = [...new Set([...Object.keys(want).map(Number), ...parsed.chatWindows.keys()])].sort((a, b) => a - b);
  const out: string[] = [];
  for (const id of ids) {
    for (const k of KEYS) {
      const a = want[id]?.[k], b = parsed.chatWindows.get(id)?.[k];
      if (a !== b) out.push(`window ${id} ${k}: expected ${String(a)}, stored ${String(b)}`);
    }
  }
  return out;
}

/** A chat window's custom name in the stored blob; undefined when it has none or the blob does not parse. */
export const desktopTitle = (blob: Uint8Array, windowId: number): string | undefined =>
  parseGameplayOptions(new BinaryReader(blob))?.chatWindows.get(windowId)?.title;

/**
 * Why the environment does not describe this job's own private realm, so that nothing may be written; null when it does. The database
 * shell must be the realm's own script beside its info file, bound to a local socket, and the info file must name that shell and
 * the bridge in use.
 */
export function realmProblem(env: Readonly<Record<string, string | undefined>>, read: (path: string) => string): string | null {
  const { AC_REALM_MYSQL: shell, AC_REALM_INFO: info, AC_BRIDGE: bridge, AC_REALM_CONTROL: control } = env;
  if (!shell || !info || !bridge || !control) return 'it runs only inside the private realm (tools/playtest/realm/realm.ts run)';
  if (!control.startsWith('http://127.0.0.1:')) return 'the restart address is not on this machine';
  if (basename(shell) !== 'mysql.sh' || dirname(shell) !== dirname(info)) return 'the database shell is not the one in the realm run folder';
  const server = (JSON.parse(read(info)) as { servers?: Array<{ mysqlShell?: string; bridge?: string }> }).servers?.[0];
  if (server?.mysqlShell !== shell || server.bridge !== bridge) return 'the realm info file does not name this database shell and bridge';
  if (!/ --no-defaults --protocol=SOCKET --socket='[^']+' -u root "\$@"\n?$/.test(read(shell))) return 'the database shell is not bound to a local socket';
  return null;
}

export interface WebRecord {
  v: number;
  windows: Record<string, Record<string, unknown>>;
  rects: Record<string, { x?: number; y?: number; w?: number; h?: number; open?: boolean }>;
}

/** The stored WebUiLayout string, or null when it is none or not a v2 record. */
export function parseRecord(text: string | null): WebRecord | null {
  if (!text) return null;
  try {
    const d = JSON.parse(text) as Partial<WebRecord>;
    return d.v === 2 && !!d.windows && typeof d.windows === 'object' && !!d.rects && typeof d.rects === 'object' ? d as WebRecord : null;
  } catch { return null; }
}

export interface Box { x: number; y: number; w: number; h: number }
export interface Page { w: number; h: number }

/** The share of the page no window may be taller than. */
export const HEIGHT_SHARE = 0.95;
export const maxHeight = (pageH: number): number => Math.floor(pageH * HEIGHT_SHARE);

const r = Math.round;
export const show = (b: Box | null | undefined): string => (b ? `${r(b.w)}x${r(b.h)} at ${r(b.x)},${r(b.y)}` : 'not shown');

/** Why a window is not laid out, not fully inside the page or too tall; null when it is fine. Half a pixel of rounding is allowed. */
export function fitProblem(box: Box | null | undefined, page: Page): string | null {
  if (!box) return 'not shown';
  if (box.w <= 0 || box.h <= 0) return `not laid out (${show(box)})`;
  const out: string[] = [];
  if (box.x < -0.5) out.push(`left ${r(box.x)} < 0`);
  if (box.y < -0.5) out.push(`top ${r(box.y)} < 0`);
  if (box.x + box.w > page.w + 0.5) out.push(`right ${r(box.x + box.w)} > ${page.w}`);
  if (box.y + box.h > page.h + 0.5) out.push(`bottom ${r(box.y + box.h)} > ${page.h}`);
  if (box.h > maxHeight(page.h) + 0.5) out.push(`height ${r(box.h)} > ${maxHeight(page.h)} (95% of ${page.h})`);
  return out.length > 0 ? out.join(', ') : null;
}

export type Side = 'left' | 'right' | 'top' | 'bottom';

/** Why `box`'s `side` is not at `at` (a page edge or another window's edge), within a pixel. */
export function flushProblem(box: Box | null | undefined, side: Side, at: number): string | null {
  if (!box) return 'not shown';
  const got = side === 'left' ? box.x : side === 'top' ? box.y : side === 'right' ? box.x + box.w : box.y + box.h;
  return Math.abs(got - at) <= 1 ? null : `${side} edge at ${r(got)}, not ${r(at)}`;
}

/** Why a box is not `want` (the named values only), within a pixel. */
export function boxProblem(box: Box | null | undefined, want: Partial<Box>): string | null {
  if (!box) return 'not shown';
  const out = (Object.keys(want) as Array<keyof Box>).filter((k) => Math.abs(box[k] - want[k]!) > 1).map((k) => `${k} ${r(box[k])}, not ${want[k]}`);
  return out.length > 0 ? out.join(', ') : null;
}
