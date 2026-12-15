/** Pure helpers of tools/acgl2-foliage-live.ts (the live check of the `foliage` effect), apart so a test can run them without a browser. */
import { PNG } from 'pngjs';

export function median(v: readonly number[]): number { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)]! : NaN; }
export function p95(v: readonly number[]): number { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]! : NaN; }
export const r2 = (x: number): number => Math.round(x * 100) / 100;

/** The top-left corner of the `w` x `h` window (stepped by `step`) with the largest summed absolute colour difference between two same-size images. */
export function densestWindow(a: PNG, b: PNG, w: number, h: number, step = 8, ignore?: Uint8Array): { x: number; y: number; sum: number } {
  if (a.width !== b.width || a.height !== b.height) throw new Error('densestWindow: the two images differ in size');
  const W = a.width, H = a.height;
  const d = new Float64Array(W * H);
  for (let i = 0; i < W * H; i++) if (!ignore || ignore[i] === 0) d[i] = Math.abs(a.data[i * 4]! - b.data[i * 4]!) + Math.abs(a.data[i * 4 + 1]! - b.data[i * 4 + 1]!) + Math.abs(a.data[i * 4 + 2]! - b.data[i * 4 + 2]!);
  let best = { x: 0, y: 0, sum: -1 };
  for (let y = 0; y + h <= H; y += step) for (let x = 0; x + w <= W; x += step) {
    let s = 0;
    for (let yy = y; yy < y + h; yy += 2) for (let xx = x; xx < x + w; xx += 2) s += d[yy * W + xx]!;
    if (s > best.sum) best = { x, y, sum: s };
  }
  return best;
}

/** Crop `w` x `h` at (x, y) and scale it 2x with nearest-neighbour (no smoothing: the edge pixels are the evidence). */
export function crop2x(src: PNG, x: number, y: number, w: number, h: number): PNG {
  const out = new PNG({ width: w * 2, height: h * 2 });
  for (let yy = 0; yy < h * 2; yy++) for (let xx = 0; xx < w * 2; xx++) {
    const s = ((y + (yy >> 1)) * src.width + x + (xx >> 1)) * 4, o = (yy * w * 2 + xx) * 4;
    out.data[o] = src.data[s]!; out.data[o + 1] = src.data[s + 1]!; out.data[o + 2] = src.data[s + 2]!; out.data[o + 3] = 255;
  }
  return out;
}

/** The share of pixels (0..1) of the two images whose colours differ by more than `tol` in any channel. */
export function differingShare(a: PNG, b: PNG, tol = 8, ignore?: Uint8Array): number {
  let n = 0, total = 0;
  for (let i = 0; i < a.width * a.height; i++) { if (ignore && ignore[i] !== 0) continue; total++; if (Math.abs(a.data[i * 4]! - b.data[i * 4]!) > tol || Math.abs(a.data[i * 4 + 1]! - b.data[i * 4 + 1]!) > tol || Math.abs(a.data[i * 4 + 2]! - b.data[i * 4 + 2]!) > tol) n++; }
  return total === 0 ? 0 : n / total;
}

/** The pixels that moved between two shots of the SAME side (animation, water, the player's idle): 1 where any channel differs by more than `tol`, dilated by `grow` pixels. A noise control: the effect's difference is only read where this is 0. */
export function noiseMask(a: PNG, a2: PNG, tol = 8, grow = 2): Uint8Array {
  if (a.width !== a2.width || a.height !== a2.height) throw new Error('noiseMask: the two images differ in size');
  const W = a.width, H = a.height, m = new Uint8Array(W * H), out = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) if (Math.abs(a.data[i * 4]! - a2.data[i * 4]!) > tol || Math.abs(a.data[i * 4 + 1]! - a2.data[i * 4 + 1]!) > tol || Math.abs(a.data[i * 4 + 2]! - a2.data[i * 4 + 2]!) > tol) m[i] = 1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (m[y * W + x] === 1) {
    for (let yy = Math.max(0, y - grow); yy <= Math.min(H - 1, y + grow); yy++) for (let xx = Math.max(0, x - grow); xx <= Math.min(W - 1, x + grow); xx++) out[yy * W + xx] = 1;
  }
  return out;
}

/** The script player's books: active emitters, active scripts, detached anchors. The login (and teleport) swirl is a PhysicsScript on the player: while it plays these move, and they settle when it ends. */
export const FX_JS = `(() => { const d = window.acDebug; return d && typeof d.fxState === 'function' ? d.fxState() : null; })()`;

export interface FxState { emitters: number; scripts: number; detached: number }
export const sameFx = (a: FxState | null, b: FxState | null): boolean => a !== null && b !== null && a.emitters === b.emitters && a.scripts === b.scripts && a.detached === b.detached;

