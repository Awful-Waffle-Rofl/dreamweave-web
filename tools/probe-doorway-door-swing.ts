/**
 * probe-doorway-door-swing - live check of rule 1's hysteresis on a real door (docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md).
 *
 * Teleports to the Holtburg house door 0x7A9B4003 (the pose of tools/probe-door-holdframe.ts), turns the doorway flood and the closed-door rule
 * on (not dry), lets the door rest closed, then Uses it and samples EVERY animation frame (requestAnimationFrame) for the door's motion substate, its
 * animation frame, whether it still blocks its gate (acDebug.doorProbes().blocksGate) and the cull's dead-gate count. Then Uses it again and samples the
 * swing shut. A pass needs: blocked before the Use; NOT blocked on the first sampled frame whose substate is On or whose animation frame left 0
 * (open at once); and blocked again only after the swing has ended (the animation frame back at 0 and the substate Off for the hold).
 * Output: ~/perf-lab/probes/doorway-cull-ab-<utc>-door-swing.json. Open the page with `--param debug=1` on a production build.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { enterWorld, sessionArgs, teleloc } from './lib/game-session.ts';
import { probeOutFile } from './lib/doorway-cull-ab-session.ts';

const DOOR = 0x7a9b4003;
const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000 });
let code = 0;
interface Sample { t: number; sub: string; frame: number; moving: boolean; blocks: boolean; dead: number }
const sampleScript = (ms: number): string => `new Promise((resolve) => {
  const out = []; const t0 = performance.now();
  const tick = () => {
    const a = window.__ac.serverObjectManager.getAnimated(${DOOR});
    const p = window.acDebug.doorProbes().find((d) => d.guid === ${DOOR});
    out.push({ t: Math.round(performance.now() - t0), sub: p ? p.substate : null, frame: a ? a.motionManager.animationPlayer.currentFrameIndex : -1, moving: p ? p.moving : null,
      blocks: p ? p.blocksGate : null, dead: window.acDebug.setDoorClose().deadGatesActual });
    if (performance.now() - t0 < ${ms}) requestAnimationFrame(tick); else resolve(out);
  };
  requestAnimationFrame(tick);
})`;
try {
  await teleloc(page, '0xA9B4001E 73.1 127.5 66', 20_000);
  await page.waitForTimeout(6000);
  await page.evaluate('window.acDebug.setDoorwayFlood(true, false); window.acDebug.setDoorClose(true, false)');
  await page.waitForTimeout(2500);
  const before = await page.evaluate(sampleScript(500)) as Sample[];
  const probe = await page.evaluate(`window.acDebug.doorProbes().find((d) => d.guid === ${DOOR}) ?? null`);
  const near = await page.evaluate('window.acDebug.doorwayGateDiag()') as Array<Record<string, unknown>>;
  console.log(`[swing] door ${JSON.stringify(probe)}; cull ${JSON.stringify(await page.evaluate('window.acDebug.setDoorClose()'))}`);
  for (const g of near) console.log(`[swing]   gate #${g.i} dist ${g.dist} complete ${g.complete} doorBlocked ${g.doorBlocked} doorGap ${g.doorGap} center ${JSON.stringify(g.center)}`);
  console.log(`[swing] before the Use: ${before.length} frames, blocked on ${before.filter((s) => s.blocks).length}, substate ${[...new Set(before.map((s) => s.sub))].join(',')}`);
  const phases: Record<string, Sample[]> = {};
  for (const [name, use] of [['open', true], ['close', true]] as const) {
    let samples: Sample[] = [];
    for (let tries = 0; tries < 4; tries++) {
      const run = page.evaluate(sampleScript(5000)) as Promise<Sample[]>;
      if (use) await page.evaluate(`window.acDebug.useObject(${DOOR})`);
      samples = await run;
      if (samples.some((s) => s.frame !== samples[0].frame || s.sub !== samples[0].sub)) break; // the Use took effect (the first one can be spent walking into range)
      await page.waitForTimeout(1000);
    }
    phases[name] = samples;
    const moved = samples.findIndex((s) => s.frame !== samples[0].frame || s.sub !== samples[0].sub);
    const lastMoving = samples.map((s, i) => (s.frame !== samples[Math.max(0, i - 1)].frame ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
    const blockedAt = samples.map((s, i) => (s.blocks ? i : -1)).filter((i) => i >= 0);
    console.log(`[swing] ${name}: ${samples.length} frames; first change at frame ${moved} (${samples[moved]?.t} ms); last animation-frame change at ${lastMoving} (${samples[lastMoving]?.t} ms); blocked on ${blockedAt.length} frames, first ${blockedAt[0] ?? 'none'}, last ${blockedAt[blockedAt.length - 1] ?? 'none'}`);
    if (name === 'open') {
      const bad = samples.filter((s, i) => i >= moved && moved >= 0 && s.blocks && s.frame !== 0);
      if (moved < 0) { console.log('[swing] FAIL the door never moved'); code = 1; }
      else if (samples[moved].blocks || samples.slice(moved).some((s) => s.blocks && (s.frame !== 0 || s.sub !== '0xc'))) { console.log(`[swing] FAIL the door blocked its gate while open or moving (${bad.length} frames)`); code = 1; }
      else console.log('[swing] PASS opened at once: no blocked frame from the first change on');
    } else {
      const reblock = samples.findIndex((s) => s.blocks);
      const stillMoving = samples.some((s, i) => s.blocks && i < lastMoving);
      if (reblock < 0) { console.log('[swing] FAIL the door never re-blocked after closing'); code = 1; }
      else if (stillMoving) { console.log('[swing] FAIL the gate was blocked while the door was still swinging'); code = 1; }
      else console.log(`[swing] PASS re-blocked at frame ${reblock} (${samples[reblock].t} ms), ${reblock - lastMoving} frames after the last animation-frame change`);
    }
  }
  const file = probeOutFile({ stamp: new Date().toISOString().replace(/[:.]/g, '-'), tag: 'door-swing' });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ before, phases }, null, 1));
  console.log('wrote', file);
} finally {
  await page.evaluate('window.acDebug.setDoorClose(null); window.acDebug.setDoorwayFlood(null)').catch(() => {});
  await browser.close();
}
process.exit(code);
