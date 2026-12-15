/**
 * gfx-ab cost mode: what ONE Graphics effect key costs on the acgl2 frame, on versus off, at one scene (tools/gfx-ab.ts, the default mode).
 *
 * The page runs the game loop's own frame back to back in a synchronous task (tools/lib/acgl2-ab-lib.ts chunkTaskJs, the method of
 * tools/acgl2-verify-ab.ts) and times every frame twice: CPU (the loop returns) and total (after a 1x1 readPixels, which cannot return
 * before the frame is finished). The sync proxy is total - CPU per frame; it is a PROXY for GPU time (it also holds driver and
 * present-path waits), never a GPU measurement. Per effect key the two arms alternate chunk by chunk (armOrder, a Williams design for
 * two arms), the key being the ONLY effect on in the "on" arm and every effect off in the "off" arm, so the difference is that key alone
 * and drift in the machine cancels. One frozen frame of each arm is then read back, so a key that changes nothing shows as zero pixels.
 *
 * The page access is injected (BuildPage), so tests/verify-gfx-ab-cost.ts drives the whole run over fake pages. Pure helpers here are
 * checked there too. No browser, no I/O.
 */
import { ObjectDescriptionFlag } from '@ac/shared';
import { NO_EFFECTS, type GfxEffects, type GfxPreset } from '../../packages/renderer/src/dreamweave/gfx/contract.ts';
import { armOrder } from './acgl2-ab-lib.ts';
import { diffThreshold } from './acgl2-reference-lib.ts';
import { captureFrame, measureChunk, type BuildPage } from './acgl2-verify-run.ts';
import { median, percentile } from './gfx-ab-lib.ts';

export const EFFECT_KEYS = Object.keys(NO_EFFECTS) as Array<keyof GfxEffects>;

/** The standard scenes (perf-lab/scenarios/<name>.json) every cost line is quoted at. */
export const STANDARD_SCENES: readonly string[] = ['eastham-square', 'eastham-square-night', 'holtburg-town-view', 'inn-a9b4', 'dungeon-1'];

export const ARM_OFF = 'off';
export const ARM_ON = 'on';
const ARMS: readonly string[] = [ARM_OFF, ARM_ON];

export type CostColumn = 'cpu' | 'total' | 'sync';
export const COST_COLUMNS: readonly CostColumn[] = ['cpu', 'total', 'sync'];

/** A control: the key `key` at scene `scene` is expected to read as a difference (`diff`) or as no difference (`none`). */
export interface Expectation { key: string; scene: string; reads: 'diff' | 'none' }

export interface CostOptions {
  keys: Array<keyof GfxEffects>;
  scenes: string[];
  reps: number; chunk: number; warm: number;
  /** Wait after every effect switch, ms: asynchronous builds finish between frames, never inside a chunk. */
  settleMs: number;
  /** The preset in force while the keys are switched (its own effect vector is overridden by the key under test, so only a non-classic one matters). */
  preset: GfxPreset;
  /** Per-channel delta a pixel must exceed to count in the pixel check. */
  pixelThreshold: number;
  /** A column reads as a difference only when its paired mean moves by at least this many ms (and its 95% interval excludes 0). */
  toleranceMs: number;
  budgetMin: number;
  label: string;
  runsDir: string;
  expectations: Expectation[];
  help: boolean;
}

