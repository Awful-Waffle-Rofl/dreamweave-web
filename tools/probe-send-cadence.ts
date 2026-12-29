/**
 * probe-send-cadence: what the client SENDS to the server while the player walks, with timestamps, and how often the game's own frame step ran.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/probe-send-cadence.ts [--scenario eastham-square] [--label send-cadence] [--runs-dir runs-acgl2] [--walk-ms 10000] [--stand-ms 12000]
 *
 * It works on any build that has acDebug.collisionState / frameStats (acgl2 and the three-rendered fdf0e334), so one command gives a base and a candidate:
 * the page's net worker endpoint (Worker.prototype.postMessage) is wrapped, and every `{ t: 'send' }` command is recorded with performance.now(), its opcode and, for a
 * GameAction (0xF7B1), the action type (0xF61C MoveToState, 0xF753 AutonomousPosition). A 100 ms sampler records the player's position, the last position the client
 * told the server (collisionState().serverFrame), the frame-step count (frameStats().frames: drawn and undrawn steps) and a requestAnimationFrame count.
 * Output <runs-dir>/<label>/send-cadence.json: per phase (walk, stand) the sends by type with gaps, and the frame-step and rAF rates, plus how far the position the
 * server was told trailed the true one. Never reads `location.search`.
 * Exit 0: measured (the verdict is a table, read it). Exit 3: the page cannot be driven. Exit 4: `--expect-send-ms N` given and a walk gap between
 * AutonomousPosition sends exceeded it (a walking player must be reported at least every N ms).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import type { PerfPage } from './lib/perf-scenario.ts';

export interface SendRec { t: number; op: number; act: number | null; len: number }
export interface SampleRec { t: number; x: number; z: number; sfx: number | null; sfy: number | null; sfCell: number | null; frames: number; raf: number; apSent: number | null; mtsSent: number | null; lc: boolean | null; hid: boolean | null; tun: string | null }

export const OP_GAME_ACTION = 0xf7b1;
export const ACT_MOVE_TO_STATE = 0xf61c;
export const ACT_AUTONOMOUS_POSITION = 0xf753;

export function kindOf(s: SendRec): string {
  if (s.op !== OP_GAME_ACTION) return `op${s.op.toString(16)}`;
  if (s.act === ACT_MOVE_TO_STATE) return 'MoveToState';
  if (s.act === ACT_AUTONOMOUS_POSITION) return 'AutonomousPosition';
  return `act${(s.act ?? 0).toString(16)}`;
}

export interface GapStats { count: number; ratePerSec: number; minGapMs: number | null; medianGapMs: number | null; maxGapMs: number | null; firstAtMs: number | null }

/** Count, rate and gaps of the sends of one kind inside [fromMs, toMs] (page clock). `edgeGapMs` also counts the lead-in from `fromMs` to the first send and the tail to `toMs`. */
export function gapStats(times: number[], fromMs: number, toMs: number): GapStats {
  const inside = times.filter((t) => t >= fromMs && t <= toMs).sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < inside.length; i++) gaps.push(inside[i]! - inside[i - 1]!);
  gaps.sort((a, b) => a - b);
  const spanS = Math.max(1e-9, (toMs - fromMs) / 1000);
  return {
    count: inside.length,
    ratePerSec: +(inside.length / spanS).toFixed(3),
    minGapMs: gaps.length ? Math.round(gaps[0]!) : null,
    medianGapMs: gaps.length ? Math.round(gaps[Math.floor(gaps.length / 2)]!) : null,
    maxGapMs: gaps.length ? Math.round(gaps[gaps.length - 1]!) : null,
    firstAtMs: inside.length ? Math.round(inside[0]! - fromMs) : null,
  };
}

/** The longest silence in [fromMs, toMs]: between consecutive sends AND from the window start to the first and from the last to the window end. */
export function longestSilenceMs(times: number[], fromMs: number, toMs: number): number {
  const inside = times.filter((t) => t >= fromMs && t <= toMs).sort((a, b) => a - b);
  let prev = fromMs, worst = 0;
  for (const t of inside) { worst = Math.max(worst, t - prev); prev = t; }
  return Math.round(Math.max(worst, toMs - prev));
}

