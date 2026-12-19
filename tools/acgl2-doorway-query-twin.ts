/**
 * acgl2-doorway-query-twin: the same-build, same-pose pixel proof of the hidden-doorway rule (world-geom gateQuery.ts, acgl2 DoorwayQueries).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-doorway-query-twin.ts --scenario eastham-square --label dwq --runs-dir runs-acgl2 [--warm 6] [--sleep-ms 40] [--pan-steps 40] [--pan-deg 0.6] [--save-all]
 *
 * One login, one build, the pixel twin's mechanism (tools/lib/pixel-twin-lib.ts: time and Math.random held, the game loop called with frameTime 0, the camera pinned). The rule's two arms differ in
 * ONE thing: DRY (`acDebug.setDoorwayQueryDry(true)`) keeps issuing and reading every query and keeps every verdict, but closes no gate and skips no punch pass; ON applies them. Both arms
 * therefore see the same world AND the same query state, so ON vs DRY is the rule's effect on pixels and nothing else: a doorway the rule hid draws no sample, so ON must equal DRY. A MISSING VISIBLE
 * INTERIOR (ON lacks pixels DRY has) is a bug to trace.
 * A query is read a frame or more after its draw, and a page task that never yields never sees one answer: every frame is followed by a real `--sleep-ms` wait, which is the best case for latency
 * (a real 60 fps frame has the GPU about a frame behind too). What the rule does under a slower or faster camera is the unit tests' job (gateQuery.ts bounds, verify-gate-query-book.ts).
 *
 * Per heading (12 of them, `acDebug.setPlayerYaw`): STILL: `--warm` frames in DRY-less normal mode so verdicts settle, then ON, DRY, ON2, DRY2 grabbed in turn (ON vs ON2 and DRY vs DRY2 are the noise floor).
 * PAN: from the settled pose the pinned camera turns `--pan-deg` per step for `--pan-steps` steps; at each step ON and DRY render the SAME pose and are compared, so a stale hide (a doorway that came into
 * view while its gate was still closed) shows as a differing step. The worst step's frames are kept.
 *
 * Writes <runs-dir>/<label>/doorway-query-twin.json and, for every heading whose still or pan comparison differs (all with --save-all), the ON frame, the DRY frame and a diff PNG
 * (the DRY frame dimmed, every differing pixel red) under that directory. Exit: 0 every heading trusted and ON within the floor of DRY; 4 a trusted heading differs; 3 untrusted or no loop.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { COMPARE_JS, FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { armPngTask, diffPngTask, type PixelDiff } from './acgl2-doorway-twin.ts';

export const HEADINGS = 12;
export const DEFAULT_FLOOR_PX = 64;
export interface QuerySample {
  ok: boolean; why?: string; w: number; h: number;
  still: { onVsDry: PixelDiff; on2VsDry2: PixelDiff; dryFloor: PixelDiff; onFloor: PixelDiff } | null;
  renders: Record<string, number>;
  pan: { steps: number; worstStep: number; worstN: number; stepsOver: number; perStep: number[] } | null;
  report: Record<string, number | boolean>;
  camPinDelta: number;
}

/** Page task (async: it sleeps between frames so queries can finish). Buffers stay in window.__twin.bufs for the PNG tasks. */
export function sampleQueryTwinTask(warm: number, sleepMs: number, panSteps: number, panDeg: number): string {
  return `(async () => {
  ${COMPARE_JS}
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  const fail = (why) => ({ ok: false, why, w: 0, h: 0, still: null, renders: {}, pan: null, report: {}, camPinDelta: 0 });
  if (!T || typeof T.loop !== 'function') return fail('the game loop callback was not found (install first)');
  if (typeof dbg.setDoorwayQuery !== 'function' || typeof dbg.setDoorwayQueryDry !== 'function') return fail('acDebug.setDoorwayQuery / setDoorwayQueryDry are missing (this build predates the rule)');
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  T.w = w; T.h = h; T.bufs = {};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const perf = window.performance, ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  const t0 = perf.now(), d0 = Date.now();
  let seed = 0;
  const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  const prevOv = dbg.setDoorwayQuery().override;
  let renders = 0, grab = null, yawOff = 0;
  const out = { ok: true, w, h, still: null, renders: {}, pan: null, report: {}, camPinDelta: 0 };
  const qrot = (q, a) => { const s = Math.sin(a / 2), c = Math.cos(a / 2); /* about three's up (Y): q' = qy * q */ return [c * q[0] + s * q[2], c * q[1] + s * q[3], c * q[2] - s * q[0], c * q[3] - s * q[1]]; };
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
          const q = yawOff === 0 ? pin.q : qrot(pin.q, yawOff);
          sm.publishCameraPose(pin.p[0], pin.p[1], pin.p[2], { x: q[0], y: q[1], z: q[2], w: q[3] });
        }
      }
      const r = prevRender.apply(this, arguments);
      renders++;
      if (grab) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, grab);
      return r;
    };
    const frame = async (buf) => {
      renders = 0; grab = buf; reseed();
      window.requestAnimationFrame = () => 0;
      try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; grab = null; }
      const drawn = renders; // counted BEFORE the sleep: the page's own frames that run while it sleeps are not this arm's render
      await sleep(${Math.max(1, Math.floor(sleepMs))});
      return drawn;
    };
    dbg.setDoorwayQuery(true); dbg.setDoorwayQueryDry(false);
    for (let i = 0; i < ${Math.max(0, Math.floor(warm))}; i++) await frame(null);
    const rep0 = dbg.setDoorwayQuery();
    const grabArm = async (name, dry) => { dbg.setDoorwayQueryDry(dry); const b = new Uint8Array(w * h * 4); out.renders[name] = await frame(b); T.bufs[name] = b; };
    await grabArm('ON', false); await grabArm('DRY', true); await grabArm('ON2', false); const repOn = dbg.setDoorwayQuery(); /* the gate counters are read with the rule ON (a DRY frame closes nothing) */ await grabArm('DRY2', true);
    out.still = { onVsDry: twinCompare(T.bufs.ON, T.bufs.DRY, w, h), on2VsDry2: twinCompare(T.bufs.ON2, T.bufs.DRY2, w, h), dryFloor: twinCompare(T.bufs.DRY, T.bufs.DRY2, w, h), onFloor: twinCompare(T.bufs.ON, T.bufs.ON2, w, h) };
    const rep1 = dbg.setDoorwayQuery();
    out.report = { hiddenDoorways: rep1.hiddenDoorways | 0, closedGates: repOn.closedGates | 0, closedCells: repOn.closedCells | 0, issued: (rep1.issued | 0) - (rep0.issued | 0), reads: (rep1.reads | 0) - (rep0.reads | 0), usesGl: !!rep1.usesGl, active: !!rep1.active, droppedMoved: rep1.droppedMoved | 0, droppedStale: rep1.droppedStale | 0, fastFrames: rep1.fastFrames | 0, watchdog: !!rep1.watchdog };
    if (${panSteps} > 0) {
      const perStep = []; let worstN = -1, worstStep = -1, stepsOver = 0;
      for (let k = 1; k <= ${panSteps}; k++) {
        yawOff = k * ${panDeg} * Math.PI / 180;
        const a = new Uint8Array(w * h * 4), b = new Uint8Array(w * h * 4);
        dbg.setDoorwayQueryDry(false); await frame(a);
        dbg.setDoorwayQueryDry(true); await frame(b);
        const d = twinCompare(a, b, w, h);
        perStep.push(d.n); if (d.n > 0) stepsOver++;
        if (d.n > worstN) { worstN = d.n; worstStep = k; T.bufs.PAN_ON = a; T.bufs.PAN_DRY = b; }
      }
      out.pan = { steps: ${panSteps}, worstStep, worstN, stepsOver, perStep };
      yawOff = 0;
    }
    return out;
  } catch (e) {
    out.ok = false; out.why = String(e && e.stack || e); return out;
  } finally {
    try { dbg.setDoorwayQueryDry(false); dbg.setDoorwayQuery(prevOv ?? null); } catch (e) { /* reported by the next heading */ }
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    window.requestAnimationFrame = realRaf;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom;
  }
})()`;
}