export const COST_USAGE = `gfx-ab cost mode (default): per-effect cost on the acgl2 frame, one key on versus off at a time.

Usage: bash tools/acgl2-live-twin.sh npx tsx tools/gfx-ab.ts [options]      (a sim job; every perf A/B is paired in one job and submitted --class exclusive --machine alt, or midrange1 or main: sim submit --class exclusive --machine alt --scene 0:0x<landblock> --no-page --mem 5 --budget 70m --source commit:<sha> --repo dreamweave-web --pull runs-acgl2 -- ...; this tool toggles effects inside ONE page on ONE account, so exclusive works; --scene comes from: npx tsx tools/perf-scenario.ts scene <name>, repeated per landblock)
Env:   AC_BASE (live-twin sets it) and the pool account (AC_ACCOUNT, a staff account: the scenes teleport). Never pin --account.

Options:
  --effects <a,b,...>       effect keys to measure, one at a time (default lights,shadows). Keys: ${EFFECT_KEYS.join(',')}
  --scenes <a,b,...>        perf-lab scenarios (default ${STANDARD_SCENES.join(',')})
  --reps <n>                paired chunks per key and scene (default 24; at least 6)
  --chunk <n>               measured frames per chunk (default 100)
  --warm <n>                unmeasured frames before each chunk (default 30)
  --settle-ms <n>           wait after each switch (default 400)
  --preset <p>              preset in force while switching (low|medium|high, default high); the key under test is the only effect on in the on arm
  --pixel-threshold <n>     per-channel delta (of 255) a pixel must exceed in the on/off pixel check (default 4)
  --tolerance-ms <x>        a column reads as a difference only if its 95% paired interval excludes 0 and |mean| >= x (default 0.1)
  --expect-diff <k@scene,..>  positive control: the key must read as a difference at that scene (e.g. lights@eastham-square-night,shadows@eastham-square)
  --expect-none <k@scene,..>  negative control: a key nothing consumes yet must read as no difference
  --budget-min <n>          wall-clock ceiling, checked between chunks (default 50)
  --label <name> --runs-dir <dir>   the report goes to <runs-dir>/<label>/gfx-ab-cost.json (default runs-acgl2)
  --mode ab                 the older same-frame pixel A/B against Classic (its own options, see tools/lib/gfx-ab-lib.ts USAGE)
Output: one PR-body-ready line per scene and key (CPU, total, sync-proxy: median and p95, off then on, and the paired change) plus a verdict
        line per key ("DIFFERENCE" or "no difference"). Exit: 0 ok; 1 error; 2 usage; 3 a control failed, a result was VSYNC-LOCKED (total on the refresh interval in both arms: not judged) or the run stopped early.`;

export class CostUsageError extends Error {}

const numOpt = (flag: string, v: string | undefined, min: number, int = false): number => {
  const n = Number(v);
  if (v === undefined || v === '' || !Number.isFinite(n) || n < min || (int && !Number.isInteger(n))) throw new CostUsageError(`${flag} needs ${int ? 'an integer' : 'a number'} >= ${min}, got '${v ?? ''}'`);
  return n;
};

/** `key@scene` list -> expectations. Throws on a bad entry or an unknown key. */
export function parseExpectations(list: string, reads: 'diff' | 'none'): Expectation[] {
  return list.split(',').map((s) => s.trim()).filter(Boolean).map((e) => {
    const m = /^([A-Za-z]+)@([A-Za-z0-9._-]+)$/.exec(e);
    if (!m) throw new CostUsageError(`--expect-${reads === 'diff' ? 'diff' : 'none'}: '${e}' is not <key>@<scene>`);
    if (!(EFFECT_KEYS as string[]).includes(m[1])) throw new CostUsageError(`--expect-${reads === 'diff' ? 'diff' : 'none'}: unknown effect key '${m[1]}' (${EFFECT_KEYS.join(', ')})`);
    return { key: m[1], scene: m[2], reads };
  });
}

export function parseCostArgs(argv: readonly string[], nowIso: string = new Date().toISOString()): CostOptions {
  const o: CostOptions = {
    keys: ['lights', 'shadows'], scenes: [...STANDARD_SCENES], reps: 24, chunk: 100, warm: 30, settleMs: 400, preset: 'high', pixelThreshold: 4, toleranceMs: 0.1,
    budgetMin: 50, label: `gfx-ab-cost-${nowIso.replace(/[:.]/g, '-')}`, runsDir: 'runs-acgl2', expectations: [], help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new CostUsageError(`${a} needs a value`); return v; };
    const list = (): string[] => { const l = val().split(',').map((s) => s.trim()).filter(Boolean); if (l.length === 0) throw new CostUsageError(`${a} needs at least one name`); return l; };
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '--effects': {
        const names = list();
        const bad = names.filter((k) => !(EFFECT_KEYS as string[]).includes(k));
        if (bad.length) throw new CostUsageError(`--effects: unknown effect key '${bad.join(',')}' (${EFFECT_KEYS.join(', ')})`);
        o.keys = names as Array<keyof GfxEffects>;
        break;
      }
      case '--scenes': o.scenes = list(); break;
      case '--reps': o.reps = numOpt(a, val(), 6, true); break;
      case '--chunk': o.chunk = numOpt(a, val(), 10, true); break;
      case '--warm': o.warm = numOpt(a, val(), 0, true); break;
      case '--settle-ms': o.settleMs = numOpt(a, val(), 0, true); break;
      case '--preset': {
        const p = val();
        if (p !== 'low' && p !== 'medium' && p !== 'high') throw new CostUsageError(`--preset is low, medium or high (classic switches every effect off, so no key could be measured), got '${p}'`);
        o.preset = p;
        break;
      }
      case '--pixel-threshold': o.pixelThreshold = numOpt(a, val(), 0); break;
      case '--tolerance-ms': o.toleranceMs = numOpt(a, val(), 0); break;
      case '--expect-diff': o.expectations.push(...parseExpectations(val(), 'diff')); break;
      case '--expect-none': o.expectations.push(...parseExpectations(val(), 'none')); break;
      case '--budget-min': o.budgetMin = numOpt(a, val(), 1); break;
      case '--label': {
        o.label = val();
        if (!/^[A-Za-z0-9._-]+$/.test(o.label)) throw new CostUsageError(`--label may hold only letters, digits, . _ - (got '${o.label}')`);
        break;
      }
      case '--runs-dir': o.runsDir = val(); break;
      default: throw new CostUsageError(`unknown option '${a}'`);
    }
  }
  for (const e of o.expectations) {
    if (!(o.keys as string[]).includes(e.key)) throw new CostUsageError(`control ${e.key}@${e.scene}: '${e.key}' is not in --effects (${o.keys.join(',')})`);
    if (!o.scenes.includes(e.scene)) throw new CostUsageError(`control ${e.key}@${e.scene}: '${e.scene}' is not in --scenes (${o.scenes.join(',')})`);
  }
  return o;
}

