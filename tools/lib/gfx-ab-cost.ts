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
import { armOrder, chunkTaskJs } from './acgl2-ab-lib.ts';
import { diffThreshold } from './acgl2-reference-lib.ts';
import { MEASURE_ARM } from './acgl2-verify-lib.ts';
import { measureChunk, type BuildPage } from './acgl2-verify-run.ts';
import { ARM_COMPANIONS, median, percentile } from './gfx-ab-lib.ts';
import { BufferSizeError, chunkMean, orderPasses, paired, passTable, tCritical975, type GpuRec, type PairedStat, type PassTable } from './gpu-pass-lib.ts';

export const EFFECT_KEYS = Object.keys(NO_EFFECTS) as Array<keyof GfxEffects>;

/**
 * One pseudo key. `recv(on)` is the compiled receiver flag the arm must show in `acgl2Info().grass.recv` once its grass draws (true: programs with the receiver, false: without), or null when the arm
 * has no grass; the run waits for it and throws when it never matches, so an arm that did not actually compile what it claims cannot be timed.
 */
export interface PseudoKey { effects: (on: boolean) => Partial<GfxEffects>; hook: (on: boolean) => string; recv: (on: boolean) => boolean | null }
const KNOB_JS = (v: boolean | null): string => `(() => { const a = window.__ac && window.__ac.acgl2; if (!a || !a.knobs) throw new Error('no acgl2 knobs'); a.knobs.grassShadow = ${JSON.stringify(v)}; })()`;
/** The old placement's arm: the lattice density the owner called twice too thick (2.2, the shipped look's old value) and the bilinear placement; null / null is the shipped state (density 1.1, the drawn-ground placement). */
const PLACEMENT_JS = (old: boolean): string => `(() => { const a = window.__ac && window.__ac.acgl2; if (!a || !a.knobs) throw new Error('no acgl2 knobs'); a.knobs.grassGround = ${old ? 'false' : 'null'}; a.knobs.grass = ${old ? '2.2' : 'null'}; })()`;
/** The grass look of an arm (`?acgl2grassstyle`, read every frame). */
const STYLE_JS = (style: number): string => `(() => { const a = window.__ac && window.__ac.acgl2; if (!a || !a.knobs) throw new Error('no acgl2 knobs'); a.knobs.grassStyle = ${style}; })()`;
/**
 * Cost arms that are not one effect on versus off: a code path inside an effect, flipped at runtime by a page hook (`--effects grassShadowRecv`). Each names the effect vector in force in a given arm
 * (`effects`) and the page expression run after the vector is set (`hook`), so the two arms differ by that hook alone (or, for `grassUnderShadow`, by the one effect). They carry no pixel check
 * (the capture task only switches effect vectors); the shader pixels are pinned by the GL smoke (tools/acgl2-gl-smoke.ts, scenario "grass shadow").
 *   grassShadowRecv         High, grass and sun shadows on in BOTH arms; off = the grass programs compiled WITHOUT the shadow receiver (the source of origin/acgl2 before the receiver: tests/verify-acgl2-grass-shadow.ts
 *                           pins it by hash), on = compiled with it and sampling the map. The cost of the receiver where it is used.
 *   grassShadowRecvNoShadow grass on, sun shadows OFF in both arms; off = compiled without the receiver, on = compiled with it and forced on (`?acgl2grassshadow=1`): u_shA.x = 0, the uniform branch is
 *                           taken. The cost of carrying the receiver when no shadow is cast (a High frame indoors or with the shadow pass idle).
 *   grassPlacement          High, grass and sun shadows on in BOTH arms; off = the placement before it followed the drawn ground (the bilinear corner densities, `knobs.grassGround = false`) at the old lattice density 2.2
 *                           (`knobs.grass = 2.2`), on = the shipped placement at density 1.1: the cost of the change, old against new in one page.
 *   grassPatches            High, grass and sun shadows on in BOTH arms; off = the procedural cards without the variation (`knobs.grassStyle = 5`), on = the cards in patches and clumps (`knobs.grassStyle = 8`): the cost of the variation.
 *   grassUnderShadow        sun shadows on in both arms; grass off versus grass on WITH the receiver (the host's own rule): the whole of grass's cost on High.
 * Every arm that has grass is held to the compiled receiver flag it asks for (`acgl2Info().grass.recv`, `PseudoKey.recv`): the run waits for it after each switch (the old programs keep drawing while a replacement
 * links, so drawing alone proves nothing) and reads it again after every timed chunk, and the result carries the flag each arm showed.
 */
export const PSEUDO_KEYS = {
  grassShadowRecv: { effects: () => ({ grass: true, shadows: true }), hook: (on: boolean) => KNOB_JS(on), recv: (on: boolean) => on },
  grassShadowRecvNoShadow: { effects: () => ({ grass: true }), hook: (on: boolean) => KNOB_JS(on), recv: (on: boolean) => on },
  grassPlacement: { effects: () => ({ grass: true, shadows: true }), hook: (on: boolean) => PLACEMENT_JS(!on), recv: () => true },
  grassPatches: { effects: () => ({ grass: true, shadows: true }), hook: (on: boolean) => STYLE_JS(on ? 8 : 5), recv: () => true },
  grassUnderShadow: { effects: (on: boolean) => ({ grass: on, shadows: true }), hook: () => KNOB_JS(null), recv: (on: boolean) => (on ? true : null) },
} as const satisfies Record<string, PseudoKey>;
export type PseudoName = keyof typeof PSEUDO_KEYS;
export type CostKey = keyof GfxEffects | PseudoName;
export const isPseudo = (k: string): k is PseudoName => Object.prototype.hasOwnProperty.call(PSEUDO_KEYS, k);
/** The compiled receiver flag an arm of `key` must show once its grass draws, or null when the arm has no grass or the key says nothing about the receiver (only the pseudo keys do). */
export const grassRecvAsk = (key: CostKey, on: boolean): boolean | null => (isPseudo(key) ? (PSEUDO_KEYS[key] as PseudoKey).recv(on) : null);
/** Every key `--effects` and the controls accept. */
export const COST_KEYS: readonly string[] = [...EFFECT_KEYS, ...Object.keys(PSEUDO_KEYS)];

/** The standard scenes (perf-lab/scenarios/<name>.json) every cost line is quoted at. */
export const STANDARD_SCENES: readonly string[] = ['eastham-square', 'eastham-square-night', 'holtburg-town-view', 'inn-a9b4', 'dungeon-1'];

/**
 * Paired reps per key and scene. At 60 reps a column resolves +/- 0.1 ms when its per-rep delta SD is under about 0.39 ms (t(59) 2.0 * SD / sqrt(60)); a rep is two settled
 * chunks, about 4 s, so a key takes about 4-5 minutes. A scene whose SD is larger (eastham-square total, SD 1.16 ms) cannot reach the bar inside a 10 minute budget: it reads
 * INCONCLUSIVE and says how many reps it would need.
 */
export const DEFAULT_REPS = 60;

export const ARM_OFF = 'off';
export const ARM_ON = 'on';
const ARMS: readonly string[] = [ARM_OFF, ARM_ON];

