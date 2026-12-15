/**
 * acgl2-live-platform-probe: does the local player stand ON the Drift hub's central platform (own-platform bug, 2026-12-15)?
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-platform-probe.ts [--scenario ms-drift-hub] [--label own-platform] [--runs-dir runs-acgl2]
 *
 * Boots the scenario (the hub, cell 0x0133 of landblock 0x0007), reads the interior collision as registered (acDebug.dungeonCylinders: the cylinders nearest the player), then:
 *  - RUN-ON (the owner's case): runs straight at the platform from the hub arrival as booted, then from the floor 6.5 m south heading north;
 *  - WALK-ON: teleports 2.5 m short of the biggest nearby cylinder (the platform: Setup 0x020018c5's CylSphere, no physics BSP) facing east, walks forward, and reads the feet height every 100 ms;
 *  - WALK-OFF: the same walk carries on over the far rim, where the feet must come back down to the floor;
 *  - ARRIVE-ON: teleports onto the top;
 *  - DROP-ON: teleports to the cylinder's centre `--drop` m above its top (default 1.5, at the edge of the human's step-down reach) and then 2 m above it 2.5 m off the axis
 *    (beyond it: a fall), reading the feet height as the player settles and the floor follow's per-frame trace (acDebug.groundTrace).
 * Verdict line PLATFORM_STAND: ok when every settle stands within 0.15 m of the cylinder's top (`topY`), the walk stood on the top inside its
 * rim and came back down past it; BELOW otherwise; NO_CYLINDER when none was registered.
 * Frames: <runs-dir>/<label>/*.png, readings: platform-probe.json. Never reads `location.search`. Exit 0 ok, 4 BELOW / NO_CYLINDER, 3 the page cannot be driven.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { grabFrame, installCapture, teleport } from './lib/acgl2-live-drive.ts';

interface Cyl { key: string; x: number; z: number; r: number; y0: number; y1: number; d: number }
interface CylInfo { body: { stepUp: number; radius: number; heights: number[]; restFloat: number }; cylinders: number; cells: number; player: { x: number; y: number; z: number }; nearest: Cyl[] }

/** The standing verdict from the settled feet height against the cylinder top. */
export function standVerdict(feetY: number, topY: number | null, tolerance = 0.15): 'ok' | 'BELOW' | 'NO_CYLINDER' {
  if (topY === null || !Number.isFinite(topY)) return 'NO_CYLINDER';
  return feetY >= topY - tolerance ? 'ok' : 'BELOW';
}

/**
 * The walk's verdicts from its samples (horizontal distance from the platform axis, feet height): `onTop` ok when every sample well inside
 * the rim (0.5 m in) stands within `tolerance` of the top (NO_SAMPLE when none was taken there); `off` ok when the walk then left the top
 * (a sample past the rim plus the body radius, 0.6 m) and its last such sample is back on the floor (within `tolerance` of 0).
 */
export function walkVerdict(walk: ReadonlyArray<{ d: number; feet: number }>, radius: number, topY: number, tolerance = 0.15): {
  onTop: 'ok' | 'BELOW' | 'NO_SAMPLE'; minOnTop: number | null; off: 'ok' | 'STAYED_UP' | 'NO_SAMPLE'; endFeet: number | null;
} {
  const inside = walk.filter((w) => w.d < radius - 0.5);
  const minOnTop = inside.length ? Math.min(...inside.map((w) => w.feet)) : null;
  const lastInside = walk.reduce((last, w, i) => (w.d < radius - 0.5 ? i : last), -1);
  const outside = lastInside < 0 ? [] : walk.slice(lastInside + 1).filter((w) => w.d > radius + 0.6);
  const endFeet = outside.length ? outside[outside.length - 1]!.feet : null;
  return {
    onTop: minOnTop === null ? 'NO_SAMPLE' : minOnTop >= topY - tolerance ? 'ok' : 'BELOW',
    minOnTop,
    off: endFeet === null ? 'NO_SAMPLE' : Math.abs(endFeet) <= tolerance ? 'ok' : 'STAYED_UP',
    endFeet,
  };
}