// ---- the page side --------------------------------------------------------------------------------------------------------------------

/**
 * The effect vector of one arm: every effect OFF except `key`, which is `on`. A full vector on purpose: an override cannot be cleared one key at a
 * time, and a leftover override of an earlier key would leak into this arm.
 */
export function armEffects(key: keyof GfxEffects, on: boolean): GfxEffects {
  return { ...NO_EFFECTS, [key]: on };
}

/** The page expression that puts the preset in force with its overrides cleared (once per scene), so a later key switch starts from a known state. */
export const preparePresetJs = (preset: GfxPreset): string => `(() => {
  const g = window.__ac && window.__ac.gfx;
  if (!g || typeof g.setPreset !== 'function' || typeof g.setEffects !== 'function') return { ok: false, why: 'window.__ac.gfx is missing (a debug build exposes the GfxController)' };
  g.setPreset(${JSON.stringify(preset)}, { persist: false, clearOverrides: true });
  const s = g.get();
  return s.active === ${JSON.stringify(preset)} ? { ok: true, active: s.active } : { ok: false, why: 'preset ${preset} did not become active: active is ' + s.active };
})()`;

/**
 * The page expression for one switch: the full vector of `armEffects`, then read back what is IN FORCE (`gfx.get().effects`), never what was asked. A frame-time
 * shed or a classic preset would zero the effects, and a chunk timed then would measure the wrong arm: the answer is checked by `checkSwitch`.
 */
export const switchEffectJs = (key: keyof GfxEffects, on: boolean): string => `(() => {
  const g = window.__ac && window.__ac.gfx;
  if (!g) return { ok: false, why: 'window.__ac.gfx is missing' };
  g.setEffects(${JSON.stringify(armEffects(key, on))}, { persist: false });
  const s = g.get();
  return { ok: true, active: s.active, effects: s.effects };
})()`;

/** Throws unless the page answered with exactly the arm's vector in force and a non-classic preset active. */
export function checkSwitch(answer: unknown, key: keyof GfxEffects, on: boolean): void {
  const a = answer as { ok?: boolean; why?: string; active?: string; effects?: Record<string, boolean> } | null;
  if (!a || a.ok !== true) throw new Error(`effect switch ${key}=${on}: ${a?.why ?? 'no answer'}`);
  if (a.active === 'classic') throw new Error(`effect switch ${key}=${on}: the active preset is classic, which forces every effect off (a shed or a preset change took it down)`);
  const want = armEffects(key, on);
  for (const k of EFFECT_KEYS) {
    if (!!a.effects?.[k] !== want[k]) throw new Error(`effect switch ${key}=${on}: effect ${k} is ${String(a.effects?.[k])} in force, wanted ${want[k]}`);
  }
}

// ---- statistics -----------------------------------------------------------------------------------------------------------------------

/** One measured chunk. */
export interface CostRecord { rep: number; arm: string; cpu: number[]; total: number[] }

