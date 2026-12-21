/**
 * acgl2-doorclose-twin: the same-build, same-frame pixel proof of the closed-door gate rule (world-geom closedDoorGates.ts; W3).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-doorclose-twin.ts --scenario eastham-square --label dctwin --runs-dir runs-acgl2 [--warm 3] [--settle-ms 2500] [--save-all] [--doorwaycull off|default] [--bisect]
 *
 * The mechanism is acgl2-doorway-twin.ts's (tools/lib/pixel-twin-lib.ts: the clocks held, one seeded Math.random stream replayed before every frame, the game loop called with frameTime 0, the
 * camera pinned). At each of 12 headings ONE synchronous page task renders four arms from the same world: OFF (acDebug.setClosedDoorGate(false)), ON (true), OFF2, ON2. ON vs OFF is the rule and
 * nothing else; OFF vs OFF2 and ON vs ON2 are the noise floor. The per-part doorway cull is forced OFF in every arm by default (`--doorwaycull off`), because the rule must not depend on it (and the
 * shipped default is moving to off); `--doorwaycull default` leaves the page's own state. Each arm also reads the rule's counters (`acDebug.setClosedDoorGate()`: gates narrowed, cells dropped,
 * doors, closed doors, paired doors), so a heading where the rule did nothing says so: a zero diff there proves nothing.
 *
 * `--bisect`: at a heading where ON differs from OFF, k = 1..blocked renders with only the first k blocked gates acting (`acDebug.setClosedDoorGate(true, k)`) and compares each with OFF, so the gate that
 * brings the pixels is named, with its worst door gap (m) from `blocked`.
 *
 * Writes <runs-dir>/<label>/doorclose-twin.json and, per heading, the OFF and ON frames and a diff PNG (the OFF frame dimmed, every differing pixel red) for every heading whose ON vs OFF differs, or
 * for every heading with --save-all. Exit: 0 every heading trusted and ON within the floor of OFF; 4 a trusted heading differs (a missing visible thing to trace); 3 untrusted or the loop not found.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { COMPARE_JS, FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { DEFAULT_FLOOR_PX, armPngTask, diffPngTask, type PixelDiff } from './acgl2-doorway-twin.ts';

export const HEADINGS = 12;
export const ARMS = ['OFF', 'ON', 'OFF2', 'ON2'] as const;
export type DcArm = typeof ARMS[number];
/** [name, first arm, second arm]: the claim (`onVsOff`, `on2VsOff2`) and the noise floor (`offFloor`, `onFloor`). */
export const COMPARISONS = [['onVsOff', 'ON', 'OFF'], ['on2VsOff2', 'ON2', 'OFF2'], ['offFloor', 'OFF', 'OFF2'], ['onFloor', 'ON', 'ON2']] as const;
export type DcComparison = typeof COMPARISONS[number][0];
/** The rule's counters after an arm's frame (acDebug.setClosedDoorGate()). */
export interface DoorCloseCounters { on: boolean; narrowedGates: number; droppedCells: number; doors: number; closedDoors: number; pairedDoors: number; seeThroughDoors: number; blockedGates: number }
export interface DcSample {
  ok: boolean; why?: string; w: number; h: number;
  draws: Partial<Record<DcArm, number>>; renders: Partial<Record<DcArm, number>>; cmp: Partial<Record<DcComparison, PixelDiff>>; camPinDelta: number;
  stats: Partial<Record<DcArm, DoorCloseCounters>>;
  /** --bisect, only when ON differed from OFF: the blocked gates (index, punch centre, cells, worst door gap in m) and, for k = 1..n, the pixels that differ from OFF when only the first k act. */
  blocked?: { index: number; centre: number[]; cells: number; entryCells: number; gap: number }[];
  bisect?: { limit: number; px: number; maxD: number; bbox: [number, number, number, number] | null }[];
}