/** acDebug.groundTrace's frames as one line: the events, and each frame whose readings differ from the frame before (2 dp). */
export function compactTrace(trace: ReadonlyArray<Record<string, unknown>>): string {
  const n = (v: unknown): string => (typeof v === 'number' ? v.toFixed(2) : String(v));
  const parts: string[] = [];
  let prev = '';
  for (const f of trace) {
    if (f.ev !== undefined) { parts.push(`[${String(f.ev)} z ${n(f.z)}]`); prev = ''; continue; }
    const key = `from ${n(f.fromY)} ground ${n(f.ground)} air ${f.airborne ? 1 : 0} feet ${n(f.feet)}`;
    if (key !== prev) parts.push(key);
    prev = key;
  }
  return parts.join(' ; ');
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(`[platform-probe] ${s}`); };
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d; };
  const scenarioName = flag('scenario', 'ms-drift-hub'), label = flag('label', 'own-platform');
  const drop = Number(flag('drop', '1.5'));
  const dir = join(resolve(flag('runs-dir', DEFAULT_RUNS_DIR)), label);
  mkdirSync(dir, { recursive: true });
  const deps = defaultDeps((s: string) => console.error(s), { argv });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    const save = (): void => { writeFileSync(join(dir, 'platform-probe.json'), JSON.stringify(out, null, 1)); };
    const shot = async (name: string): Promise<void> => {
      const png = await grabFrame(page);
      if (png) writeFileSync(join(dir, `${name}.png`), png); else log(`no frame for ${name}`);
    };
    const cylInfo = async (n = 10): Promise<CylInfo | null> => await page.evaluate(`window.acDebug.dungeonCylinders(${n})`) as CylInfo | null;
    const state = async (): Promise<Record<string, unknown>> => await page.evaluate(`(() => { const s = window.acDebug.collisionState(); const f = s.serverFrame; return { world: [s.x, s.y, s.z], feetY: s.feetY, cell: s.cellId, local: f ? [f.x, f.y, f.z] : null, inDungeon: s.inDungeon, onGround: s.onGround, lastFloor: s.lastFloor, cells: s.cells, stepUp: s.dungeonStepUp }; })()`) as Record<string, unknown>;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(gotoFailureText(went)); return 3; }
      await page.waitForTimeout(Number(flag('settle-ms', '9000')));
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.dungeonCylinders === 'function')`);
      if (!has) { log('the page has no acDebug.dungeonCylinders (a build before the own-platform probe)'); return 3; }
      if (!(await installCapture(page))) log('the game loop callback was not found: no frames');
      const st0 = await state();
      const info = await cylInfo(12);
      out.arrival = st0; out.cylinders = info;
      log(`arrival ${JSON.stringify(st0)}`);
      log(`interior collision: ${info?.cylinders} cylinders, ${info?.cells} cells; nearest ${JSON.stringify(info?.nearest.slice(0, 6))}`);
      await shot('arrival');
      if (!info || info.cylinders === 0) { out.verdict = 'NO_CYLINDER'; save(); console.log('PLATFORM_STAND NO_CYLINDER (the interior collision registered no cylinder)'); return 4; }
      // The platform: the widest cylinder among the nearest. world -> landblock-local offset from the arrival frame.
      const pf = st0.local as number[] | null, pw = st0.world as number[];
      if (!pf) { log('no server frame to anchor the local coordinates'); save(); return 3; }
      const offX = pw[0]! - pf[0]!, offZ = pw[2]! - pf[1]!;
      const plat = [...info.nearest].sort((a, b) => b.r - a.r)[0]!;
      const cx = plat.x - offX, cy = plat.z - offZ;
      out.platform = { ...plat, local: [cx, cy] };
      log(`platform candidate ${plat.key}: local (${cx.toFixed(2)}, ${cy.toFixed(2)}) r ${plat.r.toFixed(2)} y ${plat.y0.toFixed(2)}..${plat.y1.toFixed(2)}`);
      const cell = (pf.length ? (await state()).cell : 0) as number;
      const lbHi = ((cell >>> 0) & 0xffff0000) >>> 0;
      const tele = (lx: number, ly: number, lz: number): string => `@teleloc 0x${((lbHi | 0x144) >>> 0).toString(16).padStart(8, '0')} [${lx.toFixed(3)} ${ly.toFixed(3)} ${lz.toFixed(3)}] 0.7071 0 0 -0.7071`;
      // EDGE PROBE: one collided 0.1 m move toward the platform from feet height 0, at gaps from 1.2 m to the edge, as the live walk takes it.
      // The platform's rim is ringed by topiary pots (cylinders 0.2 m, 0.48 m up): walk in through the gap between two of them, 0.8 m off the axis.
      const GAPY = 0.8;
      log(`body ${JSON.stringify(info.body)}`);
      const edge: Array<Record<string, unknown>> = [];
      for (let gap = 1.2; gap >= -0.2; gap -= 0.1) {
        const wx = plat.x - plat.r - gap; // world x of the start (plat.x is already world)
        const r = await page.evaluate(`window.acDebug.probeMove(0.1, 0, ${wx}, 0, ${plat.z + GAPY})`) as { adjusted: number[]; stepUp: number } | null;
        edge.push({ gap: +gap.toFixed(2), adjusted: r?.adjusted, stepUp: r?.stepUp });
      }
      out.edge = edge;
      const stepTrace: Array<unknown> = [];
      for (const gap of [0.62, 0.55, 0.5]) stepTrace.push({ gap, ...(await page.evaluate(`window.acDebug.stepUpTrace(0.1, ${plat.x - plat.r - gap}, 0, ${plat.z + GAPY})`) as object) });
      out.stepUpTrace = stepTrace;
      log(`STEPUP-TRACE ${JSON.stringify(stepTrace)}`);
      log(`EDGE (gap from the cylinder edge to the feet centre -> adjusted dx, step-up lift): ${edge.map((e) => `${e.gap}:${(e.adjusted as number[] | undefined)?.[0]?.toFixed(3)}/${(e.stepUp as number | undefined)?.toFixed(3)}`).join(' ')}`);
      // WALK-ON / WALK-OFF: from 2.5 m outside the rim, walk east across the platform and on over its far rim, sampling every 100 ms with the
      // horizontal distance from the platform's axis (world), so each feet height is judged on the top or off it.
      const axisDist = (st: Record<string, unknown>): number => { const w = st.world as number[]; return Math.hypot(w[0]! - plat.x, w[2]! - plat.z); };
      // RUN-ON (the owner's case, 2026-12-15): held run (KeyW, run by default) straight at the platform, sampled every 100 ms by distance
      // from its axis. (a) from the hub arrival exactly as the scenario booted it (no teleport yet), aimed at the platform's centre;
      // (b) from the floor 6.5 m south of the centre (a teleport at floor level, not above the platform), heading north. Forward is
      // (-sin yaw, -cos yaw) in world x / z (CameraController's move), so the yaw toward (dx, dz) is atan2(-dx, -dz).
      const runOn = async (name: string, yaw: number): Promise<ReturnType<typeof walkVerdict>> => {
        await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
        await page.waitForTimeout(300);
        await page.evaluate('window.acDebug.groundTrace(true)');
        const start = await state();
        const running = await page.evaluate('window.__ac.cameraController.isRunning') as boolean;
        const samples: Array<{ d: number; feet: number }> = [];
        // Diagnostics (the south start did not move once, job 20261215150728-339165): the collision state and a collided 0.3 m forward move
        // before the run, and the controller's forward flag 300 ms into it.
        const fx = -Math.sin(yaw) * 0.3, fz = -Math.cos(yaw) * 0.3;
        const sw = start.world as number[];
        const pre = await page.evaluate(`({ cs: window.acDebug.collisionState(), probe: window.acDebug.probeMove(${fx}, ${fz}, ${sw[0]}, ${start.feetY}, ${sw[2]}) })`);
        log(`${name} pre-run ${JSON.stringify(pre)}`);
        await page.evaluate(`window.__ac.cameraController.handleKeyDown('KeyW', false, false, true)`);
        await page.waitForTimeout(300);
        log(`${name} 300 ms in: ${JSON.stringify(await page.evaluate('({ fwd: window.__ac.cameraController.isMovingForward, running: window.__ac.cameraController.isRunning, cs: window.acDebug.collisionState() })'))}`);
        for (let i = 0; i < 30; i++) {
          await page.waitForTimeout(100);
          const s = await state();
          samples.push({ d: +axisDist(s).toFixed(2), feet: +(s.feetY as number).toFixed(3) });
        }
        await page.evaluate(`window.__ac.cameraController.handleKeyUp('KeyW', true)`);
        const trace = await page.evaluate('window.acDebug.groundTrace(false)') as Array<Record<string, unknown>>;
        const v = walkVerdict(samples, plat.r, plat.y1);
        out[name] = { start, running, samples, verdict: v, trace };
        log(`${name} running=${running} (distance from the platform axis | feet y, every 100 ms): ${samples.map((w) => `${w.d}|${w.feet}`).join(' ')}`);
        log(`${name} verdict ${JSON.stringify(v)}`);
        if (v.onTop !== 'ok') log(`${name} trace (changes only): ${compactTrace(trace)}`);
        await shot(name);
        return v;
      };
      const pw0 = st0.world as number[];
      const runArrival = await runOn('run-on-arrival', Math.atan2(-(plat.x - pw0[0]!), -(plat.z - pw0[2]!)));
      await teleport(page, tele(cx, cy - 6.5, 0), 8000);
      const runSouth = await runOn('run-on-south', Math.PI);
      await teleport(page, tele(cx - plat.r - 2.5, cy + GAPY, 0), 8000);
      const s1 = await state();
      log(`walk-on start ${JSON.stringify(s1)}`);
      const walk: Array<{ d: number; feet: number }> = [];
      await page.evaluate(`window.__ac.cameraController.handleKeyDown('KeyW', false, false, true)`);
      for (let i = 0; i < 40; i++) {
        await page.waitForTimeout(100);
        const s = await state();
        walk.push({ d: +axisDist(s).toFixed(2), feet: +(s.feetY as number).toFixed(3) });
      }
      await page.evaluate(`window.__ac.cameraController.handleKeyUp('KeyW', true)`);
      await page.waitForTimeout(800);
      const s2 = await state();
      out.walkOn = { start: s1, walk, end: s2 };
      log(`WALK-ON (distance from the platform axis | feet y, every 100 ms): ${walk.map((w) => `${w.d}|${w.feet}`).join(' ')}`);
      log(`walk-on end ${JSON.stringify(s2)}`);
      await shot('walk-on-end');
      const walkV = walkVerdict(walk, plat.r, plat.y1);
      // ARRIVE-ON: a teleport that puts the server's feet on the platform top (the owner's arrival).
      await teleport(page, tele(cx, cy, Math.max(0, plat.y1)), 8000);
      await page.waitForTimeout(1500);
      const sA = await state();
      out.arriveOn = sA;
      out.arriveGround = await page.evaluate(`window.acDebug.bodyFloorAt(${plat.x}, ${plat.z}, ${plat.y1}) `);
      log(`ARRIVE-GROUND (bodyFloorAt the top) ${JSON.stringify(out.arriveGround)}`);
      log(`ARRIVE-ON at the top (${plat.y1.toFixed(2)}): ${JSON.stringify(sA)}`);
      await shot('arrive-on');
      // DROP-ON: arrivals over the top, within the step down (`--drop`, default 1.5) and beyond it (3 m: a fall), each with the floor follow's
      // per-frame trace (acDebug.groundTrace: search height, ground, airborne, feet; the teleport and any server correction).
      const dropOn = async (height: number, name: string, offX = 0): Promise<number> => {
        await page.evaluate('window.acDebug.groundTrace(true)');
        await teleport(page, tele(cx + offX, cy, Math.max(0, plat.y1) + height), 8000);
        await page.waitForTimeout(1500);
        const st = await state();
        const trace = await page.evaluate('window.acDebug.groundTrace(false)') as Array<Record<string, unknown>>;
        out[name] = { settled: st, trace };
        log(`${name} (+${height} m) settled ${JSON.stringify(st)}`);
        log(`${name} trace (changes only): ${compactTrace(trace)}`);
        await shot(name);
        return st.feetY as number;
      };
      const feet = await dropOn(drop, 'drop-on');
      // Beyond the step down, 2.5 m off the axis: clear of whatever stood a 3 m drop over the centre on a surface at 3.18 m (no static of the
      // cell has a physics BSP there: tools/dump-cell-statics.ts 0x00070144). The interior collision's own reading from 3.4 m over the centre
      // (server objects are not in it) says whether that surface is the cell's.
      out.centreAbove = await page.evaluate(`window.acDebug.bodyFloorAt(${plat.x}, ${plat.z}, ${plat.y1 + 3})`);
      log(`CENTRE-ABOVE (bodyFloorAt from ${(plat.y1 + 3).toFixed(2)} over the centre, no server objects) ${JSON.stringify(out.centreAbove)}`);
      const feetFall = await dropOn(2, 'drop-fall', 2.5);
      // A drop settles ON the top: within the tolerance either side (a higher surface caught it otherwise).
      const onTop = (f: number): 'ok' | 'BELOW' | 'ABOVE' => (Math.abs(f - plat.y1) <= 0.15 ? 'ok' : f < plat.y1 ? 'BELOW' : 'ABOVE');
      const verdict = onTop(feet);
      const fallV = onTop(feetFall);
      const arriveV = standVerdict(sA.feetY as number, plat.y1);
      out.verdict = { runArrival, runSouth, drop: verdict, fall: fallV, arrive: arriveV, walk: walkV };
      save();
      const all = runArrival.onTop === 'ok' && runSouth.onTop === 'ok' && verdict === 'ok' && fallV === 'ok' && arriveV === 'ok' && walkV.onTop === 'ok' && walkV.off === 'ok';
      console.log(`PLATFORM_STAND ${all ? 'ok' : 'BELOW'} runOnArrival ${runArrival.onTop} (min ${runArrival.minOnTop}) runOnSouth ${runSouth.onTop} (min ${runSouth.minOnTop}) drop ${verdict} feetY ${feet.toFixed(2)} fall ${fallV} feetY ${feetFall.toFixed(2)} arrive ${arriveV} cylinderTop ${plat.y1.toFixed(2)} walkOnTop ${walkV.onTop} (min ${walkV.minOnTop}) walkOff ${walkV.off} (end ${walkV.endFeet})`);
      return all ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-platform-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[platform-probe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
