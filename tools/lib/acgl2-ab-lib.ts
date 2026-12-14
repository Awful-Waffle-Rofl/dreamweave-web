/**
 * The vsync-free acgl2 A/B (tools/acgl2-ab-uncapped.ts): the pure parts, so tests/verify-acgl2-ab-uncapped.ts can pin them.
 *
 * Why it exists: the live page is locked to the display (60 fps), so perf-ablate's per-frame numbers cannot show a throughput or GPU
 * difference, and its GPU timer includes the idle wait. This runs the game loop's own frame back to back in ONE synchronous page
 * task (time, Math.random and the camera held still, like the pixel twin) and times every frame twice: CPU (the loop returns) and
 * total (after a 1x1 readPixels, which cannot return before the frame is finished). Arms are interleaved in chunks, rotated and
 * reversed per rep so position effects cancel, and the result is read as a PAIRED per-rep difference.
 */

/** What one arm sets before its chunk. `stopAfter` and `noPorted` are the acgl2 host's debug knobs (`__ac.acgl2.knobs`). */
export interface ArmSpec {
  readonly name: string;
  /** acgl2 switch (`acDebug.setAcgl2`). */
  readonly on: boolean;
  readonly stopAfter: 'none' | 'sky' | 'opaque' | 'main';
  readonly noPorted: boolean;
  /** The host-tax work switched back off (`knobs.keepShadowCasters`, `knobs.legacyPrepass`, `knobs.threeSky`): the frame as it was before it. */
  readonly legacy: boolean;
  /** The object feed walks every part of every object every frame (`knobs.objects.partWatch` false): the frame as it was before the part-state memo. */
  readonly noWatch?: boolean;
  /** `knobs.objects.dynFeed` (H4): 1 = compose only parts whose inputs changed, 2 = also pad the filing. */
  readonly dynFeed?: 1 | 2;
  /** `knobs.objects.listFix` (H12): reuse a static landscape part's visit result while the camera state is unchanged. */
  readonly listFix?: boolean;
  /** The world emitters stay on three (`knobs.particles` false): the frame as it was before A4.4c. */
  readonly noParticles?: boolean;
  /** The horizon ring stays on three (`knobs.horizon` false, `?acgl2horizon=0`): the frame as it was before M6. */
  readonly noHorizon?: boolean;
  /** The M6 sky takeover (`knobs.sky`, `?acgl2sky`): true = forced on for the loop, false = forced off (the gradient and the sky pre-pass on three), absent = the page's own value (the shipped default, ON since M6 step 3). */
  readonly sky?: boolean;
  /** The M6 lightweight sun shadow (`knobs.shadow`, `?acgl2shadow=1`): true = forced on for the loop, false = forced off, absent = the page's own value (the shipped default: unset, which is ON at the High tier). */
  readonly shadow?: boolean;
  /** With `sky` set: true forces the three Enhanced sky layer ports on, false forces them off (the stage arms, so they keep isolating their stage now that the layers default on), absent leaves the page's value. The ports are `knobs.skyClouds`, `skyDetail`, `skyVeil` (`?acgl2skyclouds`, `?acgl2skydetail`, `?acgl2skyveil`); all on, a High session is taken by acgl2 whole. Inert where those layers are off. */
  readonly skyLayers?: boolean;
  /** The executor's run-merging switches (`Acgl2.setExecutorOptions`): 'on' = coalesce and multidraw, 'off' = neither, 'default' = what the host built the instance with (`?acgl2exec`). */
  readonly exec: 'default' | 'off' | 'on';
  /** GPU bisect (H5): acgl2's draws run with RASTERIZER_DISCARD (`discard`) or a 1x1 scissor (`scissor`); see Acgl2Knobs.gpuProbe. */
  readonly gpuProbe?: 'discard' | 'scissor';
  /** `knobs.objects.detach` true (`?acgl2detach=1`): the host hides drawn objects' roots and the object batch leaves them out. */
  readonly detach?: boolean;
  /** `knobs.objects.batchSkip` forced true or false for the arm (`?acgl2batchskip`): the object batch leaves out the roots acgl2 drew. Absent: the host's default (on). */
  readonly batchSkip?: boolean;
  /** `knobs.objects.feedFx` forced true or false for the arm (`?acgl2feedfx`, M6): a server object part wider than the grid's cap is drawn by acgl2 (wide list). Absent: the host's default (on). */
  readonly feedFx?: boolean;
  /** `knobs.objects.batchEmpty` forced true or false for the arm (`?acgl2batchempty`): the object batch hides a BatchedMesh class while none of its instances is shown. Absent: the host's default. */
  readonly batchEmpty?: boolean;
  /** 30 Hz limb posing (`acDebug.setAnimQuantum`), forced for the arm. Absent: the page's value (default ON for every object but the own character). `false` is the old every-frame pose. Only meaningful with `--time live` (a frozen clock steps nothing). */
  readonly animQuantum?: boolean;
  /** H8: the keyframe pose blend off (`acDebug.setPoseBlend(false)`, the page's `?noPoseBlend`). */
  readonly noPoseBlend?: boolean;
  /** The gfx `shadows` effect forced OFF for the arm (`gfx.setEffects({ shadows: false }, { persist: false })`); the page's value is saved and put back when the chunk ends. Absent: the page's own value.
   * The restore writes the saved value as an override instead of clearing the override, because GfxSettings has no per-key clear (GfxSettings.ts:92, 129-135); that is fine for a throwaway A/B page. */
  readonly noShadow?: boolean;
  /** `knobs.keepShadowCasters` alone (without the other legacy knobs): three's shadow maps keep the roots acgl2 draws. Absent: the host's default. */
  readonly keepCasters?: boolean;
  /** `knobs.threeOff` (M6 step 5, `?acgl2threeoff=1`) forced on for the arm: three renders nothing in the world frame. The page's value is saved and put back when the chunk ends. Absent: the page's own value. */
  readonly threeOff?: boolean;
  readonly what: string;
}

