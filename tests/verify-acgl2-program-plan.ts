/**
 * The guard against the program plan (acgl2 `programPlan`, what the front door links ahead) and the instance drifting apart: for each graphics preset the plan's texts are
 * exactly the texts an `Acgl2` with those settings links, with the link queue and with parallel compile. The settings are read as the door reads them
 * (`earlyProgramsInput` over a stored choice).
 */
import { describe, expect, it } from 'vitest';
import * as core from '../packages/acgl2/src/index.js';
import { programPlan, readCapabilities, linkCostOf } from '../packages/acgl2/src/index.js';
import { earlyProgramsInput, type EarlyProgramsDeps } from '../packages/renderer/src/dreamweave/acgl2/earlyPrograms.ts';
import { TIER_ROWS } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { fakeContext, linkedTexts, specText, storageWith, takeOver } from './_harness/earlyProgramsRig.ts';

const PRESETS: GfxPreset[] = ['classic', 'low', 'medium', 'high'];
const deps = (preset: GfxPreset, oneCopy: boolean, search = ''): EarlyProgramsDeps => ({
  renderer: null, door: { inCharge: () => true, state: () => 'door' }, search, softwareGpu: false, farSceneryRow: TIER_ROWS[preset].farScenery, noRender: false, urlLogin: false, fastBoot: false, ac1999World: false,
  oneCopyOn: () => oneCopy, particleRecords: () => true, storage: storageWith(preset),
});

async function compare(preset: GfxPreset, mode: 'queued' | 'parallel', oneCopy = true, search = '') {
  const x = fakeContext(mode);
  const input = earlyProgramsInput(deps(preset, oneCopy, search), core, x.fake.gl, readCapabilities(x.fake.gl));
  const plan = programPlan(input);
  const a = await takeOver(x, preset, input);
  expect(a.coreReady).toBe(true);
  expect(a.readiness().programsReady).toBe(true);
  return { plan, planned: plan.map(specText).sort(), linked: linkedTexts(x).sort(), a };
}

describe('the program plan is what the instance links', () => {
  for (const mode of ['queued', 'parallel'] as const) {
    for (const preset of PRESETS) {
      it(`${preset}, ${mode}`, async () => {
        const r = await compare(preset, mode);
        expect(new Set(r.planned).size).toBe(r.planned.length);
        expect(r.linked.filter((t) => !r.planned.includes(t)).length, 'linked by the instance, not planned').toBe(0);
        expect(r.planned.filter((t) => !r.linked.includes(t)).length, 'planned, never linked by the instance').toBe(0);
        expect(r.linked).toEqual(r.planned);
        console.log(`[program plan] ${preset} ${mode}: ${r.plan.length} programs (${r.plan.filter((s) => s.kind === 'post').length} post)`);
      });
    }
  }

  it('?onecopy=0 on High: the plain, grade and vivid copies', async () => {
    const r = await compare('high', 'parallel', false); // without the queue: its sky probe and the raised copies would be in flight together in this rig
    expect(r.linked).toEqual(r.planned);
    console.log(`[program plan] high onecopy=0 parallel: ${r.plan.length} programs`);
  });

  it('High with far scenery (?acgl2far=1)', async () => {
    const r = await compare('high', 'queued', true, '?acgl2far=1');
    expect(r.linked).toEqual(r.planned);
    expect(r.plan.filter((s) => s.name.startsWith('far')).length).toBe(3);
  });

  it('the rain drops: with every preset but Classic; ?acgl2rain= forces them either way', async () => {
    const rain = async (preset: GfxPreset, search = ''): Promise<number> => {
      const r = await compare(preset, 'queued', true, search);
      expect(r.linked).toEqual(r.planned);
      return r.plan.filter((s) => s.name.startsWith('rain')).length;
    };
    for (const p of ['low', 'medium', 'high'] as const) expect(await rain(p), p).toBe(1);
    expect(await rain('classic')).toBe(0);
    expect(await rain('classic', '?acgl2rain=1')).toBe(1);
    expect(await rain('high', '?acgl2rain=0')).toBe(0);
  });

  it('is ordered longest first by the cost table', () => {
    const x = fakeContext('queued');
    const costs = programPlan(earlyProgramsInput(deps('high', true), core, x.fake.gl, readCapabilities(x.fake.gl))).map((s) => linkCostOf(s.name));
    expect(costs).toEqual([...costs].sort((a, b) => b - a));
    expect(costs[0]).toBeGreaterThan(costs[costs.length - 1]!);
  });
});
