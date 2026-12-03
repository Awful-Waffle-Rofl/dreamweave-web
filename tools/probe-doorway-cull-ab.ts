/**
 * probe-doorway-cull-ab - in-session pixel A/B for the DreamWeave doorway-rectangle wall cull
 * (packages/renderer/src/dreamweave/world/doorwayRectCull.ts; design:
 * docs/superpowers/specs/2026-12-03-doorway-rect-cull-design.md).
 *
 * A = the cull off, B = the cull on, switched in the page by `acDebug.setDoorwayRectCull(on)`, which re-applies the
 * decision at once (pixelAB calls sceneManager.render() directly, with no frame in between). Per preset (Classic and
 * High by default) and per pose:
 *   - outdoors at the Holtburg park spot (TELE), at each heading in YAWS (default 150,180,210,240,270: the headings
 *     that face the town's doorways);
 *   - one camera-inside-a-building pose (INDOOR_TELE, default a Holtburg shop cell), where the indoor view runs and
 *     the cull must stand down (B draws what A draws).
 * Pass, per row: diff 0 and sameModeRepeatDiff 0; outdoors callsB < callsA at one heading or more; indoors
 * callsB === callsA. Time of day is frozen and the water mirror renders every frame (waterMirrorFullRate) so the
 * three renders of a row see one scene; the page's clocks are also stopped and Math.random replays one seeded stream
 * for each render of a heading (pixelAB `freeze`; FREEZE=0 turns it off), so nothing that reads a clock inside a
 * render can move between them. The pass rule is unchanged. A heading with a nonzero diff or repeat also logs where
 * (pixelAB `locate`; LOCATE=0 off): the changed pixels by 32 px cluster, the meshes drawn there, and a pure-repeat
 * control (A twice with no B between) that tells a scene moving by itself from state the B render left behind.
 * CONTROL=nulls: the same capture with the cull OFF on both sides; B instead ADDS one draw per wall the cull would hide
 * at this heading, each a copy of that wall (its geometry, its world matrix, a clone of its materials) that cannot write
 * anything: colorWrite, depthWrite and stencilWrite all false (no stencil test either). Those draws change the draw
 * list by the same count and the same programs but provably write no pixel, so a diff here is the GPU/driver
 * answering a different draw list, not the cull. Rows then require callsB - callsA = the null count instead of
 * callsB < callsA; the diff/repeat rule is unchanged (a control that fails it is the finding).
 * Background (2026-12-03 live runs): at yaw 210 every nonzero diff (1-9 px, maxD 1) came with a nonzero repeat
 * (1-13 px) on both presets, before this freeze. Exit 0 all pass, 1 a row failed, 2 the page lacks the debug hooks.
 *
 * Usage (env): AC_URL / AC_BASE / AC_ACCOUNT as tools/lib/game-session.ts; TELE; INDOOR_TELE ('' skips the indoor
 * pose); YAWS; PRESETS='classic,high'; TIME_OF_DAY=0.5; SETTLE_MS=30000; FREEZE=1; LOCATE=1; CONTROL=nulls; PARTICLES=hide|show; TAG names the output
 * file; --attach [endpoint] / AC_ATTACH attaches to a running browser.
 *   npx tsx tools/probe-doorway-cull-ab.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, sessionArgs } from './lib/game-session.ts';
import { hideParticlesTask, pixelAB, restoreParticlesTask, type PixelResult } from './lib/inline-ab.ts';
import { DOORWAY_CULLED_KEY } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.ts';
import { buildNullDrawsTask } from './lib/doorway-cull-control.ts';

const TELE = process.env.TELE ?? '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
/** A Holtburg interior cell (tools/capture-core17kbbccaaacaaaa-salvage-drag-accept.ts:30). */
const INDOOR_TELE = process.env.INDOOR_TELE ?? '@teleloc 0xA9B4016A [77.4 36.2 94.01] 1 0 0 0';
const YAWS = (process.env.YAWS ?? '150,180,210,240,270').split(',').map(Number);
const PRESETS = (process.env.PRESETS ?? 'classic,high').split(',').map((s) => s.trim()).filter(Boolean);
const TIME_OF_DAY = Number(process.env.TIME_OF_DAY ?? 0.5);
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 30000);
const TAG = process.env.TAG ?? 'holtburg';
const FREEZE = process.env.FREEZE !== '0';
const LOCATE = process.env.LOCATE !== '0';
const CONTROL = process.env.CONTROL ?? '';
/**
 * PARTICLES=hide (default): every particle object is hidden for the captures (hidden again right before each heading's
 * renders, shown again after each row). Coincident additive particle emitters swap their final blend order when ANY
 * unrelated draw is added or removed (CONTROL=nulls reproduced the 1-level yaw-210 diffs with zero-pixel draws, live
 * 2026-12-03), so with particles drawn the A/B cannot tell the cull from that. PARTICLES=show keeps them.
 */