const INSTALL_JS = `(() => {
  if (window.__sp) return true;
  const sp = { sends: [], samples: [], raf: 0, t0: performance.now() };
  window.__sp = sp;
  const proto = Worker.prototype;
  const orig = proto.postMessage;
  proto.postMessage = function (data, ...rest) {
    try {
      if (data && data.t === 'send' && data.bytes) {
        const b = data.bytes, dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
        const op = b.byteLength >= 4 ? dv.getUint32(0, true) : 0;
        sp.sends.push({ t: performance.now(), op, act: op === 0xf7b1 && b.byteLength >= 12 ? dv.getUint32(8, true) : null, len: b.byteLength });
      }
    } catch (e) { /* the probe never breaks the page */ }
    return orig.call(this, data, ...rest);
  };
  const tickRaf = () => { sp.raf++; requestAnimationFrame(tickRaf); };
  requestAnimationFrame(tickRaf);
  setInterval(() => {
    try {
      const cs = window.acDebug.collisionState(), fs = (window.__ac.frameStats || window.acDebug.frameStats)(), ms = window.__ac.movementSync, ui = window.__ac.gameUI;
      const sf = cs.serverFrame;
      sp.samples.push({ t: performance.now(), x: cs.x, z: cs.z, sfx: sf ? sf.x : null, sfy: sf ? sf.y : null, sfCell: sf ? sf.cellId : null, frames: fs.frames, raf: sp.raf, apSent: ms ? ms.autonomousPositionsSent : null, mtsSent: ms ? ms.moveToStatesSent : null, lc: cs.loginComplete, hid: ui ? !!ui.worldHiddenByPortalSpace : null, tun: ui ? String(ui.portalSpaceState) : null });
    } catch (e) { /* not in the world yet */ }
  }, 100);
  return true;
})()`;

const wrap = (a: number): number => { let r = a; while (r > Math.PI) r -= 2 * Math.PI; while (r < -Math.PI) r += 2 * Math.PI; return r; };

function outdoorTeleloc(wx: number, wz: number, height: number): string {
  const bx = Math.floor(wx / 192), by = Math.floor(wz / 192);
  const lx = wx - bx * 192, ly = wz - by * 192;
  const cell = ((bx << 24) | (by << 16) | (1 + Math.floor(lx / 24) * 8 + Math.floor(ly / 24))) >>> 0;
  return `@teleloc 0x${cell.toString(16)} [${lx.toFixed(2)} ${ly.toFixed(2)} ${height.toFixed(2)}] 1 0 0 0`;
}

async function playerNow(page: PerfPage): Promise<{ x: number; z: number; feetY: number; inDungeon: boolean }> {
  return await page.evaluate(`(() => { const s = window.acDebug.collisionState(); return { x: s.x, z: s.z, feetY: s.feetY, inDungeon: s.inDungeon }; })()`) as { x: number; z: number; feetY: number; inDungeon: boolean };
}

async function holdW(page: PerfPage, ms: number): Promise<void> {
  await page.evaluate(`window.__ac.cameraController.handleKeyDown('KeyW', false, false, true)`);
  await page.waitForTimeout(ms);
  await page.evaluate(`window.__ac.cameraController.handleKeyUp('KeyW', true)`);
  await page.waitForTimeout(400);
}

export interface PhaseReport {
  fromMs: number; toMs: number;
  byKind: Record<string, GapStats>;
  autonomousLongestSilenceMs: number;
  frameStepsPerSec: number; rafPerSec: number; framesStepped: number;
  /** How far (metres, in the player's x/z) the position the server was last told trailed the true one: mean and max over the phase's samples; null when no send had gone out yet. */
  serverLagMeanM: number | null; serverLagMaxM: number | null;
}

export function summarisePhase(sends: SendRec[], samples: SampleRec[], fromMs: number, toMs: number): PhaseReport {
  const kinds = new Map<string, number[]>();
  for (const s of sends) { const k = kindOf(s); if (!kinds.has(k)) kinds.set(k, []); kinds.get(k)!.push(s.t); }
  const byKind: Record<string, GapStats> = {};
  for (const [k, v] of kinds) byKind[k] = gapStats(v, fromMs, toMs);
  const inS = samples.filter((s) => s.t >= fromMs && s.t <= toMs);
  const a = inS[0], b = inS[inS.length - 1];
  const spanS = a && b ? Math.max(1e-9, (b.t - a.t) / 1000) : 1;
  const lags: number[] = [];
  for (const s of inS) {
    if (s.sfx === null || s.sfy === null || s.sfCell === null) continue;
    const told = { x: ((s.sfCell >>> 24) & 0xff) * 192 + s.sfx, z: ((s.sfCell >>> 16) & 0xff) * 192 + s.sfy };
    lags.push(Math.hypot(s.x - told.x, s.z - told.z));
  }
  return {
    fromMs, toMs, byKind,
    autonomousLongestSilenceMs: longestSilenceMs(kinds.get('AutonomousPosition') ?? [], fromMs, toMs),
    frameStepsPerSec: a && b ? +((b.frames - a.frames) / spanS).toFixed(2) : 0,
    rafPerSec: a && b ? +((b.raf - a.raf) / spanS).toFixed(2) : 0,
    framesStepped: a && b ? b.frames - a.frames : 0,
    serverLagMeanM: lags.length ? +(lags.reduce((s, v) => s + v, 0) / lags.length).toFixed(2) : null,
    serverLagMaxM: lags.length ? +Math.max(...lags).toFixed(2) : null,
  };
}