/** Two-sided 95% critical value of Student's t, df 1..30 from the table, then the Cornish-Fisher expansion around the normal quantile 1.96. NaN for df < 1. */
export function tCritical975(df: number): number {
  if (!(df >= 1)) return NaN;
  const T = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131, 2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];
  const d = Math.floor(df);
  if (d <= 30) return T[d - 1];
  const z = 1.959963984540054;
  return z + (z ** 3 + z) / (4 * d) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * d * d);
}

/** Per-frame values of one column of one chunk: cpu, total, or sync = total - cpu (clamped at 0: a frame cannot finish before it returned). */
export function columnOf(r: CostRecord, c: CostColumn): number[] {
  if (c === 'cpu') return r.cpu;
  if (c === 'total') return r.total;
  return r.total.map((t, i) => Math.max(0, t - (r.cpu[i] ?? 0)));
}

export interface ArmStat { n: number; median: number; p95: number }
export interface ColumnStat {
  off: ArmStat; on: ArmStat;
  /** Paired per-rep change of the chunk medians (on minus off): mean, its standard error, the 95% half width, and the reps behind it. */
  delta: { mean: number; se: number; half: number; reps: number };
  /** The 95% interval excludes 0 AND |mean| is at least the tolerance. */
  moved: boolean;
}

function armStat(records: readonly CostRecord[], arm: string, c: CostColumn): ArmStat {
  const v = records.filter((r) => r.arm === arm).flatMap((r) => columnOf(r, c));
  return { n: v.length, median: median(v) ?? NaN, p95: percentile(v, 95) ?? NaN };
}

/** Paired per-rep deltas of the chunk medians: reps that have both arms only. */
export function pairedDeltas(records: readonly CostRecord[], c: CostColumn): number[] {
  const by = new Map<number, { off?: number; on?: number }>();
  for (const r of records) {
    const m = median(columnOf(r, c));
    if (m === null) continue;
    const e = by.get(r.rep) ?? {};
    if (r.arm === ARM_OFF) e.off = m; else if (r.arm === ARM_ON) e.on = m;
    by.set(r.rep, e);
  }
  return [...by.keys()].sort((a, b) => a - b).flatMap((k) => { const e = by.get(k)!; return e.off !== undefined && e.on !== undefined ? [e.on - e.off] : []; });
}

export function columnStat(records: readonly CostRecord[], c: CostColumn, toleranceMs: number): ColumnStat {
  const d = pairedDeltas(records, c);
  const n = d.length;
  const mean = n ? d.reduce((a, b) => a + b, 0) / n : NaN;
  const sd = n > 1 ? Math.sqrt(d.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1)) : NaN;
  const se = n > 1 ? sd / Math.sqrt(n) : NaN;
  const half = n > 1 ? tCritical975(n - 1) * se : NaN;
  const moved = n > 1 && Number.isFinite(half) && Math.abs(mean) - half > 0 && Math.abs(mean) >= toleranceMs;
  return { off: armStat(records, ARM_OFF, c), on: armStat(records, ARM_ON, c), delta: { mean, se, half, reps: n }, moved };
}

export interface PixelCheck {
  /** Pixels over the threshold between the on frame and the off frame; null when a frame could not be read. */
  n: number | null; share: number | null; threshold: number; w: number; h: number;
  /** The largest count of pixels over the same threshold between two consecutive renders of ONE arm's frozen state (the determinism floor). */
  floor: number | null;
  /** The two frames differ by more than the determinism floor. */
  differs: boolean;
}

export interface CostResult {
  scene: string; key: string; reps: number; chunk: number;
  columns: Record<CostColumn, ColumnStat>;
  pixels: PixelCheck;
  /** DIFFERENCE: a column moved or the pixels differ; otherwise "no difference". */
  /** `locked`: the totals sit on the display refresh interval (vsyncLock), so the run measured the display and nothing else; it is never judged. */
  reads: 'difference' | 'none' | 'locked';
  /** Why it reads as it does. */
  why: string;
  /** How many times the three frames were retaken because another character's login or logout effect may have been in them. */
  retakes: number;
  /** The kept frames may still hold such an effect (the retakes ran out): the pixel reading of this result is suspect. */
  flagged: boolean;
}

