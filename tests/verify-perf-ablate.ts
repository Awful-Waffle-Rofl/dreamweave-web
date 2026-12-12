/**
 * perf-ablate: the ablation catalog (tools/lib/ablations.ts), the slice runner and analysis (tools/lib/perf-ablate-lib.ts) and the CLI
 * (tools/perf-ablate.ts), against the fake page in tests/_harness/perfAblateWorld.ts (real three.js scene, real hidden-subtree matrix skip, real
 * FramePhaseTimer; the other members mirror the shapes cited in that file). No browser, no source-text reads.
 *
 * Every assertion about size is against the fake world's KNOWN cost model (FAKE_COSTS), so a test run on trivial data fails: with no animated objects
 * the objects.anim row cannot reach its expected -3.3 ms, and a control that would pass with zero draws everywhere is refused by judgeControl.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ABLATIONS, ABLATION_NAMES, CELL_CLIP_TAG_KEY, SHADOW_ROW_NAMES, CONTROL_FRAMES, CULL_TAG_KEY, ablationAddsWork, ablationBaseParams, ablationByName, diffFingerprints, fingerprintTask, judgeControl, restoreCheck,
  type Ablation, type SceneFingerprint,
} from '../tools/lib/ablations.ts';
import {
  FLOOR_PAIRS, METRIC_KEYS, ScheduleError, shadowTallySummary, analyze, assertFloorSupport, baseSlicesIn, buildSchedule, distinctSplits, floorOf, metricSeries, runSchedule, type SliceRecord,
} from '../tools/lib/perf-ablate-lib.ts';
import { compareArms, diffOfMedians, median, noiseFloor, sessionMedians } from '../tools/lib/perf-stats.ts';
import { DEFAULT_SLICES, EXIT_REFUSED, EXIT_USAGE, defaultDeps, formatSummary, gpuLine, gpuSplitLine, gpuSplitUnavailableLine, shadowTallyLines, liveRunner, ownPorts, parseArgs, preflightPorts, runAblate, type AblateOptions, type LiveRunner, type PerfAblateDeps } from '../tools/perf-ablate.ts';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, withLiveLock, type PreflightResult } from '../tools/lib/perf-preflight.ts';
import type { SettleGateResult } from '../tools/lib/population.ts';
import { CrowdSpawnError, CrowdTargetError, type CrowdSnapshot } from '../tools/lib/crowd-spawn.ts';
import { COMBAT_CHAT_EXEMPT_ARM, COMBAT_MIN_ENGAGED, COMBAT_TAIL_MIN_BASE, COMBAT_MIN_MEDIAN_LINES, combatMaxSilent, judgeCombat, probeCombat } from '../tools/lib/combat-gate.ts';
import type { PerfScenario, PinReport, PinState } from '../tools/lib/perf-scenario.ts';
import * as THREE from 'three';
import { FAKE_COSTS, FAKE_GPU, FULL_WORLD, createFakeWorld, pageFlagsFor, type FakeObject, type WorldSpec } from './_harness/perfAblateWorld.ts';
import { setFillerSkipEnabled } from '../packages/renderer/src/effects/DatLightBudget.ts';
import { DOORWAY_CULLED_KEY } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.ts';
import { SOFTWARE_RENDERER_RE, formatRenderer, isSoftwareRenderer, readRenderer } from '../tools/lib/perf-renderer.ts';

const fp = async (w: ReturnType<typeof createFakeWorld>): Promise<SceneFingerprint> => (await w.page.evaluate(fingerprintTask())) as SceneFingerprint;
const RUN = { sliceMs: 500, settleMs: 100, tolerantFingerprint: false };
const CYCLES = 6;

async function record(spec: WorldSpec, names: string[], cycles = CYCLES): Promise<{ records: SliceRecord[]; ablations: Ablation[]; world: ReturnType<typeof createFakeWorld> }> {
  const world = createFakeWorld(spec);
  const ablations = names.map(ablationByName);
  const records = await runSchedule(world.page, buildSchedule(names, cycles), ablations, RUN);
  return { records, ablations, world };
}

describe('catalog', () => {
  it('has the v1 entries, each with apply, revert and a control', () => {
    expect(ABLATION_NAMES).toEqual(expect.arrayContaining([
      'objects.anim', 'objects.anim.remote', 'objects.hidden', 'buildings.hidden', 'scenery.hidden', 'terrain.hidden', 'particles.hidden', 'sky.hidden', 'hud.hidden', 'shadows.off', 'render.null',
      'objects.cullcasters-off', 'doorway.flood', 'doorway.query', 'doorway.doorclose', 'doorway.planes', 'terrain.cull', 'terrain.overlayarray', 'draw.opaquesort', 'indoor.backdropclip', 'interiors.far',
      'lights.weapons.off', 'lights.setup.off', 'lights.all.off', 'lights.total8', 'lights.filler.skip.off', 'shadows+lights.off', 'creature.walk.off', 'creature.offscreen.off', 'objects.unreached.cull.off', 'dungeoncells.flood.off',
      'lod.fast.off', 'anim.lod.off', 'cutout.batch.off', 'indoor.backdrop.skipempty.off', 'indoor.backdrop.backportals.off', 'particles.cull.off', 'particles.freeze.off', INDOOR_SKIP_ROW,
    ]));
    expect(new Set(ABLATION_NAMES).size).toBe(ABLATION_NAMES.length);
    for (const a of ABLATIONS) {
      expect(a.apply.length, a.name).toBeGreaterThan(20);
      expect(a.revert.length, a.name).toBeGreaterThan(20);
      expect(a.control.observe, a.name).toContain(`${CONTROL_FRAMES}`);
      expect(a.describe, a.name).toMatch(/\S/);
      expect(`${a.name}${a.describe}${a.apply}${a.revert}${a.control.observe}`, a.name).not.toMatch(new RegExp('[' + String.fromCharCode(0x2013, 0x2014) + ']'));
    }
  });
  it('refuses an unknown name and says what the catalog holds', () => {
    expect(() => ablationByName('nope.hidden')).toThrow(/catalog: objects\.anim/);
  });
});

/** The page a perf-ablate session opens for a row: the doorway rules are ON by default (the fake too), and Ablation.baseParams holds the ones the row is not measuring OFF; the generic loops below start every world that way, as the night run does. */
const rowWorld = (name: string, spec: WorldSpec = FULL_WORLD): ReturnType<typeof createFakeWorld> => createFakeWorld({ ...pageFlagsFor(ablationBaseParams([name])), ...spec, ...(name === 'renderer.acgl2' ? { acgl2: true } : {}) });
/** shadows.indoorskip.off measures an indoor pose with a shadow pass the skip can hold off (the fake's `indoorShadowSkip`); every other row's world is as given. */
const INDOOR_SKIP_ROW = 'shadows.indoorskip.off';
/** renderer.acgl2 measures a page that has the acgl2 contract (a world without it is the row's refusal case). */
const ACGL2_ROW = 'renderer.acgl2';
const ACGL2_WORLD: WorldSpec = { ...FULL_WORLD, acgl2: true };
const forAblation = (a: { name: string }, spec: WorldSpec): ReturnType<typeof createFakeWorld> => createFakeWorld({ ...spec, ...(a.name === ACGL2_ROW ? { acgl2: true } : {}), ...(a.name === INDOOR_SKIP_ROW ? { shadows: true, indoorShadowSkip: true } : {}), ...pageFlagsFor(ablationBaseParams([a.name])) });

describe('apply then revert', () => {
  for (const a of ABLATIONS) {
    it(`${a.name}: apply changes the scene fingerprint and revert restores it exactly`, async () => {
      const w = forAblation(a, FULL_WORLD);
      const before = await fp(w);
      const info = await w.page.evaluate(a.apply);
      const during = await fp(w);
      expect(diffFingerprints(before, during).length, `${a.name} apply did nothing observable (info ${JSON.stringify(info)})`).toBeGreaterThan(0);
      await w.page.evaluate(a.apply); // idempotent: a second apply must not overwrite what the first saved
      await w.page.evaluate(a.revert);
      const after = await fp(w);
      expect(diffFingerprints(before, after)).toEqual([]);
    });
  }
  it('terrain.cull: a pool mesh created between apply and revert does not refuse the restore check (the handle is a scalar, not a per-mesh string)', async () => {
    const a = ablationByName('terrain.cull');
    const w = forAblation(a, FULL_WORLD);
    const before = await fp(w);
    const applyInfo = await w.page.evaluate(a.apply);
    w.growTerrainPool(); // streaming adds a bucket mesh mid-slice; it takes the flag that is on
    const revertInfo = await w.page.evaluate(a.revert);
    const after = await fp(w);
    expect(restoreCheck(before, after, applyInfo, revertInfo).mismatched).toEqual([]);
  });
  it('an unrelated row is not refused when a pool mesh appears during its slice', async () => {
    const a = ablationByName('objects.anim');
    const w = forAblation(a, FULL_WORLD);
    const before = await fp(w);
    const applyInfo = await w.page.evaluate(a.apply);
    w.growTerrainPool();
    const revertInfo = await w.page.evaluate(a.revert);
    expect(restoreCheck(before, await fp(w), applyInfo, revertInfo).mismatched).toEqual([]);
  });
  it('terrain.cull apply and revert only toggle the flag: the product\'s rebuild hook stays installed and fires while culling is on', async () => {
    const a = ablationByName('terrain.cull');
    const w = forAblation(a, FULL_WORLD);
    const seen: THREE.Object3D[] = [];
    w.installTerrainHook((m) => { seen.push(m); });
    await w.page.evaluate(a.apply);
    expect(w.hasTerrainHook()).toBe(true);
    const grown = w.growTerrainPool();
    expect(seen).toEqual([grown]); // the ablated arm runs with the hook, like the shipped flag
    await w.page.evaluate(a.revert);
    expect(w.hasTerrainHook()).toBe(true);
    w.growTerrainPool();
    expect(seen).toEqual([grown]); // culling off again: not called
  });
  it('a root that was already hidden goes back hidden', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const pre = w.scene.children.find((c) => c.name.startsWith('sceneryinst_'))!;
    pre.visible = false;
    const a = ablationByName('scenery.hidden');
    await w.page.evaluate(a.apply);
    await w.page.evaluate(a.revert);
    expect(pre.visible).toBe(false);
    expect(w.scene.children.filter((c) => c.name.startsWith('sceneryinst_') && c.visible).length).toBe(FULL_WORLD.scenery - 1);
  });
  it('objects.hidden leaves the local player visible; objects.anim leaves no own property after revert', async () => {
    const w = createFakeWorld(FULL_WORLD);
    await w.page.evaluate(ablationByName('objects.hidden').apply);
    expect(w.scene.children.find((c) => c.name === 'player_character')!.visible).toBe(true);
    expect(w.scene.children.filter((c) => c.name.startsWith('server_') && c.visible).length).toBe(0);
    await w.page.evaluate(ablationByName('objects.anim').apply);
    expect(Object.prototype.hasOwnProperty.call(w.som, 'updateAnimations')).toBe(true);
    await w.page.evaluate(ablationByName('objects.anim').revert);
    expect(Object.prototype.hasOwnProperty.call(w.som, 'updateAnimations')).toBe(false);
  });
  it('interiors.hidden hides the cell groups only while renderer.render runs, and the game keeps its own visible flags', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const cells = w.scene.children.filter((c) => c.name.startsWith('envcell_'));
    expect(cells.length).toBe(FULL_WORLD.cellMeshes);
    const a = ablationByName('interiors.hidden');
    await w.page.evaluate(a.apply);
    // The game re-shows a cell every frame (applySurfaceCellVisibility): make that happen here and watch what the draw sees.
    const seen: boolean[] = [];
    const real = w.renderer.renderBufferDirect;
    w.renderer.renderBufferDirect = function (...args: unknown[]) { const o = args[4] as THREE.Object3D; if (o.name.startsWith('envcell_')) seen.push(o.visible); return real.apply(this, args); };
    for (const c of cells) c.visible = true;
    w.renderer.render(w.scene, w.sceneManager.scene);
    w.renderer.renderBufferDirect = real;
    expect(seen).toEqual([]); // no cell group reached a draw
    expect(cells.every((c) => c.visible)).toBe(true); // shown again after the render
    await w.page.evaluate(a.revert);
    expect(Object.prototype.hasOwnProperty.call(w.renderer, 'render')).toBe(false);
    seen.length = 0;
    w.renderer.renderBufferDirect = function (...args: unknown[]) { const o = args[4] as THREE.Object3D; if (o.name.startsWith('envcell_')) seen.push(o.visible); return real.apply(this, args); };
    w.renderer.render(w.scene, w.sceneManager.scene);
    w.renderer.renderBufferDirect = real;
    expect(seen.length).toBe(cells.length); // control: with the ablation reverted the same groups are drawn
  });
  it('interiors.hidden gives a group the game already hid back as it was, and walks the scene once per JS task', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const cells = w.scene.children.filter((c) => c.name.startsWith('envcell_'));
    const a = ablationByName('interiors.hidden');
    await w.page.evaluate(a.apply);
    const drawn: string[] = [];
    const real = w.renderer.renderBufferDirect;
    w.renderer.renderBufferDirect = function (...args: unknown[]) { const o = args[4] as THREE.Object3D; if (o.name.startsWith('envcell_')) drawn.push(o.name); return real.apply(this, args); };
    // A group the game already hid stays hidden after the render (never forced visible).
    cells[0].visible = false;
    w.renderer.render(w.scene, w.sceneManager.scene);
    expect(cells[0].visible).toBe(false);
    expect(cells.slice(1).every((c) => c.visible)).toBe(true);
    // One scene walk per task: a cell group added after the first render of the task is not seen by the second render of the same task (a documented staleness), and is by the next task.
    const late = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    late.name = 'envcell_deadbeef';
    w.scene.add(late);
    w.renderer.render(w.scene, w.sceneManager.scene);
    const sameTask = drawn.filter((n) => n === 'envcell_deadbeef').length;
    await Promise.resolve();
    await Promise.resolve();
    drawn.length = 0;
    w.renderer.render(w.scene, w.sceneManager.scene);
    w.renderer.renderBufferDirect = real;
    expect(sameTask).toBeGreaterThan(0); // the cached list did not include the late group
    expect(drawn).toEqual([]); // the next task walks again and hides it
    expect(late.visible).toBe(true);
    await w.page.evaluate(a.revert);
  });
  it('a frameHook that was set goes back as the same function', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const hook = w.sceneManager.frameHook;
    await w.page.evaluate(ablationByName('render.null').apply);
    expect(w.sceneManager.frameHook).not.toBe(hook);
    await w.page.evaluate(ablationByName('render.null').revert);
    expect(w.sceneManager.frameHook).toBe(hook);
  });
});