/** The teleport the probe starts with, from the sampler: when the client left LoginComplete (false), when it went back (true: LoginComplete sent), and when the world was un-hidden after the tunnel. All ms after the chat line was sent. */
export interface TeleportTimeline { loginCompleteFalseAtMs: number | null; loginCompleteTrueAtMs: number | null; worldVisibleAtMs: number | null; loginCompleteAfterWorldVisibleMs: number | null; worldShownAtMs: number | null; loginCompleteAfterWorldShownMs: number | null; tunnelStates: string[] }

export function teleportTimeline(samples: SampleRec[], chatAt: number): TeleportTimeline {
  const after = samples.filter((s) => s.t >= chatAt);
  const fall = after.find((s) => s.lc === false);
  const rise = fall ? after.find((s) => s.t > fall.t && s.lc === true) : undefined;
  const hiddenSeen = fall ? after.find((s) => s.t >= fall.t && s.hid === true) : undefined;
  const visible = hiddenSeen ? after.find((s) => s.t > hiddenSeen.t && s.hid === false) : undefined;
  const shown = fall ? after.find((s) => s.t >= fall.t && s.tun === '6') : undefined; // WorldFadeIn: the tunnel is gone and the player sees the world
  const states: string[] = [];
  for (const s of after) { if (s.tun !== null && states[states.length - 1] !== s.tun) states.push(s.tun); }
  const rel = (s: SampleRec | undefined): number | null => (s ? Math.round(s.t - chatAt) : null);
  return {
    loginCompleteFalseAtMs: rel(fall), loginCompleteTrueAtMs: rel(rise), worldVisibleAtMs: rel(visible),
    loginCompleteAfterWorldVisibleMs: rise && visible ? Math.round(rise.t - visible.t) : null,
    worldShownAtMs: rel(shown), loginCompleteAfterWorldShownMs: rise && shown ? Math.round(rise.t - shown.t) : null, tunnelStates: states,
  };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(`[send-cadence] ${s}`); };
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'send-cadence');
  const walkMs = Number(flag('walk-ms', '10000')), standMs = Number(flag('stand-ms', '12000'));
  const expectMs = flag('expect-send-ms', '');
  const dir = join(resolve(flag('runs-dir', DEFAULT_RUNS_DIR)), label);
  mkdirSync(dir, { recursive: true });
  const deps = defaultDeps((s: string) => console.error(s), { argv });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(gotoFailureText(went)); return 3; }
      await page.waitForTimeout(Number(flag('settle-ms', '8000')));
      const has = await page.evaluate(`({ acDebug: !!window.acDebug, collisionState: !!(window.acDebug && typeof window.acDebug.collisionState === 'function'), frameStats: !!((window.__ac && typeof window.__ac.frameStats === 'function') || (window.acDebug && typeof window.acDebug.frameStats === 'function')), movementSync: !!(window.__ac && window.__ac.movementSync), setPlayerYaw: !!(window.acDebug && typeof window.acDebug.setPlayerYaw === 'function'), sendChat: !!(window.acDebug && typeof window.acDebug.sendChat === 'function'), ac: !!window.__ac, cameraController: !!(window.__ac && window.__ac.cameraController), keys: window.acDebug ? Object.keys(window.acDebug).length : 0 })`) as Record<string, unknown>;
      if (!(has.collisionState && has.frameStats && has.setPlayerYaw && has.sendChat && has.cameraController)) { log(`the page cannot be driven (a player build?): ${JSON.stringify(has)}`); return 3; }
      // Which way "forward" points for a yaw, and the walking speed, in the open (two short walks).
      const short = async (yaw: number): Promise<{ dx: number; dz: number }> => {
        await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`); await page.waitForTimeout(600);
        const a = await playerNow(page); await holdW(page, 800); const b = await playerNow(page);
        return { dx: b.x - a.x, dz: b.z - a.z };
      };
      const c0 = await short(0), c1 = await short(Math.PI / 2);
      const a0 = Math.atan2(c0.dz, c0.dx), a1 = Math.atan2(c1.dz, c1.dx);
      const sense = wrap(a1 - a0) >= 0 ? 1 : -1;
      const speed = Math.hypot(c0.dx, c0.dz) / 0.8;
      if (speed < 0.5) { log('the player did not move in the open: cannot drive the walk'); return 3; }
      const here = await playerNow(page);
      if (here.inDungeon) { log('the scenario starts in a dungeon: walk needs open ground'); return 3; }
      const walkM = speed * (walkMs / 1000);
      // Stand so the walk east stays inside open ground: start a third of the walk short of the next landblock border.
      const bx = Math.floor(here.x / 192);
      const tele = outdoorTeleloc((bx + 1) * 192 - walkM / 3, here.z, here.feetY);
      await page.evaluate(INSTALL_JS);
      const chatAt = await page.evaluate(`(() => { const t = performance.now(); window.acDebug.sendChat(${JSON.stringify(tele)}); return t; })()`) as number;
      await page.waitForTimeout(12000);
      await page.evaluate(`window.acDebug.setPlayerYaw(${wrap((0 - a0) / sense)})`);
      await page.waitForTimeout(4500); // a still stand: the baseline of an idle client
      const pre = await page.evaluate(`performance.now()`) as number;
      const keyDown = await page.evaluate(`(() => { const t = performance.now(); window.__ac.cameraController.handleKeyDown('KeyW', false, false, true); return t; })()`) as number;
      await page.waitForTimeout(walkMs);
      const keyUp = await page.evaluate(`(() => { const t = performance.now(); window.__ac.cameraController.handleKeyUp('KeyW', true); return t; })()`) as number;
      await page.waitForTimeout(standMs);
      const end = await page.evaluate(`performance.now()`) as number;
      const data = await page.evaluate(`({ sends: window.__sp.sends, samples: window.__sp.samples })`) as { sends: SendRec[]; samples: SampleRec[] };
      const tp = teleportTimeline(data.samples, chatAt);
      const stand0 = summarisePhase(data.sends, data.samples, pre, keyDown);
      const walk = summarisePhase(data.sends, data.samples, keyDown, keyUp);
      const stop = summarisePhase(data.sends, data.samples, keyUp, end);
      // Timeline of every send from the key press, ms after it.
      const timeline = data.sends.filter((s) => s.t >= keyDown - 500).map((s) => ({ atMs: Math.round(s.t - keyDown), kind: kindOf(s), len: s.len }));
      out.speedMps = +speed.toFixed(2); out.walkMs = walkMs; out.teleport = tp;
      out.standBefore = stand0; out.walk = walk; out.standAfter = stop; out.timeline = timeline;
      writeFileSync(join(dir, 'send-cadence.json'), JSON.stringify(out, null, 1));
      const fmt = (p: PhaseReport): string => Object.entries(p.byKind).map(([k, g]) => `${k}: n=${g.count} ${g.ratePerSec}/s gap min/med/max ${g.minGapMs}/${g.medianGapMs}/${g.maxGapMs} ms first@${g.firstAtMs}`).join(' | ') || 'no sends';
      log(`WALK  ${fmt(walk)} | longest AutonomousPosition silence ${walk.autonomousLongestSilenceMs} ms | frame steps ${walk.frameStepsPerSec}/s raf ${walk.rafPerSec}/s | server lag mean ${walk.serverLagMeanM} m max ${walk.serverLagMaxM} m`);
      log(`STAND ${fmt(stop)} | frame steps ${stop.frameStepsPerSec}/s raf ${stop.rafPerSec}/s | server lag mean ${stop.serverLagMeanM} m`);
      log(`TELEPORT ${JSON.stringify(tp)}`);
      log(`IDLE  ${fmt(stand0)} | frame steps ${stand0.frameStepsPerSec}/s raf ${stand0.rafPerSec}/s`);
      log(`SEND_CADENCE walkAutonomous=${walk.byKind['AutonomousPosition']?.count ?? 0} walkMoveToState=${walk.byKind['MoveToState']?.count ?? 0} longestSilenceMs=${walk.autonomousLongestSilenceMs}`);
      if (expectMs !== '' && walk.autonomousLongestSilenceMs > Number(expectMs)) { log(`FAIL: a walking player went ${walk.autonomousLongestSilenceMs} ms without an AutonomousPosition (limit ${expectMs})`); return 4; }
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /probe-send-cadence\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[send-cadence] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