/** Common display refresh periods (ms): 240, 165, 144, 120, 100, 90, 75, 60, 50, 30 and 20 Hz. */
export const REFRESH_PERIODS_MS: readonly number[] = [1000 / 240, 1000 / 165, 1000 / 144, 1000 / 120, 10, 1000 / 90, 1000 / 75, 1000 / 60, 20, 1000 / 30, 50];
/** A total median this close to a refresh period (the larger of 0.6 ms and 4% of the period), with a p95 less than 0.5 ms above it, in BOTH arms, is a vsync lock. */
export const VSYNC_NEAR_MS = 0.6;

/**
 * Whether the measured totals are pinned to the display refresh interval. The chunk runs the game loop's frame synchronously (never waiting for a rAF), so a total
 * that still reads one refresh interval, tight, in both arms means the present blocked on vsync: the sync column then holds the wait for the next vblank, not GPU work,
 * and an on/off difference below one interval is invisible. Returns the reason, or null.
 */
export function vsyncLock(columns: Record<CostColumn, ColumnStat>): string | null {
  const near = (arm: ArmStat): number | null => {
    if (!Number.isFinite(arm.median) || !Number.isFinite(arm.p95) || arm.p95 - arm.median >= 0.5) return null;
    return REFRESH_PERIODS_MS.find((p) => Math.abs(arm.median - p) <= Math.max(VSYNC_NEAR_MS, p * 0.04)) ?? null;
  };
  const off = near(columns.total.off), on = near(columns.total.on);
  if (off === null || on === null || off !== on) return null;
  return `total sits on the ${off.toFixed(1)} ms refresh interval in both arms (off ${columns.total.off.median.toFixed(2)}, on ${columns.total.on.median.toFixed(2)} ms, p95 within 0.5 ms): the run is vsync-locked and measured the display, not the effect`;
}

export function readsOf(columns: Record<CostColumn, ColumnStat>, pixels: PixelCheck): { reads: 'difference' | 'none'; why: string } {
  const moved = COST_COLUMNS.filter((c) => columns[c].moved);
  const why: string[] = [];
  if (moved.length) why.push(`${moved.join('/')} moved by more than the tolerance with the 95% interval off zero`);
  if (pixels.differs) why.push(`${pixels.n} pixels differ over ${pixels.threshold}/255 (determinism floor ${pixels.floor})`);
  return why.length ? { reads: 'difference', why: why.join('; ') } : { reads: 'none', why: 'every column within tolerance or its interval holds 0, and the frames are identical' };
}

/** The pixel check of one key: the off frame against the on frame, judged against each arm's own repeat floor. */
export function pixelCheck(off: { w: number; h: number; b64: string; repeatOver?: number }, on: { w: number; h: number; b64: string; repeatOver?: number }, threshold: number, offAgain?: { w: number; h: number; b64: string }): PixelCheck {
  if (off.w !== on.w || off.h !== on.h) return { n: null, share: null, threshold, w: off.w, h: off.h, floor: null, differs: false };
  const d = diffThreshold(Buffer.from(off.b64, 'base64'), Buffer.from(on.b64, 'base64'), off.w, off.h, threshold);
  // The floor is each arm's own repeat count AND, when a second off frame was taken after the on frame, how far the OFF state drifted across a switch there and back
  // (a switch can move state the frozen repeat does not: streaming, a settling pass). A key that changes nothing then cannot read as a difference from that drift.
  const drift = offAgain && offAgain.w === off.w && offAgain.h === off.h ? diffThreshold(Buffer.from(off.b64, 'base64'), Buffer.from(offAgain.b64, 'base64'), off.w, off.h, threshold).n : 0;
  const floor = Math.max(off.repeatOver ?? 0, on.repeatOver ?? 0, drift);
  return { n: d.n, share: d.share, threshold, w: off.w, h: off.h, floor, differs: d.n > floor };
}

// ---- settling: the login effect, and one clock for every capture ------------------------------------------------------------------------

/** Page expression: the live emitter, script and detached-holder counts (`acDebug.fxState`, the relog-leak probe's reading), or null when the page has no such tool. */
export const FX_STATE_JS = `(() => { const d = window.acDebug; if (!d || typeof d.fxState !== 'function') return null; const s = d.fxState(); return s ? { emitters: s.emitters, scripts: s.scripts, detached: s.detached } : null; })()`;

/**
 * Page expression: what another character could change in a frame, read before and after the three frames of a key: the guids of the OTHER player objects the client holds
 * (the object manager's Player-flag objects; the local player is routed away from that map) and the effect counts. A logout or login swirl beside the camera (another
 * sim job on the shared server) shows up as a guid that appeared or vanished, or as emitters/scripts that started or ended; a player standing still changes neither.
 * `others` is null when the page has no object manager.
 */
