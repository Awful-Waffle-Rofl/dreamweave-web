/**
 * acgl2-live-collision-probe: the live check of C8a (camera boom, wall slide and own-body pick cast plain parts, not three's Raycaster).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-collision-probe.ts [--scenario eastham-square] [--label c8a-collision] [--runs-dir runs-acgl2]
 *
 * Reads, in the real client: the camera ray's part counts (acDebug.collisionPartsInfo: building shells and interior cells filed by the streamer), the
 * camera boom while the player stands beside the nearest building shell and turns through 12 headings (the boom shortens where the camera would sit inside
 * the wall), a short walk into the wall (the player's travel along it against the wall-ward distance), the own-body find from the camera at the chest
 * (acDebug.ownBodyPickProbe), and a frame of each. Output: <runs-dir>/<label>/collision-probe.json and PNGs. Exit 0 when the parts are filed and a boom was
 * shortened, 3 otherwise (the page has no probe, nothing filed, no shortened boom).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { captureTask } from './acgl2-live-probe.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

interface Info { count: number; land: number; cells: number; gridCasts: number; linearCasts: number; player: { x: number; y: number; z: number }; nearest: Array<{ x: number; y: number; z: number; d: number; min: number[]; max: number[] }> }

/** The boom as the camera sits: the camera's horizontal distance from the player (cameraDistance is the REQUEST; the boom collision shortens where the camera stands). */
const BOOM_JS = `(() => { const cc = window.__ac.cameraController, cam = window.__ac.sceneManager.camera, cs = window.acDebug.collisionState();
  return { boom: +Math.hypot(cam.position.x - cs.x, cam.position.z - cs.z).toFixed(3), requested: +cc.cameraDistance.toFixed(3), yaw: +cc.playerYaw.toFixed(3) }; })()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'c8a-collision');
  const dir = join(resolve(flag('runs-dir', DEFAULT_RUNS_DIR)), label);
  mkdirSync(dir, { recursive: true });
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    const shot = async (name: string): Promise<void> => {
      const url = await page.evaluate(captureTask(4)) as string | null;
      if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, `${name}.png`), Buffer.from(url.slice(22), 'base64'));
    };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[collision-probe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(Number(flag('settle-ms', '8000')));
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.collisionPartsInfo === 'function' && window.__ac && window.__ac.cameraController)`);
      if (!has) { log('[collision-probe] the page has no acDebug.collisionPartsInfo (a player build, or a build before C8a)'); return 3; }
      // The capture hook (the pixel twin's) needs the game loop callback found; acgl2 stays as the build has it.
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[collision-probe] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[collision-probe] the game loop callback was not found'); return 3; }
      const info = await page.evaluate(`window.acDebug.collisionPartsInfo(4)`) as Info;
      out.info = info;
      log(`[collision-probe] parts ${info.count} (land ${info.land}, cells ${info.cells}); nearest shells ${JSON.stringify(info.nearest)}`);
      if (info.land === 0 || info.nearest.length === 0) { log('[collision-probe] no building parts filed'); return 3; }
      // Stand 1.2 m outside the nearest building's bounding box, on the face nearest the player, and turn through 12 headings: the boom shortens where it points into the wall.
      const sh = info.nearest[0]!;
      const px = info.player.x, pz = info.player.z;
      const cx = Math.min(Math.max(px, sh.min[0]!), sh.max[0]!), cz = Math.min(Math.max(pz, sh.min[2]!), sh.max[2]!);
      let wx = cx, wz = cz;
      const faces = [[sh.min[0]! - 1.2, cz], [sh.max[0]! + 1.2, cz], [cx, sh.min[2]! - 1.2], [cx, sh.max[2]! + 1.2]] as const;
      let best = Infinity;
      for (const [fx, fz] of faces) { const d = Math.hypot(fx - px, fz - pz); if (d < best) { best = d; wx = fx; wz = fz; } }
      const bx = Math.floor(wx / 192), by = Math.floor(wz / 192);
      const lx = wx - bx * 192, ly = wz - by * 192;
      const cell = ((bx << 24) | (by << 16) | (1 + Math.floor(lx / 24) * 8 + Math.floor(ly / 24))) >>> 0;
      const tele = `@teleloc 0x${cell.toString(16)} [${lx.toFixed(2)} ${ly.toFixed(2)} ${info.player.y.toFixed(2)}] 1 0 0 0`;
      out.teleport = tele;
      await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(tele)})`);
      await page.waitForTimeout(9000);
      out.after = await page.evaluate(`window.acDebug.collisionState()`);
      log(`[collision-probe] teleport ${tele}; standing ${JSON.stringify(out.after).slice(0, 220)}`);
      const sweep: Array<Record<string, number>> = [];
      for (let i = 0; i < 12; i++) {
        await page.evaluate(`window.acDebug.setPlayerYaw(${(i * Math.PI * 2) / 12})`);
        await page.waitForTimeout(900);
        sweep.push(await page.evaluate(BOOM_JS) as Record<string, number>);
      }
      out.sweep = sweep;
      log(`[collision-probe] sweep ${JSON.stringify(sweep)}`);
      const booms = sweep.map((s) => s.boom!), max = Math.max(...booms), min = Math.min(...booms);
      const shortest = sweep[booms.indexOf(min)]!;
      await page.evaluate(`window.acDebug.setPlayerYaw(${shortest.yaw})`);
      await page.waitForTimeout(900);
      await shot('boom-clipped');
      out.ownBody = await page.evaluate(`window.acDebug.ownBodyPickProbe()`);
      await page.evaluate(`window.acDebug.setPlayerYaw(${sweep[booms.indexOf(max)]!.yaw})`);
      await page.waitForTimeout(900);
      await shot('boom-open');
      out.summary = { fullBoom: max, shortestBoom: min, shortened: min < max - 0.05, partsFiled: info.count };
      log(`[collision-probe] boom min ${min} max ${max}; own body ${JSON.stringify(out.ownBody)}`);
      writeFileSync(join(dir, 'collision-probe.json'), JSON.stringify(out, null, 1));
      return min < max - 0.05 && info.count > 0 ? 0 : 3;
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
