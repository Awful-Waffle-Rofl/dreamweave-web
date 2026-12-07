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
 * CONTROL=inplace (AB=flood only): the matched control: union cull on and flood off on both sides, B draws every mesh the flood would hide as a zero-pixel draw in its own list position (doorway-cull-control.ts buildInPlaceNullsTask); callsB must equal callsA.
 * CONTROL=nulls (AB=flood too: the copies are then only what the flood hides beyond the union cull): the same capture with the cull OFF on both sides; B instead ADDS one draw per wall the cull would hide
 * at this heading, each a copy of that wall (its geometry, its world matrix, a clone of its materials) that cannot write
 * anything: colorWrite, depthWrite and stencilWrite all false (no stencil test either). Those draws change the draw
 * list by the same count and the same programs but provably write no pixel, so a diff here is the GPU/driver
 * answering a different draw list, not the cull. Rows then require callsB - callsA = the null count instead of
 * callsB < callsA; the diff/repeat rule is unchanged (a control that fails it is the finding).
 * Background (2026-12-03 live runs): at yaw 210 every nonzero diff (1-9 px, maxD 1) came with a nonzero repeat
 * (1-13 px) on both presets, before this freeze. Exit 0 all pass, 1 a row failed, 2 the page lacks the debug hooks.
 *
 * AB=flood (perf-lab candidate doorway-flood): the cull stays ON on both sides and the A/B is the doorway flood, `acDebug.setDoorwayFlood(false)` against `(true)`
 * (dreamweave/world/doorwayFlood.ts). Poses: the outdoor park headings (Classic and High), the indoor pose, and the town-40fps and town-noon scenarios
 * (SCENARIOS=a,b; '' for none; pinned by gotoScenarioTask, run once each at their own preset and time of day). Pass, per row: diff 0 and same-mode repeat 0 (as AB=cull);
 * a town or park row must hide something with the flood on (floodCulled > 0 on B, 0 on A) and draw fewer calls (callsB < callsA); the indoor pose draws what it draws.
 * Open the page with `--param debug=1` on a production build (no window.__ac otherwise). CONTROL=nulls with AB=flood is the noise control.
 * AB=defaults (owner ruling 2026-12-06, the flood and both occlusion rules on by default): B = the page exactly as it ships (no override on the flood or either rule; open the page with NO doorway switches), A = all three off
 * (flood and rule 1 explicitly off, rule 2 dry so its queries keep running and hide nothing). Pass/fail as the rule modes, plus every switch logs the three rules' reported state and a B side that is not the defaults fails.
 * AB=casters (perf-lab candidate doorway-cull-casters): the cull stays ON on both sides and the A/B is the caster rule,
 * `acDebug.setCullCasters(off)` against `(on)`: A keeps a clipped furniture mesh or object part that casts a sun shadow in
 * the world draw (the old rule), B hides it for the world draw and lets the shadow pass show it
 * (dreamweave/gfx/shadows/live.ts cullHiddenCasters). Defaults change for this mode: PRESETS=high (the shadow pass only
 * exists there), TIMES=0.5,0.9533 (noon, and the dusk of the town-40fps capture; one pass of the outdoor pose per time of
 * day), no indoor pose, and one more pose, the town-40fps scenario (perf-lab/scenarios/town-40fps.json, pinned by
 * gotoScenarioTask, run once at the scenario's own time of day). Pass, per row: diff 0 (the A-vs-B diff alone: the
 * same-mode repeat and the pure repeat are logged and written as information, not judged; owner decision 2026-12-05 after two live runs failed only on a
 * 1 px repeat at noon yaw 150; AB=cull keeps diff 0 and repeat 0); and at
 * the town pose the toggle must have taken effect (B hid more casters than A: `castersHidden`, read from the stats
 * the toggle answers): without that a no-op toggle would pass on diff 0. The park pose logs the counts only. The page is opened with the town
 * scenario's URL switches (?degmul=, ?renderAdapt=; pinnedSessionUrl), so the degrade controller is pinned and dynamic resolution is off for every pose: with it
 * on, a frame-time shed lowers the gfx preset (the shadow effect goes, and the old rule then culls casters too) and the draw distance, so a pose can run
 * with a no-op toggle or a different scene (live 2026-12-05: noon A and B culled the same count while the draw calls differed, the town pins failed). Every switch
 * logs the preset in force, its shadow effect and the shadow gate; a row fails when a switch ran with the shadow effect off or a preset other than the row's.
 * Each capture is 4 renders (SH_FAR_EVERY, pixelAB `rendersBeforeGrab` SH_FAR_EVERY - 1 plus the capture's own): the far shadow cascade redraws every
 * SH_FAR_EVERY renders, so every capture, A, B and the repeat, holds a far map drawn under its own side and of the same age. A row with a diff or a repeat also
 * logs `diff minus repeat` as information. Each row also reports `shadowHalfExercised` (every switch had the shadow gate on and B hid casters); the run summary
 * states how many rows did, and a run where none did fails (it would say nothing about the shadow pass). Not run
 * from CI or by the builder of the candidate: a live run, like the rest of this tool.
 *
 * Output: ~/perf-lab/probes/doorway-cull-ab-<utc>-<TAG>.json, outside the repo (`--out <dir or .json file>` or PROBE_OUT overrides).
 *
 * Usage (env): AC_URL / AC_BASE / AC_ACCOUNT as tools/lib/game-session.ts; TELE; INDOOR_TELE ('' skips the indoor
 * pose); YAWS; PRESETS='classic,high'; TIME_OF_DAY=0.5; TIMES (AB=casters); AB=cull|casters; SETTLE_MS=30000; FREEZE=1; LOCATE=1; CONTROL=nulls; PARTICLES=hide|show; TAG names the output
 * file; --attach [endpoint] / AC_ATTACH attaches to a running browser.
 *   npx tsx tools/probe-doorway-cull-ab.ts
 *   AB=casters npx tsx tools/probe-doorway-cull-ab.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { adminCommand, enterWorld, sessionArgs } from './lib/game-session.ts';
import { hideParticlesTask, pixelAB, restoreParticlesTask, type PixelResult } from './lib/inline-ab.ts';
import { DOORWAY_CULLED_KEY } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.ts';
import {
  ACTIVE_PRESET_SCRIPT, AFTER_ROW_SCRIPT, READ_AB_LOG_SCRIPT, REMOVE_NULL_DRAWS_SCRIPT, RESET_AB_LOG_SCRIPT, RESTORE_PAGE_SCRIPT, abSetScript, freezeTimeScript, hookCheckScript, isRuleMode, presetScript, type AbMode,
} from './lib/doorway-cull-ab-scripts.ts';
import { buildInPlaceNullsTask, buildNullDrawsTask } from './lib/doorway-cull-control.ts';
import { CASTER_RENDERS_BEFORE_GRAB, failedPinLines, noiseLine, pinnedSessionUrl, pixelWhy, probeOutFile, shadowHalfExercised, summarizeAbLog, summarizeDefaultsLog, summarizeFloodLog, summarizeRuleLog, summarizeShadowHalf, type AbLogEntry } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario, yawForCompass, type PerfScenario } from './lib/perf-scenario.ts';