export const SNAP_JS = `(() => {
  const som = window.__ac && window.__ac.serverObjectManager; const d = window.acDebug;
  let others = null;
  if (som && typeof som.getAllObjects === 'function') { others = []; for (const o of som.getAllObjects().values()) if (((o.objectDescFlags | 0) & ${ObjectDescriptionFlag.Player}) !== 0) others.push(o.guid); others.sort((a, b) => a - b); }
  const s = d && typeof d.fxState === 'function' ? d.fxState() : null;
  return { others, fx: s ? { emitters: s.emitters, scripts: s.scripts, detached: s.detached } : null };
})()`;

export interface Snap { others: number[] | null; fx: FxReading | null }

/** Whether another character's login or logout effect could have been in the frames taken between two snapshots: a player object appeared or vanished, or the effect counts moved. */
export function snapChanged(a: Snap, b: Snap): boolean {
  if ((a.others === null) !== (b.others === null)) return true;
  if (a.others && b.others && (a.others.length !== b.others.length || a.others.some((g, i) => g !== b.others![i]))) return true;
  if ((a.fx === null) !== (b.fx === null)) return true;
  return !!(a.fx && b.fx && (a.fx.emitters !== b.fx.emitters || a.fx.scripts !== b.fx.scripts || a.fx.detached !== b.fx.detached));
}

export interface FxReading { emitters: number; scripts: number; detached: number }

/** Polls in a row that must read the same counts before the page counts as settled, the earliest settle and the give-up time. */
export const FX_STABLE_POLLS = 5;
export const FX_POLL_MS = 1000;
export const FX_MIN_MS = 6000;
export const FX_MAX_MS = 60_000;
/** Retakes of one key's three frames when another character's login or logout effect may have been in them; after these the shot is kept and flagged. */
export const MAX_RETAKES = 2;

/**
 * Whether the effects on the page have finished: the last `need` readings are all the same counts. The login (or logout) effect around the player is a particle system
 * and a script that END; a scene's own torches and fires are emitters that do not, so "no emitters at all" would never come in a dungeon. A count that has stopped moving
 * for `need` polls is the signal that works for both: the player's swirl has ended and what is left is the scene's standing effects.
 */
export function fxSettled(readings: readonly FxReading[], need: number = FX_STABLE_POLLS): boolean {
  if (readings.length < need) return false;
  const tail = readings.slice(-need);
  return tail.every((r) => r.emitters === tail[0].emitters && r.scripts === tail[0].scripts && r.detached === tail[0].detached);
}

/**
 * Waits for fxSettled before any capture of a scene. Returns what it saw. A page without `fxState` cannot be waited on: that is reported, never silently skipped, because
 * the swirl differs between any two frames and would read as a difference for every key.
 */
export async function waitFxSettled(page: BuildPage, now: () => number = Date.now): Promise<{ settled: boolean; waitedMs: number; final: FxReading | null; why: string }> {
  const t0 = now();
  const readings: FxReading[] = [];
  for (;;) {
    const r = await page.evaluate(FX_STATE_JS) as FxReading | null;
    if (r === null) return { settled: false, waitedMs: now() - t0, final: null, why: 'the page has no acDebug.fxState, so the login effect cannot be waited out' };
    readings.push(r);
    const waited = now() - t0;
    if (waited >= FX_MIN_MS && fxSettled(readings)) return { settled: true, waitedMs: waited, final: r, why: `emitters ${r.emitters}, scripts ${r.scripts}, detached ${r.detached} unchanged for ${FX_STABLE_POLLS} polls` };
    if (waited >= FX_MAX_MS) return { settled: false, waitedMs: waited, final: r, why: `the effect counts were still changing after ${FX_MAX_MS / 1000} s (emitters ${r.emitters}, scripts ${r.scripts}, detached ${r.detached}); capture goes on, and each key's frames are retaken if another character's effect shows up in them` };
    await page.waitForTimeout(FX_POLL_MS);
  }
}

/** Page expression: the page's own clock readings, taken ONCE per key and handed to every capture so each arm freezes time at the same instant (time-driven flicker and sway then agree between arms). */
export const CLOCK_JS = `({ clockMs: performance.now(), dateMs: Date.now() })`;

// ---- the run ------------------------------------------------------------------------------------------------------------------------

export interface CostRun { results: CostResult[]; stopped: string | null }