export type CostColumn = 'cpu' | 'total' | 'sync';
export const COST_COLUMNS: readonly CostColumn[] = ['cpu', 'total', 'sync'];

/** A control: the key `key` at scene `scene` is expected to read as a difference (`diff`) or as no difference (`none`). */
export interface Expectation { key: string; scene: string; reads: 'diff' | 'none' }

export interface CostOptions {
  keys: Array<CostKey>;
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
  /** Frames run at the page's frozen time (dt = 0: no particle or animation stepping, the default) or at live time (a synthetic 60 fps clock: dt-driven work is measured). */
  liveTime: boolean;
  /** The drawing buffer to run at (`--viewport WxH`); null = the lab canvas, 1568x775. A run whose page has another drawing buffer stops. */
  viewport: { width: number; height: number } | null;
  /** Also time each acgl2 pass on the GPU (`--gpu-passes`): per-pass ms beside CPU / total / sync. Off by default: the timer adds its own queries to every frame. */
  gpuPasses: boolean;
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
  --effects <a,b,...>       effect keys to measure, one at a time (default lights,shadows). Keys: ${COST_KEYS.join(',')}
  --scenes <a,b,...>        perf-lab scenarios (default ${STANDARD_SCENES.join(',')})
  --reps <n>                paired chunks per key and scene (default ${DEFAULT_REPS}, about 4-5 min per key; at least 6). One more warm rep runs first and is thrown away
  --chunk <n>               measured frames per chunk (default 100)
  --warm <n>                unmeasured frames before each chunk (default 30)
  --settle-ms <n>           wait after each switch (default 400)
  --preset <p>              preset in force while switching (low|medium|high, default high); the key under test is the only effect on in the on arm
  --pixel-threshold <n>     per-channel delta (of 255) a pixel must exceed in the on/off pixel check (default 4)
  --tolerance-ms <x>        the bar, ms (default 0.1): a column reads as a difference only if its 95% paired interval excludes 0 and |mean| >= x; a result whose cpu or total
                            interval does not fit inside the bar (|mean| + 95% half width > x, cpu or total) reads INCONCLUSIVE (a change that size is not ruled out), never "no difference"
  --time <frozen|live>      frozen (default): frames run at dt = 0 as in tools/acgl2-verify-ab.ts, so particle and animation stepping (dt-driven work) is NOT in the cost; live: a
                            synthetic 60 fps clock steps it. Every line prints time=frozen|live. total is serialized CPU + GPU (gl.finish + readPixels), not player frame time
  --viewport <WxH>          run at this drawing buffer (e.g. 1920x1080; default the 1568x775 lab canvas); the page's real buffer is read back and the run stops when it differs
  --gpu-passes              also time every acgl2 pass on the GPU (TIME_ELAPSED, tools/lib/gfx-ab-gpu.ts): per-pass median ms and the paired on-minus-off change beside CPU / total / sync
  --mode gpu                the per-pass GPU baseline of a preset instead (see tools/lib/gfx-ab-gpu.ts GPU_USAGE)
  --expect-diff <k@scene,..>  positive control: the key must read as a difference at that scene (e.g. lights@eastham-square-night,shadows@eastham-square)
  --expect-none <k@scene,..>  negative control: a key nothing consumes yet must read as no difference
  --budget-min <n>          wall-clock ceiling, checked between chunks (default 50)
  --label <name> --runs-dir <dir>   the report goes to <runs-dir>/<label>/gfx-ab-cost.json (default runs-acgl2)
  --mode ab                 the older same-frame pixel A/B against Classic (its own options, see tools/lib/gfx-ab-lib.ts USAGE)
Output: one PR-body-ready line per scene and key (CPU, total, sync-proxy: median and p95, off then on, and the paired change) plus a verdict
        line per key ("DIFFERENCE", "no difference" or "INCONCLUSIVE" with the half width and the reps it would need). Exit: 0 ok; 1 error; 2 usage; 3 a control failed (a negative control that is INCONCLUSIVE fails), a result was VSYNC-LOCKED (both arms' total on the same multiple of the page's MEASURED refresh period: not judged) or the run stopped early.`;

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
    if (!COST_KEYS.includes(m[1])) throw new CostUsageError(`--expect-${reads === 'diff' ? 'diff' : 'none'}: unknown effect key '${m[1]}' (${COST_KEYS.join(', ')})`);
    return { key: m[1], scene: m[2], reads };
  });
}

export function parseCostArgs(argv: readonly string[], nowIso: string = new Date().toISOString()): CostOptions {
  const o: CostOptions = {
    keys: ['lights', 'shadows'], scenes: [...STANDARD_SCENES], reps: DEFAULT_REPS, chunk: 100, warm: 30, settleMs: 400, preset: 'high', pixelThreshold: 4, toleranceMs: 0.1, liveTime: false, viewport: null, gpuPasses: false,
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
        const bad = names.filter((k) => !COST_KEYS.includes(k));
        if (bad.length) throw new CostUsageError(`--effects: unknown effect key '${bad.join(',')}' (${COST_KEYS.join(', ')})`);
        o.keys = names as CostKey[];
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
      case '--time': {
        const t = val();
        if (t !== 'frozen' && t !== 'live') throw new CostUsageError(`--time is frozen or live, got '${t}'`);
        o.liveTime = t === 'live';
        break;
      }
      case '--viewport': { const v = val(); const m = /^(\d{3,5})x(\d{3,5})$/.exec(v); if (!m) throw new CostUsageError(`--viewport needs <width>x<height> (e.g. 1920x1080), got '${v}'`); o.viewport = { width: Number(m[1]), height: Number(m[2]) }; break; }
      case '--gpu-passes': o.gpuPasses = true; break;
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
 * The effect vector of one arm: every effect OFF except `key`, which is `on` (and the key's ARM_COMPANIONS, on in both arms). A full vector on purpose: an override cannot be cleared one key at a
 * time, and a leftover override of an earlier key would leak into this arm.
 */
export function armEffects(key: CostKey, on: boolean): GfxEffects {
  if (isPseudo(key)) return { ...NO_EFFECTS, ...(PSEUDO_KEYS[key] as PseudoKey).effects(on) };
  const base: GfxEffects = { ...NO_EFFECTS };
  for (const k of ARM_COMPANIONS[key] ?? []) base[k] = true; // a key that only acts on top of another is measured against that other alone (both arms carry it)
  return { ...base, [key]: on };
}

export { ARM_COMPANIONS };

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
export const switchEffectJs = (key: CostKey, on: boolean): string => `(() => {
  const g = window.__ac && window.__ac.gfx;
  if (!g) return { ok: false, why: 'window.__ac.gfx is missing' };
  g.setEffects(${JSON.stringify(armEffects(key, on))}, { persist: false });
  ${isPseudo(key) ? `${(PSEUDO_KEYS[key] as PseudoKey).hook(on)};` : ''}
  const s = g.get();
  return { ok: true, active: s.active, effects: s.effects };
})()`;

/** The page expression that reads the effects in force without changing anything (the check after a chunk). */
export const readEffectsJs = (): string => `(() => {
  const g = window.__ac && window.__ac.gfx; /* readEffects */
  if (!g) return { ok: false, why: 'window.__ac.gfx is missing' };
  const s = g.get();
  return { ok: true, active: s.active, effects: s.effects };
})()`;

/** Frames drawn per grade mode since the page loaded (the host's `gradeFrames` debug report, renderer/dreamweave/acgl2/gradeState.ts). */
export interface GradeCounts {
  none: number; inline: number; pending: number; failed: number; staged: number;
  /** What `beginFrame` ACTUALLY did (the host's `gradeDrawn` report, copied from Acgl2.gradeStats): frames drawn graded (twins bound and a picture size packed), twins bound with no size, plain programs. The five fields above are what the host frame decided; these are what was bound and packed, and a stale flag on a reused input shows only here. Absent on a build without the report. */
  drawnGraded?: number; drawnTwinsNoSize?: number; drawnPlain?: number;
}
const GRADE_MODES = ['none', 'inline', 'pending', 'failed', 'staged'] as const;

/** The page expression that reads the grade-mode frame counters (null on a build without the report: nothing is asserted then). */
export const readGradeFramesJs = (): string => `(() => {
  const t = window.__ac && window.__ac.gfxDebug;
  if (!t || typeof t.info !== 'function') return null;
  const i = t.info();
  return i && i.gradeFrames ? { ...i.gradeFrames, drawn: i.gradeDrawn ? { ...i.gradeDrawn } : null } : null;
})()`;

/** The counters of the page, or null when the build has no report. */
export async function readGradeFrames(page: BuildPage): Promise<GradeCounts | null> {
  const a = await page.evaluate(readGradeFramesJs()) as (Partial<GradeCounts> & { drawn?: { graded?: unknown; twinsNoSize?: unknown; plain?: unknown } | null }) | null;
  if (!a || typeof a !== 'object') return null;
  const out = {} as GradeCounts;
  for (const m of GRADE_MODES) { const v = a[m]; if (typeof v !== 'number') return null; out[m] = v; }
  const dr = a.drawn;
  if (dr && typeof dr.graded === 'number' && typeof dr.twinsNoSize === 'number' && typeof dr.plain === 'number') { out.drawnGraded = dr.graded; out.drawnTwinsNoSize = dr.twinsNoSize; out.drawnPlain = dr.plain; }
  return out;
}

export const diffGradeCounts = (a: GradeCounts, b: GradeCounts): GradeCounts => {
  const d: GradeCounts = { none: b.none - a.none, inline: b.inline - a.inline, pending: b.pending - a.pending, failed: b.failed - a.failed, staged: b.staged - a.staged };
  if (a.drawnGraded !== undefined && b.drawnGraded !== undefined) { d.drawnGraded = b.drawnGraded - a.drawnGraded; d.drawnTwinsNoSize = (b.drawnTwinsNoSize ?? 0) - (a.drawnTwinsNoSize ?? 0); d.drawnPlain = (b.drawnPlain ?? 0) - (a.drawnPlain ?? 0); }
  return d;
};
const sumGradeCounts = (c: GradeCounts): number => c.none + c.inline + c.pending + c.failed + c.staged;
export const gradeCountsText = (c: GradeCounts): string => {
  const modes = GRADE_MODES.filter((m) => c[m] !== 0).map((m) => `${m} ${c[m]}`).join(', ') || 'no frames';
  return c.drawnGraded === undefined ? modes : `${modes}; bound and packed: graded ${c.drawnGraded}, twins without a size ${c.drawnTwinsNoSize ?? 0}, plain ${c.drawnPlain ?? 0}`;
};

/**
 * What the grade key's frames must have been: the ON arm drew every frame inline (twins linked, the grade inside the programs: never pending, failed, or a chain stage), the OFF arm drew no
 * graded frame. Returns the reason it did not, or null. A null `d` (a build without the report) asserts nothing.
 */
export function gradeArmProblem(on: boolean, d: GradeCounts | null): string | null {
  if (d === null) return null;
  if (on) {
    if (!(d.inline > 0 && d.inline === sumGradeCounts(d))) return `the grade-on frames were not all inline (${gradeCountsText(d)}): the twin programs were pending, failed or staged`;
    // The decision said inline; what beginFrame bound and packed must say the same (every frame graded, none plain, none with twins and no size).
    if (d.drawnGraded !== undefined && (d.drawnGraded !== d.inline || (d.drawnTwinsNoSize ?? 0) !== 0 || (d.drawnPlain ?? 0) !== 0)) return `the grade-on frames were inline by decision but not all drawn graded (${gradeCountsText(d)})`;
    return null;
  }
  if (!(d.inline === 0 && d.pending === 0 && d.failed === 0)) return `the grade-off frames were graded or waiting on twins (${gradeCountsText(d)})`;
  // A stale flag on a reused input keeps the twins bound and the size packed: the decision says none while the frame is drawn graded.
  if (d.drawnGraded !== undefined && (d.drawnGraded !== 0 || (d.drawnTwinsNoSize ?? 0) !== 0)) return `the grade-off frames were decided plain but drawn through the twins (${gradeCountsText(d)})`;
  return null;
}

/** Page expression: whether the grass drew this frame, how many blades, and the compiled receiver flag (`acDebug.acgl2Info().grass`; `recv` is null on a build that does not report it). */
export const GRASS_DRAWING_JS = `(() => { const d = window.acDebug; const i = d && typeof d.acgl2Info === 'function' ? d.acgl2Info() : null; return i && i.grass ? { drawing: !!i.grass.drawing, instances: i.grass.instances | 0, failure: i.grass.failure ?? null, recv: typeof i.grass.recv === 'boolean' ? i.grass.recv : null } : null; })()`;
export interface GrassRead { drawing: boolean; instances: number; failure: string | null; recv: boolean | null }
/**
 * Why a read of the grass is not the arm that was asked for, or null when it is: the grass failed, is not drawing, the build does not report the compiled receiver flag, or the flag differs from `want`.
 * `want` null asks only that the grass draws. A frame can draw grass from the OLD programs while the replacement links, so drawing alone proves nothing about which set is timed.
 */
export function grassArmProblem(g: GrassRead | null, want: boolean | null): string | null {
  if (g === null) return 'the page has no acgl2Info().grass report';
  if (g.failure) return `the grass programs failed: ${g.failure}`;
  if (!(g.drawing && g.instances > 0)) return `the grass is not drawing (${JSON.stringify(g)})`;
  if (want === null) return null;
  if (g.recv === null) return 'the build does not report the compiled receiver flag (acgl2Info().grass.recv), so the arm cannot be verified';
  if (g.recv !== want) return `the compiled receiver flag is ${g.recv} but this arm asks for ${want}`;
  return null;
}
/**
 * Wait (bounded) until the grass draws with the compiled receiver flag the arm asks for; returns the ms waited and the flag seen. Throws at once on a failed grass program, and after `maxMs` with the
 * last mismatch: a chunk timed on the wrong set (or without grass) measures nothing.
 */
export async function waitGrassDrawing(page: BuildPage, wantRecv: boolean | null, maxMs = 30000, pollMs = 250): Promise<{ waitedMs: number; recv: boolean | null }> {
  const t0 = Date.now();
  for (;;) {
    const g = await page.evaluate(GRASS_DRAWING_JS) as GrassRead | null;
    if (g && g.failure) throw new Error(`the grass programs failed: ${g.failure}`);
    const bad = grassArmProblem(g, wantRecv);
    if (bad === null) return { waitedMs: Date.now() - t0, recv: g!.recv };
    if (Date.now() - t0 > maxMs) throw new Error(`the grass did not reach the asked state within ${maxMs} ms of the switch: ${bad}`);
    await page.waitForTimeout(pollMs);
  }
}

/**
 * After the grade is switched on: poll until frames draw inline (twins linked) with none pending or failed in the last poll interval, so the first timed chunk is graded. Throws on a failed
 * twin or when no inline frame comes within `maxMs`. Returns the ms waited, or null on a build without the report (nothing to wait for).
 */
export async function waitGradeInline(page: BuildPage, maxMs = 30000, pollMs = 250): Promise<number | null> {
  let last = await readGradeFrames(page);
  if (last === null) return null;
  let waited = 0;
  while (waited <= maxMs) {
    await page.waitForTimeout(pollMs);
    waited += pollMs;
    const cur = await readGradeFrames(page);
    if (cur === null) return null;
    const d = diffGradeCounts(last, cur);
    if (d.failed > 0) throw new Error(`grade twins failed to link (${gradeCountsText(d)}): the grade is not drawing inline`);
    if (d.inline > 0 && d.pending === 0 && d.failed === 0 && d.staged === 0) return waited;
    last = cur;
  }
  throw new Error(`grade twins were not ready after ${maxMs} ms (still no inline frames): a chunk timed now would not be graded`);
}

/** Throws unless the page answered with exactly the arm's vector in force and a non-classic preset active. */
export function checkSwitch(answer: unknown, key: CostKey, on: boolean): void {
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
export interface CostRecord { rep: number; arm: string; cpu: number[]; total: number[]; /** Per-pass GPU records of the measured frames (`--gpu-passes`). */ gpu?: GpuRec[]; /** The grade-mode frames this chunk (warm frames included) drew; null on a build without the report. */ frames?: GradeCounts | null }

export { tCritical975 };

/** Per-frame values of one column of one chunk: cpu, total, or sync = total - cpu (clamped at 0: a frame cannot finish before it returned). */
export function columnOf(r: CostRecord, c: CostColumn): number[] {
  if (c === 'cpu') return r.cpu;
  if (c === 'total') return r.total;
  return r.total.map((t, i) => Math.max(0, t - (r.cpu[i] ?? 0)));
}

export interface ArmStat { n: number; median: number; p95: number }
export interface ColumnStat {
  off: ArmStat; on: ArmStat;
  /** Paired per-rep change of the chunk MEANS (on minus off): mean, its standard error, the 95% half width, and the reps behind it. */
  delta: { mean: number; se: number; half: number; reps: number };
  /** The 95% interval excludes 0 AND |mean| is at least the tolerance. */
  moved: boolean;
  /** The whole 95% interval (mean +/- half width) sits inside the tolerance: a change of that size is ruled out. */
  resolved: boolean;
  /** Paired reps that would bring the half width down to the tolerance at this spread (t interval, true change taken as 0), more than the reps run; 0 when already resolved. */
  neededReps: number;
}

function armStat(records: readonly CostRecord[], arm: string, c: CostColumn): ArmStat {
  const v = records.filter((r) => r.arm === arm).flatMap((r) => columnOf(r, c));
  return { n: v.length, median: median(v) ?? NaN, p95: percentile(v, 95) ?? NaN };
}

/** Paired per-rep deltas of the chunk means (the page clock is quantized to 0.1 ms, which biases a median in a quiet column; a mean of 100 frames does not): reps that have both arms only. */
export function pairedDeltas(records: readonly CostRecord[], c: CostColumn): number[] {
  const by = new Map<number, { off?: number; on?: number }>();
  for (const r of records) {
    const v = columnOf(r, c);
    const m = v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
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
  // Resolved: the WHOLE 95% interval sits inside the bar, |mean| + half <= tolerance (a half width inside the bar is not enough when the mean is off zero).
  const resolved = n > 1 && Number.isFinite(half) && (toleranceMs <= 0 || Math.abs(mean) + half <= toleranceMs);
  // Reps at which the half width alone reaches the bar at this spread, searched with the same t critical value as `half` (assumes the true change is 0); always more than the reps run.
  let neededReps = 0;
  if (!resolved && sd >= 0 && toleranceMs > 0) { let nn = Math.max(n + 1, 2); while (tCritical975(nn - 1) * sd / Math.sqrt(nn) > toleranceMs && nn < 1_000_000) nn++; neededReps = nn; }
  return { off: armStat(records, ARM_OFF, c), on: armStat(records, ARM_ON, c), delta: { mean, se, half, reps: n }, moved, resolved, neededReps };
}

export interface PixelCheck {
  /** Pixels over the threshold between the on frame and its nearest off frame; null when the frames could not be read or compared. */
  n: number | null; share: number | null; threshold: number; w: number; h: number;
  /** The per-scene noise floor: the LARGEST count of pixels over the same threshold between any two of the off frames taken in the same task as the on frame. */
  floor: number | null;
  /** What `n` must exceed to read as a difference: 1.5 x floor + 0.1% of the pixels. */
  limit: number | null;
  /** Off frames behind the floor. */
  samples: number;
  /** The on frame differs from every off frame by more than the limit. */
  differs: boolean;
}

export interface CostResult {
  scene: string; key: string; reps: number; chunk: number;
  columns: Record<CostColumn, ColumnStat>;
  pixels: PixelCheck;
  /**
   * `difference`: a column moved or the pixels differ. `none`: nothing moved AND cpu and total resolve the tolerance. `inconclusive`: nothing moved but cpu or total has a 95% half width
   * wider than the tolerance, so a change of that size would not have shown. `locked`: both arms' totals sit on the same multiple of the page's measured refresh period (vsyncLock): the run
   * measured the display and nothing else; it is never judged.
   */
  reads: 'difference' | 'none' | 'inconclusive' | 'locked';
  /** Why it reads as it does. */
  why: string;
  /** How many times the frames were retaken because another character's login or logout effect may have been in them. */
  retakes: number;
  /** The kept frames may still hold such an effect (the retakes ran out): the pixel reading of this result is suspect. */
  flagged: boolean;
  /** The page's measured refresh period (ms), or null when it could not be measured ("refresh unknown": no lock check was possible). */
  refreshMs: number | null;
  /** The frames were timed at the page's frozen time (dt = 0) or at live time. */
  time: 'frozen' | 'live';
  /** The tolerance this result was judged against (ms). */
  toleranceMs: number;
  /** The compiled grass receiver flag each arm showed (`acgl2Info().grass.recv`), checked before and after every timed chunk; `chunks` is how many chunk checks passed. Absent for keys with no grass ask. */
  grassRecv?: { on: boolean | null; off: boolean | null; chunks: number };
  /** `--gpu-passes`: per-pass GPU ms of the off and on arms (median, p95 over the frames) and the paired change of the chunk means per pass and for the sum of the passes. */
  gpu?: { off: PassTable; on: PassTable; delta: Record<string, PairedStat> };
  /**
   * The grade key's proof that the timed frames were graded: per arm, the chunks measured and the grade-mode frames they drew (summed); `waitedMs` is how long the first switch on waited for the
   * twins; `pixelTask` the counts of the capture task. Undefined for other keys and for a build without the report.
   */
  grade?: { on: GradeCounts & { chunks: number }; off: GradeCounts & { chunks: number }; waitedMs: number | null; pixelTask: GradeCounts | null; /** Every recorded chunk's own counts (rep, arm). */ perChunk: Array<{ rep: number; arm: 'on' | 'off'; counts: GradeCounts }> };
}

/** Page expression: about 120 requestAnimationFrame deltas (ms), or what arrived in 6 s. Run once per scene BEFORE the twin is installed (the twin swaps rAF during a chunk). */
export const REFRESH_JS = `new Promise((resolve) => {
  const d = []; let last = null;
  const done = () => resolve(d);
  const step = (t) => { if (last !== null) d.push(t - last); last = t; if (d.length >= 120) done(); else requestAnimationFrame(step); };
  requestAnimationFrame(step);
  setTimeout(done, 6000);
})`;

/** The display refresh period (ms) from rAF deltas: their median, or null when fewer than 60 usable deltas arrived or the median is not a believable period (1 to 100 ms). */
export function refreshPeriodOf(deltas: unknown): number | null {
  if (!Array.isArray(deltas)) return null;
  const d = deltas.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0);
  if (d.length < 60) return null;
  const m = median(d);
  return m !== null && m >= 1 && m <= 100 ? m : null;
}

export async function measureRefreshPeriod(page: BuildPage): Promise<number | null> {
  try { return refreshPeriodOf(await page.evaluate(REFRESH_JS)); } catch { return null; }
}

/** How close (ms) both arms' total medians must sit to the same multiple of the refresh period, and to each other, to count as a lock. */
export const VSYNC_NEAR_MS = 0.15;

/**
 * Whether the measured totals are pinned to the display refresh interval. The chunk runs the game loop's frame synchronously (never waiting for a rAF), so a total that still
 * reads k refresh periods (k = 1..3) in BOTH arms, the arms within VSYNC_NEAR_MS of each other, means the present blocked on vsync: the sync column then holds the wait for the next vblank,
 * not GPU work. The period is the page's MEASURED one (refreshPeriodOf); with none (`periodMs` null) nothing is guessed from a table and the answer is null: the line says "refresh unknown".
 * Returns the reason, or null.
 */
export function vsyncLock(columns: Record<CostColumn, ColumnStat>, periodMs: number | null): string | null {
  if (periodMs === null) return null;
  const off = columns.total.off.median, on = columns.total.on.median;
  if (!Number.isFinite(off) || !Number.isFinite(on) || Math.abs(on - off) >= VSYNC_NEAR_MS) return null;
  for (const k of [1, 2, 3]) {
    if (Math.abs(off - k * periodMs) <= VSYNC_NEAR_MS && Math.abs(on - k * periodMs) <= VSYNC_NEAR_MS) {
      return `total sits on ${k} x the measured ${periodMs.toFixed(2)} ms refresh period in both arms (off ${off.toFixed(2)}, on ${on.toFixed(2)} ms): the run is vsync-locked and measured the display, not the effect`;
    }
  }
  return null;
}

export function readsOf(columns: Record<CostColumn, ColumnStat>, pixels: PixelCheck, toleranceMs = 0.1): { reads: 'difference' | 'none' | 'inconclusive'; why: string } {
  const moved = COST_COLUMNS.filter((c) => columns[c].moved);
  const why: string[] = [];
  if (moved.length) why.push(`${moved.join('/')} moved by more than the tolerance with the 95% interval off zero`);
  if (pixels.differs) why.push(`${pixels.n} pixels differ over ${pixels.threshold}/255 (noise floor ${pixels.floor} from ${pixels.samples} off frames, limit ${pixels.limit === null ? 'n/a' : pixels.limit.toFixed(0)})`);
  if (why.length) return { reads: 'difference', why: why.join('; ') };
  const unresolved = (['cpu', 'total'] as const).filter((c) => !columns[c].resolved);
  if (unresolved.length) {
    const parts = unresolved.map((c) => { const d = columns[c].delta; return `${c} |mean| ${Number.isFinite(d.mean) ? Math.abs(d.mean).toFixed(2) : 'n/a'} + half width ${Number.isFinite(d.half) ? d.half.toFixed(2) : 'n/a'} = ${Number.isFinite(d.half) ? (Math.abs(d.mean) + d.half).toFixed(2) : 'n/a'} ms${columns[c].neededReps > 0 ? ` (about ${columns[c].neededReps} reps to bring the half width to the bar if the true change is 0)` : ''}`; });
    return { reads: 'inconclusive', why: `no column moved, but ${parts.join(' and ')} is over the ${toleranceMs.toFixed(2)} ms bar: a change that size is not ruled out` };
  }
  return { reads: 'none', why: 'cpu and total: the whole 95% interval (|mean| + half width) is inside the bar, nothing moved, and the frames are within the noise floor' };
}

export interface Frame { w: number; h: number; b64: string }

/**
 * The pixel check of one key. `offs` are off frames and `on` the on frame, all taken in ONE page task (same clock, seed and camera pin). The floor is the largest pixel count over the threshold
 * between any two off frames (a measured per-scene noise level, from at least 4 samples); `n` is the on frame's count against its NEAREST off frame; the key differs only when n exceeds
 * 1.5 x floor + 0.1% of the pixels, so noise from the same distribution cannot read as a difference half the time.
 */
export function pixelCheck(offs: readonly Frame[], on: Frame, threshold: number): PixelCheck {
  const first = offs[0];
  const none: PixelCheck = { n: null, share: null, threshold, w: first?.w ?? on.w, h: first?.h ?? on.h, floor: null, limit: null, samples: offs.length, differs: false };
  if (!first || offs.some((f) => f.w !== first.w || f.h !== first.h) || on.w !== first.w || on.h !== first.h) return none;
  const buf = (f: Frame): Buffer => Buffer.from(f.b64, 'base64');
  let floor = 0;
  for (let i = 0; i < offs.length; i++) for (let j = i + 1; j < offs.length; j++) floor = Math.max(floor, diffThreshold(buf(offs[i]), buf(offs[j]), first.w, first.h, threshold).n);
  const ds = offs.map((f) => diffThreshold(buf(f), buf(on), first.w, first.h, threshold));
  const near = ds.reduce((a, b) => (b.n < a.n ? b : a));
  const limit = 1.5 * floor + 0.001 * first.w * first.h;
  return { n: near.n, share: near.share, threshold, w: first.w, h: first.h, floor, limit, samples: offs.length, differs: near.n > limit };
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

// ---- the run ------------------------------------------------------------------------------------------------------------------------

export interface CostRun { results: CostResult[]; stopped: string | null }

/** What runKeyCost needs from the options, besides the page: the run shape, the judging tolerance, the time mode and the page's measured refresh period. */
export type KeyCostOptions = Pick<CostOptions, 'reps' | 'chunk' | 'warm' | 'settleMs' | 'pixelThreshold' | 'toleranceMs'> & { gpuPasses?: boolean } & { liveTime?: boolean; refreshMs?: number | null };

/** The vectors of the one-task capture: off, on, then four more off (five off frames: ten pairs behind the per-scene noise floor). */
export const CAPTURE_PLAN: readonly boolean[] = [false, true, false, false, false, false];

/**
 * Every frame of a key's pixel check, in ONE page task (acgl2-ab-lib chunkTaskJs `captureSeq`): the clock, `Math.random` and the camera are pinned once for the whole task and the effect
 * vector is switched synchronously between grabs, so the frames differ by the vector alone (plus what the pins do not reach). The effects the page reports IN FORCE for each frame are checked
 * against the vector asked for, before AND after its warm frames; a mismatch (a shed, a preset change) throws.
 */
export async function captureSequence(page: BuildPage, key: CostKey, warm: number): Promise<{ offs: Frame[]; on: Frame }> {
  if (page.front) await page.front();
  const vecs = CAPTURE_PLAN.map((on) => armEffects(key, on));
  const r = await page.evaluate(chunkTaskJs(MEASURE_ARM, warm, 1, { liveTime: false, capture: true, captureSeq: vecs as unknown as Array<Record<string, boolean>> })) as { ok: boolean; why?: string; seq?: Array<{ w: number; h: number; b64: string; effects: Record<string, boolean>; effectsAfter: Record<string, boolean> }> };
  if (!r || !r.ok || !r.seq || r.seq.length !== vecs.length) throw new Error(`${key}: the capture task failed: ${r?.why ?? 'no frames came back'}`);
  r.seq.forEach((f, i) => {
    for (const [when, got] of [['at the switch', f.effects], ['after the warm frames', f.effectsAfter]] as const) {
      for (const k of EFFECT_KEYS) if (!!got?.[k] !== vecs[i][k]) throw new Error(`${key}: effects changed during the capture task (frame ${i}, ${when}): effect ${k} is ${String(got?.[k])} in force, wanted ${vecs[i][k]}`);
    }
  });
  const frames: Frame[] = r.seq.map((f) => ({ w: f.w, h: f.h, b64: f.b64 }));
  return { offs: frames.filter((_, i) => !CAPTURE_PLAN[i]), on: frames[CAPTURE_PLAN.indexOf(true)] };
}

/** Per-pass GPU of the off and on arms, and the paired per-rep change (on minus off) of each pass's chunk mean and of the per-frame sum. */
export function gpuOfRecords(records: readonly CostRecord[]): { off: PassTable; on: PassTable; delta: Record<string, PairedStat> } {
  const of = (arm: string): GpuRec[] => records.filter((r) => r.arm === arm).flatMap((r) => r.gpu ?? []);
  const off = passTable(of(ARM_OFF)), on = passTable(of(ARM_ON));
  const delta: Record<string, PairedStat> = {};
  for (const name of ['sum', ...orderPasses([...Object.keys(off.passes), ...Object.keys(on.passes)])]) {
    const reps = [...new Set(records.map((r) => r.rep))].sort((a, b) => a - b);
    const a: number[] = [], b: number[] = [];
    for (const rep of reps) {
      const x = records.find((r) => r.rep === rep && r.arm === ARM_OFF), y = records.find((r) => r.rep === rep && r.arm === ARM_ON);
      if (!x?.gpu || !y?.gpu) continue;
      const mx = chunkMean(x.gpu, name), my = chunkMean(y.gpu, name);
      if (Number.isFinite(mx) && Number.isFinite(my)) { a.push(mx); b.push(my); }
    }
    delta[name] = paired(a, b);
  }
  return { off, on, delta };
}

/**
 * One key at one scene on an open page: one warm rep (two settled chunks, never recorded: first-use builds and lazy allocations land there), then `reps` paired chunks (off and on alternating,
 * the order balanced by armOrder), each after a verified switch and verified again AFTER the chunk (a shed during the chunk throws), then the pixel check of one task (captureSequence).
 * `now` is the clock for the wall-clock ceiling. A page that fails (acgl2 failure, a switch that did not take) throws, naming the key and the arm.
 */
export async function runKeyCost(page: BuildPage, scene: string, key: CostKey, o: KeyCostOptions, deadline: number, now: () => number = Date.now, log: (s: string) => void = () => undefined): Promise<{ result: CostResult; stopped: string | null }> {
  const records: CostRecord[] = [];
  let stopped: string | null = null;
  let retakes = 0;
  let flagged = false;
  const liveTime = o.liveTime === true;
  const isGrade = key === 'grade';
  const isPseudoKey = isPseudo(key);
  let waitedMs: number | null = null;
  const recvSeen: { on: boolean | null; off: boolean | null; chunks: number } = { on: null, off: null, chunks: 0 };
  const sw = async (on: boolean): Promise<void> => {
    checkSwitch(await page.evaluate(switchEffectJs(key, on)), key, on);
    await page.waitForTimeout(o.settleMs);
    const ask = grassRecvAsk(key, on);
    if (ask !== null) { const w = await waitGrassDrawing(page, ask); waitedMs = (waitedMs ?? 0) + w.waitedMs; recvSeen[on ? 'on' : 'off'] = w.recv; } // a code-path switch compiles a replacement set while the old one keeps drawing: no chunk is timed until the grass draws with the compiled flag this arm asks for
    // The grade draws inside the scene programs once their twins have linked; a chunk timed before that would measure an ungraded frame. Wait for inline frames before any timed chunk.
    if (isGrade && on) { const w = await waitGradeInline(page); if (w !== null) waitedMs = (waitedMs ?? 0) + w; }
  };
  const armSum = (): GradeCounts & { chunks: number } => ({ none: 0, inline: 0, pending: 0, failed: 0, staged: 0, chunks: 0 });
  const gradeOn = armSum(); const gradeOff = armSum();
  let gradeSeen = false;
  for (let rep = 0; rep <= o.reps && !stopped; rep++) {
    for (const arm of armOrder(rep, ARMS)) {
      if (now() >= deadline) { stopped = `wall-clock budget spent at ${scene} ${key} rep ${rep} ${arm}`; break; }
      await sw(arm === ARM_ON);
      const f0 = isGrade ? await readGradeFrames(page) : null;
      const m = await measureChunk(page, 'candidate', { chunk: o.chunk, warm: o.warm, liveTime, driver: 'acgl2', ...(o.gpuPasses ? { gpuPass: 'passes' as const } : {}) });
      const f1 = isGrade ? await readGradeFrames(page) : null;
      const fd = f0 !== null && f1 !== null ? diffGradeCounts(f0, f1) : null;
      if (fd !== null) {
        const bad = gradeArmProblem(arm === ARM_ON, fd);
        if (bad !== null) throw new Error(`${scene} grade rep ${rep} ${arm === ARM_ON ? 'on' : 'off'} chunk: ${bad}`);
        const sum = arm === ARM_ON ? gradeOn : gradeOff;
        for (const k of GRADE_MODES) sum[k] += fd[k];
        if (fd.drawnGraded !== undefined) { sum.drawnGraded = (sum.drawnGraded ?? 0) + fd.drawnGraded; sum.drawnTwinsNoSize = (sum.drawnTwinsNoSize ?? 0) + (fd.drawnTwinsNoSize ?? 0); sum.drawnPlain = (sum.drawnPlain ?? 0) + (fd.drawnPlain ?? 0); }
        sum.chunks++; gradeSeen = true;
      }
      try { checkSwitch(await page.evaluate(readEffectsJs()), key, arm === ARM_ON); } catch (e) { throw new Error(`effects changed during the ${key}=${arm === ARM_ON} chunk at ${scene}: ${(e as Error).message}`); }
      const ask = grassRecvAsk(key, arm === ARM_ON);
      if (ask !== null) { // the flag is read again AFTER the chunk: a set that swapped mid-chunk (a late replacement) would have timed two different programs
        const bad = grassArmProblem(await page.evaluate(GRASS_DRAWING_JS) as GrassRead | null, ask);
        if (bad !== null) throw new Error(`${scene} ${key} rep ${rep} ${arm === ARM_ON ? 'on' : 'off'} chunk: ${bad}`);
        recvSeen.chunks++;
      }
      if (rep > 0) records.push({ rep, arm, cpu: m.cpu, total: m.total, frames: fd, ...(m.gpu ? { gpu: m.gpu } : {}) }); // rep 0 is the warm rep: not recorded
    }
    if (rep > 0 && rep % 6 === 0) log(`[gfx-ab] ${scene} ${key}: rep ${rep}/${o.reps}`);
  }
  // The pixel check: one task per attempt holds every frame (off, on, off x4), so a key that draws nothing reads zero pixels apart from the noise floor measured in that same task.
  let pixelTask: GradeCounts | null = null;
  let pixels: PixelCheck = { n: null, share: null, threshold: o.pixelThreshold, w: 0, h: 0, floor: null, limit: null, samples: 0, differs: false };
  if (!stopped && !isPseudoKey) { // a code-path switch has no pixel check here: the capture task only switches effect vectors (the GL smoke pins the pixels)
    // Another character on the shared server may log in or out beside the camera: its swirl is in the frames it is in and in no other. Nobody waits for the scene to be
    // empty (two jobs at one spot would wait on each other); instead each capture task is bracketed by a snapshot, and when a player object appeared or vanished or
    // the effect counts moved inside the window the task is retaken, at most MAX_RETAKES times. A set that still changed on the last try is kept and flagged. A player standing still is fine.
    for (let attempt = 0; ; attempt++) {
      if (isGrade) await sw(true); // twins linked (waitGradeInline) before the one-task capture, whose "on" frame must be a graded one
      await sw(false);
      const before = await page.evaluate(SNAP_JS) as Snap;
      const g0 = isGrade ? await readGradeFrames(page) : null;
      const { offs, on } = await captureSequence(page, key, o.warm);
      const g1 = isGrade ? await readGradeFrames(page) : null;
      const after = await page.evaluate(SNAP_JS) as Snap;
      pixels = pixelCheck(offs, on, o.pixelThreshold);
      if (g0 !== null && g1 !== null) {
        pixelTask = diffGradeCounts(g0, g1);
        if (pixelTask.drawnGraded !== undefined && pixelTask.drawnGraded !== pixelTask.inline) throw new Error(`${scene} grade pixel capture: ${pixelTask.inline} frames were decided inline but ${pixelTask.drawnGraded} were drawn graded (${gradeCountsText(pixelTask)}): a stale grade flag, so the off frames were graded too`);
        if (pixelTask.inline === 0 || pixelTask.pending > 0 || pixelTask.failed > 0) throw new Error(`${scene} grade pixel capture: the frames were not graded (${gradeCountsText(pixelTask)}): twins pending or failed`);
      }
      if (!snapChanged(before, after)) break;
      if (attempt >= MAX_RETAKES) { flagged = true; log(`[gfx-ab] ${scene} ${key}: another character's effect may still be in the kept frames (FLAGGED)`); break; }
      retakes++;
      log(`[gfx-ab] ${scene} ${key}: another character's login/logout effect may have been in the frames; retaking them (${retakes}/${MAX_RETAKES})`);
    }
  }
  await sw(false); // leave the page with the key off
  if (o.gpuPasses) await page.evaluate(`(() => { const gp = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.gpuPass; if (gp) gp.enable(false); return true; })()`); // the pixel check and later keys run with the timer off
  const columns = Object.fromEntries(COST_COLUMNS.map((c) => [c, columnStat(records, c, o.toleranceMs)])) as Record<CostColumn, ColumnStat>;
  const refreshMs = o.refreshMs ?? null;
  const read = readsOf(columns, pixels, o.toleranceMs);
  const lock = vsyncLock(columns, refreshMs);
  const reads: CostResult['reads'] = lock ? 'locked' : read.reads;
  const gpuPart = o.gpuPasses ? { gpu: gpuOfRecords(records) } : {};
  return { result: { ...gpuPart, scene, key, reps: columns.cpu.delta.reps, chunk: o.chunk, columns, pixels, reads, why: lock ?? read.why, retakes, flagged, refreshMs, time: liveTime ? 'live' : 'frozen', toleranceMs: o.toleranceMs, ...(recvSeen.chunks > 0 ? { grassRecv: recvSeen } : {}), ...(isGrade && gradeSeen ? { grade: { on: gradeOn, off: gradeOff, waitedMs, pixelTask, perChunk: records.filter((x) => x.frames).map((x) => ({ rep: x.rep, arm: x.arm === ARM_ON ? 'on' as const : 'off' as const, counts: x.frames as GradeCounts })) } } : {}) }, stopped };
}