const AB = process.env.AB ?? 'cull';
if (!['cull', 'casters', 'flood', 'doorclose', 'doorquery', 'occlusion', 'defaults'].includes(AB)) throw new Error(`AB=${AB}: use cull, casters, flood, doorclose, doorquery, occlusion or defaults`);
const CASTERS = AB === 'casters';
const FLOOD = AB === 'flood';
/** AB=doorclose|doorquery|occlusion (perf-lab candidate doorway-occlusion): flood on both sides, the A/B is the occlusion rule(s); a rule not under test is held explicitly off on both sides (the rules are on by default). AB=flood holds both rules off too. */
const RULES = isRuleMode(AB as AbMode);
/** QUERY_PROXY=1: the late doorway proxy draw is on for AB=doorquery|occlusion (its draws count in callsB, so callsA - callsB is the net saving). */
const QUERY_PROXY = process.env.QUERY_PROXY === '1';
const QUERY_RULE = AB === 'doorquery' || AB === 'occlusion' || AB === 'defaults';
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
if (CONTROL !== '' && CONTROL !== 'nulls' && CONTROL !== 'inplace') throw new Error(`CONTROL=${CONTROL}: use nulls or inplace`);
if (CONTROL === 'inplace' && !FLOOD) throw new Error('CONTROL=inplace is the AB=flood matched control');
if ((CASTERS || RULES) && CONTROL) throw new Error(`AB=${AB} has no CONTROL variant`);
/** AB=flood and AB=casters run the town scenarios' poses (their own preset, tier rows and time of day, pinned by gotoScenarioTask); the flood default is both town scenarios. */
/** AB=doorquery|occlusion: live time after each turn for the query answers to settle (ms). */
const QUERY_SETTLE_MS = Number(process.env.QUERY_SETTLE_MS ?? 800);
const SCENARIOS = (process.env.SCENARIOS ?? (FLOOD || RULES ? 'town-40fps,town-noon' : 'town-40fps')).split(',').map((x) => x.trim()).filter(Boolean);


