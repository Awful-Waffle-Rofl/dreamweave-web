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
 * AB=casters (perf-lab candidate doorway-cull-casters): the cull stays ON on both sides and the A/B is the caster rule,
 * `acDebug.setCullCasters(off)` against `(on)`: A keeps a clipped furniture mesh or object part that casts a sun shadow in
 * the world draw (the old rule), B hides it for the world draw and lets the shadow pass show it
 * (dreamweave/gfx/shadows/live.ts cullHiddenCasters). Defaults change for this mode: PRESETS=high (the shadow pass only
 * exists there), TIMES=0.5,0.9533 (noon, and the dusk of the town-40fps capture; one pass of the outdoor pose per time of
 * day), no indoor pose, and one more pose, the town-40fps scenario (perf-lab/scenarios/town-40fps.json, pinned by
 * gotoScenarioTask, run once at the scenario's own time of day). Pass, per row: diff 0 and sameModeRepeatDiff 0; and at
 * the town pose the toggle must have taken effect (B's furnitureCulled + objectPartsCulled above A's, read from the stats
 * the toggle answers): without that a no-op toggle would pass on diff 0. The park pose logs the two counts only. Each capture
 * is preceded by SH_FAR_EVERY renders under its side (pixelAB `rendersBeforeGrab`): the far shadow cascade redraws only every
 * SH_FAR_EVERY renders, and the 5 renders of a plain capture could leave it holding the other side's map. Not run
 * from CI or by the builder of the candidate: a live run, like the rest of this tool.
 *
 * Usage (env): AC_URL / AC_BASE / AC_ACCOUNT as tools/lib/game-session.ts; TELE; INDOOR_TELE ('' skips the indoor
 * pose); YAWS; PRESETS='classic,high'; TIME_OF_DAY=0.5; TIMES (AB=casters); AB=cull|casters; SETTLE_MS=30000; FREEZE=1; LOCATE=1; CONTROL=nulls; PARTICLES=hide|show; TAG names the output
 * file; --attach [endpoint] / AC_ATTACH attaches to a running browser.
 *   npx tsx tools/probe-doorway-cull-ab.ts
 *   AB=casters npx tsx tools/probe-doorway-cull-ab.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, sessionArgs } from './lib/game-session.ts';
import { hideParticlesTask, pixelAB, restoreParticlesTask, type PixelResult } from './lib/inline-ab.ts';
import { DOORWAY_CULLED_KEY } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.ts';
import { SH_FAR_EVERY } from '../packages/renderer/src/dreamweave/gfx/shadows/constants.ts';
import { buildNullDrawsTask } from './lib/doorway-cull-control.ts';
import { gotoScenarioTask, loadScenario, yawForCompass, type PerfScenario } from './lib/perf-scenario.ts';

const AB = process.env.AB ?? 'cull';
if (AB !== 'cull' && AB !== 'casters') throw new Error(`AB=${AB}: use cull or casters`);
const CASTERS = AB === 'casters';
const TELE = process.env.TELE ?? '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
/** A Holtburg interior cell (tools/capture-core17kbbccaaacaaaa-salvage-drag-accept.ts:30). */
const INDOOR_TELE = process.env.INDOOR_TELE ?? (CASTERS ? '' : '@teleloc 0xA9B4016A [77.4 36.2 94.01] 1 0 0 0');
const YAWS = (process.env.YAWS ?? '150,180,210,240,270').split(',').map(Number);
const PRESETS = (process.env.PRESETS ?? (CASTERS ? 'high' : 'classic,high')).split(',').map((s) => s.trim()).filter(Boolean);
const TIME_OF_DAY = Number(process.env.TIME_OF_DAY ?? 0.5);
const TIMES = (process.env.TIMES ?? (CASTERS ? '0.5,0.9533' : String(TIME_OF_DAY))).split(',').map(Number);
if (TIMES.some((t) => !Number.isFinite(t))) throw new Error(`TIMES=${process.env.TIMES}: numbers separated by commas`);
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
if (CASTERS && CONTROL) throw new Error('AB=casters has no CONTROL variant');


