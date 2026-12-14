/**
 * acgl2-live-collision-probe: the live check of C8a (camera boom, wall slide and own-body pick cast plain parts, not three's Raycaster).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-collision-probe.ts [--scenario eastham-square|dungeon-1] [--label c8a-collision] [--runs-dir runs-acgl2]
 *
 * Outdoors (a scenario that starts outside): the parts filed (acDebug.collisionPartsInfo), then, against the nearest building's bounding box:
 *  - pull-in: the player 1.2 m from the wall, facing away from it (the camera sits behind, in the wall) against facing the wall (the camera behind, in the open):
 *    the boom as the camera stands, against the requested boom;
 *  - slide: walking at the wall at 45 degrees, and head on: the displacement along the wall against into it, against the free-field distance walked in the same time.
 * In a dungeon: the parts filed (cells, count), the boom turning through 12 headings, a frame at the shortest and the longest boom.
 * Both: the own-body find from the camera at the chest (acDebug.ownBodyPickProbe). Frames: <runs-dir>/<label>/*.png, readings: collision-probe.json.
 * The wall slide and the head-on stop go through the BSP collision when one is loaded (the render-part fallbacks apply only with no BSP loaded), so they show the world
 * still collides and slides with the parts filed; the boom readings are the part-cast results. Exit 0 whenever the run completed (the verdict lines are in the output), 3 when the
 * page cannot be driven.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { captureTask } from './acgl2-live-probe.ts';
import { faceYaw, grabFrame, holdKey, installCapture, outdoorTeleloc, player, readBoom, teleport } from './lib/acgl2-live-drive.ts';

interface Shell { x: number; y: number; z: number; d: number; min: number[]; max: number[] }
interface Info { count: number; land: number; cells: number; gridCasts: number; linearCasts: number; player: { x: number; y: number; z: number }; nearest: Shell[] }

const wrap = (a: number): number => { let r = a; while (r > Math.PI) r -= 2 * Math.PI; while (r < -Math.PI) r += 2 * Math.PI; return r; };

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(`[collision-probe] ${s}`); };
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'c8a-collision');
  // --blind: no reads of the parts record or the own-body probe (a build before C8a has neither); --stands 'x,z;x,z' --normal nx,nz: the wall stands to use instead of the nearest building's.
  const blind = argv.includes('--blind');
  const dir = join(resolve(flag('runs-dir', DEFAULT_RUNS_DIR)), label);
  mkdirSync(dir, { recursive: true });
  const deps = defaultDeps((s: string) => console.error(s), { argv });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    const shot = async (name: string): Promise<void> => {
      const png = await grabFrame(page, captureTask(4));
      if (png) writeFileSync(join(dir, `${name}.png`), png); else log(`no frame for ${name}`);
    };
    const save = (): void => { writeFileSync(join(dir, 'collision-probe.json'), JSON.stringify(out, null, 1)); };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(gotoFailureText(went)); return 3; }
      await page.waitForTimeout(Number(flag('settle-ms', '8000')));
      const has = await page.evaluate(`!!(window.acDebug && (${blind} || typeof window.acDebug.collisionPartsInfo === 'function') && window.__ac && window.__ac.cameraController)`);
      if (!has) { log('the page has no acDebug.collisionPartsInfo (a player build, or a build before C8a)'); return 3; }
      if (!(await installCapture(page))) { log('the game loop callback was not found'); return 3; }
      const NOINFO: Info = { count: -1, land: 0, cells: 0, gridCasts: 0, linearCasts: 0, player: { x: 0, y: 0, z: 0 }, nearest: [] };
      const infoOf = async (n: number): Promise<Info> => (blind ? NOINFO : await page.evaluate(`window.acDebug.collisionPartsInfo(${n})`) as Info);
      const ownBody = async (): Promise<unknown> => (blind ? null : await page.evaluate(`window.acDebug.ownBodyPickProbe()`));
      const info0 = await infoOf(6);
      const st0 = await player(page);
      out.info = info0; out.start = st0;
      log(`start: inDungeon ${st0.inDungeon}, cell 0x${st0.cellId.toString(16)}; parts ${info0.count} (land ${info0.land}, cells ${info0.cells})`);
      if (!blind && info0.count === 0) { log('no collision parts filed'); save(); return 3; }

      if (st0.inDungeon) {
        // The dungeon scenario starts in first person (boom 0): zoom the camera out so a boom exists to pull in.
        await holdKey(page, 'NumpadAdd', 2500);
        log(`zoomed out: requested boom ${(await readBoom(page)).requested}`);
        const sweep: Array<{ boom: number; requested: number; yaw: number }> = [];
        for (let i = 0; i < 12; i++) { await faceYaw(page, (i * Math.PI * 2) / 12); sweep.push(await readBoom(page)); }
        out.sweep = sweep;
        const booms = sweep.map((s) => s.boom), min = Math.min(...booms), max = Math.max(...booms);
        await faceYaw(page, sweep[booms.indexOf(min)]!.yaw); await shot('dungeon-boom-shortest');
        out.ownBody = await ownBody();
        await faceYaw(page, sweep[booms.indexOf(max)]!.yaw); await shot('dungeon-boom-longest');
        const info1 = await infoOf(0);
        out.dungeon = { cellsFiled: info1.cells, parts: info1.count, gridCasts: info1.gridCasts, linearCasts: info1.linearCasts, requested: sweep[0]!.requested, shortest: min, longest: max, sweep: booms };
        log(`dungeon: ${info1.cells} cell parts filed; boom requested ${sweep[0]!.requested}, shortest ${min}, longest ${max}; sweep ${JSON.stringify(booms)}; casts through the grid ${info1.gridCasts}`);
        log(`own body ${JSON.stringify(out.ownBody)}`);
        save();
        return 0;
      }

      // Calibrate which way "forward" points for a yaw, in the open: walk 0.8 s at yaw 0 and at yaw pi/2.
      const walk = async (yaw: number, ms: number): Promise<{ dx: number; dz: number }> => {
        await faceYaw(page, yaw, 600);
        const a = await player(page);
        await holdKey(page, 'KeyW', ms);
        const b = await player(page);
        return { dx: b.x - a.x, dz: b.z - a.z };
      };
      const c0 = await walk(0, 800), c1 = await walk(Math.PI / 2, 800);
      const a0 = Math.atan2(c0.dz, c0.dx), a1 = Math.atan2(c1.dz, c1.dx);
      const sense = wrap(a1 - a0) >= 0 ? 1 : -1;
      const speed = Math.hypot(c0.dx, c0.dz) / 0.8;
      const yawFor = (heading: number): number => wrap((heading - a0) / sense);
      out.calibration = { a0, a1, sense, speed, c0, c1 };
      log(`free field: speed ${speed.toFixed(2)} m/s, forward angle ${a0.toFixed(2)} rad at yaw 0, sense ${sense}`);
      if (speed < 0.5) { log('the player did not move in the open: cannot drive the walk'); save(); return 3; }

      // The stands: given (--stands / --normal), else a point in front of the nearest building's box face nearest the player: the face's middle (often a door) and a point a quarter along it.
      const pl = await player(page);
      let n: [number, number];
      let stands: Array<{ x: number; z: number }>;
      const given = flag('stands', '');
      if (given) {
        const nv = flag('normal', '0,-1').split(',').map(Number);
        n = [nv[0]!, nv[1]!];
        stands = given.split(';').map((p) => { const [x, z] = p.split(',').map(Number); return { x: x!, z: z! }; });
      } else {
        const info = await infoOf(2);
        const sh = info.nearest[0]!;
        const faces = [
          { n: [-1, 0], c: [sh.min[0]!, (sh.min[2]! + sh.max[2]!) / 2] },
          { n: [1, 0], c: [sh.max[0]!, (sh.min[2]! + sh.max[2]!) / 2] },
          { n: [0, -1], c: [(sh.min[0]! + sh.max[0]!) / 2, sh.min[2]!] },
          { n: [0, 1], c: [(sh.min[0]! + sh.max[0]!) / 2, sh.max[2]!] },
        ];
        faces.sort((f, g) => Math.hypot(f.c[0]! - pl.x, f.c[1]! - pl.z) - Math.hypot(g.c[0]! - pl.x, g.c[1]! - pl.z));
        const f = faces[0]!;
        n = f.n as [number, number];
        const tx = -n[1], tz = n[0], halfLen = n[0] === 0 ? (sh.max[0]! - sh.min[0]!) / 2 : (sh.max[2]! - sh.min[2]!) / 2;
        stands = [0, 0.5].map((k) => ({ x: f.c[0]! + n[0] * 1.2 + tx * halfLen * k, z: f.c[1]! + n[1] * 1.2 + tz * halfLen * k }));
      }
      out.wall = { normal: n, stands };
      log(`wall normal ${JSON.stringify(n)}; stands ${stands.map((p) => `${p.x.toFixed(2)},${p.z.toFixed(2)}`).join(' ; ')}`);
      const away = Math.atan2(n[1], n[0]);
      const free = speed * 1.5; // the free-field walk of 1.5 s
      for (let si = 0; si < stands.length; si++) {
        const P = stands[si]!;
        const tele = outdoorTeleloc(P.x, P.z, pl.feetY);
        await teleport(page, tele.text);
        const here = await player(page);
        log(`stand ${si}: arrived at ${here.x.toFixed(2)},${here.z.toFixed(2)} (wanted ${P.x.toFixed(2)},${P.z.toFixed(2)})`);
        // pull-in: facing away from the wall (the camera behind, in the wall), against facing it (the camera behind, in the open).
        await faceYaw(page, yawFor(away), 1400); const behindWall = await readBoom(page); await shot(`stand${si}-camera-behind-wall`);
        await faceYaw(page, yawFor(away + Math.PI), 1400); const open = await readBoom(page); await shot(`stand${si}-camera-open`);
        (out as Record<string, unknown>)[`pullIn${si}`] = { requested: open.requested, clipped: behindWall.boom, open: open.boom };
        log(`PULL-IN stand ${si}: requested ${open.requested}, camera behind the wall stands ${behindWall.boom} m out, in the open ${open.boom} m`);
        // slide: at the wall at 45 degrees, then head on, from the same spot.
        const trial = async (name: string, heading: number): Promise<void> => {
          await teleport(page, tele.text, 7000);
          await faceYaw(page, yawFor(heading), 800);
          const s0 = await player(page);
          const trace: string[] = [];
          await page.evaluate(`window.__ac.cameraController.handleKeyDown('KeyW', false, false, true)`);
          for (let i = 0; i < 5; i++) { await page.waitForTimeout(300); const q = await player(page); trace.push(`${(q.x - s0.x).toFixed(2)},${(q.z - s0.z).toFixed(2)}`); }
          await page.evaluate(`window.__ac.cameraController.handleKeyUp('KeyW', true)`);
          await page.waitForTimeout(500);
          const e = await player(page);
          const dx = e.x - s0.x, dz = e.z - s0.z;
          const into = -(dx * n[0] + dz * n[1]), along = dx * -n[1] + dz * n[0];
          await shot(`stand${si}-${name}-after`);
          const r = { heading, dx, dz, intoWall: into, alongWall: along, travelled: Math.hypot(dx, dz), freeDistance: free, trace };
          (out as Record<string, unknown>)[`slide${si}_${name}`] = r;
          log(`SLIDE stand ${si} ${name}: moved ${r.travelled.toFixed(2)} m of ${free.toFixed(2)} free; into the wall ${into.toFixed(2)}, along it ${along.toFixed(2)}; trace (every 300 ms) ${trace.join(' | ')}`);
        };
        await trial('45deg', away + Math.PI + Math.PI / 4);
        await trial('headon', away + Math.PI);
      }
      out.ownBody = await ownBody();
      const info1 = await infoOf(0);
      out.casts = { gridCasts: info1.gridCasts, linearCasts: info1.linearCasts };
      log(`own body ${JSON.stringify(out.ownBody)}; casts through the grid ${info1.gridCasts}, linear ${info1.linearCasts}`);
      save();
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-collision-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[collision-probe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