/**
 * One key at one scene on an open page: `reps` paired chunks (off and on alternating, the order balanced by armOrder), each after a verified switch, then one frozen frame
 * per arm for the pixel check. `now` is the clock for the wall-clock ceiling. A page that fails (acgl2 failure, a switch that did not take) throws, naming the key and the arm.
 */
export async function runKeyCost(page: BuildPage, scene: string, key: keyof GfxEffects, o: Pick<CostOptions, 'reps' | 'chunk' | 'warm' | 'settleMs' | 'pixelThreshold' | 'toleranceMs'>, deadline: number, now: () => number = Date.now, log: (s: string) => void = () => undefined): Promise<{ result: CostResult; stopped: string | null }> {
  const records: CostRecord[] = [];
  let stopped: string | null = null;
  let retakes = 0;
  let flagged = false;
  const sw = async (on: boolean): Promise<void> => {
    checkSwitch(await page.evaluate(switchEffectJs(key, on)), key, on);
    await page.waitForTimeout(o.settleMs);
  };
  for (let rep = 0; rep < o.reps && !stopped; rep++) {
    for (const arm of armOrder(rep, ARMS)) {
      if (now() >= deadline) { stopped = `wall-clock budget spent at ${scene} ${key} rep ${rep} ${arm}`; break; }
      await sw(arm === ARM_ON);
      const m = await measureChunk(page, 'candidate', { chunk: o.chunk, warm: o.warm, liveTime: false, driver: 'acgl2' });
      records.push({ rep, arm, cpu: m.cpu, total: m.total });
    }
    if (rep % 6 === 5) log(`[gfx-ab] ${scene} ${key}: rep ${rep + 1}/${o.reps}`);
  }
  // One frozen frame per arm: the same state, so a key that draws nothing reads zero pixels apart from the determinism floor.
  const frames: Record<string, Awaited<ReturnType<typeof captureFrame>>> = {};
  if (!stopped) {
    // Another character on the shared server may log in or out beside the camera: its swirl is in the frames it is in and in no other. Nobody waits for the scene to be
    // empty (two jobs at one spot would wait on each other); instead each set of three frames is bracketed by a snapshot, and when a player object appeared or vanished or
    // the effect counts moved inside the window the set is retaken, at most MAX_RETAKES times. A set that still changed on the last try is kept and flagged. A player standing still is fine.
    for (let attempt = 0; ; attempt++) {
      const before = await page.evaluate(SNAP_JS) as Snap;
      // One pinned clock for the three frames: without it each capture froze time at its own start, and anything time-driven (torch flicker, sway, a sky term) differed
      // between the arms for that reason alone.
      const clk = await page.evaluate(CLOCK_JS) as { clockMs: number; dateMs: number };
      for (const arm of [...ARMS, ARM_OFF + '-again']) { await sw(arm === ARM_ON); frames[arm] = await captureFrame(page, o.warm, { repeatThreshold: o.pixelThreshold, clockMs: clk.clockMs, dateMs: clk.dateMs }); }
      const after = await page.evaluate(SNAP_JS) as Snap;
      if (!snapChanged(before, after)) break;
      if (attempt >= MAX_RETAKES) { flagged = true; log(`[gfx-ab] ${scene} ${key}: another character's effect may still be in the kept frames (FLAGGED)`); break; }
      retakes++;
      log(`[gfx-ab] ${scene} ${key}: another character's login/logout effect may have been in the frames; retaking them (${retakes}/${MAX_RETAKES})`);
    }
  }
  await sw(false); // leave the page with the key off
  const columns = Object.fromEntries(COST_COLUMNS.map((c) => [c, columnStat(records, c, o.toleranceMs)])) as Record<CostColumn, ColumnStat>;
  const pixels: PixelCheck = frames[ARM_OFF] && frames[ARM_ON]
    ? pixelCheck(frames[ARM_OFF], frames[ARM_ON], o.pixelThreshold, frames[ARM_OFF + '-again'])
    : { n: null, share: null, threshold: o.pixelThreshold, w: 0, h: 0, floor: null, differs: false };
  const read = readsOf(columns, pixels);
  const lock = vsyncLock(columns);
  const reads: CostResult['reads'] = lock ? 'locked' : read.reads;
  return { result: { scene, key, reps: columns.cpu.delta.reps, chunk: o.chunk, columns, pixels, reads, why: lock ?? read.why, retakes, flagged }, stopped };
}

// ---- controls and the report --------------------------------------------------------------------------------------------------------

