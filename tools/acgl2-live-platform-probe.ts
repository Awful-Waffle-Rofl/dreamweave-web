/**
 * acgl2-live-platform-probe: does the local player stand ON the Drift hub's central platform (own-platform bug, 2026-12-15)?
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-platform-probe.ts [--scenario ms-drift-hub] [--label own-platform] [--runs-dir runs-acgl2]
 *
 * Boots the scenario (the hub, cell 0x0133 of landblock 0x0007), reads the interior collision as registered (acDebug.dungeonCylinders: the cylinders nearest the player), then:
 *  - WALK-ON: teleports 2.5 m short of the biggest nearby cylinder (the platform: Setup 0x020018c5's CylSphere, no physics BSP) facing east, walks forward, and reads the feet height every 400 ms;
 *  - DROP-ON: teleports to the cylinder's centre `--drop` m above its top (default 1.5) and reads the feet height as the player settles.
 * Verdict line PLATFORM_STAND: ok when the settled feet height is within 0.15 m of the cylinder's top (`topY`), BELOW when it is under it, NO_CYLINDER when none was registered.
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
      // WALK-ON
      await teleport(page, tele(cx - plat.r - 2.5, cy + GAPY, 0), 8000);
      const s1 = await state();
      log(`walk-on start ${JSON.stringify(s1)}`);
      const trace: string[] = [];
      await page.evaluate(`window.__ac.cameraController.handleKeyDown('KeyW', false, false, true)`);
      for (let i = 0; i < 12; i++) {
        await page.waitForTimeout(400);
        const s = await state();
        trace.push(`${(s.local as number[] | null)?.map((v) => v.toFixed(2)).join(',')}|feet ${(s.feetY as number).toFixed(2)}`);
      }
      await page.evaluate(`window.__ac.cameraController.handleKeyUp('KeyW', true)`);
      await page.waitForTimeout(800);
      const s2 = await state();
      out.walkOn = { start: s1, trace, end: s2 };
      log(`WALK-ON trace (local x,y,z | feet y, every 400 ms): ${trace.join(' ; ')}`);
      log(`walk-on end ${JSON.stringify(s2)}`);
      await shot('walk-on-end');
      // ARRIVE-ON: a teleport that puts the server's feet on the platform top (the owner's arrival).
      await teleport(page, tele(cx, cy, Math.max(0, plat.y1)), 8000);
      await page.waitForTimeout(1500);
      const sA = await state();
      out.arriveOn = sA;
      out.arriveGround = await page.evaluate(`window.acDebug.bodyFloorAt(${plat.x}, ${plat.z}, ${plat.y1}) `);
      log(`ARRIVE-GROUND (bodyFloorAt the top) ${JSON.stringify(out.arriveGround)}`);
      log(`ARRIVE-ON at the top (${plat.y1.toFixed(2)}): ${JSON.stringify(sA)}`);
      await shot('arrive-on');
      // DROP-ON
      await teleport(page, tele(cx, cy, Math.max(0, plat.y1) + drop), 8000);
      await page.waitForTimeout(1500);
      const s3 = await state();
      out.dropOn = s3;
      log(`drop-on settled ${JSON.stringify(s3)}`);
      await shot('drop-on');
      const feet = s3.feetY as number;
      const verdict = standVerdict(feet, plat.y1);
      out.verdict = verdict;
      save();
      console.log(`PLATFORM_STAND ${verdict} feetY ${feet.toFixed(2)} cylinderTop ${plat.y1.toFixed(2)} walkOnEndFeet ${(s2.feetY as number).toFixed(2)}`);
      return verdict === 'ok' ? 0 : 4;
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
