/**
 * probe-part-skip-ab - live checks for the DreamWeave nested part skip (packages/renderer/src/scene/
 * HiddenSubtreeMatrixSkip.ts, `?partskip=`): inside a visible server object the per-frame matrix walk no longer
 * visits hidden plain meshes (DegradeLod's swapped-out level-0 meshes and unused `lod_N` holders). It must change no
 * pixel and no draw.
 *
 * Three phases, all in one session, the skip switched in the page through `scene.userData.acNestedPartSkip`
 * (setNestedPartSkip; read by the walk every frame, so a direct sceneManager.render() sees the switch at once):
 *   1. invariant: the page is loaded with `?matrixInvariant` (scene/MatrixInvariant.ts compares every drawn node's
 *      world matrix with a stock recomputation after each render). With the skip on, the character walks toward the
 *      Holtburg NPCs and back (W held, then turned round), at each yaw in WALK_YAWS, ROUNDS times, so degrade levels
 *      switch both ways and hidden parts are shown again after their object moved. Pass: the invariant checked nodes,
 *      found 0 bad, and the walk skipped nested nodes (acSkippedNestedNodes > 0 on some sample).
 *   2. pixel A/B: A = the skip off, B = on (window.__abSet), per preset (PRESETS, default Classic and High) at each
 *      heading in YAWS (default 180,210,240 = census headings h6-h8), with pixelAB's clock freeze. Pass per heading:
 *      diff 0, sameModeRepeatDiff 0, callsA === callsB.
 *   3. positive control (CONTROL=0 skips it): the same capture, B ALSO hides one drawn mesh of the nearest server
 *      object in view (its largest on-screen mesh). Pass per heading: a target was found, diff > 0, callsB < callsA.
 *      It proves the A/B can see one NPC part go missing.
 * Particles are hidden for the captures (PARTICLES=hide, as probe-doorway-cull-ab: coincident additive emitters
 * reorder when any draw changes; the count hidden per heading is logged and kept per row). pixelAB's locate (LOCATE=0
 * off) reports where any row with a nonzero diff or repeat changed, control rows included. Exit 0 all pass, 1 a row failed, 2 the page lacks the hooks.
 *
 * Usage (env): AC_URL / AC_BASE / AC_ACCOUNT as tools/lib/game-session.ts; TELE (default the Holtburg park spot of
 * probe-doorway-cull-ab); WALK_YAWS (default 180,210,240); WALK_MS (default 6000 per leg); ROUNDS (default 2); YAWS;
 * PRESETS='classic,high'; TIME_OF_DAY=0.5; SETTLE_MS=30000; FREEZE=1; LOCATE=1; CONTROL=1; PARTICLES=hide|show;
 * PHASES='invariant,ab' (either or both); TAG names the output file; --attach [endpoint] / AC_ATTACH attaches to a
 * running browser.
 *   npx tsx tools/probe-part-skip-ab.ts --attach http://127.0.0.1:9345
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, gameUrl, paramArgs, sessionArgs } from './lib/game-session.ts';
import { hideParticlesTask, pixelAB, restoreParticlesTask, type PixelResult } from './lib/inline-ab.ts';

const TELE = process.env.TELE ?? '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
const WALK_YAWS = (process.env.WALK_YAWS ?? '180,210,240').split(',').map(Number);
const WALK_MS = Number(process.env.WALK_MS ?? 6000);
const ROUNDS = Number(process.env.ROUNDS ?? 2);
const YAWS = (process.env.YAWS ?? '180,210,240').split(',').map(Number);
const PRESETS = (process.env.PRESETS ?? 'classic,high').split(',').map((s) => s.trim()).filter(Boolean);
const TIME_OF_DAY = Number(process.env.TIME_OF_DAY ?? 0.5);
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 30000);
const TAG = process.env.TAG ?? 'holtburg';
const FREEZE = process.env.FREEZE !== '0';
const LOCATE = process.env.LOCATE !== '0';
const CONTROL = process.env.CONTROL !== '0';
const PARTICLES = process.env.PARTICLES ?? 'hide';
const PHASES = new Set((process.env.PHASES ?? 'invariant,ab').split(',').map((s) => s.trim()));
if (PARTICLES !== 'hide' && PARTICLES !== 'show') throw new Error(`PARTICLES=${PARTICLES}: use hide or show`);
for (const p of PHASES) if (p !== 'invariant' && p !== 'ab') throw new Error(`PHASES: unknown phase ${p}`);

/** Page task: the skip on or off (null = back to the page switch). */
const setSkipTask = (on: boolean | null): string => `(() => {
  const ud = window.__ac.sceneManager.scene.userData;
  if (${on === null}) delete ud.acNestedPartSkip; else ud.acNestedPartSkip = ${on === true};
  return ud.acNestedPartSkip ?? null;
})()`;