/** Every arm the tool knows. `three` and `acgl2` are the A/B itself; the others split the acgl2 frame into stages. */
export const ARM_SPECS: readonly ArmSpec[] = [
  { name: 'three', on: false, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', what: 'three.js draws the whole frame (the baseline)' },
  { name: 'acgl2', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', what: 'the acgl2 frame as the page runs it: acgl2 alone draws the world (knobs.threeOff is on by default; the arm leaves the page\'s value alone)' },
  { name: 'acgl2-legacy', on: true, stopAfter: 'none', noPorted: false, legacy: true, exec: 'default', what: 'the acgl2 frame as it was before the host-tax work (full-scene sky pre-pass, shadow maps with the ported roots in them)' },
  { name: 'acgl2-nowatch', on: true, stopAfter: 'none', noPorted: false, legacy: false, noWatch: true, exec: 'default', what: 'the acgl2 frame with the object feed walking every part of every object each frame (no part-state memo)' },
  { name: 'acgl2-detach', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', detach: true, what: 'the acgl2 frame with the objects it draws detached from three (root hidden, left out of the object batch): hypothesis H2' },
  { name: 'acgl2-batchskip', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', batchSkip: true, what: 'the acgl2 frame with the object batch leaving out the objects acgl2 drew (no root detach): hypothesis H2b, the batch double draw' },
  { name: 'acgl2-nobatchskip', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', batchSkip: false, what: 'the acgl2 frame with the object batch NOT skipping what acgl2 drew (the double draw, as before the fix)' },
  { name: 'acgl2-nofeedfx', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', feedFx: false, what: 'the acgl2 frame with the wide-part draw OFF (?acgl2feedfx=0): three keeps drawing the parts the grid cannot hold (a Sky Rift decor disc); the baseline for the default, which draws them' },
  { name: 'acgl2-batchempty', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', batchEmpty: true, what: 'the acgl2 frame with the object batch hiding a class whose instances are all left out (no empty BatchedMesh draw): hypothesis H13' },
  { name: 'acgl2-nobatchempty', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', batchEmpty: false, what: 'the acgl2 frame with empty BatchedMesh classes still drawn (the baseline once batchempty defaults on)' },
  { name: 'acgl2-dynfeed', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', dynFeed: 1, what: 'the acgl2 frame with the dynamic band skipping the compose of parts whose entry, frame and cells did not change (?acgl2dynfeed=1)' },
  { name: 'acgl2-dynfeed2', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', dynFeed: 2, what: 'dynfeed plus per-part filing padded by 2 m, so an animating part is not re-filed while it stays inside its filed circle (?acgl2dynfeed=2)' },
  { name: 'acgl2-listfix', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', listFix: true, what: 'the acgl2 frame with static landscape parts reusing their last visit while the camera state is unchanged (?acgl2listfix=1, H12)' },
  { name: 'acgl2-nolistfix', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', listFix: false, what: 'the acgl2 frame with the list fix forced OFF (?acgl2listfix=0): the baseline for acgl2-listfix' },
  { name: 'acgl2-exec', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'on', what: 'the acgl2 frame with the executor run-merging switches on (coalesce and multidraw)' },
  { name: 'acgl2-noexec', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'off', what: 'the acgl2 frame with the executor run-merging switches off (the baseline once they default on)' },
  { name: 'opaque-discard', on: true, stopAfter: 'opaque', noPorted: false, legacy: false, sky: false, skyLayers: false, exec: 'default', gpuProbe: 'discard', what: 'opaque with RASTERIZER_DISCARD: acgl2 opaque vertex work only (opaque minus this = its fragment and ROP cost)' },
  { name: 'opaque-scissor', on: true, stopAfter: 'opaque', noPorted: false, legacy: false, sky: false, skyLayers: false, exec: 'default', gpuProbe: 'scissor', what: 'opaque with a 1x1 scissor: vertex, setup and clipping, almost no fragments' },
  { name: 'acgl2-discard', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', gpuProbe: 'discard', what: 'the whole acgl2 frame with acgl2 fragments discarded (three then shades more: no acgl2 depth for early-Z)' },
  { name: 'acgl2-noparticles', on: true, stopAfter: 'none', noPorted: false, legacy: false, noParticles: true, exec: 'default', what: 'the acgl2 frame with the world emitters drawn by three (`?acgl2particles=0`: the frame as it was before A4.4c)' },
  { name: 'acgl2-nohorizon', on: true, stopAfter: 'none', noPorted: false, legacy: false, noHorizon: true, exec: 'default', what: 'the acgl2 frame with the Enhanced horizon ring drawn by three (`?acgl2horizon=0`: the frame as it was before M6)' },
  { name: 'acgl2-nosky', on: true, stopAfter: 'none', noPorted: false, legacy: false, sky: false, exec: 'default', what: 'the acgl2 frame with the sky gradient and the sky pre-pass forced onto three (`knobs.sky` false; the three layer knobs keep the page value, ON by default)' },
  { name: 'acgl2-sky', on: true, stopAfter: 'none', noPorted: false, legacy: false, sky: true, skyLayers: true, exec: 'default', what: 'the acgl2 frame with the M6 sky takeover and the three layer ports forced on (the page default since M6 step 3, so this arm equals `acgl2` unless the page was opened with `=0`): the gradient drawn by acgl2 and the sky pre-pass a bare clear, while acgl2 draws the sky objects' },
  { name: 'acgl2-shadow', on: true, stopAfter: 'none', noPorted: false, legacy: false, shadow: true, exec: 'default', what: 'the acgl2 frame with the M6 lightweight sun shadow forced on (`?acgl2shadow=1`): acgl2 draws its near casters into three\'s near map and its land and mesh programs sample it' },
  { name: 'acgl2-noaq', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', animQuantum: false, what: 'the acgl2 frame with every object posed every frame (the pre-30 Hz behaviour; the plain acgl2 arm poses all but the own character at 30 Hz, retail update_object quantum; needs --time live)' },
  { name: 'three-noshadow', on: false, stopAfter: 'none', noPorted: false, legacy: false, noShadow: true, exec: 'default', what: 'three.js draws the whole frame with the gfx shadows effect off (three minus this = the shadow price on three)' },
  { name: 'acgl2-noshadow', on: true, stopAfter: 'none', noPorted: false, legacy: false, noShadow: true, exec: 'default', what: 'the acgl2 frame with the gfx shadows effect off (the baseline for acgl2-keepcasters)' },
  { name: 'acgl2-keepcasters', on: true, stopAfter: 'none', noPorted: false, legacy: false, keepCasters: true, exec: 'default', what: 'the acgl2 frame with `knobs.keepShadowCasters` alone: three shadow maps include the roots acgl2 draws (nothing else of acgl2-legacy changes)' },
  { name: 'acgl2-threeoff', on: true, stopAfter: 'none', noPorted: false, legacy: false, threeOff: true, exec: 'default', what: 'the acgl2 frame with three.js rendering NOTHING (`?acgl2threeoff=1`, M6 step 5): matrix walk, acgl2 clear, sky, world, no pre-pass, no main pass, no resolve, no object-batch walk' },
  { name: 'acgl2-threeoff-noshadow', on: true, stopAfter: 'none', noPorted: false, legacy: false, shadow: false, threeOff: true, exec: 'default', what: 'acgl2-threeoff with the sun shadow forced off (`?acgl2threeoff=1&acgl2shadow=0`): the shadow-off control for acgl2-threeoff, whose default is shadows on at High' },
  { name: 'sky', on: true, stopAfter: 'sky', noPorted: false, legacy: false, sky: false, skyLayers: false, exec: 'default', what: 'game loop plus the sky pre-pass only' },
  { name: 'opaque', on: true, stopAfter: 'opaque', noPorted: false, legacy: false, sky: false, skyLayers: false, exec: 'default', what: 'plus acgl2 opaque' },
  { name: 'main', on: true, stopAfter: 'main', noPorted: false, legacy: false, exec: 'default', what: 'plus three main pass (everything but acgl2 alpha)' },
  { name: 'nop', on: true, stopAfter: 'main', noPorted: true, legacy: false, exec: 'default', what: 'host split on, nothing ported: three draws it all (nop minus three = the split tax)' },
];

export const DEFAULT_ARMS: readonly string[] = ['three', 'acgl2', 'acgl2-legacy', 'sky', 'main', 'nop'];

export function armSpec(name: string): ArmSpec {
  const s = ARM_SPECS.find((a) => a.name === name);
  if (!s) throw new Error(`unknown arm '${name}' (known: ${ARM_SPECS.map((a) => a.name).join(', ')})`);
  return s;
}

/**
 * The arm order of one rep: a Williams design (a balanced Latin square). Over n consecutive reps (n = number of arms, even) every arm
 * sits in every position exactly once AND follows every other arm exactly once, so neither a drift within a rep nor what the previous
 * arm leaves behind (a warm GPU, a grown heap) can favour one arm. For an odd n the same square is run forward, then reversed, over
 * 2n reps. (A plain rotate-and-reverse looks balanced but locks parity: with 6 arms, arms 0, 2, 4 only ever run in even positions.)
 */
export function armOrder(rep: number, arms: readonly string[]): string[] {
  const n = arms.length;
  if (n <= 1) return [...arms];
  const row = rep % n;
  const seq: number[] = [0];
  for (let j = 1; j < n; j++) seq.push(j % 2 === 1 ? (j + 1) / 2 : n - j / 2);
  const order = seq.map((v) => arms[(v + row) % n]);
  const cycle = Math.floor(rep / n);
  return n % 2 === 1 && cycle % 2 === 1 ? order.reverse() : order;
}

/**
 * The reps a run must do for its arm order to stay balanced: `reps` rounded UP to a whole number of Williams squares (n reps for an even
 * arm count, 2n for an odd one). Over any other count some arms sit in some positions, or follow some arms, one time more than the rest.
 */
export function balancedReps(reps: number, n: number): number {
  if (n <= 1) return Math.max(1, Math.ceil(reps));
  const period = n % 2 === 0 ? n : 2 * n;
  return Math.max(1, Math.ceil(reps / period)) * period;
}

/** Throws at once on an unknown, repeated or missing arm name, so a typo costs nothing instead of a whole timed run. */
export function validateArms(names: readonly string[]): void {
  if (names.length === 0) throw new Error('no arms named');
  const seen = new Set<string>();
  for (const name of names) {
    armSpec(name);
    if (seen.has(name)) throw new Error(`arm '${name}' named twice`);
    seen.add(name);
  }
}

/** The wall-clock ceiling of a run in minutes when `--budget-min` is not given: 15 s per chunk, several times what a chunk takes. */
export function defaultBudgetMin(reps: number, nArms: number): number {
  return (reps * nArms * 15) / 60;
}

/** The time modes `--time` names, as the `liveTime` flag of each rep set to run: `frozen` -> [false], `live` -> [true], `both` -> [false, true]; null for anything else. */
export function timeModesOf(arg: string): boolean[] | null {
  return arg === 'both' ? [false, true] : arg === 'frozen' ? [false] : arg === 'live' ? [true] : null;
}

/** The wall-clock ceiling of a run that does one whole rep set per time mode: `budgetMin` is per mode, so it scales with the number of modes. */
export function budgetForModes(budgetMin: number, nModes: number): number {
  return budgetMin * Math.max(1, nModes);
}

/** True once a run that started `elapsedMs` ago has used up its `budgetMin` minutes (checked between chunks). */
export function budgetSpent(elapsedMs: number, budgetMin: number): boolean {
  return elapsedMs >= budgetMin * 60_000;
}

/** Live time's step per frame (ms): 60 fps. */
export const LIVE_FRAME_MS = 1000 / 60;

export interface ChunkOptions {
  /**
   * Live time: the page clock advances `LIVE_FRAME_MS` per frame (a synthetic clock carried across chunks in `window.__abSimEnd`, read by `performance.now`, `Date.now` and handed to the loop
   * as its frame time), so animation steps as it does in play. FrameClock keeps its last frame time, so a loop called with a constant time (0) steps nothing whatever the clock does. Default
   * (frozen): the clock is held still and the loop gets frame time 0, which repeats the frame exactly.
   */
  readonly liveTime?: boolean;
  /** Also read acgl2's per-frame upload and dynamic-band counters after each measured frame (`out.samples`); the timings of such a chunk are not to be used. */
  readonly sample?: boolean;
  /**
   * The threeOff frame proof: after the timed frames, the SAME frozen state is rendered with `knobs.threeOff` off (acgl2 with three) and on (acgl2 alone), and the two frames are compared
   * pixel by pixel (`out.frames`: both frames and a diff as PNG data URLs, the counts). The knob is put back to what it was. Needs an acgl2 arm.
   */
  readonly frames?: boolean;
  /**
   * Return right after the timed frames, before the pixel proofs (the hashes, the empty-batch and skip shots, the sky and horizon comparisons). A CPU profile of a chunk with the proofs in it
   * is mostly the tool's own readPixels, PNG encodes and extra renders; the profile arm sets this so its stacks are the game frames alone. The timings of such a chunk are the usual ones.
   */
  readonly timedOnly?: boolean;
  /**
   * The pixel twin's capture (tools/acgl2-verify-ab.ts --mode pixels): after the timed frames, render the SAME frozen state (clock, Math.random and camera pinned, as the timed frames) and read the whole drawing
   * buffer back (`out.capture`: width, height, base64 of the RGBA bytes in GL order, and `same` = two consecutive renders read byte-identical, the determinism control). The first render after the loop is
   * discarded (state settling), the second is the capture, the third the control. Needs `timedOnly`-style early return: the proofs below it are not run.
   */
  readonly capture?: boolean;
  /**
   * With `capture`: after the base capture, render the SAME frozen state twice more inside the same task, once with the pinned clock shifted by `NOISE_CLOCK_SHIFT_MS` and once with the Math.random stream seeded differently,
   * and report how many pixels each changed (`out.variants`: counts over the per-channel thresholds, no pixel data). Inside one task the world state is identical, so any difference is the clock's or the random stream's own reach
   * into the frame: the way to tell a time-driven shader or a random-driven effect from state that drifts between logins (tools/acgl2-verify-ab.ts --mode noise).
   */
  readonly variants?: boolean;
  /** With `capture`: the per-channel threshold of the repeat control's count (`out.capture.repeatOver`: pixels whose largest channel delta between the two consecutive renders of the frozen state exceeds it). Default 16. */
  readonly repeatThreshold?: number;
  /** Pin the frozen clock (performance.now) and wall clock (Date.now) to these values instead of the page's own readings at the task start (frozen time only). */
  readonly clockMs?: number;
  readonly dateMs?: number;
}

/** How far the clock variant shifts the pinned clock (ms): two minutes, enough to move any time-driven shader term by a whole period of the slow ones. */
export const NOISE_CLOCK_SHIFT_MS = 123_457;
/** Per-channel delta thresholds the in-page variant statistic counts over (a pixel counts when its largest RGBA channel delta exceeds the threshold). */
export const NOISE_THRESHOLDS: readonly number[] = [0, 4, 8, 16, 32, 64];

/** The page task: one chunk = `warm` unmeasured frames then `n` measured frames with `arm` set. Evaluated in the page; returns per-frame ms arrays. */
export function chunkTaskJs(arm: string, warm: number, n: number, opts: ChunkOptions = {}): string {
  const s = armSpec(arm);
  const repeatThr = opts.repeatThreshold ?? 16, variantsPx = opts.variants === true, clockPin = opts.clockMs, datePin = opts.dateMs;
  const liveTime = opts.liveTime === true, sample = opts.sample === true, frameProof = opts.frames === true, timedOnly = opts.timedOnly === true, capturePx = opts.capture === true;
  return `(() => {
  const on = ${JSON.stringify(s.on)}, stop = ${JSON.stringify(s.stopAfter)}, nop = ${JSON.stringify(s.noPorted)}, legacy = ${JSON.stringify(s.legacy)}, noWatch = ${JSON.stringify(s.noWatch === true)}, exec = ${JSON.stringify(s.exec)}, probe = ${JSON.stringify(s.gpuProbe ?? 'none')}, dynFeed = ${JSON.stringify(s.dynFeed ?? 0)}, listFix = ${JSON.stringify(s.listFix ?? null)}, liveTime = ${JSON.stringify(liveTime)}, sample = ${JSON.stringify(sample)}, noParticles = ${JSON.stringify(s.noParticles === true)}, noHorizon = ${JSON.stringify(s.noHorizon === true)}, sky = ${JSON.stringify(s.sky === undefined ? null : s.sky)}, skyLayers = ${JSON.stringify(s.skyLayers ?? null)}, shadow = ${JSON.stringify(s.shadow === undefined ? null : s.shadow)}, aq = ${JSON.stringify(s.animQuantum === undefined ? null : s.animQuantum)}, npb = ${JSON.stringify(s.noPoseBlend === true)}, detach = ${JSON.stringify(s.detach === true)}, batchSkip = ${JSON.stringify(s.batchSkip ?? null)}, batchEmpty = ${JSON.stringify(s.batchEmpty ?? null)}, feedFx = ${JSON.stringify(s.feedFx ?? null)}, noShadow = ${JSON.stringify(s.noShadow === true)}, keepCasters = ${JSON.stringify(s.keepCasters === true)}, threeOff = ${JSON.stringify(s.threeOff === true)}, frameProof = ${JSON.stringify(frameProof)};
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'no game loop hook' };
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const perf = window.performance, realNow = perf.now.bind(perf);
  const ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  // live: the synthetic clock never goes back across chunks (FrameClock keeps its latest time); frozen: the clock is held at its start
  const adv = ${liveTime ? LIVE_FRAME_MS : 0};
  const t0 = ${clockPin !== undefined && !liveTime ? String(clockPin) : 'null'} ?? (adv > 0 ? Math.max(realNow(), window.__abSimEnd || 0) : realNow()), d0 = ${datePin !== undefined && !liveTime ? String(datePin) : 'null'} ?? Date.now();
  let simNow = t0;
  let seed = 0, seedBase = 0x9e3779b9;
  const reseed = () => { seed = seedBase; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  const cam0 = sm.camera; let pin = null;
  const sync1 = new Uint8Array(4);
  const out = { ok: true, on, arm: ${JSON.stringify(arm)}, cpu: [], total: [], stats: null, info: null, enabledSeen: null, worldParticles: null, split: null, particles: null, samples: [], acc: { n: 0, cullMs: 0, submitMs: 0, draws: 0, glCalls: 0, partsTested: 0, partsDrawn: 0, triangles: 0 } };
  if (typeof dbg.setAcgl2 === 'function') dbg.setAcgl2(on);
  else if (on) return { ok: false, why: 'this build has no acgl2 (acDebug.setAcgl2 is missing)' };
  const gfxApi = ac.gfx || null;
  let shadowsWas = null;
  if (noShadow && (!gfxApi || !gfxApi.get || !gfxApi.setEffects)) return { ok: false, why: 'no ac.gfx effect api (cannot switch shadows off)' };
  const aqWas = typeof dbg.setAnimQuantum === 'function' ? dbg.setAnimQuantum() : null, pbWas = typeof dbg.setPoseBlend === 'function' ? dbg.setPoseBlend() : null;
  if (aq !== null && typeof dbg.setAnimQuantum !== 'function') return { ok: false, why: 'no acDebug.setAnimQuantum (build without ?animquantum support)' };
  if (aq !== null) dbg.setAnimQuantum(aq);
  if (typeof dbg.setPoseBlend === 'function') dbg.setPoseBlend(!npb);
  const inst = ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null;
  if (inst && on) {
    if (!window.__acgl2ExecDefault) window.__acgl2ExecDefault = { coalesce: inst.executor.options.coalesce, multidraw: inst.executor.options.multidraw };
    const want = exec === 'on' ? { coalesce: true, multidraw: true } : exec === 'off' ? { coalesce: false, multidraw: false } : window.__acgl2ExecDefault;
    inst.setExecutorOptions(want);
    if (want.multidraw) inst.finishPrograms();
  }
  if (ac.acgl2 && ac.acgl2.knobs) { ac.acgl2.knobs.stopAfter = stop; ac.acgl2.knobs.noPorted = nop; ac.acgl2.knobs.keepShadowCasters = legacy || keepCasters; ac.acgl2.knobs.legacyPrepass = legacy; ac.acgl2.knobs.threeSky = legacy; ac.acgl2.knobs.gpuProbe = probe; if (threeOff) { if (window.__acgl2ThreeOffDefault === undefined) window.__acgl2ThreeOffDefault = ac.acgl2.knobs.threeOff === true; ac.acgl2.knobs.threeOff = true; } ac.acgl2.knobs.particles = !noParticles; ac.acgl2.knobs.horizon = !noHorizon; if (sky !== null) { if (window.__acgl2SkyDefault === undefined) window.__acgl2SkyDefault = ac.acgl2.knobs.sky === true; ac.acgl2.knobs.sky = sky; if (skyLayers !== null) { const kl = ac.acgl2.knobs; if (window.__acgl2SkyLayersDefault === undefined) window.__acgl2SkyLayersDefault = [kl.skyClouds, kl.skyDetail, kl.skyVeil]; kl.skyClouds = skyLayers; kl.skyDetail = skyLayers; kl.skyVeil = skyLayers; } } if (shadow !== null) { if (window.__acgl2ShadowDefault === undefined) window.__acgl2ShadowDefault = ac.acgl2.knobs.shadow; ac.acgl2.knobs.shadow = shadow; } if (ac.acgl2.knobs.objects) { ac.acgl2.knobs.objects.partWatch = !noWatch; ac.acgl2.knobs.objects.dynFeed = dynFeed; if (listFix !== null) { window.__acgl2ListFixDefault = ac.acgl2.knobs.objects.listFix; ac.acgl2.knobs.objects.listFix = listFix; } ac.acgl2.knobs.objects.detach = detach; if (batchSkip !== null) { window.__acgl2BatchSkipDefault = ac.acgl2.knobs.objects.batchSkip; ac.acgl2.knobs.objects.batchSkip = batchSkip; } if (batchEmpty !== null) { window.__acgl2BatchEmptyDefault = ac.acgl2.knobs.objects.batchEmpty; ac.acgl2.knobs.objects.batchEmpty = batchEmpty; } if (feedFx !== null) { window.__acgl2FeedFxDefault = ac.acgl2.knobs.objects.feedFx; ac.acgl2.knobs.objects.feedFx = feedFx; } } }
  Object.defineProperty(perf, 'now', { value: () => simNow, configurable: true, writable: true }); Date.now = () => d0 + (simNow - t0);
  Math.random = seeded;
  try {
    if (noShadow) { shadowsWas = gfxApi.get().effects.shadows; gfxApi.setEffects({ shadows: false }, { persist: false }); }
    sm.render = function () {
      const c = sm.camera;
      if (c === cam0 && c.position && c.quaternion) {
        if (!pin) pin = { p: c.position.toArray(), q: c.quaternion.toArray(), s: c.scale.toArray() };
        else { c.position.fromArray(pin.p); c.quaternion.fromArray(pin.q); c.scale.fromArray(pin.s); c.updateMatrixWorld(true); }
      }
      return prevRender.apply(this, arguments);
    };
    const one = (measure) => {
      reseed();
      window.requestAnimationFrame = () => 0;
      const a = realNow();
      if (adv > 0) simNow += adv;
      try { T.loop(adv > 0 ? simNow : 0); } finally { window.requestAnimationFrame = realRaf; }
      const b = realNow();
      gl.finish();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sync1);
      const c = realNow();
      if (measure) {
        out.cpu.push(b - a); out.total.push(c - a);
        if (sample) {
          const sinst = ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null;
          const u = sinst && sinst.uploadStats, d = sinst && sinst.world && sinst.world.dyn && sinst.world.dyn.stats;
          if (u && d) out.samples.push([u.partBytes, u.partRuns, u.partFullUploads, d.posed, d.skipped, d.refiles, d.parts, d.objects]);
        }
        const st = ac.acgl2 && ac.acgl2.stats;
        if (st) { const q = out.acc; q.n++; q.cullMs += st.cullMs || 0; q.submitMs += st.submitMs || 0; q.draws += st.draws || 0; q.glCalls += st.glCalls || 0; q.partsTested += st.partsTested || 0; q.partsDrawn += st.partsDrawn || 0; q.triangles += st.triangles || 0; }
      }
    };
    gl.finish();
    for (let i = 0; i < ${warm}; i++) one(false);
    for (let i = 0; i < ${n}; i++) one(true);
    out.enabledSeen = ac.acgl2 ? ac.acgl2.enabled === true : null;
    out.worldParticles = ac.acgl2 && typeof ac.acgl2.worldParticles === 'function' ? ac.acgl2.worldParticles() : null;
    const di = on && ac.acgl2 && typeof ac.acgl2.debugInstance === 'function' ? ac.acgl2.debugInstance() : null;
    out.split = di && di.splitStats ? { ...di.splitStats } : null;
    const ps = di && di.particles && di.particles.stats ? di.particles.stats : null;
    out.particles = ps ? { emitters: ps.emitters, particles: ps.particles, instances: ps.instances, records: ps.records, culled: ps.culled, dropped: ps.dropped, grown: ps.grown } : null;
    out.stats = ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null;
    const ri = sm.renderer.info;
    const bs = window.__acObjectBatch ? window.__acObjectBatch.stats() : null;
    // Overlap probe: the roots acgl2 posed in its last object update (the newest DRAWN_FRAME stamp) and the batch parts still shown under them (a part both draw = drawn twice).
    let ov = null;
    if (window.__acObjectBatch && sm.scene) {
      const stamps = []; let max = -1;
      for (const root of sm.scene.children) { for (const sym of Object.getOwnPropertySymbols(root)) if (sym.description === 'acgl2DrawnFrame') { const v = root[sym]; stamps.push([root, v]); if (v > max) max = v; } }
      let drawnRoots = 0, rootsWithShown = 0, shownUnder = 0;
      if (out.enabledSeen) for (const [root, v] of stamps) if (v === max) { drawnRoots++; const n = window.__acObjectBatch.shownPartsUnder(root); if (n > 0) rootsWithShown++; shownUnder += n; }
      ov = { drawnRoots, rootsWithShown, shownUnder };
      // Orphans (review F2): meshes under an acgl2-drawn root with no part_N ancestor. acgl2 draws only the part_N nodes and the batch skip leaves the root's batch parts out, so these would be drawn by neither.
      const orphans = { roots: 0, meshes: 0, batched: 0, visible: 0, names: [] };
      if (out.enabledSeen) for (const [root, v] of stamps) if (v === max) {
        let any = false;
        root.traverse((o) => {
          if (!o.isMesh || /^particle/.test(o.name)) return;
          for (let p = o; p; p = p.parent) { if (/^part_/.test(p.name)) return; if (p === root) break; }
          any = true; orphans.meshes++;
          if (window.__acObjectBatch.isBatched(o)) orphans.batched++;
          if (o.visible) orphans.visible++;
          if (orphans.names.length < 8 && !orphans.names.includes(o.name || '(unnamed)')) orphans.names.push(o.name || '(unnamed)');
        });
        if (any) orphans.roots++;
      }
      ov.orphans = orphans;
    }
    if (${capturePx}) {
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const grab = () => { reseed(); window.requestAnimationFrame = () => 0; try { sm.render(); } finally { window.requestAnimationFrame = realRaf; } gl.finish(); const b = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, b); return b; };
      grab();
      const a = grab(), b = grab();
      let same = true; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { same = false; break; }
      let bin = ''; for (let i = 0; i < a.length; i += 0x8000) bin += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000));
      let repeatOver = 0; for (let i = 0; i < a.length; i += 4) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3])) > ${repeatThr}) repeatOver++;
      out.capture = { w, h, same, repeatOver, b64: btoa(bin) };
      if (${variantsPx}) {
        // Same task, same world state: only the clock (shifted) or the Math.random stream changes between these renders.
        const stat = (x) => { const ths = ${JSON.stringify(NOISE_THRESHOLDS)}, n = ths.map(() => 0); let maxD = 0; for (let i = 0; i < a.length; i += 4) { const d = Math.max(Math.abs(a[i] - x[i]), Math.abs(a[i + 1] - x[i + 1]), Math.abs(a[i + 2] - x[i + 2]), Math.abs(a[i + 3] - x[i + 3])); if (d > maxD) maxD = d; for (let k = 0; k < ths.length; k++) if (d > ths[k]) n[k]++; } return { thresholds: ths, n, maxD }; };
        simNow += ${NOISE_CLOCK_SHIFT_MS}; grab(); const bc = grab(); simNow -= ${NOISE_CLOCK_SHIFT_MS};
        seedBase = 0x2545f491; grab(); const bs2 = grab(); seedBase = 0x9e3779b9;
        out.variants = { w, h, clock: stat(bc), seed: stat(bs2) };
      }
      return out;
    }
    if (${timedOnly}) return out;
    { // Pixel hashes of ONE frozen game state (FNV-1a over the whole drawing buffer). The loop above moves the game on, so a hash taken after different chunks cannot be compared; here the loop is NOT run again, only the render, so
      // same / same2 are the determinism control (identical settings, must match) and skipOn / skipOff differ only in the object batch skip (must match if the skip changes no pixel).
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const fnv = (b) => { let hash = 0x811c9dc5 | 0; for (let i = 0; i < b.length; i++) { hash ^= b[i]; hash = Math.imul(hash, 0x01000193); } return (hash >>> 0).toString(16); };
      const shot = (buf) => {
        reseed(); window.requestAnimationFrame = () => 0;
        try { sm.render(); } finally { window.requestAnimationFrame = realRaf; }
        gl.finish(); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        return fnv(buf);
      };
      const mk = () => new Uint8Array(w * h * 4);
      ${EMPTY_PROOF_JS}
      const bSame = mk(), bSame2 = mk();
      shot(bSame2); // the first render after the loop differs from the rest (state settling): discard it
      const hs = { same: shot(bSame), same2: shot(bSame2), fxOn: null, fxOff: null, skipOn: null, skipOff: null, detach: null, emptyOn: null, emptyOff: null, emptyDiff: null, emptyCtl: null, emptyUnsettled: null, emptyShots: null, diff: null, png: null };
      const ko = ac.acgl2 && ac.acgl2.knobs ? ac.acgl2.knobs.objects : null;
      if (ko && out.enabledSeen) {
        const keep = ko.batchSkip, keepDetach = ko.detach, keepEmpty = ko.batchEmpty, bOn = mk(), bOff = mk(), bDet = mk();
        try {
          // H13: the same frozen state with the empty-batch hide off, on, then off again, each SETTLED before it is measured (EMPTY_PROOF_JS): a frame is a sample only once two
          // consecutive shots at the setting hash alike, because a single exact-pixel shot is sometimes a one-frame glitch (about 13k scattered pixels) that has nothing to do with the knob.
          // This runs BEFORE the skip and detach shots (a shot right after a detach toggle differs by a few pixels whatever batchEmpty says: roots re-hidden and re-shown carry state).
          ko.detach = false; ko.batchSkip = true;
          const ep = runEmptyProof(shot, (v) => { ko.batchEmpty = v; }, mk, w, h, ${EMPTY_PROOF_SETTLE_CAP});
          hs.emptyOff = ep.emptyOff; hs.emptyOn = ep.emptyOn; hs.emptyDiff = ep.emptyDiff; hs.emptyCtl = ep.emptyCtl; hs.emptyPixels = ep.emptyPixels; hs.emptyUnsettled = ep.unsettled; hs.emptyShots = ep.shots;
          ko.batchEmpty = keepEmpty;
          hs.skipOn = shot(bOn); ko.batchSkip = false; hs.skipOff = shot(bOff);
          ko.batchSkip = true; ko.detach = true; hs.detach = shot(bDet);
        } finally { ko.batchSkip = keep; ko.detach = keepDetach; ko.batchEmpty = keepEmpty; }
        // M6 (feedFx): the same frozen state with the wide-part draw ON and OFF. A flip reaches the feed one render late (the layer re-files at the next cull, the feed reads isFiled before it), so two renders settle each side first.
        const keepFx = ko.feedFx, bFx1 = mk(), bFx0 = mk(), bTmp = mk();
        try {
          ko.feedFx = true; shot(bTmp); shot(bTmp); hs.fxOn = shot(bFx1);
          ko.feedFx = false; shot(bTmp); shot(bTmp); hs.fxOff = shot(bFx0);
        } finally { ko.feedFx = keepFx; shot(bTmp); shot(bTmp); }
        // Screen footprints of the roots acgl2 drew (newest DRAWN_FRAME stamp): each part's geometry box, through the part's local matrix and the root's world matrix, projected, as one 2D rect per root, padded by 6 px. Part matrixWorld is stale for hidden parts, so it is not used.
        const rects = [];
        const V = sm.scene.position.constructor, cam = sm.camera;
        const stamped = []; let mx = -1;
        for (const root of sm.scene.children) for (const sym of Object.getOwnPropertySymbols(root)) if (sym.description === 'acgl2DrawnFrame') { stamped.push([root, root[sym]]); if (root[sym] > mx) mx = root[sym]; }
        for (const [root, st] of stamped) {
          if (st !== mx) continue;
          let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
          root.traverse((part) => {
            const g = part.geometry; if (!g) return;
            if (!g.boundingBox) g.computeBoundingBox();
            const bb = g.boundingBox; if (!bb) return;
            const m = part.matrix.clone();
            for (let p = part.parent; p && p !== root; p = p.parent) m.premultiply(p.matrix);
            m.premultiply(root.matrixWorld);
            for (let k = 0; k < 8; k++) {
              const v = new V(k & 1 ? bb.max.x : bb.min.x, k & 2 ? bb.max.y : bb.min.y, k & 4 ? bb.max.z : bb.min.z);
              v.applyMatrix4(m).project(cam);
              const sx = (v.x * 0.5 + 0.5) * w, sy = (v.y * 0.5 + 0.5) * h;
              if (sx < x0) x0 = sx; if (sx > x1) x1 = sx; if (sy < y0) y0 = sy; if (sy > y1) y1 = sy;
            }
          });
          if (x1 >= x0) rects.push([x0 - 6, y0 - 6, x1 + 6, y1 + 6]);
        }
        const inFoot = (x, y) => { for (const r of rects) if (x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]) return true; return false; };
        const cmp = (a, b) => {
          const mask = new Uint8Array(w * h); let n = 0, outside = 0, big = 0, maxd = 0, sr = 0, sg = 0, sb = 0, bx0 = 1e9, by0 = 1e9, bx1 = -1, by1 = -1;
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4;
            if (a[o] !== b[o] || a[o + 1] !== b[o + 1] || a[o + 2] !== b[o + 2]) {
              mask[y * w + x] = 1; n++;
              const dm = Math.max(Math.abs(a[o] - b[o]), Math.abs(a[o + 1] - b[o + 1]), Math.abs(a[o + 2] - b[o + 2]));
              if (dm > maxd) maxd = dm; if (dm > 8) big++; sr += a[o] - b[o]; sg += a[o + 1] - b[o + 1]; sb += a[o + 2] - b[o + 2];
              if (!inFoot(x, y)) outside++;
              if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
            }
          }
          return { n, outside, big, maxd, meanSigned: n ? [sr / n, sg / n, sb / n] : null, bbox: n ? [bx0, by0, bx1, by1] : null, mask };
        };
        const dOff = cmp(bOn, bOff), dDet = cmp(bOn, bDet), dFx = cmp(bFx1, bFx0), dSame = cmp(bSame, bSame2);
        const hpng = {};
        { // M6: the sky takeover (gradient sphere, sky objects and the three Enhanced layers by acgl2: the knob and the layer ports on) against three's (all off) in the SAME frozen state, beside the same / same2 noise control.
          // Localisation: each differing pixel is classed layer-covered (within 2 px of a pixel the sky-object group or the Veil root changes in three's own frame: a frame with both hidden against the knob-off frame) or not; a second pass repeats it with the Enhanced look steps off.
          const ks = ac.acgl2.knobs, keepS = [ks.sky, ks.skyClouds, ks.skyDetail, ks.skyVeil], gfxS = ac.gfx || null;
          const skyRoots = sm.scene.children.filter((o) => o.name === 'sky_objects' || o.name === 'dw_veil');
          const setSky = (on) => { ks.sky = on; ks.skyClouds = on; ks.skyDetail = on; ks.skyVeil = on; };
          const deltaS = (a, b) => { let n = 0, big = 0, max = 0; for (let i = 0; i < w * h * 4; i += 4) { const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])); if (d > 0) n++; if (d > 2) big++; if (d > max) max = d; } return { n, over2: big, max }; };
          const passS = () => {
            const bSOn = mk(), bSOff = mk(), bNoLay = mk();
            try {
              setSky(true); shot(bSOn); setSky(false); shot(bSOff);
              const kept = skyRoots.map((m) => m.visible); for (const m of skyRoots) m.visible = false; try { shot(bNoLay); } finally { skyRoots.forEach((m, i) => { m.visible = kept[i]; }); }
            } finally { ks.sky = keepS[0]; ks.skyClouds = keepS[1]; ks.skyDetail = keepS[2]; ks.skyVeil = keepS[3]; }
            const lay = new Uint8Array(w * h); let layPx = 0;
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4; if (bSOff[o] !== bNoLay[o] || bSOff[o + 1] !== bNoLay[o + 1] || bSOff[o + 2] !== bNoLay[o + 2]) { layPx++; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < h && xx >= 0 && xx < w) lay[yy * w + xx] = 1; } } }
            let n = 0, onLay = 0, offLay = 0, offOver2 = 0, offMax = 0, onMax = 0, bx0 = 1e9, by0 = 1e9, bx1 = -1, by1 = -1;
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
              const o = (y * w + x) * 4, d = Math.max(Math.abs(bSOn[o] - bSOff[o]), Math.abs(bSOn[o + 1] - bSOff[o + 1]), Math.abs(bSOn[o + 2] - bSOff[o + 2]));
              if (d === 0) continue;
              n++; if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
              if (lay[y * w + x]) { onLay++; if (d > onMax) onMax = d; } else { offLay++; if (d > 2) offOver2++; if (d > offMax) offMax = d; }
            }
            return { onVsOff: deltaS(bSOn, bSOff), cls: { n, onLayers: onLay, offLayers: offLay, offLayersOver2: offOver2, offLayersMax: offMax, onLayersMax: onMax, layerPx: layPx, bbox: n ? [bx0, by0, bx1, by1] : null } };
          };
          const firstS = passS();
          let sn = firstS.onVsOff.n, sbig = firstS.onVsOff.over2, smax = firstS.onVsOff.max, nn = 0, nmax = 0;
          for (let i = 0; i < w * h * 4; i += 4) { const e = Math.max(Math.abs(bSame[i] - bSame2[i]), Math.abs(bSame[i + 1] - bSame2[i + 1]), Math.abs(bSame[i + 2] - bSame2[i + 2])); if (e > 0) { nn++; if (e > nmax) nmax = e; } }
          hs.sky = { onVsOff: { n: sn, over2: sbig, max: smax }, noise: { n: nn, max: nmax }, bbox: firstS.cls.bbox, cls: firstS.cls, w, h };
          if (!window.__abSkyLocalised && gfxS && gfxS.get && gfxS.setEffects) { // once per page: the pass with the Enhanced look steps off
            window.__abSkyLocalised = true;
            const eff = gfxS.get().effects, prev = { hemi: eff.hemi, grade: eff.grade, lights: eff.lights, smoothing: eff.smoothing };
            try { gfxS.setEffects({ hemi: false, grade: false, lights: false, smoothing: false }, { persist: false }); shot(mk()); shot(mk()); const off = passS(); hs.sky.looksOff = { onVsOff: off.onVsOff, cls: off.cls }; } finally { gfxS.setEffects(prev, { persist: false }); shot(mk()); shot(mk()); }
          }
        }
        { // M6: the horizon ring drawn by acgl2 (knob on) against by three (knob off) in the SAME frozen state, beside the same / same2 noise control (same two buffers, rendered twice with identical settings).
          // Localisation: each differing pixel is classed ring-covered (within 2 px of a pixel the three ring changes: a frame with every ring sector invisible against the knob-off frame) or not; a second pass repeats it with the Enhanced look steps off.
          const kh = ac.acgl2.knobs, keepH = kh.horizon, gfx = ac.gfx || null;
          const ringRoot = sm.scene.children.find((o) => o.name === 'dw-horizon-ring') || null;
          const ringMeshes = ringRoot ? ringRoot.children.slice() : [];
          const delta = (a, b) => { let n = 0, big = 0, max = 0; for (let i = 0; i < w * h * 4; i += 4) { const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])); if (d > 0) n++; if (d > 2) big++; if (d > max) max = d; } return { n, over2: big, max }; };
          const pass = () => {
            const bHOn = mk(), bHOff = mk(), bNo = mk();
            try { kh.horizon = true; shot(bHOn); kh.horizon = false; shot(bHOff); const kept = ringMeshes.map((m) => m.visible); for (const m of ringMeshes) m.visible = false; try { shot(bNo); } finally { ringMeshes.forEach((m, i) => { m.visible = kept[i]; }); } } finally { kh.horizon = keepH; }
            const ring = new Uint8Array(w * h); let ringPx = 0;
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4; if (bHOff[o] !== bNo[o] || bHOff[o + 1] !== bNo[o + 1] || bHOff[o + 2] !== bNo[o + 2]) { ringPx++; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < h && xx >= 0 && xx < w) ring[yy * w + xx] = 1; } } }
            const code = new Uint8Array(w * h); let n = 0, onRing = 0, offRing = 0, offOver2 = 0, offMax = 0, onMax = 0, bx0 = 1e9, by0 = 1e9, bx1 = -1, by1 = -1, ox0 = 1e9, oy0 = 1e9, ox1 = -1, oy1 = -1;
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
              const o = (y * w + x) * 4, d = Math.max(Math.abs(bHOn[o] - bHOff[o]), Math.abs(bHOn[o + 1] - bHOff[o + 1]), Math.abs(bHOn[o + 2] - bHOff[o + 2]));
              if (d === 0) continue;
              n++; if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
              if (ring[y * w + x]) { onRing++; code[y * w + x] = 1; if (d > onMax) onMax = d; } else { offRing++; code[y * w + x] = 2; if (d > 2) offOver2++; if (d > offMax) offMax = d; if (x < ox0) ox0 = x; if (x > ox1) ox1 = x; if (y < oy0) oy0 = y; if (y > oy1) oy1 = y; }
            }
            return { res: { n, onRing, offRing, offRingOver2: offOver2, offRingMax: offMax, onRingMax: onMax, ringPx, bbox: n ? [bx0, by0, bx1, by1] : null, bboxOffRing: offRing ? [ox0, oy0, ox1, oy1] : null }, d: delta(bHOn, bHOff), code, base: bHOn };
          };
          const png = (r) => {
            const c = document.createElement('canvas'); c.width = w; c.height = h;
            const cx = c.getContext('2d'), img = cx.createImageData(w, h);
            for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4, t = ((h - 1 - y) * w + x) * 4, k = r.code[y * w + x]; img.data[t] = k === 1 ? 255 : k === 2 ? 255 : r.base[o] >> 2; img.data[t + 1] = k === 1 ? 0 : k === 2 ? 255 : r.base[o + 1] >> 2; img.data[t + 2] = k ? 0 : r.base[o + 2] >> 2; img.data[t + 3] = 255; }
            cx.putImageData(img, 0, 0);
            return c.toDataURL('image/png');
          };
          const first = pass();
          hs.horizon = { onVsOff: first.d, noise: delta(bSame, bSame2), w, h, cls: first.res };
          if (!noHorizon && !window.__abHorizonLocalised) { // once per page: the diff PNG (red = on the ring, yellow = off it) and the pass with the Enhanced look steps off
            window.__abHorizonLocalised = true;
            hpng.horizon = png(first);
            if (gfx && gfx.get && gfx.setEffects) {
              const eff = gfx.get().effects, prev = { hemi: eff.hemi, grade: eff.grade, lights: eff.lights, smoothing: eff.smoothing };
              try { gfx.setEffects({ hemi: false, grade: false, lights: false, smoothing: false }, { persist: false }); shot(mk()); shot(mk()); const off = pass(); hs.horizon.looksOff = { onVsOff: off.d, cls: off.res }; hpng.horizonLooksOff = png(off); } finally { gfx.setEffects(prev, { persist: false }); shot(mk()); shot(mk()); }
            }
          }
        }
        const toPng = (base, d) => {
          const c = document.createElement('canvas'); c.width = w; c.height = h;
          const cx = c.getContext('2d'), img = cx.createImageData(w, h);
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const o = (y * w + x) * 4, t = ((h - 1 - y) * w + x) * 4, hit = d.mask[y * w + x] === 1;
            img.data[t] = hit ? 255 : base[o] >> 2; img.data[t + 1] = hit ? 0 : base[o + 1] >> 2; img.data[t + 2] = hit ? 0 : base[o + 2] >> 2; img.data[t + 3] = 255;
          }
          cx.putImageData(img, 0, 0);
          return c.toDataURL('image/png');
        };
        hs.diff = { w, h, footprints: rects.length, stampedRoots: stamped.length, drawnRoots: stamped.filter((e) => e[1] === mx).length, skipOnVsOff: { n: dOff.n, outside: dOff.outside, bbox: dOff.bbox }, skipOnVsDetach: { n: dDet.n, outside: dDet.outside, bbox: dDet.bbox }, fxOnVsOff: { n: dFx.n, outside: dFx.outside, big: dFx.big, maxd: dFx.maxd, meanSigned: dFx.meanSigned, bbox: dFx.bbox }, sameVsSame2: { n: dSame.n, big: dSame.big, maxd: dSame.maxd } };
        hs.png = Object.assign({ skipOnVsOff: toPng(bOn, dOff), skipOnVsDetach: toPng(bOn, dDet), fxOnVsOff: toPng(bFx1, dFx) }, hpng);
      }
      if (frameProof && out.enabledSeen && ac.acgl2 && ac.acgl2.knobs) {
        // M6 step 5: one frozen state, rendered with three in the frame (threeOff off) and without it (on), each after two discarded renders so the first-frame settling is out of the sample. The knob is put back.
        const kn = ac.acgl2.knobs, keepTo = kn.threeOff;
        const bW = mk(), bO = mk(), proof = { knobOff: null, knobOn: null, callsOff: null, callsOn: null };
        // Count renderer.render calls itself (info.render.calls is reset at the top of a threeOff frame, so it cannot see a render leaked from a pipeline hook); the wrap is put back in the same finally as the knob.
        const rr = sm.renderer, realRender = rr.render;
        let rc = 0;
        rr.render = function () { rc++; return realRender.apply(this, arguments); };
        try {
          kn.threeOff = false; rc = 0; shot(mk()); shot(mk()); shot(bW);
          proof.knobOff = kn.threeOff === true; proof.callsOff = rc;
          kn.threeOff = true; rc = 0; shot(mk()); shot(mk()); shot(bO);
          proof.knobOn = kn.threeOff === true; proof.callsOn = rc;
        } finally { rr.render = realRender; kn.threeOff = keepTo; }
        const mkPng = (fill) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const cx = c.getContext('2d'), img = cx.createImageData(w, h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4, t = ((h - 1 - y) * w + x) * 4, v = fill(o, y * w + x); img.data[t] = v[0]; img.data[t + 1] = v[1]; img.data[t + 2] = v[2]; img.data[t + 3] = 255; } cx.putImageData(img, 0, 0); return c.toDataURL('image/png'); };
        let nDiff = 0, nBig = 0, maxd = 0, sum = 0;
        const dmap = new Uint8Array(w * h);
        for (let i = 0; i < w * h; i++) { const o = i * 4, d = Math.max(Math.abs(bW[o] - bO[o]), Math.abs(bW[o + 1] - bO[o + 1]), Math.abs(bW[o + 2] - bO[o + 2])); dmap[i] = d; if (d > 0) { nDiff++; sum += d; if (d > 8) nBig++; if (d > maxd) maxd = d; } }
        out.frames = { w, h, pixels: w * h, knobOff: proof.knobOff, knobOn: proof.knobOn, threeCallsOff: proof.callsOff, threeCallsOn: proof.callsOn, nDiff, nBig, maxd, meanAbs: sum / (w * h), withThree: mkPng((o) => [bW[o], bW[o + 1], bW[o + 2]]), threeOff: mkPng((o) => [bO[o], bO[o + 1], bO[o + 2]]), diff: mkPng((o, i) => (dmap[i] > 8 ? [255, 0, 0] : dmap[i] > 0 ? [255, 160, 0] : [bO[o] >> 2, bO[o + 1] >> 2, bO[o + 2] >> 2])) };
      }
      out.hash = hs;
    }
    out.info = { overlap: ov, calls: ri.render.calls, triangles: ri.render.triangles, programs: ri.programs ? ri.programs.length : null, batchedVisible: bs ? bs.batchedVisible : null, batched: bs ? bs.batched : null, acglDraws: out.stats ? out.stats.draws : null };
  } finally {
    if (typeof shadowsWas === 'boolean') gfxApi.setEffects({ shadows: shadowsWas }, { persist: false });
    if (typeof dbg.setAnimQuantum === 'function' && aqWas !== null) dbg.setAnimQuantum(aqWas);
    if (typeof dbg.setPoseBlend === 'function' && pbWas !== null) dbg.setPoseBlend(pbWas);
    if (inst && window.__acgl2ExecDefault) inst.setExecutorOptions(window.__acgl2ExecDefault);
    if (ac.acgl2 && ac.acgl2.knobs) { ac.acgl2.knobs.stopAfter = 'none'; ac.acgl2.knobs.noPorted = false; ac.acgl2.knobs.keepShadowCasters = false; ac.acgl2.knobs.legacyPrepass = false; ac.acgl2.knobs.threeSky = false; ac.acgl2.knobs.gpuProbe = 'none'; if (window.__acgl2ThreeOffDefault !== undefined) { ac.acgl2.knobs.threeOff = window.__acgl2ThreeOffDefault; window.__acgl2ThreeOffDefault = undefined; } ac.acgl2.knobs.particles = true; ac.acgl2.knobs.horizon = true; if (window.__acgl2SkyDefault !== undefined) { ac.acgl2.knobs.sky = window.__acgl2SkyDefault; window.__acgl2SkyDefault = undefined; } if (window.__acgl2SkyLayersDefault !== undefined) { const kl = ac.acgl2.knobs, d0 = window.__acgl2SkyLayersDefault; kl.skyClouds = d0[0]; kl.skyDetail = d0[1]; kl.skyVeil = d0[2]; window.__acgl2SkyLayersDefault = undefined; } if (window.__acgl2ShadowDefault !== undefined) { ac.acgl2.knobs.shadow = window.__acgl2ShadowDefault; window.__acgl2ShadowDefault = undefined; } if (ac.acgl2.knobs.objects) { ac.acgl2.knobs.objects.partWatch = true; ac.acgl2.knobs.objects.dynFeed = 0; if (window.__acgl2ListFixDefault !== undefined) { ac.acgl2.knobs.objects.listFix = window.__acgl2ListFixDefault; window.__acgl2ListFixDefault = undefined; } ac.acgl2.knobs.objects.detach = false; if (window.__acgl2BatchSkipDefault !== undefined) { ac.acgl2.knobs.objects.batchSkip = window.__acgl2BatchSkipDefault; window.__acgl2BatchSkipDefault = undefined; } if (window.__acgl2BatchEmptyDefault !== undefined) { ac.acgl2.knobs.objects.batchEmpty = window.__acgl2BatchEmptyDefault; window.__acgl2BatchEmptyDefault = undefined; } if (window.__acgl2FeedFxDefault !== undefined) { ac.acgl2.knobs.objects.feedFx = window.__acgl2FeedFxDefault; window.__acgl2FeedFxDefault = undefined; } } }
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    if (adv > 0) window.__abSimEnd = simNow;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom; window.requestAnimationFrame = realRaf;
  }
  return out;
})()`;
}

/** How many shots the empty-batch proof takes at one setting before it gives up on settling (the setting is then reported `unsettled`, not judged). */
export const EMPTY_PROOF_SETTLE_CAP = 10;

/**
 * The page-side core of the empty-batch pixel proof, inlined into `chunkTaskJs` and run on its own by the tests with a stubbed `shot`. `shot(buf)` renders one frame into `buf` and returns its hash;
 * `setEmpty(v)` flips the knob. Each of the three settings (off, on, off again) is SETTLED: shots repeat until two consecutive hashes match (at most `cap`), and the settled frame is the sample.
 * A single frame is sometimes a one-frame glitch (about 1% of the pixels, scattered, also seen between settings the knob does not touch), so a single-shot compare failed on noise.
 * Limit (the old proof had it too): a hide that first shows on the third frame or later after the flip is not seen, because settling stops at the first two matching frames.
 * A setting that does not settle in `cap` shots makes the whole proof `unsettled` (counted, diff and ctl null): that is information, never a verdict. No backticks here: the text sits inside the page task.
 */
export const EMPTY_PROOF_JS = `const runEmptyProof = (shot, setEmpty, mk, w, h, cap) => {
        const settle = (buf) => { let prev = null, n = 0; while (n < cap) { const hh = shot(buf); n++; if (hh === prev) return { hash: hh, ok: true, shots: n }; prev = hh; } return { hash: prev, ok: false, shots: n }; };
        const ndiff = (a, b) => { let n = 0; for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++; return n; };
        const bOff = mk(), bOn = mk(), bCtl = mk();
        setEmpty(false); const off = settle(bOff);
        setEmpty(true); const on = settle(bOn);
        setEmpty(false); const ctl = settle(bCtl);
        const unsettled = (off.ok ? 0 : 1) + (on.ok ? 0 : 1) + (ctl.ok ? 0 : 1);
        return { emptyOff: off.hash, emptyOn: on.hash, emptyDiff: unsettled > 0 ? null : ndiff(bOn, bOff), emptyCtl: unsettled > 0 ? null : ndiff(bCtl, bOff), emptyPixels: w * h, unsettled, shots: off.shots + on.shots + ctl.shots };
      };`;

/** What the frozen-state pixel proof of one chunk reports for the empty-batch hide (`hash.emptyDiff` / `hash.emptyCtl`); null when the chunk did not run it (the three arm). */
export interface EmptyProofRecord { rep: number; arm: string; emptyDiff: number | null | undefined; emptyCtl: number | null | undefined; /** The frame's pixel count (w * h): the absolute floor is EMPTY_PROOF_FLOOR_FRACTION of it; absent = no floor. */ pixels?: number | null; /** How many of the three settings did not settle (0 = all did); above 0 the chunk is not judged. */ unsettled?: number | null }
/** The absolute floor of the empty-batch proof: 0.001% of the frame's pixels (single exact-pixel samples differ by a few pixels on noise alone). */
export const EMPTY_PROOF_FLOOR_FRACTION = 1e-5;

/**
 * The empty-batch hide is pixel-neutral by construction (a draw of no instance writes no pixel), so a SETTLED frame with the hide on may differ from the settled frame with it off
 * by no more than settled frames at one setting differ from each other: `emptyDiff <= max(emptyCtl, floor)`, where `emptyCtl` is the settled off frame taken after the on frame against the first one,
 * and the floor is 0.001% of the frame's pixels (`pixels`; none when absent). A record that breaks that is a bug to explain. A chunk where a setting did not settle (`unsettled` above 0) is counted
 * under `unsettled` and not judged: the frame was never stable, so a mismatch proves nothing about the knob. Records without both numbers (the three arm, an arm whose acgl2 was off) are not checked.
 * Returns how many were checked, the ones that failed and how many chunks were unsettled.
 */
export function emptyProofFailures(records: readonly EmptyProofRecord[]): { checked: number; failures: EmptyProofRecord[]; unsettled: number } {
  let checked = 0, unsettled = 0;
  const failures: EmptyProofRecord[] = [];
  for (const r of records) {
    if (typeof r.unsettled === 'number' && r.unsettled > 0) { unsettled++; continue; }
    if (typeof r.emptyDiff !== 'number' || typeof r.emptyCtl !== 'number') continue;
    checked++;
    const floor = typeof r.pixels === 'number' ? Math.ceil(r.pixels * EMPTY_PROOF_FLOOR_FRACTION) : 0;
    if (r.emptyDiff > Math.max(r.emptyCtl, floor)) failures.push(r);
  }
  return { checked, failures, unsettled };
}

/**
 * The fail-open guard of the proof: true when it ran (some chunk was unsettled) yet judged nothing (no chunk settled), so the run has no verdict on the hide and must not read as a pass.
 * `tools/acgl2-ab-uncapped.ts` logs PIXEL PROOF NOT JUDGED and exits 4 on it. A run with no proof records at all (the three arm only) is not this case.
 */
export function emptyProofNotJudged(proof: { checked: number; unsettled: number }): boolean {
  return proof.checked === 0 && proof.unsettled > 0;
}

/** One measured chunk as the tool stores it. */
export interface ChunkRecord { rep: number; arm: string; cpu: number[]; total: number[] }

export function mean(xs: readonly number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Linear-interpolated percentile (p in 0..1) of a copy of `xs`. */
export function quantile(xs: readonly number[], p: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const k = (s.length - 1) * p;
  const lo = Math.floor(k);
  const hi = Math.min(lo + 1, s.length - 1);
  return s[lo] + (s[hi] - s[lo]) * (k - lo);
}

export function sampleSd(xs: readonly number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}

export interface ArmSummary {
  arm: string;
  frames: number;
  cpuMean: number; cpuP50: number; cpuP95: number;
  totalMean: number; totalP50: number; totalP95: number;
}

/** Per-arm pooled statistics over every measured frame of every chunk of that arm. */
export function summarizeArms(chunks: readonly ChunkRecord[]): ArmSummary[] {
  const by = new Map<string, { cpu: number[]; total: number[] }>();
  for (const c of chunks) {
    const a = by.get(c.arm) ?? { cpu: [], total: [] };
    for (const v of c.cpu) a.cpu.push(v);
    for (const v of c.total) a.total.push(v);
    by.set(c.arm, a);
  }
  return [...by.entries()].map(([arm, a]) => ({
    arm, frames: a.cpu.length,
    cpuMean: mean(a.cpu), cpuP50: quantile(a.cpu, 0.5), cpuP95: quantile(a.cpu, 0.95),
    totalMean: mean(a.total), totalP50: quantile(a.total, 0.5), totalP95: quantile(a.total, 0.95),
  }));
}

export interface PairedDelta {
  /** Reps in which both arms have a chunk. */
  reps: number;
  mean: number;
  sd: number;
  /** Reps in which `b` was cheaper than `a` (delta < 0). */
  bFaster: number;
}

/** Paired per-rep difference `b - a` of the chunk means (`field`: which timing). Reps missing either arm are skipped. */
export function pairedDelta(chunks: readonly ChunkRecord[], a: string, b: string, field: 'cpu' | 'total'): PairedDelta {
  const byRep = new Map<number, Map<string, number>>();
  for (const c of chunks) {
    const m = byRep.get(c.rep) ?? new Map<string, number>();
    // One run's records only: two runs both number their reps from 0, and a second (rep, arm) chunk would silently replace the first.
    if (m.has(c.arm)) throw new Error(`duplicate chunk for rep ${c.rep} arm '${c.arm}': pairedDelta takes one run's records (renumber reps before joining runs)`);
    m.set(c.arm, mean(c[field]));
    byRep.set(c.rep, m);
  }
  const d: number[] = [];
  for (const m of byRep.values()) {
    const x = m.get(a), y = m.get(b);
    if (x !== undefined && y !== undefined) d.push(y - x);
  }
  return { reps: d.length, mean: mean(d), sd: sampleSd(d), bFaster: d.filter((v) => v < 0).length };
}

/** The markdown table the tool prints and the report quotes. */
export function formatTable(chunks: readonly ChunkRecord[], baseline = 'three', candidate = 'acgl2'): string {
  const rows = summarizeArms(chunks);
  const lines = ['| arm | frames | CPU ms mean (p50 / p95) | CPU+GPU-sync ms mean (p50 / p95) |', '|---|---|---|---|'];
  for (const r of rows) {
    lines.push(`| ${r.arm} | ${r.frames} | ${r.cpuMean.toFixed(2)} (${r.cpuP50.toFixed(2)} / ${r.cpuP95.toFixed(2)}) | ${r.totalMean.toFixed(2)} (${r.totalP50.toFixed(2)} / ${r.totalP95.toFixed(2)}) |`);
  }
  for (const f of ['cpu', 'total'] as const) {
    const p = pairedDelta(chunks, baseline, candidate, f);
    if (p.reps > 0) lines.push('', `paired per rep (${candidate} - ${baseline}) ${f === 'cpu' ? 'CPU' : 'CPU+sync'}: mean ${p.mean >= 0 ? '+' : ''}${p.mean.toFixed(2)} ms, sd ${p.sd.toFixed(2)}, ${candidate} faster in ${p.bFaster}/${p.reps} reps`);
  }
  return lines.join('\n');
}

/** One-sided 95% critical values of Student's t for 1..30 degrees of freedom (standard table). */
const T95_ONE_SIDED = [
  6.3138, 2.9200, 2.3534, 2.1318, 2.0150, 1.9432, 1.8946, 1.8595, 1.8331, 1.8125,
  1.7959, 1.7823, 1.7709, 1.7613, 1.7531, 1.7459, 1.7396, 1.7341, 1.7291, 1.7247,
  1.7207, 1.7171, 1.7139, 1.7109, 1.7081, 1.7056, 1.7033, 1.7011, 1.6991, 1.6973,
];

/**
 * The one-sided 95% t quantile (P(T <= t) = 0.95) for `df` degrees of freedom: the table up to 30, then the Cornish-Fisher expansion
 * around the normal quantile 1.6449 (error under 0.001 from df 31 up). NaN for df < 1.
 */
export function tCritical95(df: number): number {
  if (!(df >= 1)) return NaN;
  const d = Math.floor(df);
  if (d <= 30) return T95_ONE_SIDED[d - 1];
  const z = 1.6448536269514722;
  return z + (z ** 3 + z) / (4 * d) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * d * d);
}

/** Which columns decide the verdict: `cpu` (default) only the CPU column; `cpuGpu` the CPU column AND the CPU+GPU-sync column. */
export type VerdictRule = 'cpu' | 'cpuGpu';

export interface VerdictOptions {
  rule?: VerdictRule;
  /** The CPU+GPU-sync column passes when its one-sided 95% upper bound is at most this many ms (default 0.2). */
  gpuToleranceMs?: number;
  /** The CPU column also needs B faster in at least this fraction of the reps (default 0.75, as ceil(0.75 n)). */
  minFasterFraction?: number;
}

export const DEFAULT_GPU_TOLERANCE_MS = 0.2;
export const DEFAULT_MIN_FASTER_FRACTION = 0.75;

export interface ColumnVerdict {
  /** The column's paired per-rep delta (B - A) in ms. */
  reps: number;
  mean: number;
  sd: number;
  /** mean + t(0.95, n-1) * sd / sqrt(n): the one-sided 95% upper bound of the true delta. NaN with fewer than 2 reps. */
  upper95: number;
  bFaster: number;
  /** The k the CPU rule requires (ceil(minFasterFraction * n)); the GPU rule has no k requirement. */
  needFaster: number;
  /** This column's own rule: CPU = upper95 < 0 AND bFaster >= needFaster; CPU+GPU-sync = upper95 <= gpuToleranceMs. */
  pass: boolean;
}

export interface Verdict {
  a: string;
  b: string;
  rule: VerdictRule;
  gpuToleranceMs: number;
  cpu: ColumnVerdict;
  cpuGpu: ColumnVerdict;
  /** `rule` 'cpu': the CPU column's pass; 'cpuGpu': both columns' pass. Both columns are always computed and reported. */
  pass: boolean;
}

function columnVerdict(p: PairedDelta, field: 'cpu' | 'total', gpuToleranceMs: number, minFasterFraction: number): ColumnVerdict {
  const upper95 = p.reps >= 2 ? p.mean + tCritical95(p.reps - 1) * p.sd / Math.sqrt(p.reps) : NaN;
  // ceil of a product that is mathematically an integer can land one high through float error (0.55 * 100 = 55.00000000000001), so round to 9 places first.
  const needFaster = Math.ceil(Math.round(minFasterFraction * p.reps * 1e9) / 1e9);
  const pass = field === 'cpu'
    ? upper95 < 0 && p.bFaster >= needFaster
    : upper95 <= gpuToleranceMs;
  return { reps: p.reps, mean: p.mean, sd: p.sd, upper95, bFaster: p.bFaster, needFaster, pass };
}

/**
 * The pass/fail rule for "arm B is not slower than arm A": the paired per-rep delta (B - A) of the chunk means, for BOTH the CPU column
 * and the CPU+GPU-sync column. A column passes on its own rule (see ColumnVerdict.pass); `rule` says which columns the overall `pass`
 * needs. Fewer than 2 paired reps never passes (no spread to bound).
 */
export function verdictFor(records: readonly ChunkRecord[], armA: string, armB: string, opts: VerdictOptions = {}): Verdict {
  const rule = opts.rule ?? 'cpu';
  const gpuToleranceMs = opts.gpuToleranceMs ?? DEFAULT_GPU_TOLERANCE_MS;
  const frac = opts.minFasterFraction ?? DEFAULT_MIN_FASTER_FRACTION;
  const cpu = columnVerdict(pairedDelta(records, armA, armB, 'cpu'), 'cpu', gpuToleranceMs, frac);
  const cpuGpu = columnVerdict(pairedDelta(records, armA, armB, 'total'), 'total', gpuToleranceMs, frac);
  return { a: armA, b: armB, rule, gpuToleranceMs, cpu, cpuGpu, pass: rule === 'cpu' ? cpu.pass : cpu.pass && cpuGpu.pass };
}

/** The per-cell verdict table (one row per scene x preset cell) the tool prints under `--verdict`. */
export function formatVerdictTable(cells: ReadonlyArray<{ cell: string; verdict: Verdict }>): string {
  const sign = (v: number): string => (Number.isNaN(v) ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}`);
  const lines = ['| cell | reps | CPU delta ms (mean, upper95) | B faster (need) | CPU+sync delta ms (mean, upper95) | CPU | CPU+sync | verdict |', '|---|---|---|---|---|---|---|---|'];
  for (const { cell, verdict: v } of cells) {
    const gpuRule = v.rule === 'cpuGpu';
    lines.push(`| ${cell} | ${v.cpu.reps} | ${sign(v.cpu.mean)}, ${sign(v.cpu.upper95)} | ${v.cpu.bFaster}/${v.cpu.reps} (${v.cpu.needFaster}) | ${sign(v.cpuGpu.mean)}, ${sign(v.cpuGpu.upper95)} | ${v.cpu.pass ? 'pass' : 'FAIL'} | ${v.cpuGpu.pass ? 'pass' : 'FAIL'}${gpuRule ? '' : ' (not counted)'} | ${v.pass ? 'PASS' : 'FAIL'} |`);
  }
  if (cells.length > 0) {
    const v = cells[0].verdict;
    lines.push('', `delta = ${v.b} - ${v.a} per rep. Rule ${v.rule}: CPU passes when upper95 < 0 and ${v.b} is faster in at least 75% of reps${v.rule === 'cpuGpu' ? `; CPU+sync passes when upper95 <= ${v.gpuToleranceMs} ms` : ' (CPU+sync is reported, not counted)'}.`);
  }
  return lines.join('\n');
}

/** Parses `--gpu-tolerance-ms`: a finite number >= 0, else throws (a typo must not turn into a silent NaN that fails the GPU column with no reason). */
export function parseToleranceMs(raw: string): number {
  const v = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(v) || v < 0) throw new Error(`--gpu-tolerance-ms must be a number >= 0 (got '${raw}')`);
  return v;
}

/** Exit code of a tool run whose verdict failed (the run itself was fine). */
export const VERDICT_FAIL_EXIT = 4;

/**
 * The decision of `tools/acgl2-ab-uncapped.ts --verdict`, pure so a test can pin it: acgl2 (B) against three (A), the CPU rule by default and
 * CPU plus CPU+GPU-sync with `gpu`, and the exit code the tool returns (0 pass, 4 fail).
 */
export function cellVerdict(records: readonly ChunkRecord[], o: { gpu: boolean; gpuToleranceMs: number }): { verdict: Verdict; exitCode: 0 | 4 } {
  const verdict = verdictFor(records, 'three', 'acgl2', { rule: o.gpu ? 'cpuGpu' : 'cpu', gpuToleranceMs: o.gpuToleranceMs });
  return { verdict, exitCode: verdict.pass ? 0 : VERDICT_FAIL_EXIT };
}

/** Exit code of a verdict run that had nothing to judge (a requested stand-in arm, or `three`, left no chunk records). */
export const VERDICT_NO_RECORDS_EXIT = 3;

/** The three-off arms that stand in for `acgl2` under `--verdict` (each is judged against `three`). */
export const VERDICT_STAND_INS: readonly string[] = ['acgl2-threeoff', 'acgl2-threeoff-noshadow'];

/**
 * The whole `--verdict` decision of a run: the plain `acgl2` arm against `three` when `arms` has it, and every requested three-off stand-in (its chunks judged as the `acgl2` arm) against
 * `three`. `exitCode` is the worst of them: 0 all pass, 4 some verdict failed, 3 a requested stand-in (or `three`) left no chunk records, which has nothing to judge and is never a pass.
 */
export function verdictRun(records: readonly ChunkRecord[], arms: readonly string[], o: { gpu: boolean; gpuToleranceMs: number }): { rows: Array<{ arm: string; verdict: Verdict }>; missing: string[]; exitCode: number } {
  const rows: Array<{ arm: string; verdict: Verdict }> = [];
  const missing: string[] = [];
  let exitCode = 0;
  if (arms.includes('acgl2')) {
    const cv = cellVerdict(records, o);
    rows.push({ arm: 'acgl2', verdict: cv.verdict });
    exitCode = Math.max(exitCode, cv.exitCode);
  }
  for (const standIn of arms.filter((a) => VERDICT_STAND_INS.includes(a))) {
    if (!records.some((r) => r.arm === standIn) || !records.some((r) => r.arm === 'three')) { missing.push(standIn); exitCode = Math.max(exitCode, VERDICT_NO_RECORDS_EXIT); continue; }
    const stand = records.filter((r) => r.arm === 'three' || r.arm === standIn).map((r) => (r.arm === standIn ? { ...r, arm: 'acgl2' } : r));
    const cv = cellVerdict(stand, o);
    rows.push({ arm: standIn, verdict: cv.verdict });
    exitCode = Math.max(exitCode, cv.exitCode);
  }
  return { rows, missing, exitCode };
}