const PARTICLES = process.env.PARTICLES ?? 'hide';
if (PARTICLES !== 'hide' && PARTICLES !== 'show') throw new Error(`PARTICLES=${PARTICLES}: use hide or show`);
if (CONTROL !== '' && CONTROL !== 'nulls') throw new Error(`CONTROL=${CONTROL}: the only control is 'nulls'`);


interface Row { preset: string; pose: 'outdoor' | 'indoor'; indoorView: boolean; cullStats: unknown; pixels: PixelResult[]; pass: boolean; why: string[]; particlesHidden: Record<number, number>; control?: string; nullDraws?: Record<number, number> }

// --attach [endpoint] / AC_ATTACH attach to a running browser (the live-stack Edge); otherwise launch on the GPU.
const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000 });
const rows: Row[] = [];
let code = 0;
try {
  const hooks = await page.evaluate(`(() => {
    const ac = window.__ac, d = window.acDebug;
    if (!d || typeof d.setDoorwayRectCull !== 'function') return 'acDebug.setDoorwayRectCull';
    if (typeof d.setPlayerYaw !== 'function' || typeof d.freezeTimeOfDay !== 'function') return 'acDebug.setPlayerYaw/freezeTimeOfDay';
    if (!ac || !ac.sceneManager || !ac.gfx || typeof ac.gfx.setPreset !== 'function') return '__ac.sceneManager/gfx';
    return '';
  })()`) as string;
  if (hooks) { console.error(`[probe-doorway-cull-ab] the page lacks ${hooks} (a build without the cull, or not the DreamWeave edition)`); code = 2; }
  else {
    await page.evaluate(`window.acDebug.freezeTimeOfDay(${TIME_OF_DAY})`);
    if (!CONTROL) await page.evaluate(`window.__abSet = (b) => window.acDebug.setDoorwayRectCull(b)`);
    const poses: Array<{ pose: 'outdoor' | 'indoor'; tele: string; yaws: number[] }> = [{ pose: 'outdoor', tele: TELE, yaws: YAWS }];
    if (INDOOR_TELE) poses.push({ pose: 'indoor', tele: INDOOR_TELE, yaws: [YAWS[0]] });
    for (const { pose, tele, yaws } of poses) {
      if (tele) await adminCommand(page, tele);
      await page.waitForTimeout(SETTLE_MS);
      for (const preset of PRESETS) {
        await page.evaluate(`(() => {
          const ac = window.__ac;
          ac.gfx.setPreset(${JSON.stringify(preset)}, { persist: false, clearOverrides: true });
          if (ac.gfxDebug && typeof ac.gfxDebug.set === 'function') { try { ac.gfxDebug.set('waterMirrorFullRate', true); } catch {} }
        })()`);
        await page.waitForTimeout(5000); // program warm-up after the switch
        const active = await page.evaluate('window.__ac.gfx.get().active') as string;
        if (active !== preset) throw new Error(`preset ${preset} did not become active (active is ${active})`);
        const nullCounts = new Map<number, number>();
        const particlesHidden = new Map<number, number>();
        const pixels = await pixelAB(page, yaws, (s) => console.log(`[${preset} ${pose}] ${s}`), {
          freeze: FREEZE, locate: LOCATE, locateHiddenKey: CONTROL ? undefined : DOORWAY_CULLED_KEY,
          beforeCapture: async (yaw) => {
            if (PARTICLES === 'hide') particlesHidden.set(yaw, await page.evaluate(hideParticlesTask()) as number);
            if (!CONTROL) return;
            const n = await page.evaluate(buildNullDrawsTask(DOORWAY_CULLED_KEY)) as number;
            nullCounts.set(yaw, n);
            console.log(`[${preset} ${pose}] CONTROL nulls at ${yaw}: ${n} null draws (B shows them, the cull stays off)`);
          },
        });
        if (PARTICLES === 'hide') await page.evaluate(restoreParticlesTask());
        if (CONTROL) await page.evaluate(`(() => { for (const o of window.__nullDraws ?? []) o.removeFromParent(); window.__nullDraws = []; })()`);
        const after = await page.evaluate(`(() => ({ indoorView: window.__ac.sceneManager.indoorView !== null, stats: window.acDebug.setDoorwayRectCull(true) }))()`) as { indoorView: boolean; stats: unknown };
        const why: string[] = [];
        for (const p of pixels) {
          if (p.diff !== 0) why.push(`yaw ${p.yaw}: diff ${p.diff} (maxD ${p.maxD})`);
          if (p.sameModeRepeatDiff !== 0) why.push(`yaw ${p.yaw}: sameModeRepeatDiff ${p.sameModeRepeatDiff} (scene not still)`);
          if (pose === 'indoor' && p.callsB !== p.callsA) why.push(`yaw ${p.yaw}: indoor callsB ${p.callsB} != callsA ${p.callsA}`);
        }
        if (CONTROL) {
          for (const p of pixels) {
            const n = nullCounts.get(p.yaw) ?? 0;
            if (pose === 'outdoor' && n === 0) why.push(`yaw ${p.yaw}: control built no null draws (the cull hides nothing here)`);
            else if (p.callsB - p.callsA < n) why.push(`yaw ${p.yaw}: control callsB - callsA = ${p.callsB - p.callsA}, expected at least ${n} (null draws not drawn)`);
          }
        } else if (pose === 'outdoor' && !pixels.some((p) => p.callsB < p.callsA)) why.push('outdoor: callsB < callsA at no heading (the cull removed nothing)');
        if (pose === 'indoor' && !after.indoorView) why.push('indoor pose: the indoor view is not active (the camera is not in a cell that sees outside); move INDOOR_TELE');
        const pass = why.length === 0;
        if (!pass) code = 1;
        console.log(`[${preset} ${pose}] ${pass ? 'PASS' : 'FAIL'} ${why.join('; ')} stats ${JSON.stringify(after.stats)}`);
        rows.push({ preset, pose, indoorView: after.indoorView, cullStats: after.stats, pixels, pass, why, particlesHidden: Object.fromEntries(particlesHidden), ...(CONTROL ? { control: CONTROL, nullDraws: Object.fromEntries(nullCounts) } : {}) });
      }
    }
  }
} finally {
  await page.evaluate(restoreParticlesTask()).catch(() => {});
  await page.evaluate(`(() => { try { window.acDebug.setDoorwayRectCull(true); window.acDebug.freezeTimeOfDay(null); } catch {} })()`).catch(() => {});
  await browser.close();
}
mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
const file = resolve(REPO, `verification/perf/doorway-cull-ab-${new Date().toISOString().replace(/[:.]/g, '-')}-${TAG}.json`);
writeFileSync(file, JSON.stringify({ tele: TELE, indoorTele: INDOOR_TELE, yaws: YAWS, presets: PRESETS, timeOfDay: TIME_OF_DAY, freeze: FREEZE, locate: LOCATE, control: CONTROL || null, particles: PARTICLES, rows }, null, 1) + '\n');
console.log('wrote', file, code === 0 ? 'ALL PASS' : code === 1 ? 'FAILED' : 'NO HOOKS');
process.exit(code);