/**
 * Page task for the positive control: pick the drawn mesh of a server object (a scene child named `server_...`) with
 * the largest on-screen bounding sphere, remember it in window.__partCtl, and install __abSet so B hides it (and runs
 * the skip). Returns a description, or '' when nothing qualifies.
 */
const CONTROL_TASK = `(() => {
  const sm = window.__ac.sceneManager, cam = sm.camera, scene = sm.scene;
  cam.updateMatrixWorld();
  const THREE_M = cam.projectionMatrix.constructor;
  const pv = new THREE_M().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  const chainVisible = (o) => { for (let n = o; n; n = n.parent) if (!n.visible) return false; return true; };
  let best = null, bestScore = 0;
  for (const root of scene.children) {
    if (!root.visible || !/^server_/.test(root.name)) continue;
    root.traverse((o) => {
      if (!o.isMesh || o.isInstancedMesh || !chainVisible(o) || !o.geometry) return;
      if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
      const s = o.geometry.boundingSphere.clone().applyMatrix4(o.matrixWorld);
      const c = s.center.clone().applyMatrix4(pv);
      if (!(Math.abs(c.x) < 0.9 && Math.abs(c.y) < 0.9 && c.z > -1 && c.z < 1)) return;
      const dist = s.center.distanceTo(cam.getWorldPosition(s.center.clone()));
      const score = s.radius / Math.max(dist, 0.1);
      if (score > bestScore) { bestScore = score; best = o; }
    });
  }
  window.__partCtl = best;
  const ud = scene.userData;
  window.__abSet = (b) => { ud.acNestedPartSkip = b; if (window.__partCtl) window.__partCtl.visible = !b; };
  if (!best) return '';
  let path = []; for (let n = best; n && n !== scene; n = n.parent) path.unshift(n.name || n.type);
  return path.join(' > ') + ' score ' + bestScore.toFixed(3);
})()`;

interface InvariantRow { yaw: number; leg: 'toward' | 'away'; round: number; checked: number; bad: number; frames: number; maxNested: number }
interface AbRow { preset: string; control: boolean; target?: Record<number, string>; particlesHidden: Record<number, number>; pixels: PixelResult[]; pass: boolean; why: string[] }