interface Row { preset: string; pose: 'outdoor' | 'indoor' | 'town'; time: number | null; casterCulled?: { a: number; b: number }; indoorView: boolean; cullStats: unknown; pixels: PixelResult[]; pass: boolean; why: string[]; particlesHidden: Record<number, number>; control?: string; nullDraws?: Record<number, number> }

// --attach [endpoint] / AC_ATTACH attach to a running browser (the live-stack Edge); otherwise launch on the GPU.
const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000 });
const rows: Row[] = [];
let code = 0;
try {
  const hooks = await page.evaluate(`(() => {
    const ac = window.__ac, d = window.acDebug;
    if (!d || typeof d.setDoorwayRectCull !== 'function') return 'acDebug.setDoorwayRectCull';
    if (CASTERS && typeof d.setCullCasters !== 'function') return 'acDebug.setCullCasters';
    if (typeof d.setPlayerYaw !== 'function' || typeof d.freezeTimeOfDay !== 'function') return 'acDebug.setPlayerYaw/freezeTimeOfDay';
    if (!ac || !ac.sceneManager || !ac.gfx || typeof ac.gfx.setPreset !== 'function') return '__ac.sceneManager/gfx';
    return '';
  })()`) as string;
  if (hooks) { console.error(`[probe-doorway-cull-ab] the page lacks ${hooks} (a build without the cull, or not the DreamWeave edition)`); code = 2; }
  else {
    await page.evaluate(`window.acDebug.freezeTimeOfDay(${TIMES[0]})`);
    if (!CONTROL) {
      // AB=casters: the cull stays on, A = the old caster rule, B = casters culled; every switch is logged with the culled count the toggle answered.
      await page.evaluate(CASTERS
        ? `(() => { window.acDebug.setDoorwayRectCull(true); window.__abLog = []; window.__abSet = (b) => { const r = window.acDebug.setCullCasters(!!b); window.__abLog.push({ on: !!b, culled: (r.furnitureCulled | 0) + (r.objectPartsCulled | 0) }); return r; }; })()`
        : `window.__abSet = (b) => window.acDebug.setDoorwayRectCull(b)`);
    }
    interface Run { pose: 'outdoor' | 'indoor' | 'town'; tele: string; yaws: number[]; time: number | null; scenario?: PerfScenario }
    const runs: Run[] = [];
    for (const time of CASTERS ? TIMES : [TIMES[0]]) {
      runs.push({ pose: 'outdoor', tele: TELE, yaws: YAWS, time });
      if (INDOOR_TELE) runs.push({ pose: 'indoor', tele: INDOOR_TELE, yaws: [YAWS[0]], time });
    }
    if (CASTERS) {
      // The owner's captured town view (perf-lab/scenarios/town-40fps.json): its own preset, tier rows and time of day, pinned by gotoScenarioTask.
      const sc = loadScenario('town-40fps');
      runs.push({ pose: 'town', tele: sc.teleport, yaws: [(yawForCompass(sc.heading) * 180) / Math.PI], time: sc.pins.timeOfDay, scenario: sc });
    }
    let lastTele = '';
    for (const { pose, tele, yaws, time, scenario } of runs) {
      if (scenario) {
        const g = await gotoScenarioTask(page, scenario);
        lastTele = '';
        if (!g.arrived || !g.report?.held) {
          const bad = !g.arrived ? 'the teleport never landed' : g.report!.checks.filter((c) => !c.ok).map((c) => c.pin).join(', ');
          console.log(`[town] FAIL scenario ${scenario.name} not pinned: ${bad}`);
          code = 1;
          rows.push({ preset: scenario.preset, pose, time, indoorView: false, cullStats: null, pixels: [], pass: false, why: [`scenario ${scenario.name} not pinned: ${bad}`], particlesHidden: {} });
          continue;
        }
      } else {
        if (tele && tele !== lastTele) { await adminCommand(page, tele); await page.waitForTimeout(SETTLE_MS); lastTele = tele; }
        await page.evaluate(`window.acDebug.freezeTimeOfDay(${time})`);
      }
      for (const preset of scenario ? [scenario.preset] : PRESETS) {
        await page.evaluate(`(() => {
          const ac = window.__ac;
          if (${!scenario}) ac.gfx.setPreset(${JSON.stringify(preset)}, { persist: false, clearOverrides: true });
          if (ac.gfxDebug && typeof ac.gfxDebug.set === 'function') { try { ac.gfxDebug.set('waterMirrorFullRate', true); } catch {} }
        })()`);
        await page.waitForTimeout(scenario ? 1000 : 5000); // program warm-up after the switch
        const active = await page.evaluate('window.__ac.gfx.get().active') as string;
        if (active !== preset) throw new Error(`preset ${preset} did not become active (active is ${active})`);
        if (CASTERS) await page.evaluate('window.__abLog = []');
        const nullCounts = new Map<number, number>();
        const particlesHidden = new Map<number, number>();
        const pixels = await pixelAB(page, yaws, (s) => console.log(`[${preset} ${pose}${time === null ? '' : ' ' + time}] ${s}`), {
          freeze: FREEZE, locate: LOCATE, rendersBeforeGrab: CASTERS ? SH_FAR_EVERY : 0, locateHiddenKey: CONTROL ? undefined : DOORWAY_CULLED_KEY,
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
        } else if (!CASTERS && pose === 'outdoor' && !pixels.some((p) => p.callsB < p.callsA)) why.push('outdoor: callsB < callsA at no heading (the cull removed nothing)');
        let casterCulled: { a: number; b: number } | undefined;
        if (CASTERS) {
          // What the toggle took out of the world draw, as the stats it answered on each switch (the cull's last update on that side).
          const log = await page.evaluate('window.__abLog') as Array<{ on: boolean; culled: number }>;
          casterCulled = { a: Math.max(0, ...log.filter((l) => !l.on).map((l) => l.culled)), b: Math.max(0, ...log.filter((l) => l.on).map((l) => l.culled)) };
          console.log(`[${preset} ${pose} ${time}] casters: furniture + object parts culled A (old rule) ${casterCulled.a}, B ${casterCulled.b}`);
          if (pose === 'town' && !(casterCulled.b > casterCulled.a)) why.push(`town: B culled ${casterCulled.b} casters, A ${casterCulled.a} (the toggle changed nothing, so diff 0 proves nothing)`);
        }
        if (pose === 'indoor' && !after.indoorView) why.push('indoor pose: the indoor view is not active (the camera is not in a cell that sees outside); move INDOOR_TELE');
        const pass = why.length === 0;
        if (!pass) code = 1;
        console.log(`[${preset} ${pose}${time === null ? '' : ' ' + time}] ${pass ? 'PASS' : 'FAIL'} ${why.join('; ')} stats ${JSON.stringify(after.stats)}`);
        rows.push({ preset, pose, time, ...(casterCulled ? { casterCulled } : {}), indoorView: after.indoorView, cullStats: after.stats, pixels, pass, why, particlesHidden: Object.fromEntries(particlesHidden), ...(CONTROL ? { control: CONTROL, nullDraws: Object.fromEntries(nullCounts) } : {}) });
      }
    }
  }
} finally {
  await page.evaluate(restoreParticlesTask()).catch(() => {});
  await page.evaluate(`(() => { try { window.acDebug.setDoorwayRectCull(true); if (typeof window.acDebug.setCullCasters === 'function') window.acDebug.setCullCasters(true); window.acDebug.freezeTimeOfDay(null); } catch {} })()`).catch(() => {});
  await browser.close();
}
mkdirSync(resolve(REPO, 'verification/perf'), { recursive: true });
const file = resolve(REPO, `verification/perf/doorway-cull-ab-${new Date().toISOString().replace(/[:.]/g, '-')}-${TAG}.json`);
writeFileSync(file, JSON.stringify({ ab: AB, times: TIMES, tele: TELE, indoorTele: INDOOR_TELE, yaws: YAWS, presets: PRESETS, timeOfDay: TIME_OF_DAY, freeze: FREEZE, locate: LOCATE, control: CONTROL || null, particles: PARTICLES, rows }, null, 1) + '\n');
console.log('wrote', file, code === 0 ? 'ALL PASS' : code === 1 ? 'FAILED' : 'NO HOOKS');
process.exit(code);