describe('controls', () => {
  for (const a of ABLATIONS) {
    it(`${a.name}: observed quantity is above 0 in base and passes its control once applied`, async () => {
      // Both shadow-pass ablations observe the caster pass, which only runs with `shadows` (FULL_WORLD is a world with no pass: night, interior).
      const w = forAblation(a, SHADOW_ROW_NAMES.includes(a.name) ? { ...FULL_WORLD, shadowCasters: true } : a.name === 'shadows.off' || a.name === 'objects.cullcasters-off' || a.name === 'shadows+lights.off' ? { ...FULL_WORLD, shadows: true } : FULL_WORLD);
      const base = (await w.page.evaluate(a.control.observe)) as number;
      // A row that SETS a condition (expect 'equals') is read in the other state in base: it must not already read as the wanted value there, or the control would pass by itself.
      if (a.control.expect.kind === 'equals') expect(base, `${a.name} base quantity must not already be the wanted condition`).not.toBe(a.control.expect.value);
      else expect(base, `${a.name} base quantity`).toBeGreaterThan(0);
      await w.page.evaluate(a.apply);
      const abl = (await w.page.evaluate(a.control.observe)) as number;
      expect(judgeControl(a.control.expect, [base], [abl]).ok, `${a.name}: base ${base} ablated ${abl}`).toBe(true);
      // The observer leaves the page as it found it.
      await w.page.evaluate(a.revert);
      expect(Object.prototype.hasOwnProperty.call(w.renderer, 'renderBufferDirect')).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(w.som), 'updateAnimations')).toBe(true);
    });
  }
  describe('renderer.acgl2 control', () => {
    const row = ablationByName('renderer.acgl2');
    it('is in the catalog and says its delta is acgl2 minus three', () => {
      expect(ABLATION_NAMES).toContain('renderer.acgl2');
      expect(row.describe).toMatch(/acgl2 MINUS three/);
      expect(row.describe).toMatch(/negative = acgl2 cheaper/);
      expect(ablationAddsWork('renderer.acgl2')).toBe(false);
    });
    it('apply turns acgl2 on through acDebug.setAcgl2(true), revert turns it off, and the control reads 1 only while it draws', async () => {
      const w = createFakeWorld(ACGL2_WORLD);
      expect(await w.page.evaluate('window.__ac.acgl2.enabled')).toBe(false);
      expect(await w.page.evaluate(row.control.observe)).toBe(0);
      await w.page.evaluate(row.apply);
      expect(await w.page.evaluate('window.__ac.acgl2.enabled')).toBe(true);
      expect(await w.page.evaluate(row.control.observe)).toBe(1);
      await w.page.evaluate(row.revert);
      expect(await w.page.evaluate('window.__ac.acgl2.enabled')).toBe(false);
      expect(await w.page.evaluate(row.control.observe)).toBe(0);
    });
    it('FAILS LOUDLY when window.acDebug.setAcgl2 is missing (a build without acgl2): apply and the control both throw', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, acgl2: false });
      await expect(w.page.evaluate(row.control.observe)).rejects.toThrow(/setAcgl2 is missing/);
      await expect(w.page.evaluate(row.apply)).rejects.toThrow(/setAcgl2 is missing/);
      await expect(w.page.evaluate(row.revert)).rejects.toThrow(/setAcgl2 is missing/);
    });
    it('FAILS LOUDLY when window.__ac.acgl2 (or its stats) is missing although setAcgl2 exists', async () => {
      const w = createFakeWorld(ACGL2_WORLD);
      await w.page.evaluate('delete window.__ac.acgl2.stats');
      await expect(w.page.evaluate(row.control.observe)).rejects.toThrow(/__ac\.acgl2 \(with \.stats\) is missing/);
      await w.page.evaluate('delete window.__ac.acgl2');
      await expect(w.page.evaluate(row.control.observe)).rejects.toThrow(/__ac\.acgl2 \(with \.stats\) is missing/);
    });
    it('FAILS when, after apply, acgl2 is on but stats.draws is not above 0: the control reads 0 and judgeControl refuses', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, acgl2: { noDraws: true } });
      await w.page.evaluate(row.apply);
      const abl = (await w.page.evaluate(row.control.observe)) as number;
      expect(abl).toBe(0);
      expect(judgeControl(row.control.expect, [0], [abl]).ok).toBe(false);
    });
    it('FAILS when stats.draws is not a number', async () => {
      const w = createFakeWorld(ACGL2_WORLD);
      await w.page.evaluate(row.apply);
      await w.page.evaluate('Object.defineProperty(window.__ac.acgl2.stats, "draws", { get: () => "9", set: () => undefined })');
      await expect(w.page.evaluate(row.control.observe)).rejects.toThrow(/draws is not a number/);
    });
    it('FAILS when draws are above 0 but acgl2 is not enabled (stale stats from a run that was switched off)', async () => {
      const w = createFakeWorld(ACGL2_WORLD);
      await w.page.evaluate('window.__ac.acgl2.stats.draws = 50');
      expect(await w.page.evaluate(row.control.observe)).toBe(0);
    });
  });
  it('the draw observer agrees with an independent host-side count', async () => {
    const w = createFakeWorld(FULL_WORLD);
    expect(await w.page.evaluate(ablationByName('scenery.hidden').control.observe)).toBe(w.drawsByPrefix('sceneryinst_', 3));
    expect(await w.page.evaluate(ablationByName('scenery.hidden').control.observe)).toBe(FULL_WORLD.scenery);
    expect(await w.page.evaluate(ablationByName('objects.hidden').control.observe)).toBe(w.drawsByPrefix('server_', 3));
    expect(await w.page.evaluate(ablationByName('objects.hidden').control.observe)).toBe(FULL_WORLD.objects * 2); // each server object has two part meshes
  });
  it('the call observer counts one real updateAnimations per frame', async () => {
    const w = createFakeWorld(FULL_WORLD);
    expect(await w.page.evaluate(ablationByName('objects.anim').control.observe)).toBe(1);
  });
  it('judgeControl marks ONLY the base-0 refusal as vacuous (the other failures are faults, not data)', () => {
    const zero = { kind: 'zero' } as Parameters<typeof judgeControl>[0];
    expect(judgeControl(zero, [0, 0], [0, 0])).toMatchObject({ ok: false, vacuous: true });
    expect(judgeControl(zero, [3, 3], [2, 0])).toMatchObject({ ok: false });
    expect(judgeControl(zero, [3, 3], [2, 0]).vacuous).toBeUndefined();
    expect(judgeControl(zero, [], [0]).vacuous).toBeUndefined();
    expect(judgeControl(zero, [3, 3], [0, 0])).toEqual({ ok: true, reason: 'base >= 3, ablated 0' });
  });
  it('a control with nothing to observe is vacuous and fails (zero draws everywhere would pass a naive check)', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, scenery: 0 });
    const a = ablationByName('scenery.hidden');
    const base = (await w.page.evaluate(a.control.observe)) as number;
    await w.page.evaluate(a.apply);
    const abl = (await w.page.evaluate(a.control.observe)) as number;
    expect([base, abl]).toEqual([0, 0]);
    const j = judgeControl(a.control.expect, [base], [abl]);
    expect(j.ok).toBe(false);
    expect(j.reason).toMatch(/vacuous/);
  });
  it('objects.cullcasters-off: the control counts shadow-pass draws of casters the cull hid (above 0 on, 0 off), and agrees with a host-side count', async () => {
    const a = ablationByName('objects.cullcasters-off');
    const w = createFakeWorld({ ...FULL_WORLD, shadows: true });
    expect(await w.page.evaluate(a.control.observe)).toBe(FULL_WORLD.heldCasters);
    expect(w.drawsByPrefix('held_caster_', 3)).toBe(FULL_WORLD.heldCasters!); // on: only the shadow pass draws them
    await w.page.evaluate(a.apply);
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    expect(w.drawsByPrefix('held_caster_', 3)).toBe(FULL_WORLD.heldCasters! * 2); // off: the world draw draws them too
    await w.page.evaluate(a.revert);
    expect(await w.page.evaluate(a.control.observe)).toBe(FULL_WORLD.heldCasters);
  });
  it('objects.cullcasters-off: revert puts back the toggle it found (a page that already had it off stays off), and a second apply keeps the first record', async () => {
    const a = ablationByName('objects.cullcasters-off');
    const w = createFakeWorld(FULL_WORLD);
    const dbg = w.page.win.acDebug as { setCullCasters(on?: boolean): { on: boolean } };
    dbg.setCullCasters(false);
    const info = await w.page.evaluate(a.apply) as { was: boolean; on: boolean };
    expect([info.was, info.on]).toEqual([false, false]);
    await w.page.evaluate(a.apply); // already applied: must not record `was` again
    await w.page.evaluate(a.revert);
    expect(dbg.setCullCasters().on).toBe(false);
    dbg.setCullCasters(true);
    await w.page.evaluate(a.apply);
    expect(dbg.setCullCasters().on).toBe(false);
    const rev = await w.page.evaluate(a.revert) as { restored: boolean };
    expect([rev.restored, dbg.setCullCasters().on]).toEqual([true, true]);
  });
  it('objects.cullcasters-off: no shadow pass (no `shadows`: night or interior; Classic) or no held casters leaves nothing to observe, so the row is refused as vacuous', async () => {
    const a = ablationByName('objects.cullcasters-off');
    // Each spec switches off exactly ONE thing the observation needs; the positive control (`shadows: true`, 3 held casters, gfx hook) reads above 0 in the test above.
    const specs: Array<[string, WorldSpec]> = [
      ['no shadows (night, interior)', { ...FULL_WORLD }],
      ['Classic (no gfx hook) with shadows requested', { ...FULL_WORLD, classic: true, shadows: true }],
      ['no held casters', { ...FULL_WORLD, shadows: true, heldCasters: 0 }],
    ];
    for (const [why, spec] of specs) {
      const w = createFakeWorld(spec);
      const base = (await w.page.evaluate(a.control.observe)) as number;
      await w.page.evaluate(a.apply);
      const abl = (await w.page.evaluate(a.control.observe)) as number;
      expect([base, abl], why).toEqual([0, 0]);
      expect(judgeControl(a.control.expect, [base], [abl]).reason, why).toMatch(/vacuous/);
    }
  });
  it('one shadow model: the held casters are drawn only inside shadowMap.render, so shadows.off removes them, and a world with no pass draws them nowhere', async () => {
    const world = createFakeWorld({ ...FULL_WORLD, shadows: true });
    expect(world.drawsByPrefix('held_caster_', 3)).toBe(FULL_WORLD.heldCasters!);
    await world.page.evaluate(ablationByName('shadows.off').apply);
    expect(world.drawsByPrefix('held_caster_', 3)).toBe(0); // the cull hides them from the world draw and the stubbed pass never reveals them
    expect(await world.page.evaluate(ablationByName('objects.cullcasters-off').control.observe)).toBe(0);
    await world.page.evaluate(ablationByName('shadows.off').revert);
    expect(world.drawsByPrefix('held_caster_', 3)).toBe(FULL_WORLD.heldCasters!);
    // The same world state as the vacuity cases above, seen from the other ablation: with no pass, neither shadows.off nor cullcasters-off has anything to observe.
    const night = createFakeWorld(FULL_WORLD);
    expect(night.drawsByPrefix('held_caster_', 3)).toBe(0);
    expect(await night.page.evaluate(ablationByName('shadows.off').control.observe)).toBe(0);
    expect(await night.page.evaluate(ablationByName('objects.cullcasters-off').control.observe)).toBe(0);
  });
  it('objects.cullcasters-off: a page without acDebug.setCullCasters refuses at apply, naming the missing handle', async () => {
    const w = createFakeWorld(FULL_WORLD);
    delete w.page.win.acDebug;
    await expect(w.page.evaluate(ablationByName('objects.cullcasters-off').apply)).rejects.toThrow(/acDebug\.setCullCasters is missing/);
  });
  it('creature.walk.off: adds work, flips the walk off and back to the override it found, and the control reads 0 off', async () => {
    const a = ablationByName('creature.walk.off');
    expect(a.addsWork).toBe(true);
    const w = createFakeWorld(FULL_WORLD);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBeGreaterThan(0);
    const applied = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean };
    expect(applied).toMatchObject({ was: null, on: false });
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(reverted.restored).toBe(true);
    expect(await w.page.evaluate(a.control.observe)).toBeGreaterThan(0);
  });
  it('creature.walk.off: a page without acDebug.setCreatureWalk refuses at apply, naming the missing handle', async () => {
    const w = createFakeWorld(FULL_WORLD);
    delete w.page.win.acDebug.setCreatureWalk;
    await expect(w.page.evaluate(ablationByName('creature.walk.off').apply)).rejects.toThrow(/acDebug\.setCreatureWalk is missing/);
  });
  it('creature.offscreen.off: adds work, flips the skip off and back to the override it found, and the control reads 0 off', async () => {
    const a = ablationByName('creature.offscreen.off');
    expect(a.addsWork).toBe(true);
    const w = createFakeWorld(FULL_WORLD);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBeGreaterThan(0);
    const applied = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean };
    expect(applied).toMatchObject({ was: null, on: false });
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(reverted.restored).toBe(true);
    expect(await w.page.evaluate(a.control.observe)).toBeGreaterThan(0);
  });
  it('creature.offscreen.off: a page without acDebug.setOffscreenObjects refuses at apply, naming the missing handle', async () => {
    const w = createFakeWorld(FULL_WORLD);
    delete w.page.win.acDebug.setOffscreenObjects;
    await expect(w.page.evaluate(ablationByName('creature.offscreen.off').apply)).rejects.toThrow(/acDebug\.setOffscreenObjects is missing/);
  });
  it('objects.unreached.cull.off: adds work, flips the unreached hide off and back to the override it found, and the control reads 0 off', async () => {
    const a = ablationByName('objects.unreached.cull.off');
    expect(a.addsWork).toBe(true);
    const w = createFakeWorld(FULL_WORLD);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBeGreaterThan(0);
    const applied = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean };
    expect(applied).toMatchObject({ was: null, on: false });
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(reverted.restored).toBe(true);
    expect(await w.page.evaluate(a.control.observe)).toBeGreaterThan(0);
  });
  it('objects.unreached.cull.off: a page without acDebug.setUnreachedObjects refuses at apply, naming the missing handle', async () => {
    const w = createFakeWorld(FULL_WORLD);
    delete w.page.win.acDebug.setUnreachedObjects;
    await expect(w.page.evaluate(ablationByName('objects.unreached.cull.off').apply)).rejects.toThrow(/acDebug\.setUnreachedObjects is missing/);
  });
  for (const [row, key, handleKey] of [['indoor.backdrop.skipempty.off', 'skipEmpty', 'framesEmpty'], ['indoor.backdrop.backportals.off', 'backPortals', 'backPortalsSkipped']] as const) {
    it(`${row}: adds work, turns one refinement off and back to the override it found, and the control reads 0 off (${handleKey})`, async () => {
      const a = ablationByName(row);
      expect(a.addsWork).toBe(true);
      expect(a.baseParams, 'the clip stays on in both arms: no page parameters').toBeUndefined();
      const w = createFakeWorld(FULL_WORLD);
      const base = (await w.page.evaluate(a.control.observe)) as number;
      expect(base).toBeGreaterThan(0);
      const applied = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean };
      expect(applied).toMatchObject({ was: null, on: false });
      expect(await w.page.evaluate(a.control.observe)).toBe(0);
      const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
      expect(reverted.restored).toBe(true);
      expect(await w.page.evaluate(a.control.observe)).toBeGreaterThan(0);
      expect(key).toBeTruthy();
    });
    it(`${row}: a page without acDebug.setBackdropSkips refuses at apply, naming the missing handle; one with the clip off refuses too`, async () => {
      const w = createFakeWorld(FULL_WORLD);
      const off = createFakeWorld({ ...FULL_WORLD, pageBackdropClip: false });
      await expect(off.page.evaluate(ablationByName(row).apply)).rejects.toThrow(/backdrop clip itself is off/);
      delete w.page.win.acDebug.setBackdropSkips;
      await expect(w.page.evaluate(ablationByName(row).apply)).rejects.toThrow(/acDebug\.setBackdropSkips is missing/);
    });
  }
  it('dungeoncells.flood.off: adds work, flips the cell flood off and back to the override it found, and the control reads 0 off', async () => {
    const a = ablationByName('dungeoncells.flood.off');
    expect(a.addsWork).toBe(true);
    const w = createFakeWorld(FULL_WORLD);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBeGreaterThan(0);
    const applied = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean };
    expect(applied).toMatchObject({ was: null, on: false });
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(reverted.restored).toBe(true);
    expect(await w.page.evaluate(a.control.observe)).toBeGreaterThan(0);
  });
  it('dungeoncells.flood.off: a page without acDebug.setDungeonCellFlood refuses at apply, naming the missing handle', async () => {
    const w = createFakeWorld(FULL_WORLD);
    delete w.page.win.acDebug.setDungeonCellFlood;
    await expect(w.page.evaluate(ablationByName('dungeoncells.flood.off').apply)).rejects.toThrow(/acDebug\.setDungeonCellFlood is missing/);
  });
  it('lod.fast.off: adds work, flips the grouped path off and back to the override it found, and the control reads 0 off', async () => {
    const a = ablationByName('lod.fast.off');
    expect(a.addsWork).toBe(true);
    const w = createFakeWorld(FULL_WORLD);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBeGreaterThan(0);
    const applied = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean };
    expect(applied).toMatchObject({ was: null, on: false });
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(reverted.restored).toBe(true);
    expect(await w.page.evaluate(a.control.observe)).toBeGreaterThan(0);
  });
  it('lod.fast.off: a page without acDebug.setLodFast refuses at apply, naming the missing handle', async () => {
    const w = createFakeWorld(FULL_WORLD);
    delete w.page.win.acDebug.setLodFast;
    await expect(w.page.evaluate(ablationByName('lod.fast.off').apply)).rejects.toThrow(/acDebug\.setLodFast is missing/);
  });
  for (const [name, setter] of [['particles.cull.off', 'setParticleCull'], ['particles.freeze.off', 'setParticleViewFreeze']] as const) {
    it(`${name}: adds work, flips the switch off and back to the override it found, and the control reads 0 off`, async () => {
      const a = ablationByName(name);
      expect(a.addsWork).toBe(true);
      const w = createFakeWorld(FULL_WORLD);
      const base = (await w.page.evaluate(a.control.observe)) as number;
      expect(base).toBeGreaterThan(0);
      const applied = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean };
      expect(applied).toMatchObject({ was: null, on: false });
      expect(await w.page.evaluate(a.control.observe)).toBe(0);
      const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
      expect(reverted.restored).toBe(true);
      expect(await w.page.evaluate(a.control.observe)).toBeGreaterThan(0);
    });
    it(`${name}: a page without acDebug.${setter} refuses at apply, naming the missing handle`, async () => {
      const w = createFakeWorld(FULL_WORLD);
      delete (w.page.win.acDebug as Record<string, unknown>)[setter];
      await expect(w.page.evaluate(ablationByName(name).apply)).rejects.toThrow(new RegExp(`acDebug\\.${setter} is missing`));
    });
  }
  it('particles.hidden: its apply info carries the emitter census of the base state (total, drawing, frozen, frozenView, idle)', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const applied = (await w.page.evaluate(ablationByName('particles.hidden').apply)) as { census: Record<string, number> };
    expect(Object.keys(applied.census).sort()).toEqual(['drawing', 'draws', 'frozen', 'frozenView', 'idle', 'instances', 'rootHidden', 'total']);
    expect(applied.census.total).toBe(FULL_WORLD.particles);
  });
  it('anim.lod.off: adds work, sets the lever to 0 and back to the override it found, records the census, and the control reads 0 off', async () => {
    const a = ablationByName('anim.lod.off');
    expect(a.addsWork).toBe(true);
    const w = createFakeWorld(FULL_WORLD);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBeGreaterThan(0);
    const applied = (await w.page.evaluate(a.apply)) as { was: number | null; lever: number; now: number; census: { creatures: number[] } };
    expect(applied).toMatchObject({ was: null, lever: 80, now: 0 });
    expect(applied.census.creatures.length).toBe(8);
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(reverted.restored).toBe(true);
    expect(await w.page.evaluate(a.control.observe)).toBeGreaterThan(0);
  });
  it('anim.lod.off: a page without acDebug.setAnimLod refuses at apply, naming the missing handle', async () => {
    const w = createFakeWorld(FULL_WORLD);
    delete w.page.win.acDebug.setAnimLod;
    await expect(w.page.evaluate(ablationByName('anim.lod.off').apply)).rejects.toThrow(/acDebug\.setAnimLod is missing/);
  });
  it('objects.cullcasters-off tags with the key the cull really writes (DOORWAY_CULLED_KEY)', () => {
    expect(CULL_TAG_KEY).toBe(DOORWAY_CULLED_KEY);
  });
  it('doorway.flood: the control counts the interior draws under a punch-held cell group (host-side count agrees), and drops once the flood is on', async () => {
    const a = ablationByName('doorway.flood');
    const w = rowWorld('doorway.flood');
    expect(await w.page.evaluate(a.control.observe)).toBe(w.drawsByPrefix('doorway_cell', 3));
    expect(await w.page.evaluate(a.control.observe)).toBe(FULL_WORLD.floodRooms);
    await w.page.evaluate(a.apply);
    expect(await w.page.evaluate(a.control.observe)).toBe(FULL_WORLD.floodRooms! / 2);
    await w.page.evaluate(a.revert);
    expect(await w.page.evaluate(a.control.observe)).toBe(FULL_WORLD.floodRooms);
  });
  it('doorway.flood: apply answers floodCulled and turns the flood on; revert puts back the override it found (a page that had it forced off stays off)', async () => {
    const a = ablationByName('doorway.flood');
    const w = rowWorld('doorway.flood');
    const dbg = w.page.win.acDebug;
    const info = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean; floodCulled: number };
    expect([info.was, info.on]).toEqual([null, true]);
    expect(info.floodCulled).toBeGreaterThan(0);
    const rev = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect([rev.restored, dbg.setDoorwayFlood().override]).toEqual([true, null]);
    dbg.setDoorwayFlood(false);
    const off = (await w.page.evaluate(a.apply)) as { was: boolean | null };
    expect(off.was).toBe(false);
    await w.page.evaluate(a.apply); // a second apply keeps the first record
    expect(((await w.page.evaluate(a.revert)) as { restored: boolean }).restored).toBe(true);
    expect(dbg.setDoorwayFlood().override).toBe(false);
  });
  it('doorway.flood: a spot where the flood culls nothing refuses at apply (the row would measure the toggle) and leaves the override as found', async () => {
    const w = rowWorld('doorway.flood', { ...FULL_WORLD, floodRooms: 0 });
    await expect(w.page.evaluate(ablationByName('doorway.flood').apply)).rejects.toThrow(/the flood culled nothing at this spot/);
    expect(w.page.win.acDebug.setDoorwayFlood().override).toBe(null);
    // And with no punch-held interior in view the control's base is 0: vacuous.
    expect(await w.page.evaluate(ablationByName('doorway.flood').control.observe)).toBe(0);
  });
  it('doorway.flood: a page in dry mode (?doorwayflooddry=1) refuses at apply (the flood hides nothing there) and leaves the override as found', async () => {
    const w = rowWorld('doorway.flood', { ...FULL_WORLD, floodDry: true });
    await expect(w.page.evaluate(ablationByName('doorway.flood').apply)).rejects.toThrow(/the flood is in dry mode/);
    expect(w.page.win.acDebug.setDoorwayFlood().override).toBe(null);
  });
  it('doorway.flood: a page without acDebug.setDoorwayFlood refuses at apply, naming the missing handle', async () => {
    const w = rowWorld('doorway.flood');
    delete w.page.win.acDebug;
    await expect(w.page.evaluate(ablationByName('doorway.flood').apply)).rejects.toThrow(/acDebug\.setDoorwayFlood is missing/);
  });
  it('doorway.flood removes work (no addsWork), and its tag key is the one PortalPunch.ts writes on a clipped cell group', async () => {
    expect(ablationByName('doorway.flood').addsWork).toBeUndefined();
    expect(CELL_CLIP_TAG_KEY).toBe('portalPunchClip');
    const { setCellStencilClip } = await import('../packages/renderer/src/world/PortalPunch.js');
    const group = new THREE.Group();
    setCellStencilClip(group, true);
    expect(group.userData[CELL_CLIP_TAG_KEY]).toBe(true);
  });
  it('doorway.query: the control reads the cull\'s own counts (no renderBufferDirect wrapper, which would suspend the queries), and drops once the rule is on over a live flood', async () => {
    const a = ablationByName('doorway.query');
    const w = rowWorld('doorway.query');
    const dbg = w.page.win.acDebug;
    const wrapped = (): boolean => Object.prototype.hasOwnProperty.call(w.page.win.__ac.sceneManager.renderer, 'renderBufferDirect');
    const before = wrapped();
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(wrapped()).toBe(before);
    // walls 8 - 4 hidden by the flood, furniture 6 - 2, object parts 4 - 1 (tests/_harness/perfAblateWorld.ts): all three terms of the control, so a walls-only count reads 4, not 11
    expect(base).toBe(11);
    await w.page.evaluate(a.apply);
    const abl = (await w.page.evaluate(a.control.observe)) as number;
    expect(abl).toBeLessThan(base * (1 - 0.02));
    expect(judgeControl(a.control.expect, [base], [abl]).ok).toBe(true);
    await w.page.evaluate(a.revert);
    expect(await w.page.evaluate(a.control.observe)).toBe(base);
  });
  it('doorway.query: apply refuses without a live flood (the row would price the flood) and leaves the override as found; a dry flood refuses too', async () => {
    const w = rowWorld('doorway.query', { ...FULL_WORLD, pageFlood: false }); // a page opened with ?doorwayflood=0
    const dbg = w.page.win.acDebug;
    await expect(w.page.evaluate(ablationByName('doorway.query').apply)).rejects.toThrow(/the doorway flood is off/);
    expect(dbg.setDoorwayQuery().override).toBe(null);
    expect(w.page.win.__perfAbl?.['doorway.query']).toBeUndefined();
    const dry = rowWorld('doorway.query');
    dry.page.win.acDebug.setDoorwayFlood = () => ({ on: true, override: true, dry: true });
    await expect(dry.page.evaluate(ablationByName('doorway.query').apply)).rejects.toThrow(/the doorway flood is in dry mode/);
  });
  it('doorway.query: apply refuses when the watchdog already latched the queries off, and puts the override back', async () => {
    const w = rowWorld('doorway.query');
    w.page.win.acDebug.setDoorwayQuery(false);
    w.page.win.__fakeQueryStats.watchdog = true;
    await expect(w.page.evaluate(ablationByName('doorway.query').apply)).rejects.toThrow(/the watchdog already latched/);
    expect(w.page.win.acDebug.setDoorwayQuery().override).toBe(false);
  });
  it('doorway.query: revert puts back the override it found, answers the manager counters the night script reads (watchdog, suspendedDraws, skippedForeign), and a second apply keeps the first record', async () => {
    const a = ablationByName('doorway.query');
    const w = rowWorld('doorway.query');
    const dbg = w.page.win.acDebug;
    dbg.setDoorwayQuery(false);
    const info = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean; queryHiddenGates: number };
    expect([info.was, info.on]).toEqual([false, true]);
    expect(info.queryHiddenGates).toBeGreaterThan(0);
    await w.page.evaluate(a.apply);
    w.page.win.__fakeQueryStats.suspendedDraws = 3; w.page.win.__fakeQueryStats.skippedForeign = 2;
    const rev = (await w.page.evaluate(a.revert)) as { restored: boolean; queryStats: { watchdog: boolean; suspendedDraws: number; skippedForeign: number } };
    expect(rev.restored).toBe(true);
    expect(rev.queryStats).toMatchObject({ watchdog: false, suspendedDraws: 3, skippedForeign: 2 });
    expect(dbg.setDoorwayQuery().override).toBe(false);
    const none = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(none.restored).toBe(false); // nothing applied: nothing to restore
  });
  it('doorway.query removes work (no addsWork), and a page without acDebug.setDoorwayQuery refuses at apply, naming the missing handle', async () => {
    expect(ablationByName('doorway.query').addsWork).toBeUndefined();
    const w = rowWorld('doorway.query');
    delete w.page.win.acDebug.setDoorwayQuery;
    await expect(w.page.evaluate(ablationByName('doorway.query').apply)).rejects.toThrow(/acDebug\.setDoorwayQuery or setDoorwayFlood is missing/);
  });
  it('doorway.planes: the control reads the cull\'s own counts (no renderBufferDirect wrapper), and drops once the stage is on; its base arm opens with ?doorwayplanes=0 (the stage is on by default)', async () => {
    const a = ablationByName('doorway.planes');
    expect(a.baseParams).toEqual([['doorwayplanes', '0'], ['backdropclip', '0']]); // on by default: the base arm opens with it off
    // every other doorway row holds it off too, so each keeps pricing its own rule alone
    for (const n of ['doorway.flood', 'doorway.query', 'doorway.doorclose']) expect(ablationByName(n).baseParams, n).toContainEqual(['doorwayplanes', '0']);
    const w = rowWorld('doorway.planes');
    const wrapped = (): boolean => Object.prototype.hasOwnProperty.call(w.page.win.__ac.sceneManager.renderer, 'renderBufferDirect');
    const before = wrapped();
    await w.page.evaluate(a.control.observe); // warm-up: the fake's door hysteresis (rule 1) engages over the first frames, so only a settled base is comparable
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(wrapped()).toBe(before);
    expect(base).toBeGreaterThan(0); // not pinned to a number: the number is the fake's own arithmetic
    await w.page.evaluate(a.apply);
    const abl = (await w.page.evaluate(a.control.observe)) as number;
    expect(abl).toBeLessThan(base * (1 - 0.02));
    expect(judgeControl(a.control.expect, [base], [abl]).ok).toBe(true);
    await w.page.evaluate(a.revert);
    expect(await w.page.evaluate(a.control.observe)).toBe(base);
  });
  it('doorway.planes: apply turns the stage on and answers planesCulled; revert puts back the override and dry flag it found and answers the stage counters; a second apply keeps the first record', async () => {
    const a = ablationByName('doorway.planes');
    const w = rowWorld('doorway.planes');
    const dbg = w.page.win.acDebug;
    dbg.setDoorwayPlanes(false);
    const info = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean; planesCulled: number };
    expect([info.was, info.on]).toEqual([false, true]);
    expect(info.planesCulled).toBeGreaterThan(0);
    await w.page.evaluate(a.apply);
    const rev = (await w.page.evaluate(a.revert)) as { restored: boolean; planesStats: { planesCulled: number } };
    expect(rev.restored).toBe(true);
    expect(rev.planesStats.planesCulled).toBeGreaterThan(0); // read BEFORE the switch-off
    expect(dbg.setDoorwayPlanes().override).toBe(false);
    expect(((await w.page.evaluate(a.revert)) as { restored: boolean }).restored).toBe(false); // nothing applied: nothing to restore
  });
  it('doorway.planes: the fingerprint carries the stage\'s switch as one scalar handle, so an apply the revert did not undo fails the restore check', async () => {
    const a = ablationByName('doorway.planes');
    const w = rowWorld('doorway.planes');
    const before = await fp(w);
    expect(before.handles['acDebug.doorwayPlanes']).toBe('null/false');
    const info = await w.page.evaluate(a.apply);
    const during = await fp(w);
    expect(during.handles['acDebug.doorwayPlanes']).toBe('true/false');
    expect(restoreCheck(before, during, info, null).mismatched).toEqual(['handle acDebug.doorwayPlanes: null/false -> true/false']);
    await w.page.evaluate(a.revert);
    expect(restoreCheck(before, await fp(w), info, null).mismatched).toEqual([]);
  });
  it('doorway.planes: a page with the stage already on (it is on by default: no ?doorwayplanes=0) refuses at apply and leaves the override as found', async () => {
    const w = createFakeWorld(FULL_WORLD); // a page opened without ?doorwayplanes=0
    await expect(w.page.evaluate(ablationByName('doorway.planes').apply)).rejects.toThrow(/already on in the base arm/);
    expect(w.page.win.__perfAbl?.['doorway.planes']).toBeUndefined();
    expect(w.page.win.acDebug.setDoorwayPlanes().override).toBe(null);
  });
  it('doorway.planes: a page in dry mode (?doorwayplanesdry=1) refuses at apply, and a spot where the stage culls nothing refuses too; both leave the override as found', async () => {
    const dry = rowWorld('doorway.planes', { ...FULL_WORLD, planesDry: true });
    dry.page.win.acDebug.setDoorwayPlanes(false);
    await expect(dry.page.evaluate(ablationByName('doorway.planes').apply)).rejects.toThrow(/dry mode/);
    expect(dry.page.win.acDebug.setDoorwayPlanes().override).toBe(false);
    const none = rowWorld('doorway.planes', { ...FULL_WORLD, planesCulls: false });
    await expect(none.page.evaluate(ablationByName('doorway.planes').apply)).rejects.toThrow(/culled nothing at this spot/);
    expect(none.page.win.acDebug.setDoorwayPlanes().override).toBe(null);
    expect(none.page.win.__perfAbl?.['doorway.planes']).toBeUndefined();
  });
  it('interiors.far: the rule is on by default, so the base arm opens with ?farinterior=0; the control (doorway gates open and not closed by the rule) drops once it is on, and apply, a second apply and revert keep the override record', async () => {
    const a = ablationByName('interiors.far');
    expect(a.baseParams).toEqual([['farinterior', '0']]);
    expect(a.addsWork).toBeUndefined();
    const w = rowWorld('interiors.far');
    const dbg = w.page.win.acDebug;
    dbg.setFarInterior(false);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBeGreaterThan(0);
    const info = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean; closedGates: number };
    expect([info.was, info.on]).toEqual([false, true]);
    expect(info.closedGates).toBeGreaterThan(0);
    await w.page.evaluate(a.apply);
    const abl = (await w.page.evaluate(a.control.observe)) as number;
    expect(judgeControl(a.control.expect, [base], [abl]).ok).toBe(true);
    const rev = (await w.page.evaluate(a.revert)) as { restored: boolean; farStats: { closedGates: number } };
    expect(rev.restored).toBe(true);
    expect(rev.farStats.closedGates).toBeGreaterThan(0); // read BEFORE the switch-off
    expect(dbg.setFarInterior().override).toBe(false);
    expect(((await w.page.evaluate(a.revert)) as { restored: boolean }).restored).toBe(false);
  });
  it('the fingerprint carries acDebug.unreachedEmitters as one scalar handle, so a run that left the emitter gate forced is caught', async () => {
    const w = rowWorld('interiors.far');
    const before = await fp(w);
    expect(before.handles['acDebug.unreachedEmitters']).toBe('null');
    w.page.win.acDebug.setUnreachedEmitters(false);
    const during = await fp(w);
    expect(during.handles['acDebug.unreachedEmitters']).toBe('false');
    w.page.win.acDebug.setUnreachedEmitters(null);
    expect((await fp(w)).handles['acDebug.unreachedEmitters']).toBe('null');
  });
  it('interiors.far: the fingerprint carries the switch as one scalar handle, so an apply the revert did not undo fails the restore check', async () => {
    const a = ablationByName('interiors.far');
    const w = rowWorld('interiors.far');
    const before = await fp(w);
    expect(before.handles['acDebug.farInterior']).toBe('null');
    const info = await w.page.evaluate(a.apply);
    const during = await fp(w);
    expect(during.handles['acDebug.farInterior']).toBe('true');
    expect(restoreCheck(before, during, info, null).mismatched).toEqual(['handle acDebug.farInterior: null -> true']);
    await w.page.evaluate(a.revert);
    expect(restoreCheck(before, await fp(w), info, null).mismatched).toEqual([]);
  });
  it('interiors.far: a page with the rule already on (no ?farinterior=0) refuses at apply, and a spot where it closes no gate refuses too; both leave the override as found', async () => {
    const on = createFakeWorld(FULL_WORLD); // a page opened without ?farinterior=0
    await expect(on.page.evaluate(ablationByName('interiors.far').apply)).rejects.toThrow(/already on in the base arm/);
    expect(on.page.win.__perfAbl?.['interiors.far']).toBeUndefined();
    expect(on.page.win.acDebug.setFarInterior().override).toBe(null);
    const none = rowWorld('interiors.far', { ...FULL_WORLD, farInteriorCloses: false });
    await expect(none.page.evaluate(ablationByName('interiors.far').apply)).rejects.toThrow(/closed no doorway gate at this spot/);
    expect(none.page.win.acDebug.setFarInterior().override).toBe(null);
    expect(none.page.win.__perfAbl?.['interiors.far']).toBeUndefined();
  });
  for (const [name, setter, flag] of [['indoor.backdropclip', 'setBackdropClip', 'pageBackdropClip']] as const) {
    it(`${name}: the switch is on by default, so the base arm opens with ?backdropclip=0; apply turns it on, a second apply keeps the first record, revert puts back the override and dry flag it found`, async () => {
      const a = ablationByName(name);
      expect(a.baseParams).toEqual([['backdropclip', '0']]);
      expect(a.addsWork).toBeUndefined();
      const w = rowWorld(name);
      const dbg = w.page.win.acDebug;
      dbg[setter](false);
      const info = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean };
      expect([info.was, info.on]).toEqual([false, true]);
      await w.page.evaluate(a.apply);
      const rev = (await w.page.evaluate(a.revert)) as { restored: boolean };
      expect(rev.restored).toBe(true);
      expect(dbg[setter]().override).toBe(false);
      expect(((await w.page.evaluate(a.revert)) as { restored: boolean }).restored).toBe(false);
    });
    it(`${name}: the fingerprint carries the switch as one scalar handle, so an apply the revert did not undo fails the restore check`, async () => {
      const a = ablationByName(name);
      const w = rowWorld(name);
      const handle = 'acDebug.backdropClip';
      const before = await fp(w);
      expect(before.handles[handle]).toBe('null/false');
      const info = await w.page.evaluate(a.apply);
      const during = await fp(w);
      expect(during.handles[handle]).toBe('true/false');
      expect(restoreCheck(before, during, info, null).mismatched).toEqual([`handle ${handle}: null/false -> true/false`]);
      await w.page.evaluate(a.revert);
      expect(restoreCheck(before, await fp(w), info, null).mismatched).toEqual([]);
    });
    it(`${name}: a page with the switch already on (it is on by default: no ?backdropclip=0), or in dry mode, refuses at apply and leaves the override as found`, async () => {
      const a = ablationByName(name);
      const on = createFakeWorld({ ...FULL_WORLD }); // a page opened without ?backdropclip=0
      expect(on.page.win.acDebug[setter]().on).toBe(true);
      await expect(on.page.evaluate(a.apply)).rejects.toThrow(/already on in the base arm/);
      expect(on.page.win.__perfAbl?.[name]).toBeUndefined();
      expect(rowWorld(name).page.win.acDebug[setter]().on, 'the row opens its page with the switch off').toBe(false);
      const on2 = createFakeWorld({ ...FULL_WORLD, [flag]: true });
      await expect(on2.page.evaluate(a.apply)).rejects.toThrow(/already on in the base arm/);
      expect(on2.page.win.__perfAbl?.[name]).toBeUndefined();
      const dry = rowWorld(name, { ...FULL_WORLD, pageBackdropDry: true });
      dry.page.win.acDebug[setter](false);
      await expect(dry.page.evaluate(a.apply)).rejects.toThrow(/dry twin is on/);
      expect(dry.page.win.acDebug[setter]().override).toBe(false);
      expect(dry.page.win.__perfAbl?.[name]).toBeUndefined();
    });
    it(`${name}: a page without acDebug.${setter} refuses at apply, naming the missing handle`, async () => {
      const w = rowWorld(name);
      delete w.page.win.acDebug[setter];
      await expect(w.page.evaluate(ablationByName(name).apply)).rejects.toThrow(new RegExp(`acDebug\\.${setter} is missing`));
    });
  }
  it('doorway.planes removes work (no addsWork), and a page without acDebug.setDoorwayPlanes refuses at apply, naming the missing handle', async () => {
    expect(ablationByName('doorway.planes').addsWork).toBeUndefined();
    const w = rowWorld('doorway.planes');
    delete w.page.win.acDebug.setDoorwayPlanes;
    await expect(w.page.evaluate(ablationByName('doorway.planes').apply)).rejects.toThrow(/acDebug\.setDoorwayPlanes is missing/);
  });
  it('doorway.doorclose: the control reads the cull\'s own counts (no renderBufferDirect wrapper), and drops once rule 1 is on over a live flood', async () => {
    const a = ablationByName('doorway.doorclose');
    const w = rowWorld('doorway.doorclose');
    const dbg = w.page.win.acDebug;
    const wrapped = (): boolean => Object.prototype.hasOwnProperty.call(w.page.win.__ac.sceneManager.renderer, 'renderBufferDirect');
    const before = wrapped();
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(wrapped()).toBe(before);
    expect(base).toBe(11); // walls 8 - 4, furniture 6 - 2, object parts 4 - 1: a walls-only count would read 4
    await w.page.evaluate(a.apply);
    const abl = (await w.page.evaluate(a.control.observe)) as number;
    expect(abl).toBe(6);   // rule 1 hides 2 more walls, 2 more furniture and 1 more part (walls 2 + furniture 2 + parts 2)
    expect(abl).toBeLessThan(base * (1 - 0.02));
    expect(judgeControl(a.control.expect, [base], [abl]).ok).toBe(true);
    await w.page.evaluate(a.revert);
    expect(await w.page.evaluate(a.control.observe)).toBe(base);
  });
  it('doorway.doorclose: apply on a COLD page (the rule off for many frames, the door tracker empty) still counts a blocked gate, because it re-runs the cull until the door hysteresis has passed', async () => {
    const a = ablationByName('doorway.doorclose');
    const w = rowWorld('doorway.doorclose');
    const dbg = w.page.win.acDebug;
    await w.page.evaluate(ablationByName('doorway.query').control.observe); // frames run with the rule off
    expect(dbg.setDoorClose(true, false).doorBlockedGates).toBe(0); // one update is not enough: the model reads 0 after the first call, as the page does
    dbg.setDoorClose(null);
    const info = (await w.page.evaluate(a.apply)) as { doorBlockedGates: number; doorsClosed: number };
    expect(info.doorBlockedGates).toBeGreaterThan(0);
    expect(info.doorsClosed).toBeGreaterThan(0);
    await w.page.evaluate(a.revert);
    expect(dbg.setDoorClose().override).toBe(null);
  });
  it('doorway.doorclose: a door that never closes still refuses after the retries (the loop is bounded, and the override is put back)', async () => {
    const w = rowWorld('doorway.doorclose');
    const dbg = w.page.win.acDebug;
    w.page.win.__fakeDoorStats.blocked = 0;
    let calls = 0; const real = dbg.setDoorClose;
    dbg.setDoorClose = (...args: unknown[]) => { if (args[0] === true) calls++; return real(...args); };
    await expect(w.page.evaluate(ablationByName('doorway.doorclose').apply)).rejects.toThrow(/no gate a closed door blocks/);
    expect(calls).toBe(5);  // the first call and four retries
    expect(real().override).toBe(null);
  });
  it('doorway.doorclose: a page that was opened with a DRY override gets it back (override and dry flag) after apply and revert', async () => {
    const a = ablationByName('doorway.doorclose');
    const w = rowWorld('doorway.doorclose');
    const dbg = w.page.win.acDebug;
    dbg.setDoorClose(false, true);
    const info = (await w.page.evaluate(a.apply)) as { was: boolean | null; wasDry: boolean; on: boolean };
    expect([info.was, info.wasDry, info.on]).toEqual([false, true, true]);
    expect(dbg.setDoorClose().dry).toBe(false);   // the ablated arm runs the rule for real
    await w.page.evaluate(a.revert);
    expect(dbg.setDoorClose()).toMatchObject({ override: false, dry: true });
  });
  it('doorway.doorclose: apply refuses without a live flood, with a dry flood, and where the cull counts no gate a closed door blocks; each leaves the override as found', async () => {
    const a = ablationByName('doorway.doorclose');
    const off = rowWorld('doorway.doorclose', { ...FULL_WORLD, pageFlood: false });
    await expect(off.page.evaluate(a.apply)).rejects.toThrow(/the doorway flood is off/);
    expect(off.page.win.acDebug.setDoorClose().override).toBe(null);
    expect(off.page.win.__perfAbl?.['doorway.doorclose']).toBeUndefined();
    const dry = rowWorld('doorway.doorclose');
    dry.page.win.acDebug.setDoorwayFlood = () => ({ on: true, override: true, dry: true });
    await expect(dry.page.evaluate(a.apply)).rejects.toThrow(/the doorway flood is in dry mode/);
    const none = rowWorld('doorway.doorclose');
    none.page.win.acDebug.setDoorClose(false);
    none.page.win.__fakeDoorStats.blocked = 0;
    await expect(none.page.evaluate(a.apply)).rejects.toThrow(/no gate a closed door blocks/);
    expect(none.page.win.acDebug.setDoorClose().override).toBe(false);
  });
  it('doorway.doorclose: revert puts back the override it found, answers the cull\'s door counts the night script reads, and a second apply keeps the first record', async () => {
    const a = ablationByName('doorway.doorclose');
    const w = rowWorld('doorway.doorclose');
    const dbg = w.page.win.acDebug;
    dbg.setDoorClose(false);
    const info = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean; doorBlockedGates: number };
    expect([info.was, info.on]).toEqual([false, true]);
    expect(info.doorBlockedGates).toBe(2);
    await w.page.evaluate(a.apply);
    const rev = (await w.page.evaluate(a.revert)) as { restored: boolean; doorStats: { doorBlockedGates: number; doorsClosed: number; culled: number; on: boolean } };
    expect(rev.restored).toBe(true);
    expect(rev.doorStats).toMatchObject({ doorBlockedGates: 2, doorsClosed: 2, on: true });
    expect(rev.doorStats.culled).toBeGreaterThan(0);
    expect(dbg.setDoorClose().override).toBe(false);
    expect(((await w.page.evaluate(a.revert)) as { restored: boolean }).restored).toBe(false);
  });
  // The doorway rules are ON by default in the DreamWeave edition: each row measures the rule against its absence, so its base arm must open the page with the rule explicitly off
  // (Ablation.baseParams), and apply refuses a base arm that still has the rule on (the delta would be on vs on).
  it('doorway rows open the page with their own rule AND every other rule they are not measuring explicitly off (the flood stays on for the query and door rows)', () => {
    // Each row holds every rule it is not measuring OFF too (review F1): the flood row both occlusion rules (rule 1 turns on with the flood), the rule rows the other rule; the flood stays on for them.
    expect(ablationBaseParams(['doorway.flood'])).toEqual([['doorwayflood', '0'], ['doorwayquery', '0'], ['doorclose', '0'], ['doorwayplanes', '0'], ['backdropclip', '0']]);
    expect(ablationBaseParams(['doorway.query'])).toEqual([['doorwayquery', '0'], ['doorclose', '0'], ['doorwayplanes', '0'], ['backdropclip', '0']]);
    expect(ablationBaseParams(['doorway.doorclose'])).toEqual([['doorclose', '0'], ['doorwayquery', '0'], ['doorwayplanes', '0'], ['backdropclip', '0']]);
    // The planes stage is on by default (PR #312): every doorway row holds it off (the planes row itself opens with it off), so each prices only its own rule.
    expect(ablationBaseParams(['doorway.planes'])).toEqual([['doorwayplanes', '0'], ['backdropclip', '0']]);
    expect(ablationBaseParams(['doorway.query', 'doorway.doorclose'])).toEqual([['doorwayquery', '0'], ['doorclose', '0'], ['doorwayplanes', '0'], ['backdropclip', '0']]);
    expect(ablationBaseParams(['objects.anim', 'shadows.off'])).toEqual([]);
    for (const n of ['doorway.query', 'doorway.doorclose']) expect(ablationBaseParams([n]).map(([k]) => k), n).not.toContain('doorwayflood');
  });
  // The indoor backdrop clip is on by default (PR #343) and thins an indoor frame's backdrop in both arms of any row: a row that is not measuring it holds it off, so its base arm
  // does not change with the other rows selected, and the clip's per-frame traversal is not priced into the rule (review of #343, F1).
  it('every doorway row and terrain.cull opens the page with ?backdropclip=0, like the clip row itself; no other row asks for it', () => {
    const pinned = ABLATIONS.filter((a) => (a.baseParams ?? []).some(([k, v]) => k === 'backdropclip' && v === '0')).map((a) => a.name).sort();
    const owners = ABLATIONS.filter((a) => a.name.startsWith('doorway.') || a.name === 'terrain.cull' || a.name === 'indoor.backdropclip').map((a) => a.name).sort();
    expect(owners).toEqual(['doorway.doorclose', 'doorway.flood', 'doorway.planes', 'doorway.query', 'indoor.backdropclip', 'terrain.cull']);
    expect(pinned).toEqual(owners);
    // one shared session: the pin is the same value everywhere, so selecting the clip row with any of them does not conflict, and selecting any of them alone holds the clip off
    expect(ablationBaseParams(owners)).toContainEqual(['backdropclip', '0']);
    for (const n of owners) expect(ablationBaseParams([n]), n).toContainEqual(['backdropclip', '0']);
  });
  it('two rows that need different values of one page switch cannot share a base arm (a synthetic pair; the real rows use distinct keys)', () => {
    const cat = [{ name: 'x.a', baseParams: [['k', '0']] as const }, { name: 'x.b', baseParams: [['k', '1']] as const }, { name: 'x.c', baseParams: [['k', '0']] as const }];
    expect(() => ablationBaseParams(['x.a', 'x.b'], cat)).toThrow(/x\.a and x\.b need \?k=0 and \?k=1/);
    expect(ablationBaseParams(['x.a', 'x.c'], cat)).toEqual([['k', '0']]);
  });
  it('doorway.flood: apply refuses a base arm that still has the flood on (the page was opened without ?doorwayflood=0), leaving the override as found', async () => {
    const w = rowWorld('doorway.flood', { ...FULL_WORLD, pageFlood: true });
    await expect(w.page.evaluate(ablationByName('doorway.flood').apply)).rejects.toThrow(/the doorway flood is already on in the base arm.*\?doorwayflood=0/);
    expect(w.page.win.acDebug.setDoorwayFlood().override).toBe(null);
    expect(w.page.win.__perfAbl?.['doorway.flood']).toBeUndefined();
    // the same page, opened with the flood explicitly off (what baseParams does): the row applies and reverts
    const off = rowWorld('doorway.flood');
    const info = (await off.page.evaluate(ablationByName('doorway.flood').apply)) as { floodCulled: number };
    expect(info.floodCulled).toBeGreaterThan(0);
    await off.page.evaluate(ablationByName('doorway.flood').revert);
    expect(off.page.win.acDebug.setDoorwayFlood().on).toBe(false);
  });
  it('F1: a row refuses a base arm where an occlusion rule it is not measuring is still on (the old base arm, ?doorwayflood=0 alone, priced rule 1 and rule 2 into the flood row), and nothing is left changed', async () => {
    const flood = ablationByName('doorway.flood');
    // the pre-fix page: only the flood off, both rules on by default
    for (const [spec, re] of [
      [{ pageFlood: false }, /rule 1 \(\?doorclose=0\) is on in the base arm/],
      [{ pageFlood: false, pageDoorclose: false }, /rule 2 \(\?doorwayquery=0\) is on in the base arm/],
      [{ pageFlood: false, pageQuery: false }, /rule 1 \(\?doorclose=0\) is on in the base arm/],
    ] as const) {
      const w = createFakeWorld({ ...FULL_WORLD, ...spec });
      await expect(w.page.evaluate(flood.apply)).rejects.toThrow(re);
      expect(w.page.win.acDebug.setDoorwayFlood().override).toBe(null);
      expect(w.page.win.__perfAbl?.['doorway.flood']).toBeUndefined();
    }
    // the page the row actually opens: flood and both rules off
    const ok = rowWorld('doorway.flood');
    expect(ok.page.win.acDebug.setDoorClose().on).toBe(false);
    expect(ok.page.win.acDebug.setDoorwayQuery().on).toBe(false);
    await ok.page.evaluate(flood.apply);
    // with the flood on, the fake's rules stay off: the row's delta is the flood alone
    expect(ok.page.win.acDebug.setDoorClose().on).toBe(false);
    expect(ok.page.win.acDebug.setDoorwayQuery().on).toBe(false);
    const q = createFakeWorld({ ...FULL_WORLD, pageQuery: false }); // rule 1 left on
    await expect(q.page.evaluate(ablationByName('doorway.query').apply)).rejects.toThrow(/rule 1 is on in the base arm.*\?doorclose=0/);
    expect(q.page.win.acDebug.setDoorwayQuery().override).toBe(null);
    const d = createFakeWorld({ ...FULL_WORLD, pageDoorclose: false }); // rule 2 left on
    await expect(d.page.evaluate(ablationByName('doorway.doorclose').apply)).rejects.toThrow(/rule 2 is on in the base arm.*\?doorwayquery=0/);
    expect(d.page.win.acDebug.setDoorClose().override).toBe(null);
  });
  it('review 312b F3: the flood, query and doorclose rows refuse a base arm where the planes stage is still live (a --param doorwayplanes=1 beats the row\'s own =0), and nothing is left changed', async () => {
    const cases = [
      ['doorway.flood', { pageFlood: false, pageQuery: false, pageDoorclose: false }, (w: ReturnType<typeof createFakeWorld>) => w.page.win.acDebug.setDoorwayFlood().override],
      ['doorway.query', { pageQuery: false, pageDoorclose: false }, (w: ReturnType<typeof createFakeWorld>) => w.page.win.acDebug.setDoorwayQuery().override],
      ['doorway.doorclose', { pageQuery: false, pageDoorclose: false }, (w: ReturnType<typeof createFakeWorld>) => w.page.win.acDebug.setDoorClose().override],
    ] as const;
    for (const [name, spec, override] of cases) {
      const live = createFakeWorld({ ...FULL_WORLD, ...spec, pagePlanes: true });
      await expect(live.page.evaluate(ablationByName(name).apply), name).rejects.toThrow(/planes stage.*\?doorwayplanes=0/);
      expect(override(live), name).toBe(null);
      expect(live.page.win.__perfAbl?.[name], name).toBeUndefined();
      // the same world with the stage off in the page (what the row's own base params open) is not refused for planes
      const off = createFakeWorld({ ...FULL_WORLD, ...spec, pagePlanes: false });
      await off.page.evaluate(ablationByName(name).apply);
    }
  });
  it('the fake page defaults to the shipped page (all three rules on), and rule 2 is live without the flood (the real queryRule does not read it)', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const dbg = w.page.win.acDebug;
    expect([dbg.setDoorwayFlood().on, dbg.setDoorwayQuery().on, dbg.setDoorClose().on]).toEqual([true, true, true]);
    const noFlood = createFakeWorld({ ...FULL_WORLD, pageFlood: false, pageDoorclose: false });
    expect(noFlood.page.win.acDebug.setDoorwayQuery().queryHiddenGates).toBeGreaterThan(0);
  });
  it('doorway.query: apply refuses a base arm that still has rule 2 on, and measures normally over a flood that is on by DEFAULT (no override) with the rule page-off', async () => {
    const a = ablationByName('doorway.query');
    const on = rowWorld('doorway.query', { ...FULL_WORLD, pageFlood: true, pageQuery: true });
    await expect(on.page.evaluate(a.apply)).rejects.toThrow(/rule 2 is already on in the base arm.*\?doorwayquery=0/);
    expect(on.page.win.acDebug.setDoorwayQuery().override).toBe(null);
    expect(on.page.win.__perfAbl?.['doorway.query']).toBeUndefined();
    const w = rowWorld('doorway.query', { ...FULL_WORLD, pageFlood: true }); // the real page: flood on by default, rule off by ?doorwayquery=0
    const base = (await w.page.evaluate(a.control.observe)) as number;
    await w.page.evaluate(a.apply);
    const abl = (await w.page.evaluate(a.control.observe)) as number;
    expect(judgeControl(a.control.expect, [base], [abl]).ok).toBe(true);
    await w.page.evaluate(a.revert);
    expect(w.page.win.acDebug.setDoorwayQuery().on).toBe(false);
    expect(w.page.win.acDebug.setDoorwayFlood().override).toBe(null); // the flood was never touched
  });
  it('doorway.doorclose: apply refuses a base arm that still has rule 1 on, and measures normally over a flood that is on by DEFAULT with the rule page-off', async () => {
    const a = ablationByName('doorway.doorclose');
    const on = rowWorld('doorway.doorclose', { ...FULL_WORLD, pageFlood: true, pageDoorclose: true });
    await expect(on.page.evaluate(a.apply)).rejects.toThrow(/rule 1 is already on in the base arm.*\?doorclose=0/);
    expect(on.page.win.acDebug.setDoorClose().override).toBe(null);
    expect(on.page.win.__perfAbl?.['doorway.doorclose']).toBeUndefined();
    const w = rowWorld('doorway.doorclose', { ...FULL_WORLD, pageFlood: true });
    const base = (await w.page.evaluate(a.control.observe)) as number;
    const info = (await w.page.evaluate(a.apply)) as { doorBlockedGates: number };
    expect(info.doorBlockedGates).toBeGreaterThan(0);
    const abl = (await w.page.evaluate(a.control.observe)) as number;
    expect(judgeControl(a.control.expect, [base], [abl]).ok).toBe(true);
    await w.page.evaluate(a.revert);
    expect(w.page.win.acDebug.setDoorClose().on).toBe(false);
    expect(w.page.win.acDebug.setDoorwayFlood().override).toBe(null);
  });
  it('doorway.doorclose removes work (no addsWork), and a page without acDebug.setDoorClose refuses at apply, naming the missing handle', async () => {
    expect(ablationByName('doorway.doorclose').addsWork).toBeUndefined();
    const w = rowWorld('doorway.doorclose');
    delete w.page.win.acDebug.setDoorClose;
    await expect(w.page.evaluate(ablationByName('doorway.doorclose').apply)).rejects.toThrow(/acDebug\.setDoorClose or setDoorwayFlood is missing/);
  });
  it('judgeControl: zero, dropBy, empty and non-finite inputs', () => {
    const zero = { kind: 'zero' } as const;
    expect(judgeControl(zero, [5, 6], [0, 0]).ok).toBe(true);
    expect(judgeControl(zero, [5, 6], [0, 1]).ok).toBe(false);
    expect(judgeControl(zero, [5, 0], [0, 0]).ok).toBe(false);
    expect(judgeControl(zero, [], [0]).ok).toBe(false);
    expect(judgeControl(zero, [5], []).ok).toBe(false);
    expect(judgeControl(zero, [Number.NaN], [0]).ok).toBe(false);
    // a missing ablated reading is a refusal when the base had something to remove, and vacuous data when it had not
    expect(judgeControl(zero, [3], [Number.NaN])).toMatchObject({ ok: false });
    expect((judgeControl(zero, [3], [Number.NaN]) as { vacuous?: boolean }).vacuous).toBeUndefined();
    expect(judgeControl(zero, [0], [Number.NaN])).toMatchObject({ ok: false, vacuous: true });
    expect(judgeControl(zero, [5], [Number.POSITIVE_INFINITY]).ok).toBe(false);
    expect(judgeControl({ kind: 'dropBy', frac: 0.95 }, [100], [4]).ok).toBe(true);
    expect(judgeControl({ kind: 'dropBy', frac: 0.95 }, [100], [6]).ok).toBe(false);
  });
});

