/**
 * acgl2-live-border-walk: the live check of C3-tr (terrain meshing deleted; landblock load / unload ride the landblock events record).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-border-walk.ts [--scenario eastham-square] [--label c3tr-border-walk] [--runs-dir runs-acgl2] [--walk-ms 14000]
 *
 * Boots the scenario, teleports to a spot a few metres inside the western edge of its landblock's eastern neighbour line (so a straight walk east crosses a landblock border), walks
 * east holding W, and every 500 ms reads the player position, the landblock the player stands in, the feed hub's landblock count, the world model's live block count, the acgl2 draw
 * count and the last acgl2 frame time. Frames before, in the middle of and after the walk are saved as PNGs. It also reads the animation-frame cadence (mean and 95th percentile of
 * requestAnimationFrame intervals, in a still stand and over the walk) and acgl2's own frame time, as the cheap CPU figure to compare a base build against this one.
 * It uses only the acgl2 handle and acDebug, so it runs on a build from before C3-tr (the control). Output: <runs-dir>/<label>/border-walk.json.
 * Verdict (exit 0): the walk crossed at least one landblock border, the world model's live blocks matched the feed hub's count at the end of the walk (the hub follows the record once
 * per frame), blocks were fed in as the player moved (the hub count never fell to zero), and acgl2 drew (draws > 0) at every sample. Exit 4 when a check fails, 3 when the page cannot
 * be driven. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { faceYaw, grabFrame, holdKey, installCapture, outdoorTeleloc, player, teleport } from './lib/acgl2-live-drive.ts';

const wrap = (a: number): number => { let r = a; while (r > Math.PI) r -= 2 * Math.PI; while (r < -Math.PI) r += 2 * Math.PI; return r; };

const SAMPLE_JS = `(() => {
  const ac = window.__ac, d = window.acDebug;
  const info = d && typeof d.acgl2Info === 'function' ? d.acgl2Info() : null;
  const cs = d && typeof d.collisionState === 'function' ? d.collisionState() : null;
  const st = ac && ac.acgl2 && ac.acgl2.stats ? ac.acgl2.stats : null;
  return {
    x: cs ? cs.x : null, z: cs ? cs.z : null,
    fedBlocks: info && info.feed ? info.feed.landblocks : null, liveBlocks: info && info.world ? info.world.liveBlocks : null,
    draws: st && typeof st.draws === 'number' ? st.draws : null,
    frameMs: ac && ac.acgl2 && typeof ac.acgl2.frameMs === 'number' ? ac.acgl2.frameMs : null,
    failure: info ? info.failure : 'no acgl2Info',
  };
})()`;

/** Page task: `n` requestAnimationFrame intervals (ms), as mean and 95th percentile. */
const CADENCE_JS = (n: number): string => `(async () => {
  const dts = []; let last = performance.now();
  for (let i = 0; i < ${n}; i++) { await new Promise((r) => requestAnimationFrame(() => r(null))); const t = performance.now(); dts.push(t - last); last = t; }
  dts.sort((a, b) => a - b);
  return { frames: dts.length, meanMs: dts.reduce((s, v) => s + v, 0) / dts.length, p95Ms: dts[Math.min(dts.length - 1, Math.floor(dts.length * 0.95))] };
})()`;