// ---- controls and the report --------------------------------------------------------------------------------------------------------

const readLabel = (r: CostResult): string => (r.reads === 'locked' ? 'VSYNC-LOCKED' : r.reads === 'difference' ? 'DIFFERENCE' : r.reads === 'inconclusive' ? 'INCONCLUSIVE' : 'no difference');

/** The failures of the controls: a key expected to differ that does not read as a difference, a key expected to read none that does not (a difference, a lock, or INCONCLUSIVE: a negative control that cannot resolve the bar proves nothing), and a control never measured. */
export function controlFailures(results: readonly CostResult[], expectations: readonly Expectation[]): string[] {
  const out: string[] = [];
  for (const e of expectations) {
    const r = results.find((x) => x.key === e.key && x.scene === e.scene);
    if (!r) { out.push(`control ${e.key}@${e.scene} (${e.reads === 'diff' ? 'must differ' : 'must not differ'}) was not measured`); continue; }
    if (e.reads === 'diff' && r.reads !== 'difference') out.push(`positive control ${e.key}@${e.scene} read as ${readLabel(r)} (${r.why}): the harness cannot see a consumed key here`);
    if (e.reads === 'none' && r.reads !== 'none') out.push(`negative control ${e.key}@${e.scene} read as ${readLabel(r)} (${r.why}): ${r.reads === 'inconclusive' ? 'the run cannot resolve the bar, so a "no difference" here would prove nothing (raise --reps)' : 'the harness is not quiet enough to trust, or the key is consumed'}`);
  }
  return out;
}