/** Page task: every arm of one heading. Buffers stay in window.__twin.bufs for the PNG tasks. `cullOverride` is the doorway cull's state in every arm: `false` (forced off) or `null` (the page's own). */
export function sampleDoorcloseTask(warm: number, cullOverride: 'false' | 'null' = 'false', bisect = false): string {
  return `(() => {
  ${COMPARE_JS}
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  const fail = (why) => ({ ok: false, why, w: 0, h: 0, draws: {}, renders: {}, cmp: {}, camPinDelta: 0, stats: {} });
  if (!T || typeof T.loop !== 'function') return fail('the game loop callback was not found (install first)');
  if (typeof dbg.setClosedDoorGate !== 'function' || typeof dbg.setDoorwayCull !== 'function') return fail('acDebug.setClosedDoorGate / setDoorwayCull are missing (this build predates them)');
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  T.w = w; T.h = h; T.bufs = {};
  const perf = window.performance, ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  const t0 = perf.now(), d0 = Date.now();
  let seed = 0;
  const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  const prevOv = [dbg.setClosedDoorGate().override, dbg.setDoorwayCull().override];
  let renders = 0, grab = null;
  const out = { ok: true, w, h, draws: {}, renders: {}, cmp: {}, camPinDelta: 0, stats: {} };
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true });
  Date.now = () => d0; Math.random = seeded;
  try {
    const rec0 = sm.cameraRecord;
    let pin = null;
    sm.render = function () {
      const c = sm.cameraRecord;
      if (c === rec0 && c.pos && c.quat) {
        if (!pin) pin = { p: Array.from(c.pos), q: Array.from(c.quat) };
        else {
          const p = Array.from(c.pos), q = Array.from(c.quat);
          for (let i = 0; i < 3; i++) out.camPinDelta = Math.max(out.camPinDelta, Math.abs(p[i] - pin.p[i]));
          for (let i = 0; i < 4; i++) out.camPinDelta = Math.max(out.camPinDelta, Math.abs(q[i] - pin.q[i]));
          sm.publishCameraPose(pin.p[0], pin.p[1], pin.p[2], { x: pin.q[0], y: pin.q[1], z: pin.q[2], w: pin.q[3] });
        }
      }
      const r = prevRender.apply(this, arguments);
      renders++;
      if (grab) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, grab);
      return r;
    };
    const frame = (buf) => {
      renders = 0; grab = buf; reseed();
      window.requestAnimationFrame = () => 0; // the loop re-registers itself first thing: the real pending registration stays the only one
      try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; grab = null; }
      return renders;
    };
    const ARMS = [['OFF', false], ['ON', true], ['OFF2', false], ['ON2', true]];
    for (const [name, rule] of ARMS) {
      dbg.setClosedDoorGate(rule); dbg.setDoorwayCull(${cullOverride});
      for (let i = 0; i < ${Math.max(0, Math.floor(warm))}; i++) frame(null);
      const buf = new Uint8Array(w * h * 4);
      out.renders[name] = frame(buf);
      const st = ac.acgl2 && ac.acgl2.stats;
      out.draws[name] = st && typeof st.draws === 'number' ? st.draws : -1;
      T.bufs[name] = buf;
      const s = dbg.setClosedDoorGate();
      out.stats[name] = { on: s.on, narrowedGates: s.narrowedGates | 0, droppedCells: s.droppedCells | 0, doors: s.doors | 0, closedDoors: s.closedDoors | 0, pairedDoors: s.pairedDoors | 0, seeThroughDoors: s.seeThroughDoors | 0, blockedGates: s.blockedGates | 0 };
    }
    for (const [k, a, b] of ${JSON.stringify(COMPARISONS)}) if (T.bufs[a] && T.bufs[b]) out.cmp[k] = twinCompare(T.bufs[a], T.bufs[b], w, h);
    // Bisect (--bisect): when ON differs from OFF, let only the first k blocked gates act (k = 1..blocked) and compare each frame with OFF: the k where the pixels appear names the gate (its index in \`blocked\`).
    if (${bisect ? 'true' : 'false'} && out.cmp.onVsOff && out.cmp.onVsOff.n > 0) {
      out.blocked = dbg.setClosedDoorGate(true, -1).blocked; out.bisect = [];
      for (let k = 1; k <= out.blocked.length; k++) {
        dbg.setClosedDoorGate(true, k);
        for (let i = 0; i < ${Math.max(0, Math.floor(warm))}; i++) frame(null);
        const buf = new Uint8Array(w * h * 4); frame(buf); T.bufs['B' + k] = buf;
        const c = twinCompare(buf, T.bufs.OFF, w, h);
        out.bisect.push({ limit: k, px: c.n, maxD: c.maxD, bbox: c.bbox });
      }
      dbg.setClosedDoorGate(true, -1);
    }
    return out;
  } catch (e) {
    out.ok = false; out.why = String(e && e.stack || e); return out;
  } finally {
    try { dbg.setClosedDoorGate(prevOv[0] ?? null, -1); } catch (e) { /* reported by the next heading */ }
    try { dbg.setDoorwayCull(prevOv[1] ?? null); } catch (e) { /* as above */ }
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    window.requestAnimationFrame = realRaf;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom;
  }
})()`;
}

export interface HeadingVerdict { trusted: boolean; differs: boolean; dropped: number; why: string[] }
/**
 * A heading is trusted when each world draw happened once and both same-state repeats differ by at most `floorPx` pixels. It DIFFERS when ON vs OFF (either pair) exceeds the larger repeat by more than
 * `floorPx`. `dropped` is the cells the rule kept shut in the ON arm: 0 means the rule changed nothing at this heading (the comparison is vacuous there, not a pass).
 */