describe('schedule', () => {
  const names = ['objects.anim', 'objects.hidden', 'render.null'];
  const sched = buildSchedule(names, 5);
  it('alternates base and ablation slices, each ablation once per cycle, and ends every cycle with a base', () => {
    for (const n of names) expect(sched.filter((s) => s.ablation === n).length).toBe(5);
    for (const s of sched.filter((x) => x.kind === 'ablation')) {
      expect(sched[s.index - 1].kind, `slice ${s.index} is preceded by a base slice`).toBe('base');
      expect(sched[s.index + 1].kind, `slice ${s.index} is followed by a base slice`).toBe('base');
    }
    expect(sched[0].kind).toBe('base');
    expect(sched[sched.length - 1].kind).toBe('base');
  });
  it('includes base/base pairs (a cycle ends with the base the next cycle starts after)', () => {
    let pairs = 0;
    for (let i = 1; i < sched.length; i++) if (sched[i].kind === 'base' && sched[i - 1].kind === 'base') pairs++;
    expect(pairs).toBe(4); // cycles - 1
  });
  it('rotates the ablation order one place per cycle and numbers slices from 0', () => {
    const orderOf = (c: number): string[] => sched.filter((s) => s.cycle === c && s.kind === 'ablation').map((s) => s.ablation!);
    expect(orderOf(0)).toEqual(names);
    expect(orderOf(1)).toEqual([names[1], names[2], names[0]]);
    expect(orderOf(3)).toEqual(names);
    expect(sched.map((s) => s.index)).toEqual(sched.map((_, i) => i));
  });
  it('refuses empty, duplicate and bad cycle counts', () => {
    expect(() => buildSchedule([], 3)).toThrow();
    expect(() => buildSchedule(['a', 'a'], 3)).toThrow(/duplicate/);
    expect(() => buildSchedule(['a'], 0)).toThrow();
  });
  it('runSchedule runs the schedule in order against the page and records every slice', async () => {
    const { records } = await record(FULL_WORLD, ['objects.anim', 'hud.hidden'], 3);
    expect(records.map((r) => r.step.kind)).toEqual(buildSchedule(['objects.anim', 'hud.hidden'], 3).map((s) => s.kind));
    expect(records.every((r) => r.frames.length > 10)).toBe(true);
    expect(records.filter((r) => r.step.kind === 'base').every((r) => Object.keys(r.observations).sort().join() === 'hud.hidden,objects.anim')).toBe(true);
    expect(records.filter((r) => r.step.kind === 'ablation').every((r) => Object.keys(r.observations).length === 1)).toBe(true);
    expect(records.filter((r) => r.step.kind === 'ablation').every((r) => r.restore.mismatched.length === 0 && r.sceneDiff.length === 0)).toBe(true);
  });
  it('the recorder refuses a page without diagnostics', async () => {
    const w = createFakeWorld(FULL_WORLD);
    w.page.win.__ac.framePhases = { enabled: false, frameMs: [], begin() {} };
    await expect(runSchedule(w.page, buildSchedule(['objects.anim'], 3), [ablationByName('objects.anim')], RUN)).rejects.toThrow(/diag=1/);
  });
});

describe('analysis (known cost model)', () => {
  it('attributes each ablation its modelled cost, with the floor, and keeps counts out of cost', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['objects.anim', 'hud.hidden', 'render.null', 'objects.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 7 });
    const anim = a.ablations['objects.anim'];
    const animCost = FAKE_COSTS.animBase + FAKE_COSTS.animPerAnimated * (FULL_WORLD.animated + 1); // + the local player, animated too
    expect(animCost, 'the fixture must carry a real animation cost, or this test measures nothing').toBeGreaterThan(3);
    expect(anim.refused).toBe(false);
    expect(anim.work!.deltaMs).toBeCloseTo(-animCost, 0);
    expect(anim.work!.ci95[1]).toBeLessThan(0);
    expect(anim.work!.verdict).toBe('improved');
    expect(anim.attribution).toBe('costly');
    expect(anim.phases!.anim.deltaMs).toBeCloseTo(-animCost, 0);
    expect(anim.phases!.hud.verdict).toBe('neutral');
    expect(anim.phases!.render.verdict).toBe('neutral');
    expect(anim.work!.floorMs).toBeGreaterThan(0);
    expect(anim.work!.floorMs).toBeLessThan(0.5);
    const hud = a.ablations['hud.hidden'];
    expect(hud.work!.deltaMs).toBeCloseTo(-FAKE_COSTS.hud, 0);
    expect(hud.phases!.hud.deltaMs).toBeCloseTo(-FAKE_COSTS.hud, 0);
    const none = a.ablations['render.null'];
    expect(none.work!.deltaMs).toBeLessThan(-1.2); // ~44 draws at 0.03 plus the gfx hook's 0.2
    expect(none.phases!['render.submit'].deltaMs).toBeLessThan(-1);
    expect(none.phases!['render.matrix'].deltaMs).toBeLessThan(0);
    expect(none.phases!['render.matrix'].verdict).toBe('improved');
    const hidden = a.ablations['objects.hidden'];
    expect(hidden.work!.deltaMs).toBeLessThan(-0.3); // 16 part draws at 0.03 plus their matrix walk
    // counts live under context, never in the metric rows
    expect(Object.keys(hidden.context)).toEqual(expect.arrayContaining(['apply', 'drawCalls', 'triangles']));
    expect((hidden.context.drawCalls as { base: number; ablated: number }).ablated).toBeLessThan((hidden.context.drawCalls as { base: number }).base);
    expect(Object.keys(hidden.work!)).toEqual(['deltaMs', 'ci95', 'floorMs', 'lowPower', 'verdict']);
    expect(Object.keys(hidden.phases!).sort()).toEqual(METRIC_KEYS.filter((k) => k !== 'work').sort());
    expect(a.noiseFloors.work).toMatchObject({ pairs: FLOOR_PAIRS, sessionsPerArm: CYCLES });
    expect(a.noiseFloors.work.pairs).toBeGreaterThanOrEqual(20);
    expect(hidden.work!.lowPower).toBe(false);
  });

  it('stats come from perf-stats: the row equals perf-stats run by hand on the same slices', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 99 });
    const mine = records.filter((r) => r.step.ablation === 'hud.hidden');
    const base = mine.map((r) => metricSeries(records[r.step.index - 1].frames, 'work'));
    const cand = mine.map((r) => metricSeries(r.frames, 'work'));
    expect(a.ablations['hud.hidden'].work!.deltaMs).toBe(diffOfMedians(base, cand, { seed: 99 + 7 }).deltaMs);
    const floor = noiseFloor([0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2, 0.3, 0.1, 0.2], { sessionsPerArm: CYCLES });
    const row = compareArms(base, cand, floor, { seed: 1 });
    expect(row.deltaMs).toBe(a.ablations['hud.hidden'].work!.deltaMs);
    expect(row.verdict).toBe('improved'); // a 0.8 ms effect clears a 0.3 ms floor and its CI excludes 0
    const wide = compareArms(base, cand, noiseFloor(Array.from({ length: 20 }, () => 1.5), { sessionsPerArm: CYCLES }), { seed: 1 });
    expect(wide.verdict).toBe('neutral'); // the same slices under a 1.5 ms floor: not distinguishable from noise
  });

  it('a cheap ablation under heavy noise is neutral, not a verdict of zero cost', async () => {
    const { records, ablations } = await record({ ...FULL_WORLD, jitterMs: 4 }, ['statics.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 3 });
    expect(a.ablations['statics.hidden'].work!.verdict).toBe('neutral');
    expect(a.ablations['statics.hidden'].attribution).toBe('below-floor');
  });

  it('fewer than 6 slices per arm is flagged low power', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['objects.anim'], 4);
    const a = analyze(records, ablations, { cycles: 4, seed: 1 });
    expect(a.ablations['objects.anim'].work!.lowPower).toBe(true);
  });

  it('refuses a row whose control did not see the effect (the game re-shows the meshes), keeps the others, and carries no deltas', async () => {
    const { records, ablations } = await record({ ...FULL_WORLD, reshowScenery: true }, ['scenery.hidden', 'objects.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    const s = a.ablations['scenery.hidden'];
    expect(s.refused).toBe(true);
    expect(s.reason).toMatch(/control failed: the ablation did not take effect/);
    expect(s.work).toBeUndefined();
    expect(s.phases).toBeUndefined();
    expect(Math.max(...s.control.ablated)).toBeGreaterThan(0);
    expect(a.ablations['objects.hidden'].refused).toBe(false);
  });

  it('refuses a row whose ablation had nothing to remove', async () => {
    const { records, ablations } = await record({ ...FULL_WORLD, buildings: 0 }, ['buildings.hidden', 'hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    expect(a.ablations['buildings.hidden'].refused).toBe(true);
    expect(a.ablations['buildings.hidden'].reason).toMatch(/vacuous/);
    expect(a.ablations['hud.hidden'].refused).toBe(false);
  });

  describe('shadows.off', () => {
    const SH = 12;
    const NOON: WorldSpec = { ...FULL_WORLD, shadows: { draws: SH } };
    /** Everything shadowMap.render draws: its capped scene draws plus the doorway-held casters (drawn inside it, scene null). */
    const IN_PASS = SH + FULL_WORLD.heldCasters!;
    it('with the caster pass running, the control reads the shadow draws in base and 0 ablated, and the row prices them (draws x FAKE_COSTS.draw)', async () => {
      const { records, ablations } = await record(NOON, ['shadows.off', 'hud.hidden']);
      const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
      const row = a.ablations['shadows.off'];
      expect(row.refused).toBe(false);
      expect(Math.min(...row.control.base)).toBe(IN_PASS);
      expect(Math.max(...row.control.ablated)).toBe(0);
      expect(row.work!.deltaMs).toBeLessThan(0);
      // Tight enough to tell the 3 held casters apart (3 x 0.03 = 0.09 ms): a pass that left them out would price -0.36, not -0.45.
      expect(Math.abs(row.work!.deltaMs - -IN_PASS * FAKE_COSTS.draw)).toBeLessThan(0.05);
    });
    it('is refused as vacuous when the pass was not running in the base slices (the town-40fps night: nothing calls shadowMap.render)', async () => {
      const { records, ablations } = await record(FULL_WORLD, ['shadows.off', 'hud.hidden']);
      const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
      expect(a.ablations['shadows.off'].refused).toBe(true);
      expect(a.ablations['shadows.off'].reason).toMatch(/vacuous/);
      expect(a.ablations['hud.hidden'].refused).toBe(false);
    });
    it('the control fails a stub that does not stop the pass (a no-op apply is refused as not taking effect)', async () => {
      const world = createFakeWorld(NOON);
      const real = ablationByName('shadows.off');
      const noop: Ablation = { ...real, apply: '({ touched: [] })', revert: '({ restored: true, gameOwned: [] })' };
      const records = await runSchedule(world.page, buildSchedule(['shadows.off'], CYCLES), [noop], RUN);
      const a = analyze(records, [noop], { cycles: CYCLES, seed: 5 });
      expect(a.ablations['shadows.off'].refused).toBe(true);
      expect(a.ablations['shadows.off'].reason).toMatch(/did not take effect/);
    });
    it('the control counts only draws made inside shadowMap.render: main-pass draws do not satisfy it', async () => {
      const w = createFakeWorld(NOON);
      const real = ablationByName('shadows.off');
      const base = (await w.page.evaluate(real.control.observe)) as number;
      expect(base).toBe(IN_PASS);
      expect(w.drawsByPrefix('', 1)).toBeGreaterThan(IN_PASS); // the frame draws far more than the casters
    });
    it('a throwing shadowMap.render rejects the control with that error (the fake host loop lets the frame error escape the page task)', async () => {
      const w = createFakeWorld(NOON);
      const boom = new Error('shadow boom');
      w.renderer.shadowMap.render = () => { throw boom; };
      await expect(w.page.evaluate(ablationByName('shadows.off').control.observe)).rejects.toBe(boom);
    });
    it('when the game loop survives a throwing shadowMap.render (as a browser rAF does), the observation still ends with shadowMap.render and renderBufferDirect at their original identity', async () => {
      const w = createFakeWorld(NOON);
      const sm = w.renderer.shadowMap; const rbd = w.renderer.renderBufferDirect;
      const boom = new Error('shadow boom');
      const thrower = (): never => { throw boom; };
      sm.render = thrower;
      const hook = w.sceneManager.frameHook!; const caught: unknown[] = [];
      w.sceneManager.frameHook = (r, draw) => { try { hook(r, draw); } catch (e) { caught.push(e); } };
      const n = (await w.page.evaluate(ablationByName('shadows.off').control.observe)) as number;
      expect(caught.length).toBeGreaterThan(0);
      expect(caught.every((e) => e === boom)).toBe(true);
      expect(n).toBe(0);
      expect(sm.render).toBe(thrower);
      expect(w.renderer.renderBufferDirect).toBe(rbd);
    });
    it('apply stubs shadowMap.render as an own property and revert puts the same function back; a game-replaced render refuses the revert', async () => {
      const w = createFakeWorld(NOON);
      const sm = w.renderer.shadowMap; const orig = sm.render;
      await w.page.evaluate(ablationByName('shadows.off').apply);
      expect(sm.render).not.toBe(orig);
      w.tick();
      const rev = (await w.page.evaluate(ablationByName('shadows.off').revert)) as { restored: boolean; replacedByGame: boolean };
      expect(sm.render).toBe(orig);
      expect(rev).toMatchObject({ restored: true, replacedByGame: false });
      await w.page.evaluate(ablationByName('shadows.off').apply);
      const gameFn = (): void => {}; sm.render = gameFn;
      const rev2 = (await w.page.evaluate(ablationByName('shadows.off').revert)) as { replacedByGame: boolean };
      expect(rev2.replacedByGame).toBe(true);
      expect(sm.render).toBe(gameFn);
    });
  });

  it('refuses a row whose revert left the scene changed', async () => {
    const world = createFakeWorld(FULL_WORLD);
    const real = ablationByName('scenery.hidden');
    const noopRevert: Ablation = { ...real, revert: '({ restored: 0 })' };
    const records = await runSchedule(world.page, buildSchedule(['scenery.hidden'], CYCLES), [noopRevert], RUN);
    const a = analyze(records, [noopRevert], { cycles: CYCLES, seed: 5 });
    expect(a.ablations['scenery.hidden'].refused).toBe(true);
    expect(a.ablations['scenery.hidden'].reason).toMatch(/revert did not restore what the ablation touched/);
    expect(a.ablations['scenery.hidden'].restore.touched).toBe(FULL_WORLD.scenery);
  });

  it('refuses to analyse a slice that recorded no frames, and too few cycles', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['hud.hidden', 'objects.anim'], 3);
    const empty = records.map((r, i) => (i === 2 ? { ...r, frames: [] } : r));
    expect(() => analyze(empty, ablations, { cycles: 3, seed: 1 })).toThrow(/recorded no frames/);
    expect(() => analyze(records, ablations, { cycles: 2, seed: 1 })).toThrow(/distinct base\/base splits|at least 3/);
  });
});

describe('fingerprint', () => {
  const a: SceneFingerprint = { nodes: { x: 1, y: 0 }, handles: { h: 'proto' } };
  it('flags a visible flip and a handle change, and in strict mode an added or removed node', () => {
    expect(diffFingerprints(a, { nodes: { x: 1, y: 0 }, handles: { h: 'proto' } })).toEqual([]);
    expect(diffFingerprints(a, { nodes: { x: 0, y: 0 }, handles: { h: 'proto' } })).toEqual(['node x: visible 1 -> 0']);
    expect(diffFingerprints(a, { nodes: { x: 1, y: 0 }, handles: { h: 'fn3' } })).toEqual(['handle h: proto -> fn3']);
    expect(diffFingerprints(a, { nodes: { x: 1, y: 0, z: 1 }, handles: { h: 'proto' } })).toEqual(['node z: added']);
    expect(diffFingerprints(a, { nodes: { x: 1 }, handles: { h: 'proto' } })).toEqual(['node y: removed']);
  });
  it('tolerant mode ignores nodes that came or went but still flags shared ones', () => {
    expect(diffFingerprints(a, { nodes: { x: 1, z: 1 }, handles: { h: 'proto' } }, { tolerant: true })).toEqual([]);
    expect(diffFingerprints(a, { nodes: { x: 0, z: 1 }, handles: { h: 'proto' } }, { tolerant: true })).toEqual(['node x: visible 1 -> 0']);
  });
});