const ms = (v: number): string => (Number.isFinite(v) ? v.toFixed(2) : 'n/a');
const signed = (v: number): string => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}` : 'n/a');

/** The PR-body line of one result: CPU, total and sync proxy, off then on, as median (p95), and the paired change with its 95% half width, the bar, the time mode, the refresh period, the pixel floor and the reading. */
/** `; GPU passes ...`: per-pass median ms off -> on and the paired change, only when the run timed the passes (`--gpu-passes`); the sum row first. Empty otherwise. */
export function gpuText(r: CostResult): string {
  const g = r.gpu;
  if (!g) return '';
  const part = (name: string, a: { median: number } | undefined, b: { median: number } | undefined): string => {
    const d = g.delta[name];
    return `${name} ${a ? ms(a.median) : '-'} -> ${b ? ms(b.median) : '-'} (${d && Number.isFinite(d.mean) ? `${signed(d.mean)} +/- ${ms(d.half)}` : 'n/a'})`;
  };
  const names = orderPasses([...Object.keys(g.off.passes), ...Object.keys(g.on.passes)]);
  return `; GPU passes, median ms off -> on (paired change +/- 95% half width): ${[part('sum', g.off.sum, g.on.sum), ...names.map((n) => part(n, g.off.passes[n], g.on.passes[n]))].join(', ')}`;
}

export function costLine(r: CostResult): string {
  const col = (name: string, c: ColumnStat): string => `${name} ${ms(c.off.median)} -> ${ms(c.on.median)} ms (${signed(c.delta.mean)} +/- ${ms(c.delta.half)}; p95 ${ms(c.off.p95)} -> ${ms(c.on.p95)})`;
  const px = r.pixels.n === null ? 'pixels not compared' : `${r.pixels.n} px over ${r.pixels.threshold}/255 (${((r.pixels.share ?? 0) * 100).toFixed(2)}%; noise floor ${r.pixels.floor} from ${r.pixels.samples} off frames, limit ${r.pixels.limit === null ? 'n/a' : r.pixels.limit.toFixed(0)})`;
  const verdict = r.reads === 'difference' ? 'DIFFERENCE' : r.reads === 'locked' ? 'VSYNC-LOCKED, NOT JUDGED' : r.reads === 'inconclusive' ? `INCONCLUSIVE (${r.why})` : 'no difference';
  const refresh = r.refreshMs === null ? 'refresh unknown' : `refresh ${ms(r.refreshMs)} ms`;
  return `${r.scene} ${r.key} on vs off, ${r.reps} paired reps x ${r.chunk} frames, time=${r.time}, bar ${ms(r.toleranceMs)} ms, ${refresh}: ${col('CPU', r.columns.cpu)}; ${col('total', r.columns.total)}; ${col('sync (GPU proxy)', r.columns.sync)}; ${px}${r.grassRecv ? `; compiled receiver flag: ON arm ${r.grassRecv.on ?? 'n/a (no grass)'}, OFF arm ${r.grassRecv.off ?? 'n/a (no grass)'}, verified before and after ${r.grassRecv.chunks} chunks` : ''}${r.grade ? `; twin state: ON ${r.grade.on.chunks} chunks drew ${gradeCountsText(r.grade.on)}, OFF ${r.grade.off.chunks} chunks drew ${gradeCountsText(r.grade.off)}, first wait ${r.grade.waitedMs ?? 'n/a'} ms, pixel task ${r.grade.pixelTask ? gradeCountsText(r.grade.pixelTask) : 'n/a'}` : ''}${gpuText(r)}${r.retakes > 0 ? `; ${r.retakes} retake(s) (another character's effect in view)` : ''}${r.flagged ? '; FLAGGED: another character\'s effect may be in the kept frames' : ''}; reads: ${verdict}`;
}

/**
 * The scenes of a cost run: per scene one `openScene`, then every key. A drawing buffer that is not the requested size (`BufferSizeError` from the opener) stops the run with that sentence in `run.stopped`
 * (exit 3 by `costExitCode`), keeps the results so far, and the caller still writes its JSON: it is never the exit-1 stack of a game that did not boot.
 */
export async function runCostScenes(run: CostRun, scenes: readonly string[], keys: readonly (CostKey)[], o: KeyCostOptions, openScene: (scene: string) => Promise<{ bp: BuildPage; refreshMs: number | null }>, deadline: number, now: () => number, log: (m: string) => void): Promise<void> {
  for (const scene of scenes) {
    if (run.stopped) break;
    log(`[gfx-ab] scene ${scene}`);
    let opened: { bp: BuildPage; refreshMs: number | null };
    try { opened = await openScene(scene); } catch (e) { if (e instanceof BufferSizeError) { log(`[gfx-ab] ${e.message}`); run.stopped = e.message; break; } throw e; }
    const { bp: page, refreshMs } = opened;
    try {
      for (const key of keys) {
        if (run.stopped) break;
        const r = await runKeyCost(page, scene, key, { ...o, refreshMs }, deadline, now, log);
        run.results.push(r.result);
        run.stopped = r.stopped;
        log(`[gfx-ab] ${scene} ${key}: ${r.result.reads}`);
      }
    } finally { await page.close().catch(() => undefined); }
  }
}

export function formatCostReport(run: CostRun, o: Pick<CostOptions, 'label' | 'expectations'>): string {
  const lines = [`gfx-ab cost ${o.label}: median (p95) ms per frame, off -> on; change = paired per-rep mean of the on-minus-off chunk means +/- its 95% half width; sync = total - CPU, a GPU proxy; total is serialized CPU + GPU, not player frame time; time=frozen frames exclude dt-driven work (particles, animation)`, ''];
  for (const r of run.results) lines.push(`- ${costLine(r)}`);
  const fails = controlFailures(run.results, o.expectations);
  lines.push('');
  for (const e of o.expectations) {
    const r = run.results.find((x) => x.key === e.key && x.scene === e.scene);
    lines.push(`control ${e.key}@${e.scene} (expect ${e.reads === 'diff' ? 'difference' : 'no difference'}): ${r ? readLabel(r) : 'not measured'}`);
  }
  lines.push(`retakes fired for another character's login/logout effect: ${run.results.reduce((n, r) => n + r.retakes, 0)} (flagged results: ${run.results.filter((r) => r.flagged).length} of ${run.results.length})`);
  if (run.stopped) lines.push(`STOPPED: ${run.stopped}`);
  for (const r of run.results) if (r.reads === 'locked') lines.push(`VSYNC-LOCKED: ${r.scene} ${r.key}: ${r.why}`);
  for (const r of run.results) if (r.reads === 'inconclusive') lines.push(`INCONCLUSIVE: ${r.scene} ${r.key}: ${r.why}`);
  for (const f of fails) lines.push(`CONTROL FAILED: ${f}`);
  return lines.join('\n');
}

/** Exit code of a cost run: 3 when a control failed (an inconclusive negative control included), a result was locked, or the run stopped early, else 0. */
export function costExitCode(run: CostRun, o: Pick<CostOptions, 'expectations'>): number {
  return run.stopped || run.results.some((r) => r.reads === 'locked') || controlFailures(run.results, o.expectations).length ? 3 : 0;
}