const url = gameUrl({ cb: 'part-skip-ab', params: [...paramArgs(), ['matrixInvariant', '1']] });
const { browser, page } = await enterWorld({ url, gpu: true, attach: sessionArgs().attach, timeoutMs: 420000 });
const invariant: InvariantRow[] = [];
const ab: AbRow[] = [];
let invariantSamples: string[] = [];
let code = 0;
try {
  const hooks = await page.evaluate(`(() => {
    const ac = window.__ac, d = window.acDebug;
    if (!d || typeof d.matrixInvariant !== 'function') return 'acDebug.matrixInvariant (page debug tools off?)';
    if (typeof d.setPlayerYaw !== 'function' || typeof d.freezeTimeOfDay !== 'function') return 'acDebug.setPlayerYaw/freezeTimeOfDay';
    if (!ac || !ac.sceneManager || !ac.gfx || typeof ac.gfx.setPreset !== 'function') return '__ac.sceneManager/gfx';
    if (!ac.sceneManager.scene.userData.acHiddenSubtreeSkip) return 'the hidden-subtree skip on the world scene';
    return '';
  })()`) as string;
  if (hooks) { console.error(`[probe-part-skip-ab] the page lacks ${hooks}`); code = 2; }
  else {
    await page.evaluate(`window.acDebug.freezeTimeOfDay(${TIME_OF_DAY})`);
    if (TELE) await adminCommand(page, TELE);
    await page.waitForTimeout(SETTLE_MS);

    if (PHASES.has('invariant')) {
      await page.evaluate(setSkipTask(true));
      await page.evaluate('window.acDebug.matrixInvariant(true)');
      for (let round = 0; round < ROUNDS; round++) {
        for (const yaw of WALK_YAWS) {
          for (const leg of ['toward', 'away'] as const) {
            const before = await page.evaluate('({ ...window.acDebug.matrixInvariant() })') as { checked: number; bad: number; frames: number };
            const rad = ((leg === 'toward' ? yaw : yaw + 180) * Math.PI) / 180;
            await page.evaluate(`(() => {
              window.acDebug.setPlayerYaw(${rad});
              window.__partSkipMax = 0;
              const tick = () => { const n = window.__ac.sceneManager.scene.userData.acSkippedNestedNodes || 0; if (n > window.__partSkipMax) window.__partSkipMax = n; window.__partSkipRaf = requestAnimationFrame(tick); };
              cancelAnimationFrame(window.__partSkipRaf || 0); tick();
            })()`);
            await page.keyboard.down('KeyW');
            await page.waitForTimeout(WALK_MS);
            await page.keyboard.up('KeyW');
            await page.waitForTimeout(800);
            const after = await page.evaluate('({ ...window.acDebug.matrixInvariant(), maxNested: window.__partSkipMax })') as { checked: number; bad: number; frames: number; maxNested: number; samples: string[] };
            await page.evaluate('cancelAnimationFrame(window.__partSkipRaf || 0)');
            const row: InvariantRow = {
              yaw, leg, round, checked: after.checked - before.checked, bad: after.bad - before.bad,
              frames: after.frames - before.frames, maxNested: after.maxNested,
            };
            invariantSamples = after.samples ?? [];
            invariant.push(row);
            console.log(`[invariant] round ${round} yaw ${yaw} ${leg}: ${JSON.stringify(row)}`);
          }
        }
      }
      await page.evaluate('window.acDebug.matrixInvariant(false)');
      const bad = invariant.reduce((s, r) => s + r.bad, 0);
      const checked = invariant.reduce((s, r) => s + r.checked, 0);
      const skipped = Math.max(0, ...invariant.map((r) => r.maxNested));
      const ok = bad === 0 && checked > 0 && skipped > 0;
      if (!ok) code = 1;
      console.log(`[invariant] ${ok ? 'PASS' : 'FAIL'} checked ${checked} bad ${bad} max nested skipped ${skipped}${invariantSamples.length ? ' samples ' + invariantSamples.join(' | ') : ''}`);
      if (TELE) { await adminCommand(page, TELE); await page.waitForTimeout(SETTLE_MS); }
    }

    if (PHASES.has('ab')) {
      for (const preset of PRESETS) {
        await page.evaluate(`(() => {
          const ac = window.__ac;
          ac.gfx.setPreset(${JSON.stringify(preset)}, { persist: false, clearOverrides: true });
          if (ac.gfxDebug && typeof ac.gfxDebug.set === 'function') { try { ac.gfxDebug.set('waterMirrorFullRate', true); } catch {} }
        })()`);
        await page.waitForTimeout(5000);
        const active = await page.evaluate('window.__ac.gfx.get().active') as string;
        if (active !== preset) throw new Error(`preset ${preset} did not become active (active is ${active})`);
        for (const control of CONTROL ? [false, true] : [false]) {
          const target: Record<number, string> = {};
          const particlesHidden: Record<number, number> = {};
          if (!control) await page.evaluate(`window.__abSet = (b) => { window.__ac.sceneManager.scene.userData.acNestedPartSkip = b; }`);
          const pixels = await pixelAB(page, YAWS, (s) => console.log(`[${preset}${control ? ' control' : ''}] ${s}`), {
            // locate reports only rows with a nonzero diff or repeat (a control row always has a diff).
            freeze: FREEZE, locate: LOCATE,
            beforeCapture: async (yaw) => {
              if (PARTICLES === 'hide') {
                particlesHidden[yaw] = await page.evaluate(hideParticlesTask()) as number;
                console.log(`[${preset}${control ? ' control' : ''}] particles hidden at ${yaw}: ${particlesHidden[yaw]}`);
              }
              if (!control) return;
              target[yaw] = await page.evaluate(CONTROL_TASK) as string;
              console.log(`[${preset} control] target at ${yaw}: ${target[yaw] || 'none'}`);
            },
          });
          if (PARTICLES === 'hide') await page.evaluate(restoreParticlesTask());
          await page.evaluate(`(() => { if (window.__partCtl) window.__partCtl.visible = true; window.__partCtl = null; })()`);
          await page.evaluate(setSkipTask(null));
          const why: string[] = [];
          for (const p of pixels) {
            if (p.sameModeRepeatDiff !== 0) why.push(`yaw ${p.yaw}: sameModeRepeatDiff ${p.sameModeRepeatDiff} (scene not still)`);
            if (!control) {
              if (p.diff !== 0) why.push(`yaw ${p.yaw}: diff ${p.diff} (maxD ${p.maxD})`);
              if (p.callsA !== p.callsB) why.push(`yaw ${p.yaw}: callsB ${p.callsB} != callsA ${p.callsA}`);
            } else if (!target[p.yaw]) why.push(`yaw ${p.yaw}: control found no server-object mesh in view`);
            else {
              if (!(p.diff > 0)) why.push(`yaw ${p.yaw}: control diff ${p.diff} (hiding ${target[p.yaw]} changed no pixel)`);
              if (!(p.callsB < p.callsA)) why.push(`yaw ${p.yaw}: control callsB ${p.callsB} not below callsA ${p.callsA}`);
            }
          }
          const pass = why.length === 0;
          if (!pass) code = 1;
          console.log(`[${preset}${control ? ' control' : ''}] ${pass ? 'PASS' : 'FAIL'} ${why.join('; ')}`);
          ab.push({ preset, control, ...(control ? { target } : {}), particlesHidden, pixels, pass, why });
        }
      }
    }
  }
} finally {
  await page.keyboard.up('KeyW').catch(() => {});
  await page.evaluate(restoreParticlesTask()).catch(() => {});
  await page.evaluate(`(() => { try { if (window.__partCtl) window.__partCtl.visible = true; delete window.__ac.sceneManager.scene.userData.acNestedPartSkip; window.acDebug.matrixInvariant(false); window.acDebug.freezeTimeOfDay(null); } catch {} })()`).catch(() => {});
  await browser.close();
}
mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
const file = resolve(REPO, `verification/perf/part-skip-ab-${new Date().toISOString().replace(/[:.]/g, '-')}-${TAG}.json`);
writeFileSync(file, JSON.stringify({ tele: TELE, walkYaws: WALK_YAWS, walkMs: WALK_MS, rounds: ROUNDS, yaws: YAWS, presets: PRESETS, timeOfDay: TIME_OF_DAY, freeze: FREEZE, particles: PARTICLES, phases: [...PHASES], invariant, invariantSamples, ab }, null, 1) + '\n');
console.log('wrote', file, code === 0 ? 'ALL PASS' : code === 1 ? 'FAILED' : 'NO HOOKS');
process.exit(code);