/** The failures of the controls: a key expected to differ that reads none, a key expected to read none that differs, and a control that was never measured. */
export function controlFailures(results: readonly CostResult[], expectations: readonly Expectation[]): string[] {
  const out: string[] = [];
  for (const e of expectations) {
    const r = results.find((x) => x.key === e.key && x.scene === e.scene);
    if (!r) { out.push(`control ${e.key}@${e.scene} (${e.reads === 'diff' ? 'must differ' : 'must not differ'}) was not measured`); continue; }
    if (e.reads === 'diff' && r.reads !== 'difference') out.push(`positive control ${e.key}@${e.scene} read as ${r.reads === 'locked' ? 'VSYNC-LOCKED' : 'no difference'} (${r.why}): the harness cannot see a consumed key here`);
    if (e.reads === 'none' && r.reads !== 'none') out.push(`negative control ${e.key}@${e.scene} read as ${r.reads === 'locked' ? 'VSYNC-LOCKED' : 'a DIFFERENCE'} (${r.why}): the harness is not quiet enough to trust, or the key is consumed`);
  }
  return out;
}

const ms = (v: number): string => (Number.isFinite(v) ? v.toFixed(2) : 'n/a');
const signed = (v: number): string => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}` : 'n/a');

/** The PR-body line of one result: CPU, total and sync proxy, off then on, as median (p95), and the paired change with its 95% half width. */
export function costLine(r: CostResult): string {
  const col = (name: string, c: ColumnStat): string => `${name} ${ms(c.off.median)} -> ${ms(c.on.median)} ms (${signed(c.delta.mean)} +/- ${ms(c.delta.half)}; p95 ${ms(c.off.p95)} -> ${ms(c.on.p95)})`;
  const px = r.pixels.n === null ? 'pixels not compared' : `${r.pixels.n} px over ${r.pixels.threshold}/255 (${((r.pixels.share ?? 0) * 100).toFixed(2)}%)`;
  return `${r.scene} ${r.key} on vs off, ${r.reps} paired reps x ${r.chunk} frames: ${col('CPU', r.columns.cpu)}; ${col('total', r.columns.total)}; ${col('sync (GPU proxy)', r.columns.sync)}; ${px}${r.retakes > 0 ? `; ${r.retakes} retake(s) (another character's effect in view)` : ''}${r.flagged ? '; FLAGGED: another character\'s effect may be in the kept frames' : ''}; reads: ${r.reads === 'difference' ? 'DIFFERENCE' : r.reads === 'locked' ? 'VSYNC-LOCKED, NOT JUDGED' : 'no difference'}`;
}

export function formatCostReport(run: CostRun, o: Pick<CostOptions, 'label' | 'expectations'>): string {
  const lines = [`gfx-ab cost ${o.label}: median (p95) ms per frame, off -> on; change = paired per-rep mean of the on-minus-off chunk medians +/- its 95% half width; sync = total - CPU, a GPU proxy`, ''];
  for (const r of run.results) lines.push(`- ${costLine(r)}`);
  const fails = controlFailures(run.results, o.expectations);
  lines.push('');
  for (const e of o.expectations) {
    const r = run.results.find((x) => x.key === e.key && x.scene === e.scene);
    lines.push(`control ${e.key}@${e.scene} (expect ${e.reads === 'diff' ? 'difference' : 'no difference'}): ${r ? r.reads === 'difference' ? 'DIFFERENCE' : r.reads === 'locked' ? 'VSYNC-LOCKED' : 'no difference' : 'not measured'}`);
  }
  lines.push(`retakes fired for another character's login/logout effect: ${run.results.reduce((n, r) => n + r.retakes, 0)} (flagged results: ${run.results.filter((r) => r.flagged).length} of ${run.results.length})`);
  if (run.stopped) lines.push(`STOPPED: ${run.stopped}`);
  for (const r of run.results) if (r.reads === 'locked') lines.push(`VSYNC-LOCKED: ${r.scene} ${r.key}: ${r.why}`);
  for (const f of fails) lines.push(`CONTROL FAILED: ${f}`);
  return lines.join('\n');
}

/** Exit code of a cost run: 3 when a control failed or the run stopped early, else 0. */
export function costExitCode(run: CostRun, o: Pick<CostOptions, 'expectations'>): number {
  return run.stopped || run.results.some((r) => r.reads === 'locked') || controlFailures(run.results, o.expectations).length ? 3 : 0;
}