interface Sample { t: number; x: number | null; z: number | null; fedBlocks: number | null; liveBlocks: number | null; draws: number | null; frameMs: number | null; failure: string | null; block?: string }

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(`[border-walk] ${s}`); };
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'c3tr-border-walk');
  const walkMs = Number(flag('walk-ms', '14000'));
  const dir = join(resolve(flag('runs-dir', DEFAULT_RUNS_DIR)), label);
  mkdirSync(dir, { recursive: true });
  const deps = defaultDeps((s: string) => console.error(s), { argv });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    const save = (): void => { writeFileSync(join(dir, 'border-walk.json'), JSON.stringify(out, null, 1)); };
    const shot = async (name: string): Promise<void> => {
      const png = await grabFrame(page);
      if (png) writeFileSync(join(dir, `${name}.png`), png); else log(`no frame for ${name}`);
    };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(gotoFailureText(went)); return 3; }
      await page.waitForTimeout(Number(flag('settle-ms', '8000')));
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && typeof window.acDebug.collisionState === 'function' && window.__ac && window.__ac.cameraController)`);
      if (!has) { log('the page has no acDebug.acgl2Info / collisionState (a player build?)'); return 3; }
      if (!(await installCapture(page))) { log('the game loop callback was not found'); return 3; }
      const st0 = await player(page);
      if (st0.inDungeon) { log('the scenario starts in a dungeon: no landblock border to walk across'); return 3; }
      // Calibrate which way "forward" points for a yaw, in the open.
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
      out.calibration = { speed };
      if (speed < 0.5) { log('the player did not move in the open: cannot drive the walk'); save(); return 3; }
      // Start so that the walk east crosses the next landblock border after about a third of the walk.
      const walkM = speed * (walkMs / 1000);
      const here = await player(page);
      const bx = Math.floor(here.x / 192);
      const startX = (bx + 1) * 192 - walkM / 3, startZ = here.z;
      const tele = outdoorTeleloc(startX, startZ, here.feetY);
      await teleport(page, tele.text);
      await faceYaw(page, yawFor(0), 1200);
      const stand = await page.evaluate(CADENCE_JS(120));
      out.cadenceStill = stand;
      const s0 = await page.evaluate(SAMPLE_JS) as Sample;
      log(`start x ${s0.x?.toFixed(1)} z ${s0.z?.toFixed(1)}; fed ${s0.fedBlocks}, live ${s0.liveBlocks}, draws ${s0.draws}; still cadence mean ${(stand as { meanMs: number }).meanMs.toFixed(2)} ms`);
      await shot('before');
      const samples: Sample[] = [];
      const t0 = Date.now();
      await page.evaluate(`window.__ac.cameraController.handleKeyDown('KeyW', false, false, true)`);
      let shotMid = false;
      while (Date.now() - t0 < walkMs) {
        await page.waitForTimeout(500);
        const s = await page.evaluate(SAMPLE_JS) as Sample;
        s.t = Date.now() - t0;
        if (s.x !== null && s.z !== null) s.block = `${Math.floor(s.x / 192)},${Math.floor(s.z / 192)}`;
        samples.push(s);
        if (!shotMid && s.t > walkMs / 2) { shotMid = true; await shot('mid'); }
      }
      const cadenceWalk = await page.evaluate(CADENCE_JS(120));
      await page.evaluate(`window.__ac.cameraController.handleKeyUp('KeyW', true)`);
      await page.waitForTimeout(1500);
      await shot('after');
      const end = await page.evaluate(SAMPLE_JS) as Sample;
      out.samples = samples; out.end = end; out.cadenceWalk = cadenceWalk;
      const blocks = new Set(samples.map((s) => s.block).filter((b): b is string => !!b));
      const frameMs = samples.map((s) => s.frameMs).filter((v): v is number => v !== null);
      const mean = (a: number[]): number => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
      const drew = samples.every((s) => (s.draws ?? 0) > 0);
      const fedNever0 = samples.every((s) => (s.fedBlocks ?? 0) > 0);
      const matched = end.fedBlocks !== null && end.fedBlocks === end.liveBlocks;
      const crossed = blocks.size >= 2;
      out.summary = {
        blocksSeen: [...blocks], crossed, drew, fedNever0, endFed: end.fedBlocks, endLive: end.liveBlocks, matched,
        acgl2FrameMsMean: +mean(frameMs).toFixed(3), cadenceStillMeanMs: (stand as { meanMs: number }).meanMs, cadenceWalkMeanMs: (cadenceWalk as { meanMs: number }).meanMs,
        cadenceWalkP95Ms: (cadenceWalk as { p95Ms: number }).p95Ms, failure: end.failure,
      };
      save();
      log(`SUMMARY ${JSON.stringify(out.summary)}`);
      const ok = crossed && drew && fedNever0 && matched && !end.failure;
      log(`BORDER_WALK verdict=${ok ? 'pass' : 'fail'}`);
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-border-walk\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[border-walk] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