export interface QueryVerdict { trusted: boolean; differs: boolean; hidden: number; why: string[] }
/** Trusted: each world draw happened once and both same-state repeats differ by at most `floorPx`. DIFFERS: ON vs DRY (still or the worst pan step) exceeds the larger repeat by more than `floorPx`. */
export function judgeQuerySample(s: QuerySample, floorPx = DEFAULT_FLOOR_PX): QueryVerdict {
  const why: string[] = [];
  if (!s.ok || !s.still) return { trusted: false, differs: false, hidden: 0, why: [`the task failed: ${s.why ?? '?'}`] };
  for (const a of ['ON', 'DRY', 'ON2', 'DRY2']) if (s.renders[a] !== 1) why.push(`arm ${a} rendered the world ${s.renders[a]} times (1 expected)`);
  for (const [name, d] of [['dryFloor', s.still.dryFloor], ['onFloor', s.still.onFloor]] as const) if (d.n > floorPx) why.push(`${name}: ${d.n} px differ (over ${floorPx}: the frame was not still)`);
  const floor = Math.max(s.still.dryFloor.n, s.still.onFloor.n);
  const stillDiff = Math.max(s.still.onVsDry.n, s.still.on2VsDry2.n);
  const panDiff = s.pan ? s.pan.worstN : 0;
  return { trusted: why.length === 0, differs: Math.max(stillDiff, panDiff) > floor + floorPx, hidden: Number(s.report.hiddenDoorways ?? 0), why };
}