interface Row { preset: string; pose: 'outdoor' | 'indoor' | 'town'; time: number | null; scenario?: string; floodCulled?: { a: number; b: number }; floodGates?: number; floodFallbackGates?: number; casterCulled?: { a: number; b: number }; culledTotal?: { a: number; b: number }; abLog?: AbLogEntry[]; noise?: string[]; indoorView: boolean; cullStats: unknown; pixels: PixelResult[]; pass: boolean; why: string[]; particlesHidden: Record<number, number>; control?: string; nullDraws?: Record<number, number> }

// AB=casters opens the page with the town scenario's two URL switches (?degmul=, ?renderAdapt=), so the whole session, the park poses included, runs with the
// degrade controller pinned and dynamic resolution off, and the scenario's pins can hold at the town pose (they are read once at page load).
const townScenarios: PerfScenario[] = CASTERS || FLOOD || RULES ? SCENARIOS.map((n) => loadScenario(n)) : [];
const townScenario = townScenarios[0] ?? null;
// --attach [endpoint] / AC_ATTACH attach to a running browser (the live-stack Edge); otherwise launch on the GPU.
const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, ...(townScenario ? { url: pinnedSessionUrl(townScenario) } : {}) });
const rows: Row[] = [];
let code = 0;
try {
  const hooks = await page.evaluate(hookCheckScript(AB as AbMode)) as string;
  if (hooks) { console.error(`[probe-doorway-cull-ab] the page lacks ${hooks} (a build without the cull, or not the DreamWeave edition)`); code = 2; }
  else {
    await page.evaluate(freezeTimeScript(TIMES[0]));
    if (!CONTROL) {
      // AB=casters: the cull stays on, A = the old caster rule, B = casters culled; AB=flood: the cull stays on, A = the flood off, B = the flood on.
      // Every switch is logged with the culled count the toggle answered.
      await page.evaluate(abSetScript(AB as AbMode, QUERY_PROXY));
    }
    interface Run { pose: 'outdoor' | 'indoor' | 'town'; tele: string; yaws: number[]; time: number | null; scenario?: PerfScenario }
    const runs: Run[] = [];
    for (const time of CASTERS ? TIMES : [TIMES[0]]) {
      runs.push({ pose: 'outdoor', tele: TELE, yaws: YAWS, time });
      if (INDOOR_TELE) runs.push({ pose: 'indoor', tele: INDOOR_TELE, yaws: [YAWS[0]], time });
    }
    // The owner's captured town views (perf-lab/scenarios/town-40fps.json, town-noon.json): their own preset, tier rows and time of day, pinned by gotoScenarioTask.
    for (const sc of townScenarios) runs.push({ pose: 'town', tele: sc.teleport, yaws: [(yawForCompass(sc.heading) * 180) / Math.PI], time: sc.pins.timeOfDay, scenario: sc });
    let lastTele = '';
    for (const { pose, tele, yaws, time, scenario } of runs) {
      if (scenario) {
        const g = await gotoScenarioTask(page, scenario);
        lastTele = '';
        if (!g.arrived || !g.report?.held) {
          const lines = !g.arrived ? ['the teleport never landed'] : failedPinLines(g.report!);
          console.log(`[town] FAIL scenario ${scenario.name} not pinned:`);
          for (const l of lines) console.log(`[town]   ${l}`);
          code = 1;
          rows.push({ preset: scenario.preset, pose, time, indoorView: false, cullStats: null, pixels: [], pass: false, why: [`scenario ${scenario.name} not pinned`, ...lines], particlesHidden: {} });
          continue;
        }
      } else {
        if (tele && tele !== lastTele) { await adminCommand(page, tele); await page.waitForTimeout(SETTLE_MS); lastTele = tele; }
        await page.evaluate(freezeTimeScript(time));
      }
      for (const preset of scenario ? [scenario.preset] : PRESETS) {
        await page.evaluate(presetScript(preset, !scenario));
        await page.waitForTimeout(scenario ? 1000 : 5000); // program warm-up after the switch
        const active = await page.evaluate(ACTIVE_PRESET_SCRIPT) as string;
        if (active !== preset) throw new Error(`preset ${preset} did not become active (active is ${active})`);
        if (CASTERS || FLOOD || RULES) await page.evaluate(RESET_AB_LOG_SCRIPT);
        const nullCounts = new Map<number, number>();
        const particlesHidden = new Map<number, number>();
        const pixels = await pixelAB(page, yaws, (s) => console.log(`[${preset} ${pose}${time === null ? '' : ' ' + time}] ${s}`), {
          freeze: FREEZE, locate: LOCATE, rendersBeforeGrab: CASTERS || FLOOD || RULES ? CASTER_RENDERS_BEFORE_GRAB : 0, locateHiddenKey: CONTROL ? undefined : DOORWAY_CULLED_KEY,
          beforeCapture: async (yaw) => {
            if (PARTICLES === 'hide') particlesHidden.set(yaw, await page.evaluate(hideParticlesTask()) as number);
            // The query rule reads GPU answers a frame or more late and pixelAB renders synchronously: after the turn to this heading let live frames run (the queries are on, dry,
            // on side A) so the hidden state reflects this view before B switches the rule on.
            if (QUERY_RULE) await page.waitForTimeout(QUERY_SETTLE_MS);
            if (!CONTROL) return;
            if (CONTROL === 'inplace') {
              const n = await page.evaluate(buildInPlaceNullsTask()) as number;
              nullCounts.set(yaw, n);
              console.log(`[${preset} ${pose}] CONTROL inplace at ${yaw}: ${n} flood-hidden meshes drawn as zero-pixel draws in place on B (union cull on, flood off on both sides)`);
              return;
            }
            const n = await page.evaluate(buildNullDrawsTask(DOORWAY_CULLED_KEY, FLOOD)) as number;
            nullCounts.set(yaw, n);
            console.log(`[${preset} ${pose}] CONTROL nulls at ${yaw}: ${n} null draws (B shows them, the cull stays off)`);
          },
        });
        if (PARTICLES === 'hide') await page.evaluate(restoreParticlesTask());
        if (CONTROL) await page.evaluate(REMOVE_NULL_DRAWS_SCRIPT);
        const after = await page.evaluate(AFTER_ROW_SCRIPT) as { indoorView: boolean; stats: unknown };
        // AB=casters judges the A-vs-B diff only (the repeat is information); AB=cull keeps its contract, diff 0 and repeat 0.
        const why: string[] = pixelWhy(pixels, !CASTERS);
        for (const p of pixels) {
          if (pose === 'indoor' && p.callsB !== p.callsA) why.push(`yaw ${p.yaw}: indoor callsB ${p.callsB} != callsA ${p.callsA}`);
        }
        if (CONTROL) {
          for (const p of pixels) {
            const n = nullCounts.get(p.yaw) ?? 0;
            if (CONTROL === 'inplace') { if (n === 0) why.push(`yaw ${p.yaw}: the flood hides nothing here, so there is nothing to null`); if (p.callsB !== p.callsA) why.push(`yaw ${p.yaw}: in-place control callsB ${p.callsB} != callsA ${p.callsA}`); }
            else if (pose === 'outdoor' && n === 0) why.push(`yaw ${p.yaw}: control built no null draws (the cull hides nothing here)`);
            else if (p.callsB - p.callsA < n) why.push(`yaw ${p.yaw}: control callsB - callsA = ${p.callsB - p.callsA}, expected at least ${n} (null draws not drawn)`);
          }
        } else if (!CASTERS && pose === 'outdoor' && !pixels.some((p) => p.callsB < p.callsA)) why.push('outdoor: callsB < callsA at no heading (the cull removed nothing)');
        let shadowHalf: boolean | undefined, casterCulled: { a: number; b: number } | undefined, culledTotal: { a: number; b: number } | undefined, abLog: AbLogEntry[] | undefined, noise: string[] | undefined;
        if (CASTERS) {
          // What the toggle took out of the world draw, from the stats each switch answered (the cull's update on that side), and the state it was answered in.
          abLog = await page.evaluate(READ_AB_LOG_SCRIPT) as AbLogEntry[];
          const sum = summarizeAbLog(abLog, preset);
          casterCulled = sum.casterCulled; culledTotal = sum.culledTotal;
          shadowHalf = shadowHalfExercised(sum, abLog);
          console.log(`[${preset} ${pose} ${time}] casters hidden for the world draw: A (old rule) ${casterCulled.a}, B ${casterCulled.b}; furniture + object parts culled in all: A ${culledTotal.a}, B ${culledTotal.b}; ${sum.switches} switches, shadow gate off at ${sum.gateOff}; shadowHalfExercised ${shadowHalf}`);
          for (const pr of sum.problems) why.push(pr);
          if (pose === 'town' && !(casterCulled.b > casterCulled.a)) why.push(`town: B hid ${casterCulled.b} casters, A ${casterCulled.a} (the toggle changed nothing, so diff 0 proves nothing)`);
          noise = pixels.filter((p) => p.diff !== 0 || p.sameModeRepeatDiff !== 0).map(noiseLine);
          for (const n of noise) console.log(`[${preset} ${pose} ${time}] info (not judged) ${n}`);
        }
        let floodSum: ReturnType<typeof summarizeFloodLog> | undefined;
        if (FLOOD && !CONTROL) {
          // What the toggle took out of the draw list, from the stats each switch answered (the cull's update on that side), and the state it was answered in.
          abLog = await page.evaluate(READ_AB_LOG_SCRIPT) as AbLogEntry[];
          // At the town pose and the outdoor park the flood must hide something on side B, and a town row must draw fewer calls with it (the indoor pose stands the cull down: B draws what A draws).
          floodSum = summarizeFloodLog(abLog, preset, pose === 'town');
          console.log(`[${preset} ${pose} ${time}] whole cull hides: A ${floodSum.culled.a}, B ${floodSum.culled.b}; flood hid on B ${floodSum.floodCulled.b} (A ${floodSum.floodCulled.a}); gates walked ${floodSum.floodGates}, fell back ${floodSum.floodFallbackGates}; ${floodSum.switches} switches`);
          for (const pr of floodSum.problems) why.push(pr);
          if (pose === 'town') for (const p of pixels) if (!(p.callsB < p.callsA)) why.push(`yaw ${p.yaw}: town callsB ${p.callsB} is not below callsA ${p.callsA} (the flood removed no draw)`);
          if (pose === 'outdoor' && !pixels.some((p) => p.callsB < p.callsA)) why.push('outdoor: callsB < callsA at no heading (the flood removed no draw)');
        }
        let ruleSum: ReturnType<typeof summarizeRuleLog> | undefined;
        if (RULES) {
          abLog = await page.evaluate(READ_AB_LOG_SCRIPT) as AbLogEntry[];
          ruleSum = summarizeRuleLog(abLog, preset, pose === 'town');
          console.log(`[${preset} ${pose} ${time}] whole cull hides: A ${ruleSum.culled.a}, B ${ruleSum.culled.b}; dead gates A ${ruleSum.deadGates.a}, B ${ruleSum.deadGates.b} (door-blocked ${ruleSum.doorBlockedGates}, query-hidden ${ruleSum.queryHiddenGates}, erases hidden ${ruleSum.erasesHidden.b}); ${ruleSum.switches} switches`);
          for (const pr of ruleSum.problems) why.push(pr);
          if (AB === 'defaults') for (const pr of summarizeDefaultsLog(abLog)) why.push(pr);
          if (pose === 'town') for (const p of pixels) if (!(p.callsB < p.callsA)) why.push(`yaw ${p.yaw}: town callsB ${p.callsB} is not below callsA ${p.callsA} (the rule removed no draw)`);
        }
        if (pose === 'indoor' && !after.indoorView) why.push('indoor pose: the indoor view is not active (the camera is not in a cell that sees outside); move INDOOR_TELE');
        const pass = why.length === 0;
        if (!pass) code = 1;
        console.log(`[${preset} ${pose}${time === null ? '' : ' ' + time}] ${pass ? 'PASS' : 'FAIL'} ${why.join('; ')} stats ${JSON.stringify(after.stats)}`);
        rows.push({ preset, pose, time, ...(scenario ? { scenario: scenario.name } : {}), ...(ruleSum ? { abLog, culledTotal: ruleSum.culled, ruleSummary: ruleSum } : {}), ...(floodSum ? { abLog, culledTotal: floodSum.culled, floodCulled: floodSum.floodCulled, floodGates: floodSum.floodGates, floodFallbackGates: floodSum.floodFallbackGates } : {}), ...(casterCulled ? { casterCulled, culledTotal, abLog, noise, shadowHalfExercised: shadowHalf } : {}), indoorView: after.indoorView, cullStats: after.stats, pixels, pass, why, particlesHidden: Object.fromEntries(particlesHidden), ...(CONTROL ? { control: CONTROL, nullDraws: Object.fromEntries(nullCounts) } : {}) });
      }
    }
  }
} finally {
  await page.evaluate(restoreParticlesTask()).catch(() => {});
  await page.evaluate(RESTORE_PAGE_SCRIPT).catch(() => {});
  await browser.close();
}
// AB=casters: did any row test the shadow half (gate on, casters hidden and revealed)? None did = the run proves nothing about the shadow pass, so it fails.
const shadowHalf = CASTERS && code !== 2 ? summarizeShadowHalf(rows) : null;
if (shadowHalf) {
  console.log(`[summary] ${shadowHalf.line}`);
  if (!shadowHalf.ok) code = 1;
}
const file = probeOutFile({ stamp: new Date().toISOString().replace(/[:.]/g, '-'), tag: TAG });
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify({ ab: AB, times: TIMES, tele: TELE, indoorTele: INDOOR_TELE, yaws: YAWS, presets: PRESETS, timeOfDay: TIME_OF_DAY, freeze: FREEZE, locate: LOCATE, control: CONTROL || null, particles: PARTICLES, ...(shadowHalf ? { shadowHalf } : {}), rows }, null, 1) + '\n');
console.log('wrote', file, code === 0 ? 'ALL PASS' : code === 1 ? 'FAILED' : 'NO HOOKS');
process.exit(code);