describe('perf-ablate CLI', () => {
  const NOW = (): Date => new Date('2026-12-04T10:20:30.000Z');
  it('parses the documented flags and defaults', () => {
    const o = parseArgs(['--scenario', 'holtburg-town-view', '--ablate', 'objects.anim,render.null'], NOW);
    expect(o).toMatchObject({ scenario: 'holtburg-town-view', ablate: ['objects.anim', 'render.null'], slices: 8, sliceMs: 4000, json: false });
    expect(o.label).toBe('ablate-holtburg-town-view-20261204T102030Z');
    expect(o.runsDir.endsWith('/perf-lab/runs')).toBe(true);
    expect(parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--slices', '6', '--slice-ms', '1000', '--json', '--label', 'x1'], NOW)).toMatchObject({ slices: 6, sliceMs: 1000, json: true, label: 'x1' });
  });
  it('refuses bad input with one clear line', () => {
    expect(() => parseArgs([], NOW)).toThrow(/--scenario/);
    expect(() => parseArgs(['--scenario', 's'], NOW)).toThrow(/--ablate/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'nope'], NOW)).toThrow(/unknown ablation/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden,hud.hidden'], NOW)).toThrow(/twice/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--slices', '2'], NOW)).toThrow(/>= 3/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--slice-ms', '10'], NOW)).toThrow(/>= 500/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--label', '../x'], NOW)).toThrow(/--label/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--bogus', '1'], NOW)).toThrow(/unknown flag/);
  });

  const tmp: string[] = [];
  afterAll(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); });
  const scenario = { name: 'fake-view' } as PerfScenario;
  const heldReport: PinReport = { held: true, checks: [{ pin: 'preset', want: 'high', got: 'high', ok: true }], state: {} as PinState };
  const FACTS: PreflightResult['facts'] = { bridgeSessions: 1, otherSessions: 0, idleSecs: 4000, acclientProcesses: 0, busyPorts: [], psSession: 1, interactiveSession: 1, windowsCpuPct: 12 };
  const OK_PREFLIGHT: PreflightResult = { ok: true, reasons: [], errors: [], facts: FACTS };
  /** A stand-in for perf-preflight's runLive with the same exit contract (skip 10 beats error 2, else fn); the real one is exercised below over temp locks. */
  const stubRunLive = (pre: PreflightResult): LiveRunner => async (fn) => (pre.reasons.length ? EXIT_PREFLIGHT_SKIP : pre.errors.length ? EXIT_PREFLIGHT_ERROR : fn(pre));
  const SETTLED: SettleGateResult = { ok: true, settled: true, reads: 2, reasons: [], fingerprint: { radiusM: 60, total: 12, byWcid: { '1234': 12 }, posHash: 'abc' } as SettleGateResult['fingerprint'] };
  function deps(world: ReturnType<typeof createFakeWorld>, over: Partial<PerfAblateDeps> = {}): { d: PerfAblateDeps; logs: string[]; opened: number[] } {
    const logs: string[] = [];
    const opened: number[] = [];
    const d: PerfAblateDeps = {
      runLive: stubRunLive(OK_PREFLIGHT),
      closeOwnPages: async () => {},
      settle: async () => SETTLED,
      openSession: async () => { opened.push(1); return { page: world.page, close: async () => {} }; },
      loadScenario: () => scenario,
      goto: async () => ({ arrived: true, report: heldReport }),
      readPins: async () => heldReport,
      now: NOW,
      log: (s) => logs.push(s),
      ...over,
    };
    return { d, logs, opened };
  }
  function opts(over: Partial<AblateOptions> = {}): AblateOptions {
    const dir = mkdtempSync(join(tmpdir(), 'perf-ablate-test-'));
    tmp.push(dir);
    return { scenario: 'fake-view', ablate: ['objects.anim', 'buildings.hidden'], slices: CYCLES, sliceMs: 150, settleMs: 50, seed: 11, label: 'unit', runsDir: dir, json: false, settlePopulation: false, refusalDrop: false, attended: false, ...over };
  }

  it('a preflight skip returns 10 and opens no session', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const skip: PreflightResult = { ok: false, reasons: ['the owner gave input 30 s ago'], errors: [], facts: FACTS };
    const { d, opened } = deps(w, { runLive: stubRunLive(skip) });
    const o = opts();
    const r = await runAblate(o, d);
    expect(r).toEqual({ result: null, exitCode: 10 });
    expect(EXIT_PREFLIGHT_SKIP).toBe(10);
    expect(opened).toEqual([]);
    expect(existsSync(join(o.runsDir, o.label))).toBe(false);
  });
  it('a preflight error returns 2 and opens no session (a skip reason wins over an error)', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const { d, opened } = deps(w, { runLive: stubRunLive({ ok: false, reasons: [], errors: ['ss: exit 255'], facts: FACTS }) });
    expect((await runAblate(opts(), d)).exitCode).toBe(2);
    expect(EXIT_PREFLIGHT_ERROR).toBe(2);
    expect(opened).toEqual([]);
    const both = deps(w, { runLive: stubRunLive({ ok: false, reasons: ['owner active'], errors: ['ss: exit 255'], facts: FACTS }) });
    expect((await runAblate(opts(), both.d)).exitCode).toBe(EXIT_PREFLIGHT_SKIP);
  });
  it('the lock is held for the whole session: taken before the session opens, released only after it is closed', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const events: string[] = [];
    let held = false;
    const lockRunLive: LiveRunner = async (fn) => { events.push('lock'); held = true; try { return await fn(OK_PREFLIGHT); } finally { held = false; events.push('unlock'); } };
    const { d } = deps(w, {
      runLive: lockRunLive,
      openSession: async () => { events.push(`open held=${held}`); return { page: w.page, close: async () => { events.push(`close held=${held}`); } }; },
      goto: async () => { events.push(`goto held=${held}`); return { arrived: true, report: heldReport }; },
      readPins: async () => { events.push(`readPins held=${held}`); return heldReport; },
    });
    expect((await runAblate(opts(), d)).exitCode).toBe(0);
    expect(events[0]).toBe('lock');
    expect(events).toContain('open held=true');
    expect(events).toContain('goto held=true');
    expect(events).toContain('readPins held=true');
    expect(events.at(-2)).toBe('close held=true');
    expect(events.at(-1)).toBe('unlock');
  });
  it('the real withLiveLock holds its locks while the session runs and frees them after (temp lock paths)', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const lockDir = mkdtempSync(join(tmpdir(), 'perf-ablate-lock-'));
    tmp.push(lockDir);
    const lo = { flockFile: join(lockDir, 'live.lock'), vitestLockDir: join(lockDir, 'vitest.lock'), waitSecs: 5 };
    const seen: boolean[] = [];
    const real: LiveRunner = (fn) => withLiveLock(() => fn(OK_PREFLIGHT), lo);
    const { d } = deps(w, { runLive: real, openSession: async () => { seen.push(existsSync(join(lo.vitestLockDir, 'owner.json'))); return { page: w.page, close: async () => { seen.push(existsSync(join(lo.vitestLockDir, 'owner.json'))); } }; } });
    expect((await runAblate(opts(), d)).exitCode).toBe(0);
    expect(seen).toEqual([true, true]);
    expect(existsSync(lo.vitestLockDir)).toBe(false);
  });
  it('LOCK ORDER: perf-ablate never waits for the vitest lock while holding the live-stack lock - with the vitest lock held by a live process, the stack lock is free at every step of the wait, no session opens, and the run ends as a skip (10)', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const lockDir = mkdtempSync(join(tmpdir(), 'perf-ablate-order-'));
    tmp.push(lockDir);
    const live = join(lockDir, 'live.lock'); const vdir = join(lockDir, 'vitest.lock');
    mkdirSync(vdir);
    writeFileSync(join(vdir, 'owner.json'), JSON.stringify({ pid: process.pid, cwd: '/other/session' })); // a live owner: held
    let t = 1_000_000; const freeAt: boolean[] = [];
    const lo = { flockFile: live, vitestLockDir: vdir, waitSecs: 5, log: () => undefined, now: () => t, sleep: async (ms: number) => { freeAt.push(spawnSync('flock', ['-n', live, 'true']).status === 0); t += ms; } };
    const quiet = console.error; console.error = () => {};
    try {
      const run = deps(w, { runLive: liveRunner(lo) });
      expect((await runAblate(opts(), run.d)).exitCode).toBe(EXIT_PREFLIGHT_SKIP);
      expect(run.opened).toEqual([]);
    } finally { console.error = quiet; }
    expect(freeAt.length).toBeGreaterThan(3);
    expect(freeAt.every(Boolean)).toBe(true);
  });
  it('the real runLive (perf-preflight) over temp locks: a skip returns 10 and an error 2, neither opens a session, and the lock is free after', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const lockDir = mkdtempSync(join(tmpdir(), 'perf-ablate-reallock-'));
    tmp.push(lockDir);
    const lo = { flockFile: join(lockDir, 'live.lock'), vitestLockDir: join(lockDir, 'vitest.lock'), waitSecs: 5 };
    const failing = async (): Promise<never> => { throw new Error('command unavailable'); };
    const quiet = console.error; console.error = () => {};
    try {
      // two bridge sessions, one of them not ours: a skip reason, even though every other check errors
      const skipD = deps(w, { runLive: liveRunner({ ...lo, run: failing, health: async () => 2 }) });
      expect((await runAblate(opts(), skipD.d)).exitCode).toBe(EXIT_PREFLIGHT_SKIP);
      expect(skipD.opened).toEqual([]);
      // only ours open and every command failing: an unknown is not a green light
      const errD = deps(w, { runLive: liveRunner({ ...lo, run: failing, health: async () => 1 }) });
      expect((await runAblate(opts(), errD.d)).exitCode).toBe(EXIT_PREFLIGHT_ERROR);
      expect(errD.opened).toEqual([]);
    } finally { console.error = quiet; }
    expect(existsSync(lo.vitestLockDir)).toBe(false);
  });
  // F2, F3: the page is gone before the lock is released, on every way out.
  function lockOrder(w: ReturnType<typeof createFakeWorld>, events: string[], over: Partial<PerfAblateDeps> = {}): PerfAblateDeps {
    let held = false;
    const lock: LiveRunner = async (fn) => { events.push('lock'); held = true; try { return await fn(OK_PREFLIGHT); } finally { held = false; events.push('unlock'); } };
    return deps(w, {
      runLive: lock,
      openSession: async () => { events.push(`open held=${held}`); return { page: w.page, close: async () => { events.push(`close held=${held}`); } }; },
      closeOwnPages: async () => { events.push(`closeOwnPages held=${held}`); },
      ...over,
    }).d;
  }
  it('a scenario with a crowd: the cleanup runs on the open page after the run, before the page closes (and while the lock is held)', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const events: string[] = [];
    const d = lockOrder(w, events, { cleanup: async (page, s) => { events.push(`cleanup ${s.name} samePage=${page === w.page}`); } });
    expect((await runAblate(opts(), d)).exitCode).toBe(0);
    const at = (e: string): number => events.findIndex((x) => x.startsWith(e));
    expect(events).toContain('cleanup fake-view samePage=true');
    expect(at('cleanup')).toBeGreaterThan(at('open'));
    expect(at('cleanup')).toBeLessThan(at('close'));
  });
  it('a failed spawn step refuses the run (exit 3), logs why, and still runs the cleanup', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const events: string[] = [];
    const base = lockOrder(w, events, {
      goto: async () => { throw new CrowdSpawnError('spot 0.3 (wcid 31959): no new object appeared'); },
      cleanup: async () => { events.push('cleanup'); },
    });
    const logs: string[] = [];
    const d: PerfAblateDeps = { ...base, log: (m) => logs.push(m) };
    expect((await runAblate(opts(), d)).exitCode).toBe(EXIT_REFUSED);
    expect(logs.join('\n')).toMatch(/the spawn step failed: spot 0\.3 \(wcid 31959\): no new object appeared/);
    expect(events).toContain('cleanup');
    expect(events.indexOf('cleanup')).toBeLessThan(events.findIndex((x) => x.startsWith('close')));
  });
  it('a non-local target (or --attach) for a crowd scenario refuses the run (exit 3) with nothing sent: no teleport, no spawn, no cleanup page to delete through', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const events: string[] = [];
    const base = lockOrder(w, events, {
      openSession: async () => { events.push('open'); throw new CrowdTargetError('crowd spawning is local only: the target is "stage.example.com"'); },
      goto: async () => { events.push('goto'); return { arrived: true, report: null }; },
      cleanup: async () => { events.push('cleanup'); },
    });
    const logs: string[] = [];
    expect((await runAblate(opts(), { ...base, log: (m) => logs.push(m) })).exitCode).toBe(EXIT_REFUSED);
    expect(logs.join('\n')).toMatch(/refused: crowd spawning is local only/);
    expect(events).not.toContain('goto');
    expect(events).not.toContain('cleanup');
  });
  it('a page whose own connection is not local (an attached browser) refuses the run at the goto, exit 3, and the cleanup still runs on that page', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const events: string[] = [];
    const base = lockOrder(w, events, {
      goto: async () => { events.push('goto'); throw new CrowdTargetError('crowd spawning is local only: the page\'s session connection points at "stage.example.com"'); },
      cleanup: async () => { events.push('cleanup'); },
    });
    const logs: string[] = [];
    expect((await runAblate(opts(), { ...base, log: (m) => logs.push(m) })).exitCode).toBe(EXIT_REFUSED);
    expect(logs.join('\n')).toMatch(/refused: crowd spawning is local only/);
    expect(events.indexOf('cleanup')).toBeGreaterThan(events.indexOf('goto'));
  });
  it('a cleanup that throws is logged and never replaces the run\'s result', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const logs: string[] = [];
    const base = lockOrder(w, [], { cleanup: async () => { throw new Error('delete refused'); } });
    expect((await runAblate(opts(), { ...base, log: (m) => logs.push(m) })).exitCode).toBe(0);
    expect(logs.join('\n')).toMatch(/crowd cleanup failed: delete refused/);
  });
  // The crowd stationarity gate: the crowd is read after the settle and after the last slice; a crowd that moved makes the run untrusted (exit 3), the numbers are kept.
  const member = (guid: number, x: number, z: number) => ({ guid, wcid: 1008454, x, z });
  const crowdSnap = (members: ReturnType<typeof member>[]): CrowdSnapshot => ({ members, posHash: 'h' + members.length });
  function crowdDeps(world: ReturnType<typeof createFakeWorld>, reads: CrowdSnapshot[]): { d: PerfAblateDeps; logs: string[]; calls: number[] } {
    const calls: number[] = [];
    const { d, logs } = deps(world, { crowdSnapshot: async () => { calls.push(1); return reads[Math.min(calls.length - 1, reads.length - 1)]; } });
    return { d, logs, calls };
  }
  it('a crowd that stood still: exit 0, the verdict is in the result and the log says so; the crowd is read exactly twice (start after the settle, end after the last slice)', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const a = crowdSnap([member(1, 10, 10), member(2, 20, 10)]);
    const { d, logs, calls } = crowdDeps(w, [a, crowdSnap([member(1, 10.1, 10), member(2, 20, 10.2)])]);
    const r = await runAblate(opts(), d);
    expect(r.exitCode).toBe(0);
    expect(calls).toHaveLength(2);
    expect(r.result!.crowd).toMatchObject({ stationary: true, startCount: 2, endCount: 2 });
    expect(logs.join('\n')).toMatch(/crowd stationarity gate armed: 2 member\(s\)/);
    expect(logs.join('\n')).toMatch(/crowd stationarity: stationary \(2 member\(s\)/);
  });
  it('a STANDING density crowd with a tolerated shortfall (97 of 100): exit 0, the log names the empty spots, and ablate.json carries found/planned/emptySpots; 4 missing refuses', async () => {
    const empty = [0, 1, 2].map((i) => ({ index: i, wcid: 1008454, x: 10 + i, z: 20 }));
    const mk = (n: number, empties: typeof empty): CrowdSnapshot => ({ members: Array.from({ length: n }, (_, i) => member(100 + i, i, 5)), posHash: 'h' + n, planned: 100, emptySpots: empties });
    const w = createFakeWorld(FULL_WORLD);
    const { d, logs } = crowdDeps(w, [mk(97, empty), mk(97, empty)]);
    const r = await runAblate(opts(), d);
    expect(r.exitCode).toBe(0);
    expect(r.result!.crowd).toMatchObject({ stationary: true, found: 97, planned: 100 });
    expect(r.result!.crowd!.emptySpots!.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(logs.join('\n')).toMatch(/97 of the 100 planned creatures found \(3 missing, at most 3 tolerated\)\. Empty spots: #0 wcid 1008454 at \(10\.00, 20\.00\); #1 .*#2 /);
    const w2 = createFakeWorld(FULL_WORLD);
    const bad = await runAblate(opts(), crowdDeps(w2, [mk(96, [...empty, { index: 3, wcid: 1008454, x: 13, z: 20 }]), mk(96, empty)]).d);
    expect(bad.exitCode).toBe(3);
    expect(bad.result!.crowd!.reasons.join(' ')).toMatch(/only 96 of the 100 planned.*more than the 3 missing/);
  });
  it('a crowd member that walked 3 m during the run makes the run UNTRUSTED: exit 3 (EXIT_REFUSED), the result still carries the rows and names the member', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const { d, logs } = crowdDeps(w, [crowdSnap([member(1, 10, 10), member(2, 20, 10)]), crowdSnap([member(1, 10, 10), member(2, 23, 10)])]);
    const r = await runAblate(opts(), d);
    expect(r.exitCode).toBe(EXIT_REFUSED);
    expect(r.result).not.toBeNull();
    expect(Object.keys(r.result!.ablations).length).toBeGreaterThan(0);
    expect(r.result!.crowd).toMatchObject({ stationary: false });
    expect(r.result!.crowd!.moved[0]).toMatchObject({ guid: 2 });
    expect(logs.join('\n')).toMatch(/NOT stationary, the run is untrusted: 1 member\(s\) moved more than 0\.5 m/);
  });
  it('a crowd member that died (gone at the end) makes the run untrusted as well', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const { d } = crowdDeps(w, [crowdSnap([member(1, 10, 10), member(2, 20, 10)]), crowdSnap([member(1, 10, 10)])]);
    const r = await runAblate(opts(), d);
    expect(r.exitCode).toBe(EXIT_REFUSED);
    expect(r.result!.crowd).toMatchObject({ stationary: false, missing: [2] });
  });
  it('a scenario with no crowd (the snapshot answers null) has no gate: crowd is null and the exit is 0; a run with no snapshot dep at all behaves the same', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const none = crowdDeps(w, [null as unknown as CrowdSnapshot]);
    const r = await runAblate(opts(), none.d);
    expect(r.exitCode).toBe(0);
    expect(r.result!.crowd).toBeNull();
    const r2 = await runAblate(opts(), deps(w).d);
    expect(r2.exitCode).toBe(0);
    expect(r2.result!.crowd).toBeNull();
  });
  it('the summary prints the crowd verdict line', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const ok = await runAblate(opts(), crowdDeps(w, [crowdSnap([member(1, 10, 10)])]).d);
    expect(formatSummary(ok.result!).join('\n')).toMatch(/crowd stationary \(1\/1 members, largest move 0\.00 m\)/);
    const moved = await runAblate(opts(), crowdDeps(w, [crowdSnap([member(1, 10, 10)]), crowdSnap([member(1, 15, 10)])]).d);
    expect(formatSummary(moved.result!).join('\n')).toMatch(/crowd NOT STATIONARY \(untrusted\): 1 member\(s\) moved/);
  });
  // The COMBAT variant (population.combat): the pack fights, so the stationarity refusal is replaced by the combat gate; nothing else about the run changes.
  describe('combat scenarios (population.combat): the stationarity opt-out and the combat gate', () => {
    const TELE = '@teleloc 0xA9B30010 [34.67 169.39 93.77] 0.8823 0 0 -0.4708';
    const OX = 169 * 192 + 34.67, OZ = 179 * 192 + 169.39;
    const combatScenario = { name: 'combat-view', teleport: TELE, population: { mode: 'live', combat: true } } as unknown as PerfScenario;
    const near = (guid: number, d = 2) => member(guid, OX + d, OZ);
    const far = (guid: number) => member(guid, OX + 30, OZ);
    /** n members `d` m from the character (a surrounded character at 2 m, a pack still closing in at 8 m). */
    const pack = (n: number, d: number, first = 1) => Array.from({ length: n }, (_, i) => member(first + i, OX + d, OZ + i * 0.1));
    const withCombat = (world: ReturnType<typeof createFakeWorld>, reads: CrowdSnapshot[], over: Partial<PerfAblateDeps> = {}) => {
      const calls: number[] = [];
      const { d, logs } = deps(world, { loadScenario: () => combatScenario, crowdSnapshot: async () => { calls.push(1); return reads[Math.min(calls.length - 1, reads.length - 1)]; }, ...over });
      return { d, logs, calls };
    };
    const FIGHTING = { ...FULL_WORLD, fight: { chatLinesPerFrame: 0.5 } } as WorldSpec;

    it('a fight in every slice: a pack that MOVED 20 m (the standing gate would refuse it) passes with exit 0, and the verdict, the opt-out and the standing reading are all in ablate.json and the summary', async () => {
      const w = createFakeWorld(FIGHTING);
      const start = crowdSnap(pack(6, 8)), end = crowdSnap(pack(6, 2));
      // the same reads WITHOUT population.combat refuse the run: the opt-out is what changes the exit, nothing else
      const standing = await runAblate(opts(), deps(createFakeWorld(FIGHTING), { crowdSnapshot: async () => start }).d);
      expect(standing.exitCode).toBe(0); // (identical reads: stationary)
      const reads = [start, ...Array.from({ length: 40 }, () => end)];
      const { d, logs } = withCombat(w, reads);
      const r = await runAblate(opts(), d);
      expect(r.exitCode).toBe(0);
      const res = r.result!;
      expect(res.crowd).toMatchObject({ stationary: false }); // the standing reading is still recorded
      expect(res.combat).toMatchObject({ mode: 'combat', ok: true, rangeM: 4, reasons: [], startCount: 6, endCount: 6, membersMin: 6 });
      expect(res.combat!.engagedMin).toBeGreaterThanOrEqual(5);
      expect(res.combat!.baseLinesMin!).toBeGreaterThan(0);
      expect(res.combat!.movedM!).toBeGreaterThan(5.9);
      expect(logs.join('\n')).toMatch(/COMBAT scenario: the stationarity refusal is off, the combat gate is armed/);
      expect(logs.join('\n')).toMatch(/combat gate: the fight kept going/);
      expect(logs.join('\n')).not.toMatch(/NOT stationary, the run is untrusted/);
      const sum = formatSummary(res).join('\n');
      expect(sum).toMatch(/COMBAT scenario \(not comparable with a standing crowd\): the fight kept going/);
      expect(sum).not.toMatch(/crowd NOT STATIONARY/);
      expect(res.notes.join('\n')).toMatch(/COMBAT scenario \(population\.combat\) is a moving crowd by design/);
    });
    it('the SAME moving reads with population.combat absent still refuse (exit 3): the default of every existing scenario is unchanged', async () => {
      const w = createFakeWorld(FIGHTING);
      const reads = [crowdSnap(pack(6, 8)), crowdSnap(pack(6, 2))];
      let n = 0;
      const { d } = deps(w, { crowdSnapshot: async () => reads[Math.min(n++, 1)] });
      const r = await runAblate(opts(), d);
      expect(r.exitCode).toBe(EXIT_REFUSED);
      expect(r.result!.combat).toBeUndefined();
      expect(Object.keys(r.result!)).not.toContain('combat');
    });
    it('VACUOUS FIGHT: a pack that never came into range (nearest 30 m in every slice) refuses the run, exit 3, and says the pack is not fighting', async () => {
      const w = createFakeWorld(FIGHTING);
      const { d, logs } = withCombat(w, [crowdSnap([far(1), far(2)])]);
      const r = await runAblate(opts(), d);
      expect(r.exitCode).toBe(EXIT_REFUSED);
      expect(r.result!.combat).toMatchObject({ ok: false, engagedMin: 0 });
      expect(r.result!.combat!.reasons.join('\n')).toMatch(/fewer than 5 creatures within 4 m of the character .*the pack is not fighting/);
      expect(logs.join('\n')).toMatch(/combat gate FAILED, the run is untrusted/);
      expect(formatSummary(r.result!).join('\n')).toMatch(/GATE FAILED \(untrusted\)/);
    });
    it('VACUOUS CHAT: creatures in range but no combat line appended in any base slice refuses the run', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { idle: true } } as WorldSpec);
      const { d } = withCombat(w, [crowdSnap(pack(6, 2))]);
      const r = await runAblate(opts(), d);
      expect(r.exitCode).toBe(EXIT_REFUSED);
      expect(r.result!.combat!.reasons.join('\n')).toMatch(/base slice\(s\) appended no chat line/);
      expect(r.result!.combat!.baseLinesMin).toBe(0);
    });
    it('a slice with no probe answer (the crowd read returned null) is a failure of the run, never a pass', async () => {
      const w = createFakeWorld(FIGHTING);
      const { d } = withCombat(w, [null as unknown as CrowdSnapshot]);
      const r = await runAblate(opts(), d);
      expect(r.exitCode).toBe(EXIT_REFUSED);
      expect(r.result!.combat!.ok).toBe(false);
    });
    it('only the stationarity refusal is relaxed: a failing control, a pins drift or an all-vacuous run still refuse a combat scenario', async () => {
      const w = createFakeWorld(FIGHTING);
      const drift = { held: false, checks: [{ pin: 'preset', want: 'high', got: 'low', ok: false }], state: {} as PinState } as PinReport;
      const { d } = withCombat(w, [crowdSnap(pack(6, 2))], { readPins: async () => drift });
      expect((await runAblate(opts(), d)).exitCode).toBe(EXIT_REFUSED);
    });
    it('the combat run meters chat on every slice (so the gate has its numbers) and leaves the chat prototype as it found it', async () => {
      const w = createFakeWorld(FIGHTING);
      const proto = Object.getPrototypeOf(w.gameUI) as Record<string, unknown>; const fn = proto.appendLineToTab;
      const { d } = withCombat(w, [crowdSnap(pack(6, 2))]);
      const r = await runAblate(opts(), d);
      expect(r.result!.combat!.lines.every((n) => typeof n === 'number')).toBe(true);
      expect(proto.appendLineToTab).toBe(fn);
    });
    it('SHORT CREW: 49 planned but 40 gone by the end of the run (the survivors fight, chat flows) refuses the run, naming the gone members; the fight numbers are kept', async () => {
      const w = createFakeWorld(FIGHTING);
      const { d, logs } = withCombat(w, [crowdSnap(pack(10, 2)), ...Array.from({ length: 60 }, () => crowdSnap(pack(6, 2)))]);
      const r = await runAblate(opts(), d);
      expect(r.exitCode).toBe(EXIT_REFUSED);
      expect(r.result!.combat).toMatchObject({ ok: false, startCount: 10, endCount: 6, membersMin: 6 });
      expect(r.result!.combat!.reasons.join('\n')).toMatch(/4 crowd member\(s\) gone by the end of the run \(10 at the start, 6 at the end\)/);
      expect(r.result!.combat!.reasons.join('\n')).toMatch(/slice\(s\) read fewer than the 10 members the run started with \(fewest 6\)/);
      expect(logs.join('\n')).toMatch(/combat gate FAILED/);
      expect(Object.keys(r.result!.ablations).length).toBeGreaterThan(0);
    });
    it('a member lost mid-run that is back (or never counted) at the end is still caught by the slice that read it short', () => {
      const rec = (members: number, kind: 'base' | 'abl' = 'base') => ({ step: { kind, ablation: kind === 'abl' ? 'x' : null }, probe: { members, engaged: 8, nearestM: 1 }, meters: { 'chat-append': { lines: 9 } } }) as unknown as SliceRecord;
      const v = judgeCombat([rec(10), rec(7), rec(10)], { maxMoveM: 3, startCount: 10, endCount: 10, missing: [] });
      expect(v.ok).toBe(false);
      expect(v.reasons.join('\n')).toMatch(/1 slice\(s\) read fewer than the 10 members/);
      expect(judgeCombat([rec(10), rec(10)], { maxMoveM: 3, startCount: 10, endCount: 10, missing: [] }).ok).toBe(true);
    });
    it('CHAT is judged over the run, not per slice: the recorded density runs (a 4 s lull in a live fight, 3 of 24 base slices at worst) pass, an idle pack and a pack that stops fighting still refuse', () => {
      const standing = { maxMoveM: 3, startCount: 98, endCount: 98, missing: [] as number[] };
      // Per-slice chat lines of two recorded density-100 combat runs, schedule order base,abl,base,base,abl,... (36 slices, 24 base). Both used to refuse on "no base slice may read 0".
      const kinds = Array.from({ length: 36 }, (_, i) => (i % 3 === 1 ? 'abl' : 'base') as 'base' | 'abl');
      const mk = (lines: number[]) => lines.map((n, i) => ({ step: { kind: kinds[i], ablation: kinds[i] === 'abl' ? 'x' : null }, probe: { members: 98, engaged: 9, nearestM: 1.4 }, meters: { 'chat-append': { lines: n } } }) as unknown as SliceRecord);
      const dmc3 = [11, 9, 2, 0, 11, 0, 0, 11, 3, 19, 6, 14, 10, 16, 11, 11, 15, 18, 12, 8, 11, 12, 15, 12, 14, 14, 11, 6, 4, 10, 17, 9, 9, 12, 6, 12]; // 3 silent base slices
      const al80g = [11, 15, 15, 0, 7, 0, 14, 7, 1, 2, 4, 10, 6, 10, 11, 17, 12, 14, 13, 12, 11, 17, 14, 11, 9, 11, 6, 6, 1, 6, 6, 1, 8, 7, 7, 12]; // 2 silent base slices
      for (const lines of [dmc3, al80g]) {
        const v = judgeCombat(mk(lines), standing, 4, 100);
        expect(v.reasons).toEqual([]);
        expect(v.ok).toBe(true);
        expect(v.baseLinesMin).toBe(0);
        expect(v.baseSilentSlices).toBeGreaterThan(0);
        expect(v.baseSilentAllowed).toBe(6); // floor(24 * 0.25)
        expect(v.baseLinesMedian!).toBeGreaterThanOrEqual(COMBAT_MIN_MEDIAN_LINES);
      }
      // An idle pack: every slice reads 0. Refused on the median and on the silent count.
      const idle = judgeCombat(mk(Array.from({ length: 36 }, () => 0)), standing, 4, 100);
      expect(idle.ok).toBe(false);
      expect(idle.reasons.join('\n')).toMatch(/median base slice appended 0 chat line/);
      expect(idle.reasons.join('\n')).toMatch(/24 of 24 base slice\(s\) appended no chat line \(at most 6 tolerated/);
      // A pack that fights for 12 slices and then stops: the median alone is fine, the silent fraction refuses.
      const stopped = judgeCombat(mk(dmc3.map((n, i) => (i < 12 ? n : 0))), standing, 4, 100);
      expect(stopped.ok).toBe(false);
      expect(stopped.reasons.join('\n')).toMatch(/base slice\(s\) appended no chat line \(at most 6 tolerated/);
      // A trickle (every base slice 1-2 lines, none silent) is below the median floor.
      const trickle = judgeCombat(mk(Array.from({ length: 36 }, (_, i) => 1 + (i % 2))), standing, 4, 100);
      expect(trickle.ok).toBe(false);
      expect(trickle.reasons.join('\n')).toMatch(/median base slice appended 1.5 chat line/);
      // Short runs tolerate no silent base slice (floor(n * 0.25) = 0 for n < 4), as before.
      expect(combatMaxSilent(3)).toBe(0);
      expect(combatMaxSilent(4)).toBe(1);
      expect(judgeCombat(mk(dmc3).slice(0, 3), standing, 4, 100).ok).toBe(true);
      expect(judgeCombat(mk([9, 9, 0]), standing, 4, 100).ok).toBe(false); // base, abl, base: one of 2 base slices silent, none tolerated
    });
    describe('chat gate on recorded runs (tests/fixtures/combat-gate-runs.json: per-slice inputs of 20 live combat runs, no paths or names)', () => {
      type FxRun = { id: string; kind: string; startCount: number | null; endCount: number | null; planned: number | null; oldGateOk: boolean; slices: Array<['b' | 'a', string, number | null, number, number]> };
      const fixture = JSON.parse(readFileSync(new URL('./fixtures/combat-gate-runs.json', import.meta.url), 'utf8')) as { runs: FxRun[] };
      const recordsOf = (slices: FxRun['slices']): SliceRecord[] => slices.map(([k, arm, lines, engaged, members], i) => ({
        step: { index: i, cycle: 0, kind: k === 'b' ? 'base' : 'ablation', ...(k === 'a' ? { ablation: arm } : {}) }, probe: { members, engaged, nearestM: 1.4 }, meters: { 'chat-append': lines === null ? null : { lines } },
      }) as unknown as SliceRecord);
      const judge = (run: FxRun, slices: FxRun['slices'] = run.slices) => judgeCombat(recordsOf(slices), { maxMoveM: 3, startCount: run.startCount ?? 0, endCount: run.endCount ?? 0, missing: [] }, 4, run.planned ?? undefined);
      /** A copy of the slices with the n-th (0-based) base slices listed in `baseIdx` set to 0 lines. */
      const silence = (slices: FxRun['slices'], baseIdx: number[]): FxRun['slices'] => {
        let b = -1; return slices.map((x) => { if (x[0] === 'b') b++; return x[0] === 'b' && baseIdx.includes(b) ? [x[0], x[1], 0, x[3], x[4]] : x; });
      };
      const healthy = fixture.runs.find((r) => r.kind === 'density' && r.oldGateOk && r.slices.filter((x) => x[0] === 'b').length === 24)!;
      const lowBase = (slices: FxRun['slices']): number[] => slices.filter((x) => x[0] === 'b').map((x) => x[2] as number);

      it('every recorded run passes (20 runs, 9 of which the per-slice rule refused for one silent base slice); the fixture itself is complete', () => {
        expect(fixture.runs.length).toBe(20);
        expect(fixture.runs.filter((r) => !r.oldGateOk).length).toBe(9);
        for (const run of fixture.runs) {
          const v = judge(run);
          expect({ id: run.id, reasons: v.reasons }).toEqual({ id: run.id, reasons: [] });
          expect(v.baseTailMedian === null || v.baseTailMedian >= COMBAT_MIN_MEDIAN_LINES).toBe(true);
          expect(v.baseSilentRunMax).toBeLessThanOrEqual(3); // the worst recorded run
        }
      });
      it('F1 boundary: 6 TRAILING silent base slices of 24 (25 percent, the tail of the run) refuse on the last-third median; 3 SCATTERED silent base slices pass', () => {
        expect(lowBase(healthy.slices).length).toBe(24);
        const trailing = judge(healthy, silence(healthy.slices, [18, 19, 20, 21, 22, 23]));
        expect(trailing.ok).toBe(false);
        expect(trailing.baseSilentSlices).toBe(6); // within the 25 percent allowance: only the run-end rules catch it
        expect(trailing.reasons.join('\n')).toMatch(/last third of the base slices has a median of 0/);
        expect(judge(healthy, silence(healthy.slices, [2, 10, 18])).ok).toBe(true);
        expect(judge(healthy, silence(healthy.slices, [2, 10, 18, 5, 14, 20])).reasons).toEqual([]); // 6 scattered: at the allowance, no run, a live tail
        expect(judge(healthy, silence(healthy.slices, [2, 10, 18, 5, 14, 20, 7])).reasons.join('\n')).toMatch(/7 of 24 base slice\(s\) appended no chat line \(at most 6/);
      });
      it('the tail rule starts at 10 base slices: 9 base slices ending in two quiet ones pass (no tail reading), 10 ending in four refuse', () => {
        expect(COMBAT_TAIL_MIN_BASE).toBe(10);
        const mk = (lines: number[]): FxRun['slices'] => lines.map((n) => ['b', '', n, 9, 98] as FxRun['slices'][number]);
        const run = { ...healthy, startCount: 98, endCount: 98, planned: 100 };
        const nine = judge(run, mk([10, 10, 10, 10, 10, 10, 10, 2, 2]));
        expect(nine.baseTailMedian).toBeNull();
        expect(nine.reasons).toEqual([]);
        const ten = judge(run, mk([10, 10, 10, 10, 10, 10, 2, 2, 2, 2]));
        expect(ten.baseTailMedian).toBe(2);
        expect(ten.reasons.join('\n')).toMatch(/last third of the base slices has a median of 2/);
      });
      it('F1 contiguity: 4 silent base slices in a row mid-run pass, 5 in a row refuse (observed worst: 3)', () => {
        expect(judge(healthy, silence(healthy.slices, [8, 9, 10, 11])).reasons).toEqual([]);
        const five = judge(healthy, silence(healthy.slices, [8, 9, 10, 11, 12]));
        expect(five.ok).toBe(false);
        expect(five.baseSilentRunMax).toBe(5);
        expect(five.reasons.join('\n')).toMatch(/5 base slices in a row appended no chat line/);
      });
      it('a pack that stops fighting at 1/4, 1/2 and 3/4 of the run, an idle pack and a trickle all refuse', () => {
        const base = lowBase(healthy.slices).length;
        for (const frac of [0.25, 0.5, 0.75]) {
          const from = Math.floor(base * frac);
          const stopped = silence(healthy.slices, Array.from({ length: base - from }, (_, i) => from + i));
          expect({ frac, ok: judge(healthy, stopped).ok }).toEqual({ frac, ok: false });
        }
        const idle = healthy.slices.map((x) => [x[0], x[1], 0, x[3], x[4]] as FxRun['slices'][number]);
        expect(judge(healthy, idle).ok).toBe(false);
        const trickle = healthy.slices.map((x, i) => [x[0], x[1], 1 + (i % 2), x[3], x[4]] as FxRun['slices'][number]);
        expect(judge(healthy, trickle).reasons.join('\n')).toMatch(/median base slice appended 1.5 chat line/);
      });
      it('F2: an ABLATION arm that reads 0 lines throughout refuses (base healthy); chat.append.off at 0 passes by design; a scattered silent slice in an arm does not refuse', () => {
        const arms = [...new Set(healthy.slices.filter((x) => x[0] === 'a').map((x) => x[1]))];
        expect(arms.length).toBeGreaterThan(0);
        const zeroArm = (arm: string) => healthy.slices.map((x) => (x[0] === 'a' && x[1] === arm ? [x[0], x[1], 0, x[3], x[4]] as FxRun['slices'][number] : x));
        const bad = judge(healthy, zeroArm(arms[0]));
        expect(bad.ok).toBe(false);
        expect(bad.reasons.join('\n')).toContain(`ablation arm ${arms[0]}: the median slice appended 0 chat line(s)`);
        expect(bad.baseSilentSlices).toBe(0); // the base is untouched: only the arm rule can refuse this
        const exempt = healthy.slices.map((x) => (x[0] === 'a' ? [x[0], 'chat.append.off', 0, x[3], x[4]] as FxRun['slices'][number] : x));
        expect(judge(healthy, exempt).reasons).toEqual([]);
        let seen = false; const oneSilent = healthy.slices.map((x) => { if (!seen && x[0] === 'a') { seen = true; return [x[0], x[1], 0, x[3], x[4]] as FxRun['slices'][number]; } return x; });
        expect(judge(healthy, oneSilent).reasons).toEqual([]);
      });
      it('the exempt arm name is the catalog\'s chat row, whose meter is chat-append (a rename must fail here, not silently un-exempt it)', () => {
        const row = ABLATIONS.find((a) => a.name === COMBAT_CHAT_EXEMPT_ARM);
        expect(row).toBeDefined();
        expect(row!.meter?.name).toBe('chat-append');
      });
    });
    it('an EMPTY crowd at the start refuses (nothing to fight); a start count short of the expected crowd size by more than max(1, floor(3 percent)) refuses, and the owner\'s general ~2 percent tolerance (2026-12-09, spawn crowds included) lets 1 missing of 7 pass', async () => {
      const w = createFakeWorld(FIGHTING);
      const empty = withCombat(w, [crowdSnap([])]);
      const r = await runAblate(opts(), empty.d);
      expect(r.exitCode).toBe(EXIT_REFUSED);
      expect(r.result!.combat!.reasons.join('\n')).toMatch(/the crowd was empty at the start/);
      const sized = { ...combatScenario, population: { ...(combatScenario as any).population, expect: { radiusM: 60, byWcid: { '1': 4, '2': 3 }, tolerancePct: 0 } } } as unknown as PerfScenario; // expects 7: by the owner\'s general ruling (not density-only) 1 missing is tolerated, 2 are not
      const w2 = createFakeWorld(FIGHTING);
      const r2 = await runAblate(opts(), withCombat(w2, [crowdSnap(pack(5, 2))], { loadScenario: () => sized }).d);
      expect(r2.exitCode).toBe(EXIT_REFUSED);
      expect(r2.result!.combat!.reasons.join('\n')).toMatch(/the crowd had 5 member\(s\) at the start, the scenario expects 7/);
      const w2b = createFakeWorld(FIGHTING);
      const r2b = await runAblate(opts(), withCombat(w2b, [crowdSnap(pack(6, 2))], { loadScenario: () => sized }).d);
      expect(r2b.exitCode).toBe(0);
      expect([r2b.result!.combat!.found, r2b.result!.combat!.planned]).toEqual([6, 7]);
      const w3 = createFakeWorld(FIGHTING);
      const ok = await runAblate(opts(), withCombat(w3, [crowdSnap(pack(7, 2))], { loadScenario: () => sized }).d);
      expect(ok.exitCode).toBe(0);
    });
    it('ENGAGEMENT cannot hold before a fight: the standing layout reaches at most 2 creatures within 4 m, the gate wants 5 in every slice; 4 engaged refuses, 5 passes', async () => {
      expect(COMBAT_MIN_ENGAGED).toBe(5);
      const w = createFakeWorld(FIGHTING);
      const four = await runAblate(opts(), withCombat(w, [crowdSnap([...pack(4, 2), ...pack(4, 9, 10)])]).d);
      expect(four.exitCode).toBe(EXIT_REFUSED);
      expect(four.result!.combat!.engagedMin).toBe(4);
      const five = await runAblate(opts(), withCombat(createFakeWorld(FIGHTING), [crowdSnap([...pack(5, 2), ...pack(4, 9, 10)])]).d);
      expect(five.exitCode).toBe(0);
    });
    it('probeCombat and judgeCombat are pure: range is inclusive, the nearest member is reported, an empty or missing crowd has 0 engaged', () => {
      const at = { wx: OX, wz: OZ };
      expect(probeCombat(crowdSnap([member(1, OX + 4, OZ), member(2, OX + 4.01, OZ), member(3, OX, OZ + 9)]), at)).toEqual({ members: 3, engaged: 1, nearestM: 4 });
      expect(probeCombat(null, at)).toEqual({ members: 0, engaged: 0, nearestM: null });
      expect(probeCombat(crowdSnap([]), at, 10).engaged).toBe(0);
      expect(judgeCombat([], null)).toMatchObject({ ok: false, engagedMin: 0, baseLinesMin: null, startCount: null });
    });
  });
  it('F2: when openSession throws part-way, the page it opened is closed before the lock is released', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const events: string[] = [];
    const pages: Array<() => Promise<void>> = [];
    let held = false;
    const lock: LiveRunner = async (fn) => { events.push('lock'); held = true; try { return await fn(OK_PREFLIGHT); } finally { held = false; events.push('unlock'); } };
    const { d } = deps(w, {
      runLive: lock,
      // enterWorld opened an attached page (registered for closing) and then failed before it could hand a session back
      openSession: async () => { pages.push(async () => { events.push(`page-closed held=${held}`); }); throw new Error('enterWorld: login failed'); },
      closeOwnPages: async () => { await Promise.all(pages.map((c) => c())); },
    });
    await expect(runAblate(opts(), d)).rejects.toThrow(/login failed/);
    expect(events).toEqual(['lock', 'page-closed held=true', 'unlock']);
  });
  for (const where of ['goto', 'settle', 'readPins'] as const) {
    it(`F3: a ${where} that rejects still closes the session and the pages, with the lock held, before it is released`, async () => {
      const w = createFakeWorld(FULL_WORLD);
      const events: string[] = [];
      const boom = async (): Promise<never> => { throw new Error(`${where} exploded`); };
      const d = lockOrder(w, events, { [where]: boom } as Partial<PerfAblateDeps>);
      await expect(runAblate(opts({ settlePopulation: where === 'settle' }), d)).rejects.toThrow(/exploded/);
      expect(events.at(-3)).toBe('close held=true');
      expect(events.at(-2)).toBe('closeOwnPages held=true');
      expect(events.at(-1)).toBe('unlock');
    });
  }
  it('F3: a clean run closes the session and the pages before the lock is released too', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const events: string[] = [];
    expect((await runAblate(opts(), lockOrder(w, events))).exitCode).toBe(0);
    expect(events.slice(-3)).toEqual(['close held=true', 'closeOwnPages held=true', 'unlock']);
  });

  // F1: the run's own ports are not a reason to skip
  const SS = (ports: number[]): string => `State  Recv-Q Send-Q  Local Address:Port Peer Address:Port\n${[7717, 53, ...ports].map((p) => `LISTEN 0      511         127.0.0.1:${p}      0.0.0.0:*   \n`).join('')}`;
  /** Commands as the preflight selftest's real-output fixtures answer them: an idle owner, no acclient, a quiet bridge (ours only), ss showing `ports`. */
  const fixtureRun = (ssPorts: number[]) => async (cmd: string, args: string[]): Promise<{ code: number; stdout: string }> => {
    if (cmd === 'ss') return { code: 0, stdout: SS(ssPorts) };
    if (cmd === 'tasklist.exe') return { code: 0, stdout: 'INFO: No tasks are running which match the specified criteria.\r\n' };
    const ps = args[2] ?? '';
    if (ps.includes('GetLastInputInfo')) return { code: 0, stdout: '5000.625\r\n' };
    if (ps.includes('Get-NetTCPConnection')) return { code: 0, stdout: '135\r\n139\r\n445\r\n' };
    if (ps.includes('SessionId')) return { code: 0, stdout: '1\r\n1\r\n1\r\n' };
    return { code: 0, stdout: '19\r\n' };
  };
  function liveDeps(w: ReturnType<typeof createFakeWorld>, ssPorts: number[], argv: string[], env: NodeJS.ProcessEnv): { d: PerfAblateDeps; opened: number[] } {
    const lockDir = mkdtempSync(join(tmpdir(), 'perf-ablate-ports-'));
    tmp.push(lockDir);
    const live = { flockFile: join(lockDir, 'live.lock'), vitestLockDir: join(lockDir, 'vitest.lock'), waitSecs: 5, run: fixtureRun(ssPorts), health: async () => 1, timeoutMs: 2000 };
    const { d, opened } = deps(w);
    // the REAL defaultDeps wiring (runLive with its ports), the fake page behind it
    return { d: { ...d, runLive: defaultDeps(() => {}, { argv, env, live }).runLive }, opened };
  }
  it('F1: ownPorts / preflightPorts read AC_BASE and the attach endpoint (argv or AC_ATTACH)', () => {
    expect(ownPorts([], { AC_BASE: 'http://localhost:3215/' })).toEqual([3215]);
    expect(ownPorts(['--attach', 'http://127.0.0.1:9345'], { AC_BASE: 'http://localhost:3215/' })).toEqual([3215, 9345]);
    expect(ownPorts([], { AC_BASE: 'http://localhost:3215/', AC_ATTACH: 'http://127.0.0.1:9345' })).toEqual([3215, 9345]);
    expect(ownPorts(['--attach'], {})).toEqual([3000, 9222]); // game-session's defaults
    expect(ownPorts([], { AC_BASE: 'not a url' })).toEqual([]);
    expect(preflightPorts(['--attach', 'http://127.0.0.1:9345'], { AC_BASE: 'http://localhost:3215/' })).toEqual([]);
    expect(preflightPorts([], { AC_BASE: 'http://localhost:3215/' })).toEqual([9345]);
    expect(preflightPorts([], {})).toEqual([3215, 9345]);
  });
  it('F1: AC_BASE on 3215 plus attach on 9345, with ss listing both, does not skip', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const quiet = console.error; console.error = () => {};
    try {
      const { d, opened } = liveDeps(w, [3215, 9345], ['--attach', 'http://127.0.0.1:9345'], { AC_BASE: 'http://localhost:3215/' });
      const o = opts({ label: 'ports' });
      expect((await runAblate(o, d)).exitCode).toBe(0);
      expect(opened).toEqual([1]);
      const file = JSON.parse(readFileSync(join(o.runsDir, 'ports', 'ablate.json'), 'utf8'));
      expect(file.preflight.ok).toBe(true);
    } finally { console.error = quiet; }
  });
  it('F1: a port in DEFAULT_PORTS that is not the run\'s own still skips (10), opening no session', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const quiet = console.error; console.error = () => {};
    try {
      // AC_BASE names 3215 but there is no attach endpoint, so a listener on 9345 is someone else's Edge
      const { d, opened } = liveDeps(w, [3215, 9345], [], { AC_BASE: 'http://localhost:3215/' });
      expect((await runAblate(opts({ label: 'ports2' }), d)).exitCode).toBe(EXIT_PREFLIGHT_SKIP);
      expect(opened).toEqual([]);
      // and with no ports of its own declared, the stack looks like someone else's
      const none = liveDeps(w, [3215], [], {});
      expect((await runAblate(opts({ label: 'ports3' }), none.d)).exitCode).toBe(EXIT_PREFLIGHT_SKIP);
    } finally { console.error = quiet; }
  });
  it('the default deps run through the real runLive, not a refusal', () => {
    const d = defaultDeps(() => {});
    expect(typeof d.runLive).toBe('function');
    expect(typeof d.settle).toBe('function');
    expect(d).not.toHaveProperty('preflight');
  });
  it('the preflight facts the run was cleared on are recorded in ablate.json', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts({ ablate: ['hud.hidden', 'render.null'], label: 'facts' });
    expect((await runAblate(o, deps(w).d)).exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'facts', 'ablate.json'), 'utf8'));
    expect(file.preflight).toMatchObject({ ok: true, facts: { idleSecs: 4000, bridgeSessions: 1, windowsCpuPct: 12 } });
    expect(file.population).toBeNull();
    expect(file.options.settlePopulation).toBe(false);
  });
  it('--settle-population runs the gate after goto and before the first slice, and records the fingerprint', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const events: string[] = [];
    const realEval = w.page.evaluate;
    w.page.evaluate = async (js: string) => { if (js.includes('rec.frames')) events.push('slice'); return realEval(js); };
    const { d } = deps(w, {
      goto: async () => { events.push('goto'); return { arrived: true, report: heldReport }; },
      settle: async () => { events.push('settle'); return SETTLED; },
    });
    const o = opts({ ablate: ['hud.hidden', 'render.null'], label: 'settle', settlePopulation: true });
    expect((await runAblate(o, d)).exitCode).toBe(0);
    expect(events.slice(0, 3)).toEqual(['goto', 'settle', 'slice']);
    expect(events.filter((e) => e === 'settle')).toHaveLength(1);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'settle', 'ablate.json'), 'utf8'));
    expect(file.population).toMatchObject({ settled: true, reads: 2, fingerprint: { total: 12 } });
    expect(file.options.settlePopulation).toBe(true);
  });
  it('--settle-population is off by default (no settle call), and a failed gate exits 3 before any slice', async () => {
    const w = createFakeWorld(FULL_WORLD);
    let settles = 0;
    const off = deps(w, { settle: async () => { settles++; return SETTLED; } });
    expect((await runAblate(opts({ label: 'off' }), off.d)).exitCode).toBe(0);
    expect(settles).toBe(0);
    let slices = 0;
    const realEval = w.page.evaluate;
    w.page.evaluate = async (js: string) => { if (js.includes('rec.frames')) slices++; return realEval(js); };
    const bad = deps(w, { settle: async () => ({ ok: false, settled: true, reads: 4, fingerprint: null, reasons: ['wcid 143: 0 vs expected 10'] }) });
    const o = opts({ label: 'bad', settlePopulation: true });
    const r = await runAblate(o, bad.d);
    expect(r.exitCode).toBe(EXIT_REFUSED);
    expect(bad.logs.join('\n')).toMatch(/--settle-population gate failed:\s+wcid 143: 0 vs expected 10/);
    expect(slices).toBe(0);
    expect(existsSync(join(o.runsDir, 'bad'))).toBe(false);
  });
  it('--settle-population parses as a flag', () => {
    expect(parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--settle-population'], NOW).settlePopulation).toBe(true);
    expect(parseArgs(['--scenario', 's', '--ablate', 'hud.hidden'], NOW).settlePopulation).toBe(false);
  });
  it('--gpu-flush-at-begin and --gpu-flush-after-shadow parse as flags and are off (keys absent) by default', () => {
    const base = parseArgs(['--scenario', 's', '--ablate', 'hud.hidden'], NOW);
    expect('gpuFlushAtBegin' in base).toBe(false);
    expect('gpuFlushAfterShadow' in base).toBe(false);
    expect(parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--gpu-flush-at-begin'], NOW)).toMatchObject({ gpuFlushAtBegin: true });
    const both = parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--gpu-flush-after-shadow', '--gpu-flush-at-begin'], NOW);
    expect(both).toMatchObject({ gpuFlushAtBegin: true, gpuFlushAfterShadow: true });
  });
  it('the flush flags reach the page recorder (context.flushAtBegin / flushAfterShadow), are written to ablate.json options and printed in the summary; off by default', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts({ ablate: ['hud.hidden'], label: 'flush', gpuFlushAtBegin: true });
    const run = await runAblate(o, deps(w).d);
    expect(run.exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'flush', 'ablate.json'), 'utf8'));
    expect(file.options).toMatchObject({ gpuFlushAtBegin: true });
    expect('gpuFlushAfterShadow' in file.options).toBe(false);
    expect(file.ablations['hud.hidden'].context.recorderContext).toMatchObject({ flushAtBegin: true, flushAfterShadow: false });
    expect(formatSummary(file).join('\n')).toMatch(/GPU TIMER FLUSH at the query begin .*NOT comparable/);
    const w2 = createFakeWorld(FULL_WORLD);
    const o2 = opts({ ablate: ['hud.hidden'], label: 'noflush' });
    await runAblate(o2, deps(w2).d);
    const f2 = JSON.parse(readFileSync(join(o2.runsDir, 'noflush', 'ablate.json'), 'utf8'));
    expect('gpuFlushAtBegin' in f2.options).toBe(false);
    expect(f2.ablations['hud.hidden'].context.recorderContext).toMatchObject({ flushAtBegin: false, flushAfterShadow: false });
    expect(formatSummary(f2).join('\n')).not.toMatch(/GPU TIMER FLUSH/);
  });
  it('a real run on the fake page (no timestamp queries) prints the line exactly once in formatSummary, ahead of the rows', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts({ ablate: ['hud.hidden', 'sky.hidden'], label: 'splitoff' });
    const run = await runAblate(o, deps(w).d);
    expect(run.exitCode).toBe(0);
    const lines = formatSummary(run.result!);
    const hits = lines.filter((l) => /gpu split unavailable/.test(l));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/gpu split unavailable \(timestamp queries\): \S+$/);
    expect(lines.indexOf(hits[0])).toBeLessThan(lines.findIndex((l) => /^ {2}hud\.hidden\s+delta/.test(l)));
  });
  it('an unknown scenario exits 64 without opening a session', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const { d, opened } = deps(w, { loadScenario: () => { throw new Error('no such scenario'); } });
    expect((await runAblate(opts(), d)).exitCode).toBe(EXIT_USAGE);
    expect(EXIT_USAGE).toBe(64);
    expect(opened).toEqual([]);
  });
  it('a teleport that never lands, or a pin that does not hold, exits 3 with no file', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts();
    expect((await runAblate(o, deps(w, { goto: async () => ({ arrived: false, report: null }) }).d)).exitCode).toBe(3);
    const bad: PinReport = { held: false, checks: [{ pin: 'preset', want: 'high', got: 'low', ok: false }], state: {} as PinState };
    const { d, logs } = deps(w, { goto: async () => ({ arrived: true, report: bad }) });
    expect((await runAblate(o, d)).exitCode).toBe(3);
    expect(logs.join('\n')).toMatch(/pin FAIL preset/);
  });
  it('a full run writes ablate.json with a row per ablation (deltaMs, ci95, floor, phases, control) and exits 0', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts();
    const { d } = deps(w);
    const r = await runAblate(o, d);
    expect(r.exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'unit', 'ablate.json'), 'utf8'));
    expect(file).toMatchObject({ schema: 1, kind: 'ablate', scenario: 'fake-view', primaryMetric: 'work', pinsHeldAtEnd: true });
    for (const n of ['objects.anim', 'buildings.hidden']) {
      const row = file.ablations[n];
      expect(row.refused, n).toBe(false);
      expect(row.work.deltaMs).toBeLessThan(0);
      expect(row.work.ci95).toHaveLength(2);
      expect(row.work.floorMs).toBeGreaterThan(0);
      expect(row.control.ok).toBe(true);
      expect(Object.keys(row.phases)).toContain('render.matrix');
      expect(row.context.drawCalls).toBeDefined();
      expect(row.describe).toMatch(/\S/);
    }
    expect(file.ablations['objects.anim'].phases.anim.deltaMs).toBeLessThan(-3);
  });
  it('a refused row makes the run exit 3 but still writes the file with the evidence', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, reshowScenery: true });
    const o = opts({ ablate: ['scenery.hidden', 'hud.hidden'], label: 'refused' });
    const r = await runAblate(o, deps(w).d);
    expect(r.exitCode).toBe(3);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'refused', 'ablate.json'), 'utf8'));
    expect(file.ablations['scenery.hidden'].refused).toBe(true);
    expect(file.ablations['scenery.hidden'].work).toBeUndefined();
    expect(file.ablations['hud.hidden'].refused).toBe(false);
  });
  it('a row refused ONLY as vacuous (nothing to remove at this place) is data: exit 0, the row is in ablate.json as refused + vacuous, the summary says so, and the log names it', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, buildings: 0 });
    const o = opts({ ablate: ['buildings.hidden', 'hud.hidden'], label: 'vacuous' });
    const { d, logs } = deps(w);
    const r = await runAblate(o, d);
    expect(r.exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'vacuous', 'ablate.json'), 'utf8'));
    expect(file.ablations['buildings.hidden'].refused).toBe(true);
    expect(file.ablations['buildings.hidden'].vacuous).toBe(true);
    expect(file.ablations['buildings.hidden'].reason).toMatch(/vacuous/);
    expect(file.ablations['buildings.hidden'].work).toBeUndefined();
    expect(file.ablations['hud.hidden'].refused).toBe(false);
    expect(file.ablations['hud.hidden'].vacuous).toBeUndefined();
    expect(logs.join('\n')).toMatch(/buildings\.hidden: refused as vacuous/);
    expect([formatSummary(r.result!)].flat().join('\n')).toMatch(/buildings\.hidden\s+REFUSED \(vacuous: data, not an error\)/);
  });
  it('R4-1: a session in which EVERY row is vacuous measured nothing: exit 3, the log says so, and ablate.json still records the rows as vacuous data', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, buildings: 0 });
    const o = opts({ ablate: ['buildings.hidden'], label: 'all-vacuous' });
    const { d, logs } = deps(w);
    const r = await runAblate(o, d);
    expect(r.exitCode).toBe(3);
    expect(logs.join('\n')).toMatch(/every row was vacuous/);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'all-vacuous', 'ablate.json'), 'utf8'));
    expect(file.ablations['buildings.hidden'].vacuous).toBe(true);
  });
  it('R4-1: one measured row next to a vacuous one keeps the session at exit 0 (the vacuous row stays data)', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, buildings: 0 });
    const o = opts({ ablate: ['buildings.hidden', 'hud.hidden'], label: 'one-measured' });
    const { d, logs } = deps(w);
    expect((await runAblate(o, d)).exitCode).toBe(0);
    expect(logs.join('\n')).not.toMatch(/every row was vacuous/);
  });
  it('a vacuous row does not hide a REAL refusal: with a row refused for another reason the run still exits 3', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, buildings: 0, reshowScenery: true });
    const o = opts({ ablate: ['buildings.hidden', 'scenery.hidden'], label: 'mixed' });
    const r = await runAblate(o, deps(w).d);
    expect(r.exitCode).toBe(3);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'mixed', 'ablate.json'), 'utf8'));
    expect(file.ablations['buildings.hidden'].vacuous).toBe(true);
    expect(file.ablations['scenery.hidden'].refused).toBe(true);
    expect(file.ablations['scenery.hidden'].vacuous).toBeUndefined();
  });
  it('a vacuous row does not hide a failed pin or a moved crowd: those still exit 3', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, buildings: 0 });
    const moved = { pin: 'timeOfDay', want: 0.9533, got: 0.97, ok: false };
    const drifted: PinReport = { held: false, checks: [{ pin: 'preset', want: 'high', got: 'high', ok: true }, moved], state: {} as PinState };
    const o = opts({ ablate: ['buildings.hidden', 'hud.hidden'], label: 'vacuous-drift' });
    expect((await runAblate(o, deps(w, { readPins: async () => drifted }).d)).exitCode).toBe(3);
  });
  it('a pin that no longer holds at the end exits 3, logs which pin moved and records it in ablate.json', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const moved = { pin: 'timeOfDay', want: 0.9533, got: 0.97, ok: false };
    const drifted: PinReport = { held: false, checks: [{ pin: 'preset', want: 'high', got: 'high', ok: true }, moved], state: {} as PinState };
    const o = opts({ label: 'drift', ablate: ['hud.hidden'] });
    const { d, logs } = deps(w, { readPins: async () => drifted });
    expect((await runAblate(o, d)).exitCode).toBe(3);
    expect(logs).toContain('[perf-ablate] end pin FAIL timeOfDay: want 0.9533 got 0.97');
    const file = JSON.parse(readFileSync(join(o.runsDir, 'drift', 'ablate.json'), 'utf8'));
    expect(file.pinsHeldAtEnd).toBe(false);
    expect(file.endPinFailures).toEqual([moved]);
  });
  it('a run whose pins hold at the end records no end pin failures', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts({ label: 'held', ablate: ['hud.hidden'] });
    const { d, logs } = deps(w);
    expect((await runAblate(o, d)).exitCode).toBe(0);
    expect(logs.some((l) => l.includes('end pin FAIL'))).toBe(false);
    expect(JSON.parse(readFileSync(join(o.runsDir, 'held', 'ablate.json'), 'utf8')).endPinFailures).toEqual([]);
  });
  it('N3: a page that crashes on its 4th read exits 1 and leaves a parseable records.partial.json with the 3 slices recorded', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const realEval = w.page.evaluate;
    let reads = 0;
    w.page.evaluate = async (js: string) => {
      if (js.includes('rec.frames.slice()') && ++reads === 4) throw new Error('page crashed');
      return realEval(js);
    };
    const o = opts({ ablate: ['scenery.hidden', 'render.null'], label: 'crash' });
    const { d, logs } = deps(w);
    const r = await runAblate(o, d);
    expect(r.exitCode).toBe(1);
    const partial = JSON.parse(readFileSync(join(o.runsDir, 'crash', 'records.partial.json'), 'utf8')) as unknown[];
    expect(Array.isArray(partial)).toBe(true);
    expect(partial).toHaveLength(3);
    expect(() => readFileSync(join(o.runsDir, 'crash', 'ablate.json'), 'utf8')).toThrow(/ENOENT/);
    expect(logs.join('\n')).toMatch(/page crashed.*3 slices saved/s);
    // nothing of the ablation is left in the page
    w.page.evaluate = realEval;
    expect(Object.keys(w.page.win.__perfAbl ?? {})).toEqual([]);
  });

  // First live run (2026-12-04) fixes
  it('--attended parses as a flag and is off by default', () => {
    expect(parseArgs(['--scenario', 's', '--ablate', 'hud.hidden'], NOW).attended).toBe(false);
    expect(parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--attended'], NOW).attended).toBe(true);
  });
  /** The fixture commands with the Windows idle time answering `idleSecs`. */
  const runWithIdle = (idleSecs: number) => async (cmd: string, args: string[]): Promise<{ code: number; stdout: string }> => {
    if ((args[2] ?? '').includes('GetLastInputInfo')) return { code: 0, stdout: `${idleSecs}\r\n` };
    return fixtureRun([])(cmd, args);
  };
  const idleLive = (w: ReturnType<typeof createFakeWorld>, idleSecs: number, attended: boolean): PerfAblateDeps => {
    const lockDir = mkdtempSync(join(tmpdir(), 'perf-ablate-attended-'));
    tmp.push(lockDir);
    const live = { flockFile: join(lockDir, 'live.lock'), vitestLockDir: join(lockDir, 'vitest.lock'), waitSecs: 5, run: runWithIdle(idleSecs), health: async () => 1, timeoutMs: 2000 };
    return { ...deps(w).d, runLive: defaultDeps(() => {}, { argv: [], env: { AC_BASE: 'http://localhost:3215/' }, live, attended }).runLive };
  };
  it('--attended sets the preflight idle minimum to 0 and keeps every other check; the run records attended and the summary says so', async () => {
    const quiet = console.error; console.error = () => {};
    try {
      // the owner touched the machine 5 s ago: unattended, that is a skip (idle minimum 1200 s)
      expect((await runAblate(opts({ label: 'idle-skip', ablate: ['hud.hidden'] }), idleLive(createFakeWorld(FULL_WORLD), 5, false))).exitCode).toBe(EXIT_PREFLIGHT_SKIP);
      // attended: the same 5 s idle runs
      const o = opts({ label: 'attended', ablate: ['hud.hidden'], attended: true });
      const r = await runAblate(o, idleLive(createFakeWorld(FULL_WORLD), 5, true));
      expect(r.exitCode).toBe(0);
      const file = JSON.parse(readFileSync(join(o.runsDir, 'attended', 'ablate.json'), 'utf8'));
      expect(file.attended).toBe(true);
      expect(file.preflight.facts.idleSecs).toBe(5); // the reading is still taken and recorded
      expect(formatSummary(r.result!)[0]).toMatch(/ATTENDED/);
      // an unattended run says attended: false and the summary carries no ATTENDED mark
      const o2 = opts({ label: 'unattended', ablate: ['hud.hidden'] });
      const r2 = await runAblate(o2, idleLive(createFakeWorld(FULL_WORLD), 5000, false));
      expect(r2.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(join(o2.runsDir, 'unattended', 'ablate.json'), 'utf8')).attended).toBe(false);
      expect(formatSummary(r2.result!).join('\n')).not.toMatch(/ATTENDED/);
    } finally { console.error = quiet; }
  });
  it('--attended keeps every other preflight check: another bridge session, a running acclient.exe and a busy port still skip', async () => {
    const quiet = console.error; console.error = () => {};
    try {
      const lockDir = mkdtempSync(join(tmpdir(), 'perf-ablate-attended2-'));
      tmp.push(lockDir);
      const mk = (over: { health?: () => Promise<number>; run?: (c: string, a: string[]) => Promise<{ code: number; stdout: string }> }): PerfAblateDeps => {
        const live = { flockFile: join(lockDir, 'live.lock'), vitestLockDir: join(lockDir, 'vitest.lock'), waitSecs: 5, run: over.run ?? runWithIdle(5), health: over.health ?? (async () => 1), timeoutMs: 2000 };
        return { ...deps(createFakeWorld(FULL_WORLD)).d, runLive: defaultDeps(() => {}, { argv: [], env: { AC_BASE: 'http://localhost:3215/' }, live, attended: true }).runLive };
      };
      const o = (l: string): AblateOptions => opts({ label: l, ablate: ['hud.hidden'], attended: true });
      expect((await runAblate(o('a1'), mk({ health: async () => 2 }))).exitCode).toBe(EXIT_PREFLIGHT_SKIP);
      const acclient = async (cmd: string, args: string[]) => (cmd === 'tasklist.exe' ? { code: 0, stdout: 'Image Name                     PID Session Name        Session#    Mem Usage\r\n========================= ======== ================ =========== ============\r\nacclient.exe                  1234 Console                    1     50,000 K\r\n' } : runWithIdle(5)(cmd, args));
      expect((await runAblate(o('a2'), mk({ run: acclient }))).exitCode).toBe(EXIT_PREFLIGHT_SKIP);
      const busy = async (cmd: string, args: string[]) => (cmd === 'ss' ? { code: 0, stdout: SS([9345]) } : runWithIdle(5)(cmd, args));
      expect((await runAblate(o('a3'), mk({ run: busy }))).exitCode).toBe(EXIT_PREFLIGHT_SKIP);
    } finally { console.error = quiet; }
  });

  it('records the WebGL renderer string, canvas size and DPR in ablate.json and prints them in the summary', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, canvas: { width: 1568, height: 775 }, dpr: 1.25 });
    const o = opts({ label: 'renderer', ablate: ['hud.hidden'] });
    const { d, logs } = deps(w);
    const r = await runAblate(o, d);
    expect(r.exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'renderer', 'ablate.json'), 'utf8'));
    expect(file.renderer).toEqual({ gpu: FAKE_GPU, canvas: { width: 1568, height: 775 }, dpr: 1.25, pixelRatio: 1.25, software: false });
    const lines = formatSummary(r.result!);
    expect(lines.join('\n')).toContain(`renderer ${FAKE_GPU} (hardware), canvas 1568x775, dpr 1.25`);
    expect(logs.join('\n')).toContain(`[perf-ablate] renderer ${FAKE_GPU}`);
  });
  it('re-reads the renderer after the teleport, pins and tier settle, stores both reads and warns when they differ', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, canvas: { width: 1568, height: 775 }, dpr: 1 });
    const o = opts({ label: 'rerender', ablate: ['hud.hidden'] });
    // the tier settle resizes the canvas and the page's pixel ratio changes
    const { d, logs } = deps(w, { goto: async () => { w.renderer.domElement.width = 1280; w.renderer.domElement.height = 640; w.page.win.devicePixelRatio = 2; return { arrived: true, report: heldReport }; } });
    expect((await runAblate(o, d)).exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'rerender', 'ablate.json'), 'utf8'));
    expect(file.rendererAtLogin).toMatchObject({ canvas: { width: 1568, height: 775 }, dpr: 1 });
    expect(file.renderer).toMatchObject({ canvas: { width: 1280, height: 640 }, dpr: 2 }); // the state the slices ran in
    expect(logs.join('\n')).toMatch(/warning: the renderer record changed between login and the settled scenario \(canvas 1568x775 -> 1280x640; dpr 1 -> 2\)/);
    // an unchanged page: both reads equal, no warning
    const w2 = createFakeWorld(FULL_WORLD);
    const o2 = opts({ label: 'rerender2', ablate: ['hud.hidden'] });
    const r2 = deps(w2);
    expect((await runAblate(o2, r2.d)).exitCode).toBe(0);
    const f2 = JSON.parse(readFileSync(join(o2.runsDir, 'rerender2', 'ablate.json'), 'utf8'));
    expect(f2.renderer).toEqual(f2.rendererAtLogin);
    expect(r2.logs.join('\n')).not.toMatch(/warning: the renderer record changed/);
  });
  it('a renderer that turns into a software one after the settle is refused too', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts({ label: 'lateSoft', ablate: ['hud.hidden'] });
    const { d, logs } = deps(w, { goto: async () => { w.page.win.__ac.sceneManager.renderer.getContext = () => ({ getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 1 }), getParameter: () => 'llvmpipe (LLVM)' }); return { arrived: true, report: heldReport }; } });
    expect((await runAblate(o, d)).exitCode).toBe(3);
    expect(logs.join('\n')).toMatch(/software rasteriser \(llvmpipe/);
    expect(existsSync(join(o.runsDir, 'lateSoft', 'ablate.json'))).toBe(false);
  });
  it('refuses a software renderer with exit 3 before the teleport, writing no file', async () => {
    for (const gpu of ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', 'llvmpipe (LLVM 15.0.7, 256 bits)', 'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)']) {
      const w = createFakeWorld({ ...FULL_WORLD, gpu });
      const o = opts({ label: 'soft' });
      let gotoCalls = 0;
      const { d, logs } = deps(w, { goto: async () => { gotoCalls++; return { arrived: true, report: heldReport }; } });
      const r = await runAblate(o, d);
      expect(r.exitCode, gpu).toBe(3);
      expect(r.result).toBeNull();
      expect(gotoCalls).toBe(0);
      expect(logs.join('\n')).toMatch(/software rasteriser/);
      expect(existsSync(join(o.runsDir, 'soft', 'ablate.json'))).toBe(false);
    }
  });
  it('a masked renderer (no WEBGL_debug_renderer_info) is recorded as unknown and warned about, not refused', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, maskedGpu: true });
    const o = opts({ label: 'masked', ablate: ['hud.hidden'] });
    const { d, logs } = deps(w);
    expect((await runAblate(o, d)).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(o.runsDir, 'masked', 'ablate.json'), 'utf8')).renderer.gpu).toBe('unknown');
    expect(logs.join('\n')).toMatch(/warning: .*no WEBGL_debug_renderer_info/);
  });
  it('isSoftwareRenderer: software names are refused, real GPU strings are not', () => {
    for (const g of ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)', 'Google SwiftShader', 'llvmpipe (LLVM 17.0.6, 256 bits)', 'softpipe', 'Microsoft Basic Render Driver', 'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)', 'Mesa Software Rasterizer']) {
      expect(isSoftwareRenderer(g), g).toBe(true);
    }
    for (const g of [FAKE_GPU, 'ANGLE (AMD, AMD Radeon RX 7800 XT (0x0000747E) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'Apple M2', 'unknown']) {
      expect(isSoftwareRenderer(g), g).toBe(false);
    }
    expect(SOFTWARE_RENDERER_RE.flags).toContain('i');
  });
  it('readRenderer reads UNMASKED_RENDERER_WEBGL through the page\'s renderer context and formats one line', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, gpu: 'llvmpipe (LLVM 15.0.7, 256 bits)', canvas: { width: 640, height: 480 } });
    const r = await readRenderer(w.page);
    expect(r).toMatchObject({ gpu: 'llvmpipe (LLVM 15.0.7, 256 bits)', canvas: { width: 640, height: 480 }, dpr: 1, software: true });
    expect(formatRenderer(r)).toBe('llvmpipe (LLVM 15.0.7, 256 bits) (SOFTWARE), canvas 640x480, dpr 1, renderer pixel ratio 1');
  });

  it('stores the base work ms per frame (perf-stats: the median of the base slices\' medians) in ablate.json and prints it', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = opts({ label: 'basework', ablate: ['hud.hidden'] });
    const r = await runAblate(o, deps(w).d);
    expect(r.exitCode).toBe(0);
    const file = JSON.parse(readFileSync(join(o.runsDir, 'basework', 'ablate.json'), 'utf8'));
    const records = JSON.parse(readFileSync(join(o.runsDir, 'basework', 'records.json'), 'utf8')) as SliceRecord[];
    const base = records.filter((x) => x.step.kind === 'base').map((x) => metricSeries(x.frames, 'work'));
    expect(file.baseWorkMs).toBe(median(sessionMedians(base)));
    // the fake world's known cost: physics 0.5 + animation + hud + the render phase (frame hook, matrix walk, draws); well above the 0.5 ms physics alone and below a 16.7 ms vsync frame
    const animCost = FAKE_COSTS.animBase + FAKE_COSTS.animPerAnimated * (FULL_WORLD.animated + 1);
    expect(file.baseWorkMs).toBeGreaterThan(0.5 + animCost + FAKE_COSTS.hud);
    expect(file.baseWorkMs).toBeLessThan(16);
    expect(formatSummary(r.result!).join('\n')).toContain(`base work ${file.baseWorkMs.toFixed(3)} ms/frame`);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Review round (PR #181)

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

describe('hud.hidden is JS only (F1, F11)', () => {
  it('never touches GameUI.container, which stands for document.body', async () => {
    const w = createFakeWorld(FULL_WORLD);
    expect(w.gameUI.container.tagName).toBe('BODY');
    const a = ablationByName('hud.hidden');
    await w.page.evaluate(a.apply);
    expect(w.gameUI.container.style.visibility).toBe('');
    expect(hasOwn(w.gameUI, 'updateHUD')).toBe(true);
    const before = w.gameUI.calls;
    for (let i = 0; i < 5; i++) w.tick();
    expect(w.gameUI.calls).toBe(before); // the real updateHUD no longer runs
    await w.page.evaluate(a.revert);
    expect(w.gameUI.container.style.visibility).toBe('');
    expect(hasOwn(w.gameUI, 'updateHUD')).toBe(false);
    expect(a.describe).toMatch(/document\.body/);
  });
  it('a missing GameUI is a loud failure, not a vacuous pass', async () => {
    const w = createFakeWorld(FULL_WORLD);
    w.page.win.__ac.gameUI = undefined;
    await expect(w.page.evaluate(ablationByName('hud.hidden').apply)).rejects.toThrow(/handle is missing/);
  });
});

describe('buildings.hidden leaves interior cell meshes alone (F2)', () => {
  const spec = { ...FULL_WORLD, cellMeshes: 3 };
  it('hides the pooled exteriors and the tagged fallback, never an EnvCell mesh, and cells keep drawing', async () => {
    const w = createFakeWorld(spec);
    const cells = w.scene.children.filter((c) => c.name.startsWith('envcell_'));
    expect(cells).toHaveLength(3); // the fixture really holds cell meshes in loadedBuildingMeshes
    expect(w.page.win.__ac.landblockObjects.loadedBuildingMeshes.get(0xa8b4).length).toBe(spec.buildings > 0 ? 4 : 3);
    const a = ablationByName('buildings.hidden');
    const before = w.drawsByPrefix('envcell_', 3);
    expect(before).toBe(3);
    await w.page.evaluate(a.apply);
    expect(cells.every((c) => c.visible)).toBe(true);
    expect(w.scene.children.find((c) => c.name === 'building_fallback')!.visible).toBe(false);
    expect(w.scene.children.filter((c) => c.name.startsWith('bldginst_') && c.visible)).toHaveLength(0);
    expect(w.drawsByPrefix('envcell_', 3)).toBe(3);
    await w.page.evaluate(a.revert);
    expect(w.scene.children.find((c) => c.name === 'building_fallback')!.visible).toBe(true);
  });
  it('the control counts only the exteriors: cell draws do not make a failed hide look unfinished or a vacuous one look real', async () => {
    const w = createFakeWorld({ ...spec, buildings: 0 }); // no exteriors, no fallback: only cells remain in the list
    const a = ablationByName('buildings.hidden');
    expect(await w.page.evaluate(a.control.observe)).toBe(0); // cells do not count as buildings
  });
});

describe('revert never overwrites what the game did meanwhile (F3)', () => {
  const objectByName = (w: ReturnType<typeof createFakeWorld>, n: number): ReturnType<ReturnType<typeof createFakeWorld>['som']['getAllObjects']> extends Map<number, infer V> ? V : never => w.som.getAllObjects().get(0x80000000 + n)!;
  it('objects.hidden: an object the game un-culled mid-slice stays visible after revert', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const x = objectByName(w, 0);
    x.hiddenByGame = true; w.som.applyVisibility(x); // culled when the ablation applies
    expect(x.mesh.visible).toBe(false);
    const a = ablationByName('objects.hidden');
    await w.page.evaluate(a.apply);
    x.hiddenByGame = false; w.som.applyVisibility(x); // the game un-culls it mid-slice (through the wrapper: the ablation still holds it hidden)
    expect(x.mesh.visible).toBe(false);
    const info = (await w.page.evaluate(a.revert)) as { gameOwned: string[] };
    expect(x.mesh.visible).toBe(true); // the old code restored the saved `false` here
    expect(info.gameOwned).toContain(x.mesh.uuid);
  });
  it('objects.hidden: an object the game culled mid-slice is not shown by the restore', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const y = objectByName(w, 1);
    const a = ablationByName('objects.hidden');
    await w.page.evaluate(a.apply);
    y.hiddenByGame = true; w.som.applyVisibility(y); // culled mid-slice (still hidden by the ablation too)
    await w.page.evaluate(a.revert);
    expect(y.mesh.visible).toBe(false); // restoring the saved `true` would draw a culled object
    // every other object came back
    expect([...w.som.getAllObjects().values()].filter((o) => o.guid !== w.som.localPlayerGuid && o !== y).every((o) => o.mesh.visible)).toBe(true);
  });
  it('pooled meshes: only a mesh still hidden by the ablation is restored; one the game showed is left', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const pool = w.scene.children.filter((c) => c.name.startsWith('sceneryinst_'));
    const a = ablationByName('scenery.hidden');
    pool[0].visible = false; // hidden by the game before apply
    await w.page.evaluate(a.apply);
    pool[0].visible = true; // the game shows it mid-slice
    const info = (await w.page.evaluate(a.revert)) as { gameOwned: string[] };
    expect(pool[0].visible).toBe(true);
    expect(info.gameOwned).toEqual([pool[0].uuid]);
    expect(pool.slice(1).every((m) => m.visible)).toBe(true);
  });
});