const dataUrlBytes = (u: string): Buffer => Buffer.from(u.replace(/^data:image\/png;base64,/, ''), 'base64');

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'doorway-query-twin');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '2500')), warm = Number(flag('warm', '6'));
  const sleepMs = Number(flag('sleep-ms', '40')), panSteps = Number(flag('pan-steps', '40')), panDeg = Number(flag('pan-deg', '0.6'));
  const saveAll = argv.includes('--save-all'), floorPx = Number(flag('floor-px', String(DEFAULT_FLOOR_PX)));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[dwq-twin] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const has = await page.evaluate(`!!(window.__ac && window.__ac.acgl2 && window.acDebug && window.acDebug.setDoorwayQuery && window.acDebug.setDoorwayQueryDry)`);
      if (!has) { log('[dwq-twin] the page has no acgl2 or no acDebug.setDoorwayQuery / setDoorwayQueryDry (a player build, or a build without the rule)'); return 3; }
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      if (!built) { log('[dwq-twin] acgl2 never reported built'); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[dwq-twin] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean; seen: number };
      if (!fin.found) { log(`[dwq-twin] the game loop callback was not found (${fin.seen} world renders seen)`); return 3; }
      const rows: { heading: number; yaw: number; sample: QuerySample; verdict: QueryVerdict }[] = [];
      let worst = 0, anyHidden = 0;
      for (let k = 0; k < HEADINGS; k++) {
        const yaw = (k * 2 * Math.PI) / HEADINGS;
        await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
        await page.waitForTimeout(settleMs);
        const sample = await page.evaluate(sampleQueryTwinTask(warm, sleepMs, panSteps, panDeg)) as QuerySample;
        const verdict = judgeQuerySample(sample, floorPx);
        rows.push({ heading: k, yaw, sample, verdict });
        anyHidden = Math.max(anyHidden, verdict.hidden);
        const st = sample.still;
        log(`[dwq-twin] h${k}: hidden ${sample.report.hiddenDoorways} closedGates ${sample.report.closedGates} issued ${sample.report.issued} reads ${sample.report.reads} | still on-dry ${st?.onVsDry.n ?? '-'} floor dry ${st?.dryFloor.n ?? '-'} on ${st?.onFloor.n ?? '-'} | pan worst ${sample.pan?.worstN ?? '-'} @${sample.pan?.worstStep ?? '-'} steps over ${sample.pan?.stepsOver ?? '-'}/${sample.pan?.steps ?? '-'}${verdict.why.length ? ' UNTRUSTED: ' + verdict.why.join('; ') : ''}`);
        if (!verdict.trusted) worst = Math.max(worst, 3); else if (verdict.differs) worst = Math.max(worst, 4);
        if (sample.ok && (saveAll || verdict.differs || !verdict.trusted)) {
          const save = async (name: string, task: string): Promise<void> => { const u = await page.evaluate(task) as string | null; if (u) writeFileSync(join(dir, name), dataUrlBytes(u)); };
          await save(`h${k}-on.png`, armPngTask('ON' as never));
          await save(`h${k}-dry.png`, armPngTask('DRY' as never));
          await save(`h${k}-diff-on-vs-dry.png`, diffPngTask('ON' as never, 'DRY' as never));
          if (sample.pan && sample.pan.worstN > 0) {
            await save(`h${k}-pan-on.png`, armPngTask('PAN_ON' as never));
            await save(`h${k}-pan-dry.png`, armPngTask('PAN_DRY' as never));
            await save(`h${k}-pan-diff.png`, diffPngTask('PAN_ON' as never, 'PAN_DRY' as never));
          }
        }
      }
      await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined);
      writeFileSync(join(dir, 'doorway-query-twin.json'), JSON.stringify({ scenario: scenarioName, warm, sleepMs, panSteps, panDeg, maxHiddenDoorways: anyHidden, headings: rows }, null, 1) + '\n');
      log(`[dwq-twin] wrote ${join(dir, 'doorway-query-twin.json')}; most doorways hidden at once ${anyHidden}${anyHidden === 0 ? ' (VACUOUS: no doorway was hidden at any heading)' : ''}; exit ${worst}`);
      return worst;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-doorway-query-twin\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[dwq-twin] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