/**
 * Wait until the login / arrival effect has finished, decided by a measurement: the script player's books (`acDebug.fxState()`: emitters, scripts, detached anchors) sampled once a second
 * must be IDENTICAL for `stableFor` consecutive samples, after at least `minMs`. (The swirl is a PhysicsScript with emitters on the player: while it plays the counts move, when it ends they
 * settle. World torches and portals keep a constant count, so a plateau of constant books means no effect is starting or ending.) Gives up at `maxMs` and says so: the run is then untrusted.
 */
export async function waitForQuietFx(page: { evaluate: (js: string) => Promise<unknown>; waitForTimeout: (ms: number) => Promise<void> }, opts: { minMs?: number; stableFor?: number; maxMs?: number } = {}): Promise<{ quiet: boolean; waitedMs: number; samples: number; first: FxState | null; last: FxState | null; changes: number }> {
  const minMs = opts.minMs ?? 10000, stableFor = opts.stableFor ?? 8, maxMs = opts.maxMs ?? 90000;
  let waited = 0, run = 0, prev: FxState | null = null, first: FxState | null = null, changes = 0, samples = 0;
  while (waited < maxMs) {
    const cur = await page.evaluate(FX_JS) as FxState | null;
    samples++;
    if (first === null) first = cur;
    if (sameFx(cur, prev)) run++; else { run = 0; if (prev !== null) changes++; }
    prev = cur;
    if (cur !== null && waited >= minMs && run >= stableFor) return { quiet: true, waitedMs: waited, samples, first, last: cur, changes };
    await page.waitForTimeout(1000); waited += 1000;
  }
  return { quiet: false, waitedMs: waited, samples, first, last: prev, changes };
}


/**
 * Page task: the guids of the player objects the host holds other than the own character (the census's own test: `objectDescFlags` carries the Player bit, `ownGuids()` the own character).
 * Live jobs share one ACE server and every sim character stands at the same spot, so another job's character logging in or out beside this one shows as the purple portal swirl, which
 * differs between any two frames. The whole object map is the scope (wider than the frustum, so stricter). Null when the page cannot answer. Plain strings only, no backtick.
 */
export const otherPlayersJs = (playerFlag: number): string => `(() => {
  const ac = window.__ac, som = ac && ac.serverObjectManager;
  if (!som || typeof som.getAllObjects !== 'function') return null;
  const own = new Set(typeof som.ownGuids === 'function' ? Array.from(som.ownGuids()) : []);
  const g = [];
  for (const [guid, o] of som.getAllObjects()) { if (!own.has(guid) && (((typeof o.objectDescFlags === 'number' ? o.objectDescFlags : 0) & ${playerFlag}) !== 0)) g.push(guid); }
  return g.sort((a, b) => a - b);
})()`;

/**
 * Was a capture window disturbed by another player's login or logout? Owner ruling (12-15): do not wait for an empty scene (two jobs at one spot would wait on each other forever); capture
 * at the normal pace, and retake a shot when, during its window, another player object APPEARED or VANISHED (the guid sets before and after differ) or the script player's books moved
 * (`fxState`: an active portal effect starts or ends). A player standing still in view is fine. `null` readings cannot show a disturbance, so they are reported as `unknown`, not clean.
 */
export function windowDisturbed(before: readonly number[] | null, after: readonly number[] | null, fxBefore: FxState | null, fxAfter: FxState | null): { disturbed: boolean; unknown: boolean; appeared: number; vanished: number; fxMoved: boolean } {
  if (before === null || after === null) return { disturbed: false, unknown: true, appeared: 0, vanished: 0, fxMoved: false };
  const b = new Set(before), a = new Set(after);
  let appeared = 0, vanished = 0;
  for (const g of a) if (!b.has(g)) appeared++;
  for (const g of b) if (!a.has(g)) vanished++;
  const fxMoved = fxBefore !== null && fxAfter !== null && !sameFx(fxBefore, fxAfter);
  return { disturbed: appeared > 0 || vanished > 0 || fxMoved, unknown: false, appeared, vanished, fxMoved };
}

/**
 * Take one capture with at most `maxRetakes` retakes: `attempt()` runs the window (reads before, captures, reads after) and returns whether it was disturbed. The last attempt is KEPT
 * when it is still disturbed, and flagged. Returns how many attempts ran and the last one's verdict.
 */
export async function captureWithRetakes<T>(attempt: (n: number) => Promise<{ value: T; disturbance: ReturnType<typeof windowDisturbed> }>, maxRetakes = 2): Promise<{ value: T; attempts: number; flagged: boolean; unknown: boolean; history: Array<ReturnType<typeof windowDisturbed>> }> {
  const history: Array<ReturnType<typeof windowDisturbed>> = [];
  let last: { value: T; disturbance: ReturnType<typeof windowDisturbed> } | null = null;
  for (let n = 1; n <= maxRetakes + 1; n++) {
    last = await attempt(n);
    history.push(last.disturbance);
    if (!last.disturbance.disturbed) break;
  }
  return { value: last!.value, attempts: history.length, flagged: last!.disturbance.disturbed, unknown: last!.disturbance.unknown, history };
}