describe('restore check covers touched nodes and handles only (F4)', () => {
  it('an unrelated node flipping mid-slice does not refuse the row, and shows in sceneDiff', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const names = ['scenery.hidden', 'hud.hidden'];
    const ablations = names.map(ablationByName);
    const flipper = w.scene.children.find((c) => c.name.startsWith('staticinst_'))!;
    const realEval = w.page.evaluate;
    let n = 0;
    w.page.evaluate = async (js: string) => {
      const r = await realEval(js);
      if (js === ablations[0].revert && n++ === 0) flipper.visible = !flipper.visible; // an unrelated flip lands during the first scenery slice
      return r;
    };
    const records = await runSchedule(w.page, buildSchedule(names, CYCLES), ablations, RUN);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    const row = a.ablations['scenery.hidden'];
    expect(row.refused).toBe(false);
    expect(row.restore.mismatched).toEqual([]);
    expect(row.restore.touched).toBe(FULL_WORLD.scenery);
    expect(row.sceneDiff.some((d) => d.includes(flipper.uuid))).toBe(true);
  });
  it('restoreCheck: a touched node that differs refuses, a game-owned one does not, a handle id change refuses', () => {
    const before: SceneFingerprint = { nodes: { a: 1, b: 1, c: 1 }, handles: { h: 'proto' } };
    const after: SceneFingerprint = { nodes: { a: 0, b: 0, c: 0 }, handles: { h: 'fn2' } };
    const r = restoreCheck(before, after, { touched: ['a', 'b'] }, { gameOwned: ['b'] });
    expect(r.touched).toBe(2);
    expect(r.mismatched).toEqual(['handle h: proto -> fn2', 'node a: visible 1 -> 0']);
    expect(restoreCheck(before, { nodes: before.nodes, handles: before.handles }, { touched: ['a'] }, {}).mismatched).toEqual([]);
  });
});

describe('failure safety (F5)', () => {
  it('a page that throws mid-slice is left clean: the ablation reverted, the recorder gone, partial records on the error', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const names = ['scenery.hidden', 'render.null'];
    const ablations = names.map(ablationByName);
    const before = await fp(w);
    const realEval = w.page.evaluate;
    let reads = 0;
    w.page.evaluate = async (js: string) => {
      if (js.includes('rec.frames.slice()') && ++reads === 4) throw new Error('page crashed'); // read of the 4th slice: an ablation slice with the ablation in force
      return realEval(js);
    };
    let err: unknown;
    try { await runSchedule(w.page, buildSchedule(names, CYCLES), ablations, RUN); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ScheduleError);
    expect((err as ScheduleError).message).toMatch(/slice 3 .*page crashed/);
    expect((err as ScheduleError).records).toHaveLength(3);
    w.page.evaluate = realEval;
    expect(diffFingerprints(before, await fp(w))).toEqual([]);
    expect(w.page.win.__perfRec).toBeUndefined();
    expect(Object.keys(w.page.win.__perfAbl ?? {})).toEqual([]);
    expect(hasOwn(w.sceneManager, 'frameHook')).toBe(true);
  });
});