export function judgeHeading(s: DcSample, floorPx = DEFAULT_FLOOR_PX): HeadingVerdict {
  const why: string[] = [];
  if (!s.ok) return { trusted: false, differs: false, dropped: 0, why: [`the task failed: ${s.why ?? '?'}`] };
  for (const a of ARMS) if (s.renders[a] !== 1) why.push(`arm ${a} rendered the world ${s.renders[a]} times (1 expected)`);
  for (const f of ['offFloor', 'onFloor'] as const) {
    const n = s.cmp[f]?.n;
    if (n === undefined || n > floorPx) why.push(`${f}: ${n ?? '?'} px differ (over ${floorPx}: the frame was not still)`);
  }
  if (s.stats.OFF && s.stats.OFF.narrowedGates !== 0) why.push('the rule was narrowing gates in the OFF arm (the switch did not take)');
  const floor = Math.max(s.cmp.offFloor?.n ?? 0, s.cmp.onFloor?.n ?? 0);
  const differs = Math.max(s.cmp.onVsOff?.n ?? 0, s.cmp.on2VsOff2?.n ?? 0) > floor + floorPx;
  return { trusted: why.length === 0, differs, dropped: s.stats.ON?.droppedCells ?? 0, why };
}

const dataUrlBytes = (u: string): Buffer => Buffer.from(u.replace(/^data:image\/png;base64,/, ''), 'base64');

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'doorclose-twin');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '2500')), warm = Number(flag('warm', '3'));
  const saveAll = argv.includes('--save-all'), floorPx = Number(flag('floor-px', String(DEFAULT_FLOOR_PX)));
  const cullOverride = flag('doorwaycull', 'off') === 'default' ? 'null' : 'false', bisect = argv.includes('--bisect');
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[doorclose-twin] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && window.acDebug && window.acDebug.setClosedDoorGate)`);
      if (!has) { log('[doorclose-twin] the page has no acgl2 or no acDebug.setClosedDoorGate (a player build, or a build without the rule)'); return 3; }
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      if (!built) { log('[doorclose-twin] acgl2 never reported built'); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[doorclose-twin] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean; seen: number };
      if (!fin.found) { log(`[doorclose-twin] the game loop callback was not found (${fin.seen} world renders seen)`); return 3; }
      const rows: { heading: number; yaw: number; sample: DcSample; verdict: HeadingVerdict }[] = [];
      let worst = 0;
      for (let k = 0; k < HEADINGS; k++) {
        const yaw = (k * 2 * Math.PI) / HEADINGS;
        await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
        await page.waitForTimeout(settleMs);
        const sample = await page.evaluate(sampleDoorcloseTask(warm, cullOverride, bisect)) as DcSample;
        const verdict = judgeHeading(sample, floorPx);
        rows.push({ heading: k, yaw, sample, verdict });
        const c = (n: DcComparison): string => (sample.cmp[n] ? String(sample.cmp[n]!.n) : '-');
        const st = sample.stats.ON;
        log(`[doorclose-twin] h${k}: draws off ${sample.draws.OFF} on ${sample.draws.ON} | rule narrowed ${st?.narrowedGates ?? '-'} gates, dropped ${st?.droppedCells ?? '-'} cells; doors ${st?.doors ?? '-'} closed ${st?.closedDoors ?? '-'} paired ${st?.pairedDoors ?? '-'} see-through ${st?.seeThroughDoors ?? '-'} | px on-off ${c('onVsOff')} on2-off2 ${c('on2VsOff2')} floor off ${c('offFloor')} on ${c('onFloor')} | ${verdict.trusted ? (verdict.differs ? 'DIFFERS' : 'same') : `untrusted: ${verdict.why.join('; ')}`}`);
        if (sample.bisect) log(`[doorclose-twin] h${k} bisect (px vs OFF with the first k blocked gates acting): ${sample.bisect.map((b) => `${b.limit}:${b.px}`).join(' ')}; gates ${JSON.stringify(sample.blocked)}`);
        if (!verdict.trusted) worst = Math.max(worst, 3); else if (verdict.differs) worst = Math.max(worst, 4);
        if (sample.ok && (saveAll || verdict.differs || !verdict.trusted)) {
          const save = async (name: string, task: string): Promise<void> => { const u = await page.evaluate(task) as string | null; if (u) writeFileSync(join(dir, name), dataUrlBytes(u)); };
          await save(`h${k}-off.png`, armPngTask('OFF'));
          await save(`h${k}-on.png`, armPngTask('ON'));
          await save(`h${k}-diff-on-vs-off.png`, diffPngTask('ON', 'OFF'));
        }
      }
      await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined);
      writeFileSync(join(dir, 'doorclose-twin.json'), JSON.stringify({ scenario: scenarioName, warm, doorwayCull: cullOverride === 'false' ? 'forced off' : 'page default', headings: rows }, null, 1) + '\n');
      log(`[doorclose-twin] wrote ${join(dir, 'doorclose-twin.json')}; exit ${worst}`);
      return worst;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-doorclose-twin\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[doorclose-twin] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