describe('stub revert (F6, F7)', () => {
  it('render.null: a frameHook the game replaced mid-slice is left, and the row is refused', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const a = ablationByName('render.null');
    const original = w.sceneManager.frameHook;
    await w.page.evaluate(a.apply);
    const gameHook = (_r: unknown, draw: () => void): void => draw();
    w.sceneManager.frameHook = gameHook; // the gfx install rewrites it
    const info = (await w.page.evaluate(a.revert)) as { replacedByGame: boolean; restored: boolean };
    expect(w.sceneManager.frameHook).toBe(gameHook);
    expect(w.sceneManager.frameHook).not.toBe(original);
    expect(info).toMatchObject({ replacedByGame: true, restored: false });
    expect(a.describe).toMatch(/matrix update/);
    expect(a.describe).toMatch(/gfx hook/);

    // through the runner: the row is refused with a reason that says why
    const w2 = createFakeWorld(FULL_WORLD);
    const names = ['render.null', 'hud.hidden'];
    const ablations = names.map(ablationByName);
    const realEval = w2.page.evaluate;
    w2.page.evaluate = async (js: string) => {
      if (js === a.revert) w2.sceneManager.frameHook = (_r, draw) => draw();
      return realEval(js);
    };
    const records = await runSchedule(w2.page, buildSchedule(names, CYCLES), ablations, RUN);
    const row = analyze(records, ablations, { cycles: CYCLES, seed: 2 }).ablations['render.null'];
    expect(row.refused).toBe(true);
    expect(row.replacedByGame).toBe(true);
    expect(row.reason).toMatch(/game replaced the stubbed property/);
  });
  it('a stub the game left alone is restored, with and without a hook (Classic leaves frameHook null)', async () => {
    for (const classic of [false, true]) {
      const w = createFakeWorld({ ...FULL_WORLD, classic });
      const a = ablationByName('render.null');
      const original = w.sceneManager.frameHook;
      expect(original === null).toBe(classic);
      await w.page.evaluate(a.apply);
      expect(typeof w.sceneManager.frameHook).toBe('function');
      const info = (await w.page.evaluate(a.revert)) as { replacedByGame: boolean };
      expect(info.replacedByGame).toBe(false);
      expect(w.sceneManager.frameHook).toBe(original);
    }
  });
  it('objects.anim.remote: the local player keeps animating, every remote entity stops, and revert restores all of it', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const me = w.som.animatedObjects.get(w.som.localPlayerGuid)!;
    const remotes = [...w.som.animatedObjects.entries()].filter(([g]) => g !== w.som.localPlayerGuid).map(([, e]) => e);
    expect(remotes.length).toBe(FULL_WORLD.animated);
    const a = ablationByName('objects.anim.remote');
    const maps = [w.som.getAllObjects(), w.som.animatedObjects, (w.som as unknown as { defaultAnims: Map<number, unknown> }).defaultAnims];
    await w.page.evaluate(a.apply);
    const [m0, r0] = [me.steps, remotes.map((r) => r.steps)];
    for (let i = 0; i < 5; i++) w.tick();
    expect(me.steps - m0).toBe(5);
    expect(remotes.map((r) => r.steps)).toEqual(r0);
    // the real method's private maps were swapped only for the call
    expect([w.som.getAllObjects(), w.som.animatedObjects, (w.som as unknown as { defaultAnims: Map<number, unknown> }).defaultAnims]).toEqual(maps);
    expect(w.som.getAllObjects()).toBe(maps[0]);
    expect(hasOwn(w.som, 'updateProjectiles')).toBe(false);
    await w.page.evaluate(a.revert);
    const r1 = remotes.map((r) => r.steps);
    w.tick();
    expect(remotes.map((r, i) => r.steps - r1[i])).toEqual(remotes.map(() => 1));
    expect(a.describe).toMatch(/LOCAL PLAYER only/);
  });
  it('objects.anim describes what it stubs (all of updateAnimations, local player included)', () => {
    expect(ablationByName('objects.anim').describe).toMatch(/ALL of ServerObjectManager\.updateAnimations/);
    expect(ablationByName('objects.anim').describe).toMatch(/local player/);
    expect(ablationByName('objects.anim').describe).toMatch(/remote physics/);
    expect(ablationByName('objects.anim').describe).toMatch(/projectiles/);
  });
  it('objects.anim.remote control: observes remote entity steps, above 0 in base and 0 once applied', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const a = ablationByName('objects.anim.remote');
    expect(await w.page.evaluate(a.control.observe)).toBe(FULL_WORLD.animated + 1); // remote entity updates plus the one updateProjectiles call
    await w.page.evaluate(a.apply);
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    await w.page.evaluate(a.revert);
    for (const [, e] of w.som.animatedObjects) expect(hasOwn(e, 'update')).toBe(false); // observer left no own property
  });
});

describe('objects.anim.remote: projectiles and swapped maps (N1, N2)', () => {
  type Proto = { updateProjectiles?: (dt: number) => void; updateProjectilesRenamed?: (dt: number) => void; updateAnimations: (this: unknown, dt: number) => void };
  /** Mirror a game rename: the method exists under another name and updateAnimations calls that one. */
  function renameUpdateProjectiles(w: ReturnType<typeof createFakeWorld>): Proto {
    const proto = Object.getPrototypeOf(w.som) as Proto;
    proto.updateProjectilesRenamed = proto.updateProjectiles;
    delete proto.updateProjectiles;
    proto.updateAnimations = function (this: { animatedObjects: Map<number, { update(dt: number): void }>; updateProjectilesRenamed(dt: number): void }, dt: number): void {
      for (const [, a] of this.animatedObjects) a.update(dt);
      this.updateProjectilesRenamed(dt);
    } as Proto['updateAnimations'];
    return proto;
  }
  it('N1: a renamed updateProjectiles makes apply throw, and leaves nothing behind', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const a = ablationByName('objects.anim.remote');
    renameUpdateProjectiles(w);
    await expect(w.page.evaluate(a.apply)).rejects.toThrow(/updateProjectiles is not a prototype method/);
    expect(Object.keys(w.page.win.__perfAbl ?? {})).toEqual([]);
    expect(hasOwn(w.som, 'updateAnimations')).toBe(false);
  });
  it('N1: an own-property updateProjectiles (already patched) is refused too', async () => {
    const w = createFakeWorld(FULL_WORLD);
    (w.som as unknown as { updateProjectiles: () => void }).updateProjectiles = () => {};
    await expect(w.page.evaluate(ablationByName('objects.anim.remote').apply)).rejects.toThrow(/not a prototype method/);
  });
  it('N1: through the runner a renamed method fails the schedule with partial records, never a wrong row', async () => {
    const w = createFakeWorld(FULL_WORLD);
    renameUpdateProjectiles(w);
    const names = ['objects.anim.remote', 'hud.hidden'];
    await expect(runSchedule(w.page, buildSchedule(names, CYCLES), names.map(ablationByName), RUN)).rejects.toBeInstanceOf(ScheduleError);
  });
  it('N1: the control observes the SUM of remote entity updates and prototype updateProjectiles calls: base above 0, applied 0', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const a = ablationByName('objects.anim.remote');
    expect(a.control.quantity).toMatch(/updateProjectiles/);
    // base: one update per remote entity plus one updateProjectiles call per frame
    expect(await w.page.evaluate(a.control.observe)).toBe(FULL_WORLD.animated + 1);
    await w.page.evaluate(a.apply);
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    await w.page.evaluate(a.revert);
    const proto = Object.getPrototypeOf(w.som) as Proto;
    expect(hasOwn(proto, 'updateProjectiles')).toBe(true);
    expect(hasOwn(w.som, 'updateProjectiles')).toBe(false);
  });
  it('N1: the observer refuses a world whose updateProjectiles is not a prototype method', async () => {
    const w = createFakeWorld(FULL_WORLD);
    renameUpdateProjectiles(w);
    await expect(w.page.evaluate(ablationByName('objects.anim.remote').control.observe)).rejects.toThrow(/updateProjectiles is not a prototype method/);
  });
  it('N1: a projectile update that still runs while applied fails the control', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const a = ablationByName('objects.anim.remote');
    await w.page.evaluate(a.apply);
    // the game reaches the prototype method without going through the instance property the stub patched (a captured reference, say)
    const proto = Object.getPrototypeOf(w.som) as Proto;
    const me = w.som.animatedObjects.get(w.som.localPlayerGuid)!;
    const meUpdate = Object.getPrototypeOf(me).update as (dt: number) => void;
    me.update = function (this: unknown, dt: number): void { meUpdate.call(this, dt); proto.updateProjectiles!.call(w.som, dt); } as typeof me.update;
    const applied = (await w.page.evaluate(a.control.observe)) as number;
    expect(applied).toBeGreaterThan(0);
    expect(judgeControl(a.control.expect, [FULL_WORLD.animated + 1], [applied]).ok).toBe(false);
  });

  // N2: a spawn handled inside the real call lands in a temporary map
  const NEW_BASE = 0x90000000;
  /** The manager's private `objects` field (ServerObjectManager.ts:748), which the fake exposes but its type hides. */
  const objectsOf = (w: ReturnType<typeof createFakeWorld>): Map<number, unknown> => (w.som as unknown as { objects: Map<number, unknown> }).objects;
  function spawnDuringCall(w: ReturnType<typeof createFakeWorld>): void {
    const real = objectsOf(w);
    let n = 0;
    const me = w.som.animatedObjects.get(w.som.localPlayerGuid)!;
    const proto = Object.getPrototypeOf(me) as { update(dt: number): void };
    me.update = function (this: { steps: number }, dt: number): void {
      proto.update.call(this, dt);
      if (objectsOf(w) !== real) objectsOf(w).set(NEW_BASE + n++, { guid: NEW_BASE + n, name: 'spawned', mesh: null, hiddenByGame: false });
    } as typeof me.update;
  }
  it('N2: entries the real call adds to a swapped map are merged back and counted at revert', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const a = ablationByName('objects.anim.remote');
    const real = objectsOf(w);
    spawnDuringCall(w);
    await w.page.evaluate(a.apply);
    for (let i = 0; i < 3; i++) w.tick();
    const info = (await w.page.evaluate(a.revert)) as { mergedKeys: number };
    expect(info.mergedKeys).toBe(3);
    expect(objectsOf(w)).toBe(real);
    for (let i = 0; i < 3; i++) expect(real.has(NEW_BASE + i)).toBe(true);
  });
  it('N2: with no spawn the merged count is 0 (a clean run is not refused)', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const a = ablationByName('objects.anim.remote');
    await w.page.evaluate(a.apply);
    for (let i = 0; i < 3; i++) w.tick();
    expect(((await w.page.evaluate(a.revert)) as { mergedKeys: number }).mergedKeys).toBe(0);
  });
  it('N2: through the runner the row is refused and the reason says the maps were changed', async () => {
    const w = createFakeWorld(FULL_WORLD);
    spawnDuringCall(w);
    const names = ['objects.anim.remote', 'hud.hidden'];
    const ablations = names.map(ablationByName);
    const records = await runSchedule(w.page, buildSchedule(names, CYCLES), ablations, RUN);
    const row = analyze(records, ablations, { cycles: CYCLES, seed: 2 }).ablations['objects.anim.remote'];
    expect(row.refused).toBe(true);
    expect(row.mergedKeys).toBeGreaterThan(0);
    expect(row.reason).toMatch(/added to the swapped maps/);
    expect(analyze(records, ablations, { cycles: CYCLES, seed: 2 }).ablations['hud.hidden'].refused).toBe(false);
  });
});

describe('Classic (frameHook null) world (F11)', () => {
  it('shadows.off: Classic has no shadow pass, so the control reads 0 in base and the row would be refused as vacuous; apply/revert still restore the fingerprint', async () => {
    const a = ablationByName('shadows.off');
    const w = createFakeWorld({ ...FULL_WORLD, classic: true, shadows: true }); // shadows requested: Classic alone is why there is no pass
    const before = await fp(w);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBe(0);
    expect(judgeControl(a.control.expect, [base], [0]).ok).toBe(false);
    await w.page.evaluate(a.apply);
    await w.page.evaluate(a.revert);
    expect(diffFingerprints(before, await fp(w))).toEqual([]);
  });
  it('objects.cullcasters-off: Classic has no shadow pass, so the casters are drawn nowhere, the control reads 0 in base (refused as vacuous), and apply/revert still restore the fingerprint', async () => {
    const a = ablationByName('objects.cullcasters-off');
    const w = createFakeWorld({ ...FULL_WORLD, classic: true, shadows: true });
    const before = await fp(w);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBe(0);
    expect(w.drawsByPrefix('held_caster_', 3)).toBe(0);
    expect(judgeControl(a.control.expect, [base], [0]).reason).toMatch(/vacuous/);
    await w.page.evaluate(a.apply);
    await w.page.evaluate(a.revert);
    expect(diffFingerprints(before, await fp(w))).toEqual([]);
  });
  it('shadows+lights.off: with no shadow pass (Classic) the composite base is 0, so the control calls it vacuous (F8), and apply/revert still restores the fingerprint', async () => {
    const a = ablationByName('shadows+lights.off');
    const w = createFakeWorld({ ...FULL_WORLD, classic: true });
    const before = await fp(w);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBe(0);
    expect(judgeControl(a.control.expect, [base], [0]).reason).toMatch(/vacuous/);
    await w.page.evaluate(a.apply);
    await w.page.evaluate(a.revert);
    expect(diffFingerprints(before, await fp(w))).toEqual([]);
  });
  // The ablations whose control needs the shadow pass have their own Classic cases above.
  for (const a of ABLATIONS.filter((x) => x.name !== 'shadows.off' && x.name !== 'objects.cullcasters-off' && x.name !== 'shadows+lights.off' && x.name !== INDOOR_SKIP_ROW && !SHADOW_ROW_NAMES.includes(x.name))) {
    it(`${a.name}: apply/revert restores the fingerprint and the control passes without a gfx hook`, async () => {
      const w = forAblation(a, { ...FULL_WORLD, classic: true });
      const before = await fp(w);
      const base = (await w.page.evaluate(a.control.observe)) as number;
      await w.page.evaluate(a.apply);
      const abl = (await w.page.evaluate(a.control.observe)) as number;
      expect(judgeControl(a.control.expect, [base], [abl]).ok, `${a.name}: base ${base} ablated ${abl}`).toBe(true);
      await w.page.evaluate(a.revert);
      expect(diffFingerprints(before, await fp(w))).toEqual([]);
    });
  }
});

describe('floor support (F9)', () => {
  it('counts distinct base/base splits exactly', () => {
    expect(distinctSplits(6, 3)).toBe(10);   // C(6,3)*C(3,3)/2
    expect(distinctSplits(8, 4)).toBe(35);
    expect(distinctSplits(9, 3)).toBe(840);
    expect(distinctSplits(5, 3)).toBe(0);
    expect(baseSlicesIn(3, 1)).toBe(6);
    expect(baseSlicesIn(12, 4)).toBe(60);
  });
  it('the lean default of 8 rounds keeps floor support for 1 to 9 ablations (owner ruling 2026-12-04)', () => {
    expect(DEFAULT_SLICES).toBe(8);
    for (let n = 1; n <= 9; n++) {
      expect(() => assertFloorSupport(DEFAULT_SLICES, n), `${n} ablation(s)`).not.toThrow();
      expect(distinctSplits(baseSlicesIn(DEFAULT_SLICES, n), DEFAULT_SLICES), `${n} ablation(s)`).toBeGreaterThanOrEqual(20);
      // and through the CLI with the default --slices
      const names = ABLATION_NAMES.slice(0, n).join(',');
      expect(parseArgs(['--scenario', 's', '--ablate', names]).slices).toBe(8);
    }
    expect(distinctSplits(baseSlicesIn(8, 1), 8)).toBe(6435); // the tightest case: 16 base slices, C(16,8)/2
  });
  it('the exact command line of the live ml-fight-replay run parses: its 8 rows exist in the catalog, combine in one session and keep floor support at the default 8 slices', () => {
    const rows = ['lights.weapons.off', 'lights.setup.off', 'lights.all.off', 'shadows.off', 'shadows+lights.off', 'objects.anim', 'objects.hidden', 'particles.hidden'];
    for (const n of rows) expect(ABLATION_NAMES, n).toContain(n);
    const o = parseArgs(['--scenario', 'ml-fight-replay', '--ablate', rows.join(','), '--slices', '8', '--label', 'ml-fight-replay-0a1b2c3d']);
    expect(o).toMatchObject({ scenario: 'ml-fight-replay', ablate: rows, slices: 8, label: 'ml-fight-replay-0a1b2c3d', settlePopulation: false });
    // the crowd's own gate is the spawn step's ledger check: the live line must NOT ask for --settle-population (natural generator creatures can overshoot the capture's counts)
    expect(parseArgs(['--scenario', 'ml-fight-replay', '--ablate', rows.join(',')]).slices).toBe(8);
    expect(() => parseArgs(['--scenario', 'ml-fight-replay', '--ablate', [...rows.slice(0, 7), 'particles.shown'].join(',')])).toThrow(/unknown ablation/);
    expect(() => parseArgs(['--scenario', 'ml-fight-replay', '--ablate', [...rows, 'objects.anim'].join(',')])).toThrow(/twice/);
  });
  it('refuses a plan whose floor would rest on fewer than 20 distinct splits, before and after the run', async () => {
    expect(() => assertFloorSupport(3, 1)).toThrow(/only 10 distinct base\/base splits/);
    expect(() => assertFloorSupport(4, 1)).not.toThrow(); // 35
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden', '--slices', '3'])).toThrow(/distinct base\/base splits/);
    expect(() => parseArgs(['--scenario', 's', '--ablate', 'hud.hidden,objects.anim', '--slices', '3'])).not.toThrow(); // 840
    const series = Array.from({ length: 6 }, (_, i) => [i, i + 1, i + 2]);
    expect(() => floorOf(series, 3, 1)).toThrow(/only 10 distinct/);
  });
  it('the floor is built from distinct splits only (no repeated draws)', () => {
    const series = Array.from({ length: 8 }, (_, i) => [i * 0.1, i * 0.1 + 0.05, i * 0.1 + 0.02]);
    const f = floorOf(series, 4, 3); // 35 distinct splits exist: all 35 are found, none twice
    expect(f.pairs).toBe(35);
    expect(floorOf(series, 4, 3)).toEqual(f); // deterministic
    const big = Array.from({ length: 24 }, (_, i) => [i * 0.1]);
    expect(floorOf(big, 6, 3).pairs).toBe(FLOOR_PAIRS);
  });
  it('NOTES state that the CI and floor are within one session only, and the README says so', async () => {
    const w = createFakeWorld(FULL_WORLD);
    const dir = mkdtempSync(join(tmpdir(), 'perf-ablate-notes-'));
    try {
      const o: AblateOptions = { scenario: 'fake-view', ablate: ['hud.hidden'], slices: 6, sliceMs: 500, settleMs: 100, seed: 1, label: 'notes', runsDir: dir, json: false, settlePopulation: false, refusalDrop: false, attended: false };
      const logs: string[] = [];
      const d: PerfAblateDeps = {
        closeOwnPages: async () => {},
        runLive: async (fn) => fn({ ok: true, reasons: [], errors: [], facts: { bridgeSessions: 1, otherSessions: 0, idleSecs: 4000, acclientProcesses: 0, busyPorts: [], psSession: 1, interactiveSession: 1, windowsCpuPct: 7 } }),
        settle: async () => ({ ok: true, settled: true, reads: 1, fingerprint: null, reasons: [] }),
        openSession: async () => ({ page: w.page, close: async () => {} }), loadScenario: () => ({ name: 'fake-view' } as PerfScenario),
        goto: async () => ({ arrived: true, report: { held: true, checks: [], state: {} as PinState } }), readPins: async () => ({ held: true, checks: [], state: {} as PinState }),
        now: () => new Date('2026-12-04T00:00:00Z'), log: (x) => logs.push(x),
      };
      expect((await runAblate(o, d)).exitCode).toBe(0);
      const file = JSON.parse(readFileSync(join(dir, 'notes', 'ablate.json'), 'utf8'));
      expect(file.notes.join('\n')).toMatch(/ONE session only/);
      expect(file.notes.join('\n')).toMatch(/perf-ab/);
      expect(file.notes.join('\n')).toMatch(/particles and the Veil are nested and shed only the submission/);
      expect(file.preflight.facts).toMatchObject({ idleSecs: 4000, windowsCpuPct: 7 });
      expect(JSON.parse(readFileSync(join(dir, 'notes', 'records.json'), 'utf8'))).toHaveLength(buildSchedule(['hud.hidden'], 6).length);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('exit codes (F8)', () => {
  it('the exit codes are the perf-lab convention and come from perf-preflight', () => {
    expect([EXIT_PREFLIGHT_SKIP, EXIT_PREFLIGHT_ERROR, EXIT_USAGE, EXIT_REFUSED]).toEqual([10, 2, 64, 3]);
  });
  it('bad arguments exit 64 through main', async () => {
    const { main } = await import('../tools/perf-ablate.ts');
    const silence = console.error; console.error = () => {};
    try { expect(await main(['--scenario', 'x'])).toBe(EXIT_USAGE); } finally { console.error = silence; }
  });
});

describe('objects.hidden holds against the game\'s per-frame visibility pass (first live run, 2026-12-04)', () => {
  /** The first live run's town view: 10 server objects with a mesh, 4 of them culled by the game, so 6 visible at apply. */
  const LIVE: WorldSpec = { ...FULL_WORLD, objects: 10, animated: 7, culled: 4 };
  const servers = (w: ReturnType<typeof createFakeWorld>): FakeObject[] => [...w.som.getAllObjects().values()].filter((o) => o.guid !== w.som.localPlayerGuid);

  it('the fake world runs the game\'s per-frame pass: a one-time `visible = false` is shown again before the next draw (the old objects.hidden)', () => {
    const w = createFakeWorld(LIVE);
    expect(w.drawsByPrefix('server_', 3)).toBe(6 * 2);
    for (const o of servers(w)) o.mesh.visible = false; // what the old apply did, once
    expect(w.drawsByPrefix('server_', 3)).toBe(6 * 2); // 24 before, 24 after in the live run (4 draws per object there)
  });
  it('apply keeps every server mesh hidden through the per-frame pass (0 draws), the local player stays, culled ones stay culled, and revert restores the game\'s state', async () => {
    const w = createFakeWorld(LIVE);
    const a = ablationByName('objects.hidden');
    const info = (await w.page.evaluate(a.apply)) as { roots: number; hiddenNow: number; touched: string[] };
    expect(info).toMatchObject({ roots: 10, hiddenNow: 6 }); // the live run's apply answer
    expect(w.drawsByPrefix('server_', 5)).toBe(0);
    expect(w.drawsByPrefix('player_character', 3)).toBe(2);
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    expect(hasOwn(w.som, 'applyVisibility')).toBe(true); // the wrapper is in place while applied
    const rev = (await w.page.evaluate(a.revert)) as { replacedByGame: boolean };
    expect(rev.replacedByGame).toBe(false);
    expect(hasOwn(w.som, 'applyVisibility')).toBe(false); // an own property that was not there before is gone again
    expect(w.drawsByPrefix('server_', 3)).toBe(6 * 2);
    expect(servers(w).filter((o) => o.mesh.visible).length).toBe(6);
    expect(servers(w).filter((o) => o.hiddenByGame).every((o) => !o.mesh.visible)).toBe(true);
  });
  it('an object that spawns while applied is hidden by the wrapper and comes back at revert; the control and the restore check hold', async () => {
    const w = createFakeWorld(LIVE);
    const a = ablationByName('objects.hidden');
    await w.page.evaluate(a.apply);
    const spawn: FakeObject = { guid: 0x80000099, name: 'Spawn', mesh: new THREE.Group(), hiddenByGame: false };
    spawn.mesh.name = 'server_80000099_Spawn'; spawn.mesh.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
    w.scene.add(spawn.mesh); w.som.getAllObjects().set(spawn.guid, spawn);
    w.som.applyVisibility(spawn); // the spawn path calls applyVisibility (ServerObjectManager.ts:1550 and others)
    expect(spawn.mesh.visible).toBe(false);
    expect(w.drawsByPrefix('server_', 3)).toBe(0);
    await w.page.evaluate(a.revert);
    expect(spawn.mesh.visible).toBe(true);
  });
  it('through the runner and analysis the row is NOT refused and attributes the modelled cost (the live run refused it: ablated quantity reached 24)', async () => {
    const { records, ablations } = await record(LIVE, ['objects.hidden', 'hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 21 });
    const row = a.ablations['objects.hidden'];
    expect(row.reason).toBeUndefined();
    expect(row.refused).toBe(false);
    expect(Math.max(...row.control.ablated)).toBe(0);
    expect(Math.min(...row.control.base)).toBe(6 * 2);
    expect(row.restore.mismatched).toEqual([]);
    // 12 part draws at 0.03 each, plus the matrix walk of the hidden subtrees: more than the noise floor, a clear improvement
    expect(row.work!.deltaMs).toBeLessThan(-12 * FAKE_COSTS.draw * 0.9);
    expect(row.work!.verdict).toBe('improved');
  });
  it('the harness charges the forced subtree matrix walk that showing a stale hidden top-level mesh triggers (HiddenSubtreeMatrixSkip.ts:70-81), one matrixPerNode per node', () => {
    const w = createFakeWorld(FULL_WORLD);
    const o = servers(w)[0];
    o.hiddenByGame = true;
    w.tick(); // the game hides it, the scene walk skips the hidden subtree and marks it stale
    expect(o.mesh.visible).toBe(false);
    const t0 = w.clock();
    o.mesh.visible = true; // group + 2 parts
    expect(w.clock() - t0).toBeCloseTo(3 * FAKE_COSTS.matrixPerNode, 9);
    const t1 = w.clock();
    o.mesh.visible = true; // already visible: no walk
    o.mesh.visible = false; // hiding costs nothing
    expect(w.clock() - t1).toBe(0);
  });
  it('the real applyVisibility is NOT called for a remote object while applied (it would show the mesh and force the stale subtree walk), and still is for the local player', async () => {
    const w = createFakeWorld(LIVE);
    const calls: number[] = [];
    const proto = Object.getPrototypeOf(w.som) as { applyVisibility(o: FakeObject): void };
    const real = proto.applyVisibility;
    proto.applyVisibility = function (this: unknown, o: FakeObject): void { calls.push(o.guid); real.call(this, o); };
    const a = ablationByName('objects.hidden');
    await w.page.evaluate(a.apply);
    calls.length = 0;
    for (let i = 0; i < 3; i++) w.tick();
    expect(calls.filter((g) => g !== w.som.localPlayerGuid)).toEqual([]); // 3 frames of the per-frame pass: only the local player reaches the real method
    expect(calls.filter((g) => g === w.som.localPlayerGuid)).toHaveLength(3);
    await w.page.evaluate(a.revert);
    calls.length = 0;
    w.tick();
    expect(calls).toHaveLength(servers(w).length + 1); // restored: the real method sees every object again
  });
  it('the row sheds the matrix walk and does not move it into the stream phase: render.matrix + stream is lower than base by the matrix cost of the visible server subtrees', async () => {
    const { records, ablations } = await record(LIVE, ['objects.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 8 });
    const row = a.ablations['objects.hidden'];
    expect(row.refused).toBe(false);
    // 6 visible server objects (4 are culled in base too), 3 nodes each: the scene walk visits each as one node when hidden, so 2 nodes x 6 are shed.
    const shed = 6 * 2 * FAKE_COSTS.matrixPerNode;
    const matrix = row.phases!['render.matrix'].deltaMs; const stream = row.phases!.stream.deltaMs;
    expect(matrix).toBeCloseTo(-shed, 6);
    expect(stream).toBeCloseTo(0, 9); // the old wrapper forced a 3-node walk per visible object here (+0.0072 ms)
    expect(matrix + stream).toBeLessThanOrEqual(-shed + 1e-9);
  });
  it('a game that replaces applyVisibility mid-slice makes revert leave its value alone and refuses the row (replacedByGame)', async () => {
    const w = createFakeWorld(LIVE);
    const a = ablationByName('objects.hidden');
    await w.page.evaluate(a.apply);
    const gameFn = function (this: unknown, o: FakeObject): void { o.mesh.visible = true; };
    (w.som as unknown as { applyVisibility: unknown }).applyVisibility = gameFn;
    const rev = (await w.page.evaluate(a.revert)) as { replacedByGame: boolean };
    expect(rev.replacedByGame).toBe(true);
    expect((w.som as unknown as { applyVisibility: unknown }).applyVisibility).toBe(gameFn);
    // and through analysis
    const world = createFakeWorld(LIVE);
    const realEval = world.page.evaluate;
    world.page.evaluate = async (js: string) => {
      const out = await realEval(js);
      if (js === a.apply) (world.som as unknown as { applyVisibility: unknown }).applyVisibility = function (this: unknown, o: FakeObject): void { o.mesh.visible = !o.hiddenByGame; };
      return out;
    };
    const records = await runSchedule(world.page, buildSchedule(['objects.hidden'], CYCLES), [a], RUN);
    const an = analyze(records, [a], { cycles: CYCLES, seed: 4 });
    expect(an.ablations['objects.hidden'].refused).toBe(true);
    expect(an.ablations['objects.hidden'].reason).toMatch(/replaced the stubbed property mid-slice|control failed/);
  });
  it('a renamed applyVisibility makes apply throw rather than run a vacuous ablation, and the runner leaves nothing behind', async () => {
    const w = createFakeWorld(LIVE);
    w.som.updateInteriorVisibility = () => {}; // the renamed world no longer has the per-frame pass either
    delete (Object.getPrototypeOf(w.som) as Record<string, unknown>).applyVisibility;
    await expect(runSchedule(w.page, buildSchedule(['objects.hidden'], 3), [ablationByName('objects.hidden')], RUN)).rejects.toThrow(/applyVisibility is missing/);
    expect(Object.keys(w.page.win.__perfAbl ?? {})).toEqual([]);
    expect(servers(w).filter((o) => !o.hiddenByGame).every((o) => o.mesh.visible)).toBe(true); // the roots the apply hid before it threw are shown again
  });
});

describe('shadows.indoorskip.off (perf/indoor-shadow-skip)', () => {
  const a = ablationByName(INDOOR_SKIP_ROW);
  const world = (spec: Partial<WorldSpec> = {}): ReturnType<typeof createFakeWorld> => createFakeWorld({ ...FULL_WORLD, shadows: true, indoorShadowSkip: true, ...spec });
  const observe = async (w: ReturnType<typeof createFakeWorld>): Promise<number> => (await w.page.evaluate(a.control.observe)) as number;
  const report = (w: ReturnType<typeof createFakeWorld>): { indoorSkip: boolean; indoorSkipped: number } => w.page.win.__ac.gfxDebug.info().shadows;

  it('adds work, needs no page parameter, and sits before the shadow rows (they stay the tail of the catalog)', () => {
    expect(a.addsWork).toBe(true);
    expect(a.baseParams).toBeUndefined();
    expect(ablationAddsWork(INDOOR_SKIP_ROW)).toBe(true);
    expect(ABLATION_NAMES.indexOf(INDOOR_SKIP_ROW)).toBeLessThan(ABLATION_NAMES.length - SHADOW_ROW_NAMES.length);
  });

  it('the control reads 1 skipped frame per frame on, 0 off, and the sun pass draws only while the skip is off (the draws are the pass, not a flag)', async () => {
    const w = world();
    const casters = (): number => w.drawsByPrefix('held_caster_', 3);
    expect(await observe(w)).toBe(1);
    expect(casters()).toBe(0); // skipped: nothing drew a shadow caster
    expect(report(w).indoorSkip).toBe(true);
    await w.page.evaluate(a.apply);
    expect(report(w).indoorSkip).toBe(false);
    expect(await observe(w)).toBe(0);
    expect(casters()).toBeGreaterThan(0); // the pass is back
    const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(reverted.restored).toBe(true);
    expect(report(w).indoorSkip).toBe(true);
    expect(await observe(w)).toBe(1);
  });

  it('a switch that was already off goes back off (revert restores what apply found, not "on")', async () => {
    const w = world();
    w.page.win.__ac.gfxDebug.set('shadowIndoorSkip', false);
    await w.page.evaluate(a.apply);
    const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(reverted.restored).toBe(true);
    expect(report(w).indoorSkip).toBe(false);
  });

  it('apply and revert change the scene fingerprint (the switch is in it) and restore it; a second apply keeps the first record', async () => {
    const w = world();
    const before = await fp(w);
    await w.page.evaluate(a.apply);
    await w.page.evaluate(a.apply);
    expect(diffFingerprints(before, await fp(w))).toEqual(['handle gfxDebug.shadowIndoorSkip: true -> false']);
    await w.page.evaluate(a.revert);
    expect(diffFingerprints(before, await fp(w))).toEqual([]);
  });

  it('a pose the skip never fires at (outdoors, a dungeon, a doorway in view) reads 0 in base and the row is refused as vacuous', async () => {
    const w = world({ indoorShadowSkip: false });
    const base = await observe(w);
    await w.page.evaluate(a.apply);
    const abl = await observe(w);
    expect([base, abl]).toEqual([0, 0]);
    const j = judgeControl(a.control.expect, [base], [abl]);
    expect(j.ok).toBe(false);
    expect(j.reason).toMatch(/vacuous/);
  });

  it('a page without the report or the switch refuses at apply, naming the missing handle, and records nothing', async () => {
    const noReport = createFakeWorld({ ...FULL_WORLD }); // a gfxDebug with lights only: no shadows report
    await expect(noReport.page.evaluate(a.apply)).rejects.toThrow(/info\(\)\.shadows\.indoorSkip is missing/);
    expect(Object.keys(noReport.page.win.__perfAbl ?? {})).toEqual([]);
    const w = world();
    w.page.win.__ac.gfxDebug.set = () => false; // not a known switch
    await expect(w.page.evaluate(a.apply)).rejects.toThrow(/not a known switch/);
    expect(Object.keys(w.page.win.__perfAbl ?? {})).toEqual([]);
    const classic = createFakeWorld({ ...FULL_WORLD, classic: true }); delete classic.page.win.__ac.gfxDebug;
    await expect(classic.page.evaluate(a.apply)).rejects.toThrow(/__ac\.gfxDebug is missing/);
  });

  it('a Classic page (no gfx hook, so no pass and no skip) reads 0 in base: refused as vacuous, never a pass', async () => {
    const w = world({ classic: true });
    const base = await observe(w);
    await w.page.evaluate(a.apply);
    expect(judgeControl(a.control.expect, [base], [await observe(w)]).vacuous).toBe(true);
  });

  it('through analyze: not refused, the control base carries the 1 and the ablated arm 0', async () => {
    const { records, ablations } = await record({ ...FULL_WORLD, shadows: true, indoorShadowSkip: true }, [INDOOR_SKIP_ROW, 'hud.hidden']);
    const r = analyze(records, ablations, { cycles: CYCLES, seed: 5 }).ablations[INDOOR_SKIP_ROW];
    expect(r.refused, r.reason).toBe(false);
    expect(Math.min(...r.control.base)).toBe(1);
    expect(Math.max(...r.control.ablated)).toBe(0);
  });
});

describe('lights ablations (lights.weapons.off, lights.setup.off, lights.all.off, shadows+lights.off)', () => {
  const LIGHTS = { weapons: 2, setup: 5 };
  const SH = 12;
  const WORLD: WorldSpec = { ...FULL_WORLD, lights: LIGHTS, shadows: { draws: SH } };
  const IN_PASS = SH + FULL_WORLD.heldCasters!;
  const states = (w: ReturnType<typeof createFakeWorld>): unknown => { const l = (w.page.win.__ac.gfxDebug.info() as { lights: { weaponsEnabled: boolean; setupEnabled: boolean } }).lights; return { weaponsEnabled: l.weaponsEnabled, setupEnabled: l.setupEnabled }; };
  const observe = async (w: ReturnType<typeof createFakeWorld>, name: string): Promise<number> => (await w.page.evaluate(ablationByName(name).control.observe)) as number;
  const CASES: Array<[string, number, number]> = [
    ['lights.weapons.off', LIGHTS.weapons, 0],
    ['lights.setup.off', LIGHTS.setup, 0],
    ['lights.all.off', LIGHTS.weapons + LIGHTS.setup, 0],
    ['shadows+lights.off', IN_PASS + LIGHTS.weapons + LIGHTS.setup, 0],
  ];
  for (const [name, base, ablated] of CASES) {
    it(`${name}: the control reads exactly ${base} in base and ${ablated} applied, and revert puts the switches and the reading back`, async () => {
      const w = createFakeWorld(WORLD);
      const a = ablationByName(name);
      const s0 = states(w);
      expect(await observe(w, name)).toBe(base);
      await w.page.evaluate(a.apply);
      expect(await observe(w, name)).toBe(ablated);
      expect(judgeControl(a.control.expect, [base], [ablated]).ok).toBe(true);
      await w.page.evaluate(a.revert);
      expect(states(w)).toEqual(s0);
      expect(await observe(w, name)).toBe(base);
      expect(w.renderer.shadowMap.render).toBe(w.renderer.shadowMap.render); // reachable, not wrapped away
    });
  }
  it('the weapons switch leaves the Setup lights alone and the other way round (each ablation moves only its own quantity)', async () => {
    const w = createFakeWorld(WORLD);
    await w.page.evaluate(ablationByName('lights.weapons.off').apply);
    expect([await observe(w, 'lights.weapons.off'), await observe(w, 'lights.setup.off')]).toEqual([0, LIGHTS.setup]);
    await w.page.evaluate(ablationByName('lights.weapons.off').revert);
    await w.page.evaluate(ablationByName('lights.setup.off').apply);
    expect([await observe(w, 'lights.weapons.off'), await observe(w, 'lights.setup.off')]).toEqual([LIGHTS.weapons, 0]);
    await w.page.evaluate(ablationByName('lights.setup.off').revert);
  });
  it('a switch that was already off goes back off (revert restores what apply found, not "on")', async () => {
    const w = createFakeWorld(WORLD);
    w.page.win.__ac.gfxDebug.set('setupLights', false);
    await w.page.evaluate(ablationByName('lights.all.off').apply);
    await w.page.evaluate(ablationByName('lights.all.off').revert);
    expect(states(w)).toEqual({ weaponsEnabled: true, setupEnabled: false });
  });
  it('the apply and revert pair changes the scene fingerprint (the two switches are in it) and restores it', async () => {
    const w = createFakeWorld(WORLD);
    const a = ablationByName('lights.all.off');
    const before = await fp(w);
    await w.page.evaluate(a.apply);
    expect(diffFingerprints(before, await fp(w)).sort()).toEqual(['handle gfxDebug.setupLights: true -> false', 'handle gfxDebug.weaponLights: true -> false']);
    await w.page.evaluate(a.revert);
    expect(diffFingerprints(before, await fp(w))).toEqual([]);
  });
  it('the rows through analyze: not refused, control base and ablated carry the readings', async () => {
    const { records, ablations } = await record(WORLD, ['lights.weapons.off', 'lights.setup.off', 'lights.all.off', 'hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    for (const [n, base] of [['lights.weapons.off', 2], ['lights.setup.off', 5], ['lights.all.off', 7]] as const) {
      const row = a.ablations[n];
      expect(row.refused, `${n}: ${row.reason}`).toBe(false);
      expect(Math.min(...row.control.base)).toBe(base);
      expect(Math.max(...row.control.ablated)).toBe(0);
    }
  });
  it('vacuous: a scene with no lights of the kind refuses the row (base 0 proves nothing about a switch)', async () => {
    const { records, ablations } = await record({ ...WORLD, lights: { weapons: 0, setup: 5 } }, ['lights.weapons.off', 'lights.setup.off', 'hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    expect(a.ablations['lights.weapons.off'].refused).toBe(true);
    expect(a.ablations['lights.weapons.off'].reason).toMatch(/vacuous/);
    expect(a.ablations['lights.setup.off'].refused).toBe(false);
  });
  it('a switch that does nothing (set answers true but the light stays) fails the control as not taking effect', async () => {
    const w = createFakeWorld(WORLD);
    const real = w.page.win.__ac.gfxDebug.set as (n: string, on: boolean) => boolean;
    w.page.win.__ac.gfxDebug.set = (n: string, on: boolean) => (n === 'setupLights' ? true : real(n, on)); // ignores setupLights
    const a = ablationByName('lights.all.off');
    await w.page.evaluate(a.apply);
    const abl = await observe(w, 'lights.all.off');
    expect(abl).toBe(LIGHTS.setup);
    const j = judgeControl(a.control.expect, [7], [abl]);
    expect(j.ok).toBe(false);
    expect(j.reason).toMatch(/did not take effect/);
    // and the revert notices the switch is not where it was left (it never moved, so the state check still holds); the row is refused by the control
    const records = await runSchedule(createFakeWorld(WORLD).page, buildSchedule(['lights.all.off'], CYCLES), [{ ...a, apply: '({ touched: [] })', revert: '({ restored: true, gameOwned: [] })' }], RUN);
    const an = analyze(records, [{ ...a, apply: '({ touched: [] })', revert: '({ restored: true, gameOwned: [] })' }], { cycles: CYCLES, seed: 5 });
    expect(an.ablations['lights.all.off'].refused).toBe(true);
    expect(an.ablations['lights.all.off'].reason).toMatch(/did not take effect/);
  });
  it('shadows+lights.off: with only the shadow half working the composite stays above 0 and the row is refused', async () => {
    const w = createFakeWorld(WORLD);
    const real = w.page.win.__ac.gfxDebug.set as (n: string, on: boolean) => boolean;
    w.page.win.__ac.gfxDebug.set = (n: string, on: boolean) => (n === 'weaponLights' || n === 'setupLights' ? true : real(n, on));
    const a = ablationByName('shadows+lights.off');
    await w.page.evaluate(a.apply);
    const abl = await observe(w, 'shadows+lights.off');
    expect(abl).toBe(LIGHTS.weapons + LIGHTS.setup); // the shadow draws are gone, the lights are not
    expect(judgeControl(a.control.expect, [IN_PASS + 7], [abl]).ok).toBe(false);
  });
  it('F8: shadows+lights.off is refused as vacuous when either half is vacuous in the base scene (night or sealed place: no caster pass; or no lights), not run as a duplicate of the other half', async () => {
    // a night world: no sun caster pass, the lights are real. The composite would only price lights (it equals lights.all.off), so its base reads 0 and the row is refused
    const night: WorldSpec = { ...FULL_WORLD, lights: LIGHTS };
    const w = createFakeWorld(night);
    expect(await observe(w, 'shadows.off')).toBe(0);               // the shadows half is vacuous here, as it is at night in the real client
    expect(await observe(w, 'shadows+lights.off')).toBe(0);        // so the composite's base is 0 too
    const { records, ablations } = await record(night, ['shadows+lights.off', 'lights.all.off', 'hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    expect(a.ablations['shadows+lights.off'].refused).toBe(true);
    expect(a.ablations['shadows+lights.off'].reason).toMatch(/vacuous/);
    expect(a.ablations['lights.all.off'].refused).toBe(false);     // the lights-only row is the honest one at night
    // the other half: shadows present, no lights at all
    const dark = createFakeWorld({ ...WORLD, lights: { weapons: 0, setup: 0 } });
    expect(await observe(dark, 'shadows+lights.off')).toBe(0);
    // both halves real: the base reads their sum
    expect(await observe(createFakeWorld(WORLD), 'shadows+lights.off')).toBeGreaterThan(IN_PASS);
  });
  it('a Classic page (no gfxDebug handle) throws from apply, leaves nothing recorded, and the control rejects instead of reading 0', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, lights: undefined });
    for (const n of ['lights.weapons.off', 'lights.setup.off', 'lights.all.off']) {
      await expect(w.page.evaluate(ablationByName(n).apply)).rejects.toThrow(/gfxDebug is missing/);
      await expect(observe(w, n)).rejects.toThrow(/gfxDebug is missing/);
    }
    expect(Object.keys(w.page.win.__perfAbl ?? {})).toEqual([]);
  });
  it('a gfxDebug that does not know a switch (an older build) fails apply, undoes what it had flipped, and records nothing', async () => {
    const w = createFakeWorld(WORLD);
    const real = w.page.win.__ac.gfxDebug.set as (n: string, on: boolean) => boolean;
    w.page.win.__ac.gfxDebug.set = (n: string, on: boolean) => (n === 'setupLights' ? false : real(n, on));
    await expect(w.page.evaluate(ablationByName('lights.all.off').apply)).rejects.toThrow(/not a known switch/);
    expect(states(w)).toEqual({ weaponsEnabled: true, setupEnabled: true });
    expect(Object.keys(w.page.win.__perfAbl ?? {})).toEqual([]);
  });
});

describe('fight rows (remote.transition.off, chat.append.off, combat.overlay.off, particles.update.off)', () => {
  it('cutout.batch.off: adds work, flips the cut-out batch off and back to the override it found, and the control reads 0 off', async () => {
    const a = ablationByName('cutout.batch.off');
    expect(a.addsWork).toBe(true);
    const w = createFakeWorld(FULL_WORLD);
    const base = (await w.page.evaluate(a.control.observe)) as number;
    expect(base).toBeGreaterThan(0);
    await w.page.waitForTimeout(167); // ten base frames since the control's read
    const applied = (await w.page.evaluate(a.apply)) as { was: boolean | null; on: boolean; wired: boolean; base: Record<string, unknown> };
    expect(applied).toMatchObject({ was: null, on: false, wired: true });
    // The base period's split is recorded (counters since the control's last read): clip vs plain, the clip-drawing fraction.
    expect(applied.base).toMatchObject({ frames: 10, plainInstances: 0, clipDrawingFraction: 1, exact: true, stats: null });
    expect(applied.base.clipInstances as number).toBeGreaterThan(0);
    expect(await w.page.evaluate(a.control.observe)).toBe(0);
    const reverted = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(reverted.restored).toBe(true);
    expect(await w.page.evaluate(a.control.observe)).toBeGreaterThan(0);
  });
  it('cutout.batch.off: a page without acDebug.setCutoutBatch refuses at apply, naming the missing handle', async () => {
    const w = createFakeWorld(FULL_WORLD);
    delete w.page.win.acDebug.setCutoutBatch;
    await expect(w.page.evaluate(ablationByName('cutout.batch.off').apply)).rejects.toThrow(/acDebug\.setCutoutBatch is missing/);
  });
  const FIGHT_ROWS = ['remote.transition.off', 'chat.append.off', 'combat.overlay.off', 'particles.update.off'];
  const obs = async (w: ReturnType<typeof createFakeWorld>, n: string): Promise<number> => (await w.page.evaluate(ablationByName(n).control.observe)) as number;
  const settleWith = async (w: ReturnType<typeof createFakeWorld>, n: string): Promise<{ base: number; abl: number }> => {
    const a = ablationByName(n);
    const base = await obs(w, n);
    await w.page.evaluate(a.apply);
    const abl = await obs(w, n);
    await w.page.evaluate(a.revert);
    return { base, abl };
  };

  it('the four rows are in the catalog, after the older ones (so a named slice of the catalog is unchanged), and remove work', () => {
    // Rows added later (creature.walk.off, creature.offscreen.off) follow them: the four stay together, in order, after every older row.
    const at = ABLATION_NAMES.indexOf(FIGHT_ROWS[0]);
    expect(ABLATION_NAMES.slice(at, at + 4)).toEqual(FIGHT_ROWS);
    expect(at).toBeGreaterThan(0);
    for (const n of FIGHT_ROWS) { expect(ablationAddsWork(n), n).toBe(false); expect(ablationByName(n).baseParams, n).toBeUndefined(); }
  });

  describe('remote.transition.off', () => {
    it('the control counts the manager\'s own transitionStats.runs per frame (host-side count agrees), reaches 0 once applied, and revert puts the same world object back', async () => {
      const w = createFakeWorld(FULL_WORLD);
      const a = ablationByName('remote.transition.off');
      const world = w.som.remoteTransitionWorld;
      expect(world).not.toBeNull();
      const r0 = w.som.transitionStats.runs; const f0 = w.page.win.__ac.framePhases.frames as number;
      const base = await obs(w, 'remote.transition.off');
      expect(base).toBe(6);
      expect(base).toBe((w.som.transitionStats.runs - r0) / ((w.page.win.__ac.framePhases.frames as number) - f0)); // the independent count over the same frames
      await w.page.evaluate(a.apply);
      expect(w.som.remoteTransitionWorld).toBeNull();
      expect(await obs(w, 'remote.transition.off')).toBe(0);
      await w.page.evaluate(a.revert);
      expect(w.som.remoteTransitionWorld).toBe(world);
      expect(Object.prototype.hasOwnProperty.call(w.som, 'remoteTransitionWorld')).toBe(true);
    });
    it('a standing crowd runs no transition: the base reads 0 and the row is refused as VACUOUS, not passed', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { idle: true } });
      const { base, abl } = await settleWith(w, 'remote.transition.off');
      expect([base, abl]).toEqual([0, 0]);
      const j = judgeControl(ablationByName('remote.transition.off').control.expect, [base], [abl]);
      expect(j).toMatchObject({ ok: false, vacuous: true });
    });
    it('a stub that does not take effect (the game keeps the world) fails the control, and a world the game replaces mid-slice makes revert refuse', async () => {
      const w = createFakeWorld(FULL_WORLD);
      const a = ablationByName('remote.transition.off');
      const base = await obs(w, 'remote.transition.off');
      await w.page.evaluate(a.apply);
      w.som.remoteTransitionWorld = {}; // the game installs a world again (main.ts:10621 on a re-entry)
      const abl = await obs(w, 'remote.transition.off');
      expect(judgeControl(a.control.expect, [base], [abl]).ok).toBe(false);
      const info = await w.page.evaluate(a.revert) as { replacedByGame: boolean };
      expect(info.replacedByGame).toBe(true);
    });
    it('a page without transitionStats refuses at apply, naming the counter, and records nothing', async () => {
      const w = createFakeWorld(FULL_WORLD);
      delete (w.som as unknown as Record<string, unknown>).transitionStats;
      await expect(w.page.evaluate(ablationByName('remote.transition.off').apply)).rejects.toThrow(/transitionStats\.runs is missing/);
      expect(Object.keys(w.page.win.__perfAbl ?? {})).toEqual([]);
    });
    it('prices the transitions: the row\'s work delta is the modelled cost per frame, and it lands in the anim phase', async () => {
      const spec: WorldSpec = { ...FULL_WORLD, fight: { transitionMs: 0.25 } }; // 6 per frame
      const { records, ablations } = await record(spec, ['remote.transition.off', 'hud.hidden']);
      const a = analyze(records, ablations, { cycles: CYCLES, seed: 11 });
      const row = a.ablations['remote.transition.off'];
      expect(row.refused).toBe(false);
      expect(row.work!.deltaMs).toBeCloseTo(-1.5, 1);
      expect(row.phases!.anim.deltaMs).toBeCloseTo(-1.5, 1);
      expect(row.phases!.hud.verdict).toBe('neutral');
    });
  });

  describe('chat.append.off', () => {
    it('the control counts real appendLineToTab calls per second (host-side count agrees), reads 0 once the stub is on, and leaves the prototype as it found it', async () => {
      const w = createFakeWorld(FULL_WORLD);
      const a = ablationByName('chat.append.off');
      const proto = Object.getPrototypeOf(w.gameUI) as Record<string, unknown>;
      const fn = proto.appendLineToTab;
      const l0 = w.gameUI.lines; const c0 = w.clock();
      const base = await obs(w, 'chat.append.off');
      expect(base).toBeGreaterThan(0);
      expect(base).toBeCloseTo(((w.gameUI.lines - l0) * 1000) / (w.clock() - c0), 0); // lines per second over the same virtual time
      expect(proto.appendLineToTab).toBe(fn);
      await w.page.evaluate(a.apply);
      expect(Object.prototype.hasOwnProperty.call(w.gameUI, 'appendLineToTab')).toBe(true);
      const lines = w.gameUI.lines;
      expect(await obs(w, 'chat.append.off')).toBe(0);
      expect(w.gameUI.lines).toBe(lines); // the real method never ran
      await w.page.evaluate(a.revert);
      expect(Object.prototype.hasOwnProperty.call(w.gameUI, 'appendLineToTab')).toBe(false);
      expect(proto.appendLineToTab).toBe(fn);
    });
    it('the control watches long enough for a bursty fight: a place that appends one line every 40 frames reads above 0 (a 3-frame window would read 0 and refuse the row)', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { chatLinesPerFrame: 1 / 40 } });
      expect(await obs(w, 'chat.append.off')).toBeGreaterThan(0);
    });
    it('a quiet place appends nothing: base 0, refused as VACUOUS', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { idle: true } });
      const { base, abl } = await settleWith(w, 'chat.append.off');
      expect([base, abl]).toEqual([0, 0]);
      expect(judgeControl(ablationByName('chat.append.off').control.expect, [base], [abl])).toMatchObject({ ok: false, vacuous: true });
    });
    it('CHAT COST IS INVISIBLE TO THE WORK METRIC: lines appended between frames move no frame phase, so work reads about 0, while the row\'s meter and frame-interval percentiles carry the cost', async () => {
      const spec: WorldSpec = { ...FULL_WORLD, fight: { chatLinesPerFrame: 1, chatAppendMs: 30, observers: true } };
      const { records, ablations } = await record(spec, ['chat.append.off', 'hud.hidden']);
      const a = analyze(records, ablations, { cycles: CYCLES, seed: 13 });
      const row = a.ablations['chat.append.off'];
      expect(row.refused).toBe(false);
      // the primary metric cannot see it: the delta is inside the floor and nowhere near the 30 ms a line costs
      expect(Math.abs(row.work!.deltaMs)).toBeLessThan(0.5);
      expect(row.work!.verdict).toBe('neutral');
      // the meter can: base lines per second and ms inside the real call, ablated 0
      const m = row.meter!;
      expect(m.name).toBe('chat-append');
      expect(m.keys.linesPerSec.base!).toBeGreaterThan(10);
      expect(m.keys.linesPerSec.ablated).toBe(0);
      expect(m.keys.appendMs.base!).toBeGreaterThan(0);
      expect(m.keys.appendMs.ablated).toBe(0);
      expect(m.keys.appendMsPerSec.base!).toBeGreaterThan(100);
      expect(m.slices).toEqual({ base: CYCLES, ablated: CYCLES });
      // and so do the frame intervals the recorder already captures: the base tail is the 30 ms line, the ablated frames are vsync
      expect(m.intervals.frameIntervalMs.base.p95!).toBeGreaterThan(25);
      expect(m.intervals.frameIntervalMs.ablated.p95!).toBeLessThan(20);
      expect(m.intervals.frameIntervalMs.base.frames).toBeGreaterThan(100);
      // a row without a meter has none
      expect(a.ablations['hud.hidden'].meter).toBeUndefined();
    });
    it('the meter reports long-animation-frame and long-task totals when the page supports them, says so when it does not, and takes itself off the prototype either way', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { observers: true } });
      const m = ablationByName('chat.append.off').meter!;
      const proto = Object.getPrototypeOf(w.gameUI) as Record<string, unknown>;
      const fn = proto.appendLineToTab;
      await w.page.evaluate(m.install);
      expect(proto.appendLineToTab).not.toBe(fn);
      w.longFrame(120);
      w.longFrame(80);
      const r = await w.page.evaluate(m.read) as Record<string, number>;
      expect(proto.appendLineToTab).toBe(fn);
      expect(r).toMatchObject({ loafSupported: 1, loafCount: 2, loafMs: 200, loafMaxMs: 120, longTaskSupported: 1, longTaskCount: 2, longTaskMs: 200 });
      expect(await w.page.evaluate(m.read)).toBeNull(); // already read: nothing left installed
      const bare = createFakeWorld(FULL_WORLD); // no PerformanceObserver in this page
      const bareFn = Object.getPrototypeOf(bare.gameUI).appendLineToTab;
      await bare.page.evaluate(m.install);
      const r2 = await bare.page.evaluate(m.read) as Record<string, number>;
      expect(r2).toMatchObject({ loafSupported: 0, longTaskSupported: 0, loafCount: 0 });
      expect(Object.getPrototypeOf(bare.gameUI).appendLineToTab).toBe(bareFn);
    });
    it('an install over an installed meter refuses (a second wrapper would leave the prototype wrapped when the first is read)', async () => {
      const w = createFakeWorld(FULL_WORLD);
      const m = ablationByName('chat.append.off').meter!;
      await w.page.evaluate(m.install);
      await expect(w.page.evaluate(m.install)).rejects.toThrow(/already installed/);
      await w.page.evaluate(m.read);
    });
  });

  describe('combat.overlay.off', () => {
    it('the control counts real CombatOverlayWiring.frame calls per frame (host-side count agrees), reaches 0 once applied, and revert removes the own property', async () => {
      const w = createFakeWorld(FULL_WORLD);
      const a = ablationByName('combat.overlay.off');
      const c0 = w.fight.overlay.calls; const f0 = w.page.win.__ac.framePhases.frames as number;
      const base = await obs(w, 'combat.overlay.off');
      expect(base).toBe(1);
      expect(base).toBe((w.fight.overlay.calls - c0) / ((w.page.win.__ac.framePhases.frames as number) - f0));
      await w.page.evaluate(a.apply);
      expect(await obs(w, 'combat.overlay.off')).toBe(0);
      await w.page.evaluate(a.revert);
      expect(Object.prototype.hasOwnProperty.call(w.fight.overlay, 'frame')).toBe(false);
    });
    it('both overlay toggles off (the wiring is inactive and main.ts never calls frame): base 0, refused as VACUOUS', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { overlayActive: false } });
      const { base, abl } = await settleWith(w, 'combat.overlay.off');
      expect([base, abl]).toEqual([0, 0]);
      expect(judgeControl(ablationByName('combat.overlay.off').control.expect, [base], [abl])).toMatchObject({ ok: false, vacuous: true });
    });
    it('a page without __ac.combatOverlay (the wiring is not built, or an older build) refuses at apply, naming the handle', async () => {
      const w = createFakeWorld(FULL_WORLD);
      w.page.win.__ac.combatOverlay = null;
      await expect(w.page.evaluate(ablationByName('combat.overlay.off').apply)).rejects.toThrow(/combat\.overlay\.off: the handle is missing/);
      expect(Object.keys(w.page.win.__perfAbl ?? {})).toEqual([]);
    });
    it('prices the overlay frame in the hud phase, not in a phase it does not run in', async () => {
      const { records, ablations } = await record({ ...FULL_WORLD, fight: { overlayMs: 0.6 } }, ['combat.overlay.off', 'objects.anim']);
      const a = analyze(records, ablations, { cycles: CYCLES, seed: 17 });
      const row = a.ablations['combat.overlay.off'];
      expect(row.refused).toBe(false);
      expect(row.work!.deltaMs).toBeCloseTo(-0.6, 1);
      expect(row.phases!.hud.deltaMs).toBeCloseTo(-0.6, 1);
      expect(row.phases!.anim.verdict).toBe('neutral');
    });
    it('hud.hidden does NOT remove the overlay frame (it is called outside updateHUD): under hud.hidden the control still reads 1', async () => {
      const w = createFakeWorld(FULL_WORLD);
      await w.page.evaluate(ablationByName('hud.hidden').apply);
      expect(await obs(w, 'combat.overlay.off')).toBe(1);
    });
  });

  describe('particles.update.off', () => {
    it('the control counts real ParticleSystem.update calls per frame (one per live emitter), reaches 0 once applied, and revert removes the own property', async () => {
      const w = createFakeWorld(FULL_WORLD);
      const a = ablationByName('particles.update.off');
      const base = await obs(w, 'particles.update.off');
      expect(base).toBe(3);
      const first = w.fight.spellEffects.activeParticleSystems[0].system;
      await w.page.evaluate(a.apply);
      const before = first.updates;
      expect(await obs(w, 'particles.update.off')).toBe(0);
      expect(first.updates).toBe(before); // no emitter advanced while the stub was on
      await w.page.evaluate(a.revert);
      expect(Object.prototype.hasOwnProperty.call(w.fight.spellEffects, 'update')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(first), 'update')).toBe(true);
    });
    it('is the complement of particles.hidden: hiding the particle objects leaves every emitter updating, and the update stub leaves every particle object visible', async () => {
      const w = createFakeWorld(FULL_WORLD);
      const particleNodes: THREE.Object3D[] = []; w.scene.traverse((o) => { if (/^particles?_/.test(o.name)) particleNodes.push(o); });
      expect(particleNodes.length).toBeGreaterThan(0);
      await w.page.evaluate(ablationByName('particles.hidden').apply);
      expect(particleNodes.every((o) => !o.visible)).toBe(true);
      expect(await obs(w, 'particles.update.off')).toBe(3); // still updating while hidden
      await w.page.evaluate(ablationByName('particles.hidden').revert);
      await w.page.evaluate(ablationByName('particles.update.off').apply);
      expect(particleNodes.every((o) => o.visible)).toBe(true);
    });
    it('no live emitter: base 0, refused as VACUOUS; the control does not throw on an empty list', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { particleSystems: 0 } });
      const { base, abl } = await settleWith(w, 'particles.update.off');
      expect([base, abl]).toEqual([0, null]); // no emitter in the ablated slice: no reading
      expect(judgeControl(ablationByName('particles.update.off').control.expect, [base], [abl as number])).toMatchObject({ ok: false, vacuous: true }); // nothing to remove wins: data, not a fault
    });
    it('prices the emitter updates in the fx phase (3 emitters at the modelled cost)', async () => {
      const { records, ablations } = await record({ ...FULL_WORLD, fight: { particleMs: 0.4 } }, ['particles.update.off', 'hud.hidden']);
      const a = analyze(records, ablations, { cycles: CYCLES, seed: 19 });
      const row = a.ablations['particles.update.off'];
      expect(row.refused).toBe(false);
      expect(row.work!.deltaMs).toBeCloseTo(-1.2, 1);
      expect(row.phases!.fx.deltaMs).toBeCloseTo(-1.2, 1);
    });
  });

  describe('review fixes: windowed controls, the particle reaping, the chat meter note', () => {
    const advance = (w: ReturnType<typeof createFakeWorld>) => obs(w, 'chat.append.off'); // a 2 s window of frames
    it('the transition control watches a time window, not 3 frames: a pack that moves in a burst every 40 frames reads above 0 in base and 0 once applied', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { transitionEvery: 40 } });
      const { base, abl } = await settleWith(w, 'remote.transition.off');
      expect(base).toBeGreaterThan(0);
      expect(abl).toBe(0);
      expect(judgeControl(ablationByName('remote.transition.off').control.expect, [base], [abl]).ok).toBe(true);
      expect(ablationByName('remote.transition.off').control.quantity).toMatch(/over 1000 ms/);
    });
    it('the particle control watches a window too: no emitter live when it starts, one spawned 30 frames later and gone 10 frames after that, still reads above 0 in base and 0 once applied', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { particleSystems: 0, particleSpawnEvery: 30, particleLifeFrames: 10 } });
      expect(w.fight.spellEffects.activeParticleSystems).toHaveLength(0);
      const { base, abl } = await settleWith(w, 'particles.update.off');
      expect(base).toBeGreaterThan(0);
      expect(abl).toBe(0);
      expect(judgeControl(ablationByName('particles.update.off').control.expect, [base], [abl]).ok).toBe(true);
    });
    it('an ABLATED slice with no live emitter is a REFUSAL, not a 0 that reads as took-effect: the control answers null (no reading), judgeControl refuses it (not as vacuous), and a base slice with none still reads 0 (vacuous)', async () => {
      const w = createFakeWorld({ ...FULL_WORLD, fight: { particleSystems: 0 } });
      const a = ablationByName('particles.update.off');
      expect(await obs(w, 'particles.update.off')).toBe(0);
      await w.page.evaluate(a.apply);
      const abl = await obs(w, 'particles.update.off');
      expect(abl).toBeNull();
      await w.page.evaluate(a.revert);
      const j = judgeControl(a.control.expect, [3], [abl]);
      expect(j).toMatchObject({ ok: false });
      expect((j as { vacuous?: boolean }).vacuous).toBeUndefined();
      expect(j.reason).toMatch(/non-finite observation null/);
    });
    it('NOT SEPARABLE (pinned): while particles.update.off is on, no emitter is reaped (isDone only turns true inside an emitter\'s own update), so the backlog grows; after revert the backlog resumes and ends; the describe says so', async () => {
      const spec = { ...FULL_WORLD, fight: { particleSystems: 0, particleSpawnEvery: 3, particleLifeFrames: 5 } } as WorldSpec;
      const w = createFakeWorld(spec);
      const live = () => w.fight.spellEffects.activeParticleSystems.length;
      let baseMax = 0;
      for (let i = 0; i < 3; i++) { await advance(w); baseMax = Math.max(baseMax, live()); }
      expect(baseMax).toBeLessThanOrEqual(3); // spawn every 3 frames, life 5 updates: reaped as they end
      const a = ablationByName('particles.update.off');
      await w.page.evaluate(a.apply);
      const disposedBefore = w.fight.disposed();
      await advance(w);
      const piled = live();
      expect(piled).toBeGreaterThan(20); // nothing ended: every spawned emitter is still in the scene
      expect(w.fight.disposed()).toBe(disposedBefore);
      await w.page.evaluate(a.revert);
      await advance(w); // the frozen backlog resumes and ends over the next frames (its lifetimes did not run while frozen)
      expect(live()).toBeLessThan(piled / 4);
      expect(w.fight.disposed()).toBeGreaterThan(disposedBefore);
      expect(a.describe).toMatch(/NOT SEPARABLE from the reaping of finished emitters/);
      expect(a.describe).toMatch(/refused \(no reading\) when none is live in an ablated slice/);
    });
    it('the chat row\'s describe states the meter asymmetry (the wrapper cost sits in the base arm only)', () => {
      expect(ablationByName('chat.append.off').describe).toMatch(/paid by the base arm only and sits inside its appendMs/);
    });
  });

  it('every row is refused as vacuous (not as a fault) on the standing crowd, and the run still analyses: the replay shows none of these costs, which is the reason for the rows', async () => {
    const { records, ablations } = await record({ ...FULL_WORLD, fight: { idle: true } }, [...FIGHT_ROWS, 'hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 23 });
    for (const n of FIGHT_ROWS) expect(a.ablations[n], n).toMatchObject({ refused: true, vacuous: true });
    expect(a.ablations['hud.hidden'].refused).toBe(false);
  });

  it('the live command line of ml-fight-replay with the four new rows parses, combines in one session and keeps floor support at the default 8 slices', () => {
    const rows = ['objects.anim', 'objects.hidden', 'particles.hidden', 'hud.hidden', 'shadows.off', 'lights.all.off', ...FIGHT_ROWS];
    const o = parseArgs(['--scenario', 'ml-fight-replay', '--ablate', rows.join(',')]);
    expect(o).toMatchObject({ scenario: 'ml-fight-replay', ablate: rows, slices: 8 });
    expect(() => assertFloorSupport(o.slices, rows.length)).not.toThrow();
  });
});

describe('shadow cost-split rows (shadows.near.off ... shadows.receive.off)', () => {
  /** A world whose pass has the real shape: a near cascade every frame, a far one every 4th, casters by class, and an armed receiver for the world draw (perfAblateWorld WorldSpec.shadowCasters). */
  const W: WorldSpec = { ...FULL_WORLD, shadowCasters: true };
  const CLASSES = ['objects', 'player', 'scenery', 'statics', 'buildings', 'other'] as const;
  type Draw = { object: THREE.Object3D; cascade: string; colorWrite: boolean | undefined; alphaTest: number | undefined; viewport: { z: number; w: number } | null; receiverArmed: number };
  /** The class of a caster by the fake's own naming, derived on the host and independent of the page expression under test. */
  const hostClass = (o: THREE.Object3D): string => {
    for (let n: THREE.Object3D | null = o; n; n = n.parent) {
      if (n.name === 'player_character') return 'player';
      if (n.name.startsWith('server_')) return 'objects';
      if (n.name.startsWith('sceneryinst_')) return 'scenery';
      if (n.name.startsWith('staticinst_')) return 'statics';
      if (n.name.startsWith('bldginst_')) return 'buildings';
    }
    return 'other';
  };
  const NEAR_PER_FRAME = { objects: FULL_WORLD.objects * 2, player: 2, scenery: FULL_WORLD.scenery, statics: FULL_WORLD.statics, buildings: FULL_WORLD.buildings, other: FULL_WORLD.heldCasters! };
  const NEAR_TOTAL = Object.values(NEAR_PER_FRAME).reduce((a, b) => a + b, 0);
  const FAR_TOTAL = FULL_WORLD.scenery + FULL_WORLD.statics + FULL_WORLD.buildings + FULL_WORLD.heldCasters!; // characters never cast in the far cascade
  const frameCount = (w: ReturnType<typeof createFakeWorld>): number => w.page.win.__ac.framePhases.frames as number;
  const draws = (w: ReturnType<typeof createFakeWorld>): Draw[] => w.renderer.shadowDraws as Draw[];
  const observe = async (w: ReturnType<typeof createFakeWorld>, name: string): Promise<{ v: number; frames: number; log: Draw[] }> => {
    draws(w).length = 0; const f0 = frameCount(w);
    const v = (await w.page.evaluate(ablationByName(name).control.observe)) as number;
    return { v, frames: frameCount(w) - f0, log: [...draws(w)] };
  };
  const countBy = (log: Draw[], key: (d: Draw) => string): Record<string, number> => { const o: Record<string, number> = {}; for (const d of log) o[key(d)] = (o[key(d)] ?? 0) + 1; return o; };
  const applyRow = async (w: ReturnType<typeof createFakeWorld>, name: string): Promise<{ census?: { casters: Record<string, number>; terrainCasting: number }; found?: boolean }> => (await w.page.evaluate(ablationByName(name).apply)) as never;

  it('the sixteen rows sit together at the end of the catalog (so the merge with other rows is a pure append), remove work and need no page switch', () => {
    expect(SHADOW_ROW_NAMES).toEqual([
      'shadows.near.off', 'shadows.far.off', 'shadows.casters.objects.off', 'shadows.casters.player.off', 'shadows.casters.scenery.off', 'shadows.casters.statics.off',
      'shadows.casters.buildings.off', 'shadows.casters.other.off', 'shadows.fill.off', 'shadows.colorwrite.off', 'shadows.receive.off', 'shadows.keepone',
      'shadows.casters.scenery.near.off', 'shadows.casters.scenery.far.off', 'shadows.casters.clip.off', 'shadows.casters.opaque.off',
    ]);
    expect(ABLATION_NAMES.slice(-SHADOW_ROW_NAMES.length)).toEqual([...SHADOW_ROW_NAMES]);
    for (const n of SHADOW_ROW_NAMES) { expect(ablationAddsWork(n), n).toBe(false); expect(ablationByName(n).baseParams, n).toBeUndefined(); }
  });

  it('the fake pass has the real shape: 33 near draws every frame and 15 far draws on every 4th frame (characters are near only)', async () => {
    const w = createFakeWorld(W);
    draws(w).length = 0;
    for (let i = 0; i < 8; i++) w.tick();
    const byCascade = countBy(draws(w), (d) => d.cascade);
    expect(byCascade).toEqual({ near: NEAR_TOTAL * 8, far: FAR_TOTAL * 2 });
    expect(countBy(draws(w).filter((d) => d.cascade === 'far'), (d) => hostClass(d.object))).toEqual({ scenery: 10, statics: 6, buildings: 8, other: 6 });
  });

  describe('class rows: each drops exactly its own class, in both cascades, and the control counts what reached the GL', () => {
    for (const cls of CLASSES) {
      const name = `shadows.casters.${cls}.off`;
      it(`${name}`, async () => {
        const w = createFakeWorld(W);
        const base = await observe(w, name);
        expect(base.log.length, 'the base window drew casters').toBeGreaterThan(0);
        const mine = base.log.filter((d) => hostClass(d.object) === cls).length;
        expect(mine, `${cls} casters were drawn in base`).toBeGreaterThan(0);
        expect(base.v, 'control agrees with the host count').toBeCloseTo(mine / base.frames, 5);
        await applyRow(w, name);
        const abl = await observe(w, name);
        expect(abl.v).toBe(0);
        expect(judgeControl(ablationByName(name).control.expect, [base.v], [abl.v]).ok).toBe(true);
        // nothing else changed: every other class still draws at its base rate (near casters are exact per frame)
        const rest = countBy(abl.log.filter((d) => d.cascade === 'near'), (d) => hostClass(d.object));
        for (const other of CLASSES) {
          if (other === cls) expect(rest[other] ?? 0, `${other} dropped`).toBe(0);
          else expect((rest[other] ?? 0) / abl.frames, `${other} kept`).toBeCloseTo(NEAR_PER_FRAME[other], 0);
        }
        // the row left no wrapper behind: the renderer's draw entry and the pass are the stub and the original, and revert restores the pass
        expect(Object.prototype.hasOwnProperty.call(w.renderer, 'renderBufferDirect')).toBe(true);
        const rev = await w.page.evaluate(ablationByName(name).revert) as { restored: boolean; replacedByGame: boolean };
        expect(rev).toMatchObject({ restored: true, replacedByGame: false });
        const after = await observe(w, name);
        expect(after.v).toBeCloseTo(base.v, 0);
      });
    }
    it('the six classes partition the casters: the census at apply counts every castShadow mesh once, and terrain is not among them', async () => {
      const w = createFakeWorld(W);
      const info = await applyRow(w, 'shadows.casters.objects.off');
      expect(info.census).toEqual({ casters: { ...NEAR_PER_FRAME }, terrainCasting: 0 });
      expect(Object.values(info.census!.casters).reduce((a, b) => a + b, 0)).toBe(NEAR_TOTAL);
      // a terrain pool mesh that DID cast would be reported, not silently counted as 'other'
      (w.page.win.__ac.terrainRenderer.poolMeshes() as THREE.Mesh[])[0].castShadow = true;
      await w.page.evaluate(ablationByName('shadows.casters.objects.off').revert);
      const again = await applyRow(w, 'shadows.casters.objects.off');
      expect(again.census!.terrainCasting).toBe(1);
    });
    it('a class with no casters in the scene reads 0 in base and the row is refused as vacuous (the control counts a real quantity, so it cannot pass on nothing)', async () => {
      const w = createFakeWorld({ ...W, statics: 0 });
      const a = ablationByName('shadows.casters.statics.off');
      const base = await observe(w, a.name);
      await applyRow(w, a.name);
      const abl = await observe(w, a.name);
      expect([base.v, abl.v]).toEqual([0, 0]);
      expect(judgeControl(a.control.expect, [base.v], [abl.v])).toMatchObject({ ok: false, vacuous: true });
    });
  });

  describe('state-class and cascade-split rows', () => {
    const sceneryOf = (log: Draw[]): Draw[] => log.filter((d) => hostClass(d.object) === 'scenery');
    it('scenery.near.off drops the scenery of the near cascade only; scenery.far.off the far cascade only; the control counts what reached the GL', async () => {
      for (const cascade of ['near', 'far'] as const) {
        const name = `shadows.casters.scenery.${cascade}.off`;
        const other = cascade === 'near' ? 'far' : 'near';
        const w = createFakeWorld(W);
        const base = await observe(w, name);
        expect(base.v, `${name} base`).toBeGreaterThan(0);
        await applyRow(w, name);
        const abl = await observe(w, name);
        expect(abl.v).toBe(0);
        expect(judgeControl(ablationByName(name).control.expect, [base.v], [abl.v]).ok).toBe(true);
        expect(sceneryOf(abl.log).filter((d) => d.cascade === cascade)).toEqual([]);
        expect(sceneryOf(abl.log).filter((d) => d.cascade === other).length, `scenery of the ${other} cascade is kept`).toBeGreaterThan(0);
        expect(await w.page.evaluate(ablationByName(name).revert)).toMatchObject({ restored: true, replacedByGame: false });
      }
    });
    it('clip.off drops exactly the alpha-tested draws and opaque.off exactly the others; together they are every draw', async () => {
      for (const [name, isClip] of [['shadows.casters.clip.off', true], ['shadows.casters.opaque.off', false]] as const) {
        const w = createFakeWorld(W);
        const base = await observe(w, name);
        const mine = base.log.filter((d) => ((d.alphaTest ?? 0) > 0) === isClip).length;
        expect(mine, `${name} has draws to drop`).toBeGreaterThan(0);
        expect(base.v).toBeCloseTo(mine / base.frames, 5);
        await applyRow(w, name);
        const abl = await observe(w, name);
        expect(abl.v).toBe(0);
        expect(abl.log.filter((d) => ((d.alphaTest ?? 0) > 0) === isClip)).toEqual([]);
        expect(abl.log.length, 'the other kind is kept').toBeGreaterThan(0);
        expect(judgeControl(ablationByName(name).control.expect, [base.v], [abl.v]).ok).toBe(true);
        await w.page.evaluate(ablationByName(name).revert);
      }
    });
  });

  describe('the shadow tally every caster row keeps (what the pass handed the GPU)', () => {
    const sceneryOf = (log: Draw[]): Draw[] => log.filter((d) => hostClass(d.object) === 'scenery');
    it('counts draws, instances, triangles, alpha-tested draws and state changes per cascade and class, before the row drops anything, and revert answers it', async () => {
      const w = createFakeWorld(W);
      await applyRow(w, 'shadows.casters.scenery.off');
      draws(w).length = 0;
      for (let i = 0; i < 8; i++) w.tick();
      const log = [...draws(w)];                                  // what REALLY reached the GL: scenery was dropped, so it is the other classes only
      const rev = await w.page.evaluate(ablationByName('shadows.casters.scenery.off').revert) as { tally: { passes: Record<string, number>; by: Record<string, { d: number; i: number; t: number; clip: number; matSw: number; geoSw: number; matN: number; mapN: number }>; errors: number } };
      expect(rev.tally.passes).toEqual({ near: 8, far: 2 });
      expect(rev.tally.errors).toBe(0);
      // scenery draws were dropped by the row but still tallied: 'scenery' is in the tally though absent from the GL log
      expect(sceneryOf(log)).toEqual([]);
      const nearScenery = rev.tally.by['near|scenery'];
      expect(nearScenery.d).toBe(NEAR_PER_FRAME.scenery * 8);
      expect(rev.tally.by['far|scenery'].d).toBe(NEAR_PER_FRAME.scenery * 2);
      // a pooled mesh is a 4-instance box (12 triangles per instance): instances = 4 per draw, triangles = 12 x 4 per draw
      expect(nearScenery.i).toBe(nearScenery.d * 4);
      expect(nearScenery.t).toBe(nearScenery.d * 4 * 12);
      // the clip share: every even scenery mesh draws with the alpha-tested depth material
      expect(nearScenery.clip).toBe(Math.ceil(NEAR_PER_FRAME.scenery / 2) * 8);
      // a plain mesh (a character part) is 1 instance of 12 triangles
      const objects = rev.tally.by['near|objects'];
      expect(objects.i).toBe(objects.d);
      expect(objects.t).toBe(objects.d * 12);
      expect(objects.clip).toBe(0);
      expect(nearScenery.matSw + objects.matSw).toBeGreaterThan(0);
      // distinct depth materials per cascade and class: the clip scenery meshes share one fake clip material, the rest the shared depth material
      expect(nearScenery.matN / 8).toBe(2);                         // summed over the 8 passes
      expect(objects.matN / 8).toBe(1);
    });
    it('the analysis pools the slices into per-pass means, the line prints them, and a row without a tally prints nothing', async () => {
      const t = { passes: { near: 4 }, by: { 'near|scenery': { d: 40, i: 400, t: 40_000, clip: 20, matSw: 30, geoSw: 36, matN: 24, mapN: 12 } }, errors: 0 };
      const s = shadowTallySummary([t, t, undefined]);
      expect(s).toEqual({ passes: { near: 8 }, perPass: { near: { scenery: { draws: 10, instances: 100, triangles: 10_000, clip: 5, matSwitches: 7.5, geoSwitches: 9, materials: 6, maps: 3 } } }, errors: 0 });
      expect(shadowTallyLines({ shadowTally: s })).toEqual(['shadow near per pass (8 passes): scenery 10 draws 100 inst 10.0k tris 5 clip 8 matsw/6 mats/3 maps 9 geosw']);
      expect(shadowTallySummary([undefined])).toBeNull();
      expect(shadowTallyLines({ shadowTally: null })).toEqual([]);
      expect(shadowTallyLines({})).toEqual([]);
    });
    it('a full session stores the tally in the row context', async () => {
      const { records, ablations } = await record(W, ['shadows.casters.scenery.off', 'hud.hidden'], 3);
      const a = analyze(records, ablations, { cycles: 3, seed: 5 });
      const ctx = a.ablations['shadows.casters.scenery.off'].context.shadowTally as { perPass: Record<string, Record<string, { draws: number }>> };
      expect(ctx.perPass.near.scenery.draws).toBe(NEAR_PER_FRAME.scenery);
      expect(a.ablations['hud.hidden'].context.shadowTally).toBeNull();
    });
  });

  describe('shadows.keepone', () => {
    it('keeps exactly the first caster draw of each cascade pass: 1 near draw per frame plus 1 far draw on every 4th frame; the control agrees with the host log, and revert restores the full pass', async () => {
      const w = createFakeWorld(W);
      const a = ablationByName('shadows.keepone');
      const base = await observe(w, a.name);
      expect(base.v, 'base reads the whole pass').toBeGreaterThanOrEqual(NEAR_TOTAL);
      const info = await applyRow(w, a.name);
      expect(info.census?.terrainCasting).toBe(0);
      const abl = await observe(w, a.name);
      expect(abl.log.length).toBeGreaterThan(0);
      expect(countBy(abl.log, (d) => d.cascade).near, 'one near draw per frame').toBe(abl.frames);
      expect(countBy(abl.log, (d) => d.cascade).far ?? 0, 'at most one far draw per far frame').toBeLessThanOrEqual(Math.ceil(abl.frames / 4));
      expect(abl.v).toBeCloseTo(abl.log.length / abl.frames, 5);
      expect(judgeControl(a.control.expect, [base.v], [abl.v]).ok).toBe(true);
      expect(await w.page.evaluate(a.revert)).toMatchObject({ restored: true, replacedByGame: false });
      const after = await observe(w, a.name);
      expect(after.v).toBeCloseTo(base.v, 0);
    });
    it('the draw kept is the first one the pass makes, not a chosen class (the pass order is three\'s)', async () => {
      const w = createFakeWorld(W);
      const base = await observe(w, 'shadows.keepone');
      const firstNear = base.log.find((d) => d.cascade === 'near')!.object;
      await applyRow(w, 'shadows.keepone');
      const abl = await observe(w, 'shadows.keepone');
      expect(abl.log.filter((d) => d.cascade === 'near').every((d) => d.object === firstNear)).toBe(true);
    });
  });

  describe('cascade rows', () => {
    it('shadows.near.off drops the near cascade (33 per frame) and keeps the far one; the control reads 33 in base and 0 applied', async () => {
      const w = createFakeWorld(W);
      const a = ablationByName('shadows.near.off');
      const base = await observe(w, a.name);
      expect(base.v).toBeCloseTo(NEAR_TOTAL, 5);
      await applyRow(w, a.name);
      const abl = await observe(w, a.name);
      expect(abl.v).toBe(0);
      expect(judgeControl(a.control.expect, [base.v], [abl.v]).ok).toBe(true);
      expect(countBy(abl.log, (d) => d.cascade).near ?? 0).toBe(0);
      expect(abl.log.every((d) => d.cascade === 'far')).toBe(true);
    });
    it('shadows.far.off drops the far cascade, which renders on 1 frame in 4: the control observes long enough to meet it every time, in every phase of the cycle', async () => {
      const a = ablationByName('shadows.far.off');
      for (let skip = 0; skip < 4; skip++) {
        const w = createFakeWorld(W);
        for (let i = 0; i < skip; i++) w.tick();
        const base = await observe(w, a.name);
        expect(base.v, `phase ${skip}`).toBeGreaterThan(0);
        await applyRow(w, a.name);
        const abl = await observe(w, a.name);
        expect(abl.v).toBe(0);
        expect(judgeControl(a.control.expect, [base.v], [abl.v]).ok, `phase ${skip}`).toBe(true);
        expect(abl.log.length).toBeGreaterThan(0);
        expect(abl.log.every((d) => d.cascade === 'near')).toBe(true);
      }
      // the 3-frame window every other row uses would miss it in some phases: that is why the multiplier exists
      expect(a.control.observe).toMatch(/frames\(3 \* 3\)/);
    });
  });

  describe('shadows.fill.off', () => {
    it('keeps every caster draw and sets a 1x1 viewport before each; the control reads the viewport area per draw (millions in base, 1 applied)', async () => {
      const w = createFakeWorld(W);
      const a = ablationByName('shadows.fill.off');
      const base = await observe(w, a.name);
      expect(base.v).toBeGreaterThan(1e6);
      expect(base.log.every((d) => d.viewport !== null && d.viewport.z >= 1024)).toBe(true);
      await applyRow(w, a.name);
      const abl = await observe(w, a.name);
      expect(abl.v).toBe(1);
      expect(judgeControl(a.control.expect, [base.v], [abl.v]).ok).toBe(true);
      expect(abl.log.every((d) => d.viewport !== null && d.viewport.z === 1 && d.viewport.w === 1)).toBe(true);
      expect(abl.log.length / abl.frames).toBeGreaterThanOrEqual(NEAR_TOTAL);          // no draw was dropped
      expect(Object.prototype.hasOwnProperty.call(w.renderer.state, 'viewport')).toBe(true); // the observer's wrapper is gone
      await w.page.evaluate(a.revert);
      const after = await observe(w, a.name);
      expect(after.log.every((d) => d.viewport !== null && d.viewport.z >= 1024)).toBe(true);
    });
    it('a mean that would also pass on a world with no pass is refused: with no casters the viewport is never read and the base reads 0', async () => {
      const w = createFakeWorld(FULL_WORLD);
      const a = ablationByName('shadows.fill.off');
      expect(await w.page.evaluate(a.control.observe)).toBe(0);
    });
  });

  describe('shadows.colorwrite.off', () => {
    it('turns colour writes off on the depth material for every draw and puts back what it found, including a material that already had them off', async () => {
      const w = createFakeWorld(W);
      const a = ablationByName('shadows.colorwrite.off');
      const base = await observe(w, a.name);
      expect(base.v).toBeGreaterThanOrEqual(NEAR_TOTAL);               // the near draws every frame, plus the far cascade's on its frames
      expect(base.v).toBeLessThanOrEqual(NEAR_TOTAL + FAR_TOTAL);
      expect(base.log.every((d) => d.colorWrite === true)).toBe(true);
      await applyRow(w, a.name);
      const abl = await observe(w, a.name);
      expect(abl.v).toBe(0);
      expect(judgeControl(a.control.expect, [base.v], [abl.v]).ok).toBe(true);
      expect(abl.log.length).toBeGreaterThan(0);                      // every draw still happens: only the colour mask changed
      expect(abl.log.every((d) => d.colorWrite === false)).toBe(true);
      await w.page.evaluate(a.revert);
      expect((await observe(w, a.name)).log.every((d) => d.colorWrite === true)).toBe(true);
      // a material the page itself had at colorWrite false is not switched on by revert
      const w2 = createFakeWorld(W);
      w2.renderer.depthMaterial.colorWrite = false;
      await applyRow(w2, a.name);
      await observe(w2, a.name);
      await w2.page.evaluate(a.revert);
      expect(w2.renderer.depthMaterial.colorWrite).toBe(false);
    });
  });

  describe('shadows.receive.off', () => {
    it('the world draw reads the receiver disarmed while the pass keeps drawing; revert gives the uniform back as a plain data property', async () => {
      const w = createFakeWorld(W);
      const a = ablationByName('shadows.receive.off');
      const u = w.renderer.properties.get(null).uniforms.dwShOn as { value: number };
      expect(Object.getOwnPropertyDescriptor(u, 'value')).toMatchObject({ value: expect.any(Number) });
      const before = await fp(w);
      w.renderer.worldDrawsArmed = 0;
      const base = await observe(w, a.name);
      expect(base.v).toBeGreaterThan(0);
      expect(w.renderer.worldDrawsArmed).toBeGreaterThan(0);          // the host agrees: draws really ran armed
      expect((await applyRow(w, a.name)).found).toBe(true);
      expect((await fp(w)).handles['shadowReceiver.dwShOn']).toBe('accessor');
      w.renderer.worldDrawsArmed = 0;
      const abl = await observe(w, a.name);
      expect(abl.v).toBe(0);
      expect(w.renderer.worldDrawsArmed).toBe(0);
      expect(abl.log.length).toBeGreaterThan(0);                      // the caster pass still ran into the maps
      expect(judgeControl(a.control.expect, [base.v], [abl.v]).ok).toBe(true);
      const rev = await w.page.evaluate(a.revert) as { restored: boolean };
      expect(rev.restored).toBe(true);
      const d = Object.getOwnPropertyDescriptor(u, 'value')!;
      expect('value' in d && typeof d.get !== 'function').toBe(true);
      expect(diffFingerprints(before, await fp(w))).toEqual([]);
      w.renderer.worldDrawsArmed = 0;
      w.tick();
      expect(w.renderer.worldDrawsArmed).toBeGreaterThan(0);          // armed again
    });
    it('a page with no receiver program (Classic) and a page whose pass is off both read 0 in base (refused as vacuous), and apply/revert still restore the fingerprint', async () => {
      const a = ablationByName('shadows.receive.off');
      for (const [why, spec] of [['Classic', { ...W, classic: true }], ['no pass (night, interior)', FULL_WORLD]] as Array<[string, WorldSpec]>) {
        const w = createFakeWorld(spec);
        const before = await fp(w);
        const base = (await w.page.evaluate(a.control.observe)) as number;
        expect(base, why).toBe(0);
        expect(judgeControl(a.control.expect, [base], [0]).reason, why).toMatch(/vacuous/);
        await w.page.evaluate(a.apply);
        await w.page.evaluate(a.revert);
        expect(diffFingerprints(before, await fp(w)), why).toEqual([]);
      }
    });
  });

  it('every row is refused as vacuous (data, not a fault) where no pass runs: night, a sealed interior, a preset without shadows, and Classic', async () => {
    for (const [why, spec] of [['no pass', FULL_WORLD], ['Classic', { ...W, classic: true }]] as Array<[string, WorldSpec]>) {
      for (const n of SHADOW_ROW_NAMES) {
        const a = ablationByName(n);
        const w = createFakeWorld(spec);
        const before = await fp(w);
        const base = (await w.page.evaluate(a.control.observe)) as number;
        expect(base, `${n} on ${why}`).toBe(0);
        expect(judgeControl(a.control.expect, [base], [0]), `${n} on ${why}`).toMatchObject({ ok: false, vacuous: true });
        await w.page.evaluate(a.apply);
        await w.page.evaluate(a.apply); // idempotent
        await w.page.evaluate(a.revert);
        expect(diffFingerprints(before, await fp(w)), `${n} on ${why}`).toEqual([]);
      }
    }
  });

  it('a full session runs every row against a pass-shaped world: each row is judged by its own control, none is refused, and the base slices observe all of them', async () => {
    const { records, ablations } = await record(W, [...SHADOW_ROW_NAMES, 'hud.hidden'], 3);
    const a = analyze(records, ablations, { cycles: 3, seed: 5 });
    for (const n of SHADOW_ROW_NAMES) expect(a.ablations[n].refused, `${n}: ${a.ablations[n].reason}`).toBe(false);
    for (const r of records.filter((x) => x.step.kind === 'base')) for (const n of SHADOW_ROW_NAMES) expect(r.observations[n], n).toBeGreaterThan(0);
  });

  it('the six class rows partition the casters: stacked (reverse-order revert), they leave no caster draw in either cascade, and reverting brings every class back', async () => {
    const w = createFakeWorld(W);
    draws(w).length = 0;
    for (let i = 0; i < 4; i++) w.tick();
    expect(new Set(draws(w).map((d) => hostClass(d.object)))).toEqual(new Set(CLASSES));
    for (const cls of CLASSES) await applyRow(w, `shadows.casters.${cls}.off`);
    draws(w).length = 0;
    for (let i = 0; i < 8; i++) w.tick();
    expect(draws(w)).toEqual([]);                                      // every caster belongs to exactly one class
    for (const cls of [...CLASSES].reverse()) expect(await w.page.evaluate(ablationByName(`shadows.casters.${cls}.off`).revert)).toMatchObject({ restored: true, replacedByGame: false });
    for (let i = 0; i < 8; i++) w.tick();
    expect(new Set(draws(w).map((d) => hostClass(d.object)))).toEqual(new Set(CLASSES));
  });
});

describe('gpuLine: the GPU evidence the summary prints beside each row', () => {
  const ctx = { gpu: { base: { ms: 13.6, measured: 2300, frames: 2300 }, ablated: { ms: 7.5, measured: 2378, frames: 2378 } }, gpuMean: { base: 14.2, ablated: 7.9 }, drawCallsTotal: { base: 965, ablated: 693 } };
  it('prints the median, the mean, the total draws and how many frames the timer answered for', () => {
    expect(gpuLine(ctx)).toBe('gpu median 13.60 -> 7.50 ms (-6.10), mean 14.20 -> 7.90 ms (-6.30), draws/frame 965.00 -> 693.00, timer answered 2300/2300 base, 2378/2378 ablated frames');
  });
  it('prints nothing, never a 0, when no frame carried a GPU time (no extension, or the results never landed)', () => {
    expect(gpuLine({ ...ctx, gpu: { base: { ms: null, measured: 0, frames: 10 }, ablated: ctx.gpu.ablated } })).toBeNull();
    expect(gpuLine({})).toBeNull();
  });
  it('the formatted summary of a real row carries the line, and the analysis stores the mean beside the median', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    expect(a.ablations['hud.hidden'].context.gpuMean).toEqual({ base: null, ablated: null }); // the fake page has no timer: unavailable, never 0
  });
});

describe('renderer.acgl2 row context: acgl2 own time is reported beside the work delta', () => {
  it('carries acgl2Ms {base, ablated} (mean of render.acgl2, base 0 while off), and the acgl2Draws / acgl2GlCalls medians, from the recorded frames', async () => {
    const { records, ablations } = await record(ACGL2_WORLD, ['renderer.acgl2']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    const c = a.ablations['renderer.acgl2'].context as Record<string, { base: number | null; ablated: number | null }>;
    // The fake reports 0.8 ms and 12 draws / 36 GL calls per frame while acgl2 is on, and 0 while it is off.
    expect(c.acgl2Ms.base).toBe(0);
    expect(c.acgl2Ms.ablated as number).toBeGreaterThan(0.7);
    expect(c.acgl2Ms.ablated as number).toBeLessThanOrEqual(0.8 + 1e-9);
    expect(c.acgl2Draws).toEqual({ base: 0, ablated: 12 });
    expect(c.acgl2GlCalls).toEqual({ base: 0, ablated: 36 });
    expect(METRIC_KEYS).not.toContain('render.acgl2'); // the key must not become a metric (metricSeries throws on a frame without it)
  });
  it('is null (never 0) on a page without acgl2', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['hud.hidden']);
    const c = analyze(records, ablations, { cycles: CYCLES, seed: 5 }).ablations['hud.hidden'].context as Record<string, unknown>;
    expect(c.acgl2Ms).toEqual({ base: null, ablated: null });
    expect(c.acgl2Draws).toEqual({ base: null, ablated: null });
  });
});

describe('gpuSplitLine: where the GPU timeline of a frame went, printed beside the whole-frame GPU line', () => {
  const sum = (n: number, frames: number, m: [number, number, number, number]) => ({ n, frames, mean: { pre: m[0], shadow: m[1], gap: m[2], main: m[3] }, median: { pre: m[0], shadow: m[1], gap: m[2], main: m[3] } });
  it('prints each part base -> ablated (mean), the medians, and how many frames carried stamps', () => {
    const ctx = { gpuSplit: { base: sum(2300, 2300, [0.2, 1.5, 6.1, 6.0]), ablated: sum(2290, 2300, [0.2, 0, 0.3, 6.0]) } };
    expect(gpuSplitLine(ctx)).toBe('gpu split mean ms: pre 0.20 -> 0.20, shadow 1.50 -> 0.00, gap 6.10 -> 0.30, main 6.00 -> 6.00; medians 0.20 -> 0.20 / 1.50 -> 0.00 / 6.10 -> 0.30 / 6.00 -> 6.00; stamps landed 2300/2300 base, 2290/2300 ablated frames');
  });
  it('prints nothing, never a 0, when either arm has no split (no queryCounterEXT, a disjoint GPU, or results that never landed)', () => {
    expect(gpuSplitLine({})).toBeNull();
    expect(gpuSplitLine({ gpuSplit: { base: null, ablated: sum(1, 1, [0, 0, 0, 0]) } })).toBeNull();
    expect(gpuSplitLine({ gpuSplit: { base: sum(1, 1, [0, 0, 0, 0]), ablated: null } })).toBeNull();
  });
  it('the analysis stores the split per arm, null (unavailable) on the fake page, which has no timer', async () => {
    const { records, ablations } = await record(FULL_WORLD, ['hud.hidden']);
    const a = analyze(records, ablations, { cycles: CYCLES, seed: 5 });
    expect(a.ablations['hud.hidden'].context.gpuSplit).toEqual({ base: null, ablated: null });
  });
  it('says once, in the terminal summary, that the split is unavailable and why, from the recorder context; silent when it is available', () => {
    const rows = (rc: Record<string, unknown> | undefined) => ({ ablations: { a: { context: { recorderContext: rc } }, b: { context: { recorderContext: rc } } } }) as unknown as Parameters<typeof gpuSplitUnavailableLine>[0];
    expect(gpuSplitUnavailableLine(rows({ gpuSplitTimer: false, gpuSplitWhy: 'no-queryCounterEXT' }))).toBe('  gpu split unavailable (timestamp queries): no-queryCounterEXT');
    expect(gpuSplitUnavailableLine(rows({ gpuSplitTimer: false }))).toBe('  gpu split unavailable (timestamp queries): reason not recorded');
    expect(gpuSplitUnavailableLine(rows({ gpuSplitTimer: true, gpuSplitWhy: 'ok' }))).toBeNull();
    expect(gpuSplitUnavailableLine(rows(undefined))).toBeNull();
    expect(gpuSplitUnavailableLine({ ablations: {} })).toBeNull();
  });
});

describe('lights.total8 (the cost upper bound for retail\'s per-object 8-light pick)', () => {
  const a = ablationByName('lights.total8');
  const pool = { statics: 70, dynamics: 4, loopMsPerLight: 0.05 };
  const observe = async (w: ReturnType<typeof createFakeWorld>): Promise<number> => (await w.page.evaluate(a.control.observe)) as number;
  it('removes work (it is not an addsWork row) and its control is a drop, not a zero', () => {
    expect(a.addsWork).toBeUndefined();
    expect(a.control.expect).toEqual({ kind: 'dropBy', frac: 0.5 });
  });
  it('the control reads the real budget\'s total (78) in base and 8 applied, judges ok, and revert puts the override and the reading back', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, lightPool: pool });
    const base = await observe(w);
    expect(base).toBe(78);
    const info = (await w.page.evaluate(a.apply)) as { was: number | null; totalBefore: number; forced: number };
    expect(info).toMatchObject({ was: null, totalBefore: 78, forced: 8 });
    expect(w.page.win.__ac.datLightBudget.totalOverride).toBe(8);
    const forced = await observe(w);
    expect(forced).toBe(8);
    expect(judgeControl(a.control.expect, [base], [forced]).ok).toBe(true);
    const rev = (await w.page.evaluate(a.revert)) as { restored: boolean };
    expect(rev.restored).toBe(true);
    expect(w.page.win.__ac.datLightBudget.totalOverride).toBeNull();
    expect(await observe(w)).toBe(78);
  });
  it('apply is idempotent and revert hands back an override the page already held', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, lightPool: pool });
    w.page.win.__ac.datLightBudget.totalOverride = 20;
    await w.page.evaluate(a.apply);
    await w.page.evaluate(a.apply);
    await w.page.evaluate(a.revert);
    expect(w.page.win.__ac.datLightBudget.totalOverride).toBe(20);
  });
  it('a page whose budget has no totalOverride refuses at apply, naming the missing hook', async () => {
    const w = createFakeWorld(FULL_WORLD);
    delete w.page.win.__ac.datLightBudget.totalOverride;
    await expect(w.page.evaluate(a.apply)).rejects.toThrow(/datLightBudget\.totalOverride is missing/);
  });
  it('end to end: the row measures the loop it removes (57 evaluated lights at loopMsPerLight, in the render phase: 64 enabled + the viewer light before, 8 after; the fillers are skipped)', async () => {
    const { records, ablations } = await record({ ...FULL_WORLD, lightPool: pool }, ['lights.total8'], CYCLES);
    const an = analyze(records, ablations, { cycles: CYCLES, seed: 7 });
    const row = an.ablations['lights.total8'];
    expect(row.refused).toBe(false);
    expect(row.work!.deltaMs).toBeCloseTo(-pool.loopMsPerLight * (65 - 8), 1);
    expect(row.work!.ci95[1]).toBeLessThan(0);
    expect(row.phases!.render.deltaMs).toBeCloseTo(-pool.loopMsPerLight * 57, 1);
    expect(row.phases!.anim.verdict).toBe('neutral');
  });
});

describe('lights.filler.skip.off (the saving of skipping the zero-intensity filler lights in the light loop)', () => {
  const a = ablationByName('lights.filler.skip.off');
  const pool = { statics: 70, dynamics: 4, loopMsPerLight: 0.05 };
  const observe = async (w: ReturnType<typeof createFakeWorld>): Promise<number> => (await w.page.evaluate(a.control.observe)) as number;
  it('adds work (it puts the pre-skip loop back), so its delta is the saving, and its control is a zero', () => {
    expect(a.addsWork).toBe(true);
    expect(a.control.expect).toEqual({ kind: 'zero' });
  });
  it('the control reads the 13 skipped fillers in base and 0 applied, judges ok, and revert puts the switch and the reading back', async () => {
    const w = createFakeWorld({ ...FULL_WORLD, lightPool: pool, lights: { weapons: 2, setup: 3 } });
    try {
      const base = await observe(w);
      expect(base).toBe(78 - 65);
      const info = (await w.page.evaluate(a.apply)) as { switched: string[] };
      expect(info.switched).toEqual(['fillerSkip']);
      const off = await observe(w);
      expect(off).toBe(0);
      expect(judgeControl(a.control.expect, [base], [off]).ok).toBe(true);
      expect(w.page.win.__ac.datLightBudget.census().total).toBe(78); // the count three.js keys programs on is untouched
      const rev = (await w.page.evaluate(a.revert)) as { restored: boolean };
      expect(rev.restored).toBe(true);
      expect(await observe(w)).toBe(base);
    } finally { setFillerSkipEnabled(true); }
  });
  it('end to end: the row measures the saving (13 skipped fillers at loopMsPerLight, in the render phase)', async () => {
    try {
      const { records, ablations } = await record({ ...FULL_WORLD, lightPool: pool, lights: { weapons: 2, setup: 3 } }, ['lights.filler.skip.off'], CYCLES);
      const an = analyze(records, ablations, { cycles: CYCLES, seed: 7 });
      const row = an.ablations['lights.filler.skip.off'];
      expect(row.refused).toBe(false);
      expect(row.phases!.render.deltaMs).toBeCloseTo(pool.loopMsPerLight * 13, 1);
      expect(row.work!.ci95[0]).toBeGreaterThan(0);
    } finally { setFillerSkipEnabled(true); }
  });
});
