/**
 * The world's programs started at the front door (dreamweave/acgl2/earlyPrograms.ts, acgl2 gl/ProgramBank.ts): the paths that start nothing, what the instance built after
 * Play claims, Play pressed in the middle, changed settings, a lost context, a hidden tab, parallel compile, and what nobody claimed. The fake GL's link model throws on
 * any question asked while a link is unfinished; every timer and the clock are the test's own.
 */
import { describe, expect, it } from 'vitest';
import * as core from '../packages/acgl2/src/index.js';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, linkCostOf, peekProgramBank, peekLinkQueue, programBankFor, programPlan, readCapabilities } from '../packages/acgl2/src/index.js';
import { EARLY_PROGRAMS_SLICE_MS, earlyProgramsInput, earlyProgramsRefusal, startEarlyPrograms, type EarlyProgramsDeps } from '../packages/renderer/src/dreamweave/acgl2/earlyPrograms.ts';
import { TIER_ROWS } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import type { HandoffPhase } from '../packages/renderer/src/dreamweave/frontdoor/handoff.ts';
import { fakeContext, frames, linkedTexts, specText, storageWith, takeOver, type FakeContext } from './_harness/earlyProgramsRig.ts';

function door(x: FakeContext, preset: GfxPreset = 'high', over: Partial<EarlyProgramsDeps> = {}) {
  const state: { phase: HandoffPhase; charge: boolean; loads: number } = { phase: 'door', charge: true, loads: 0 };
  const canvas = new EventTarget();
  const deps: EarlyProgramsDeps = {
    renderer: { getContext: () => x.fake.gl, domElement: canvas },
    door: { inCharge: () => state.charge, state: () => state.phase },
    search: '', softwareGpu: false, farSceneryRow: TIER_ROWS[preset].farScenery, noRender: false, urlLogin: false, fastBoot: false, ac1999World: false,
    switchOn: () => true, linkQueueOn: () => true, oneCopyOn: () => true, particleRecords: () => true, storage: storageWith(preset), timers: x.c.timers,
    load: async () => { state.loads++; return core; },
    ...over,
  };
  const input = () => earlyProgramsInput(deps, core, x.fake.gl, readCapabilities(x.fake.gl));
  return { state, canvas, deps, input, start: () => startEarlyPrograms(deps) };
}

const names = (x: FakeContext, plan: ReturnType<typeof programPlan>, from = 0): string[] => {
  const by = new Map(plan.map((s) => [specText(s), s.name]));
  return linkedTexts(x, from).map((t) => by.get(t) ?? '?');
};

describe('pages that start nothing', () => {
  const cases: Array<[string, (d: ReturnType<typeof door>) => Partial<EarlyProgramsDeps>]> = [
    ['switched off', () => ({ switchOn: () => false })],
    ['no link queue', () => ({ linkQueueOn: () => false })],
    ['URL login', () => ({ urlLogin: true })],
    ['URL login', () => ({ fastBoot: true })],
    ['no front door', (d) => { d.state.charge = false; return {}; }],
    ['no-draw mode', () => ({ noRender: true })],
    ['software renderer', () => ({ softwareGpu: true })],
    ['1999-era world', () => ({ ac1999World: true })],
    ['no renderer', () => ({ renderer: null })],
  ];
  it.each(cases)('%s', async (why, over) => {
    const x = fakeContext('queued');
    const d = door(x);
    const deps = { ...d.deps, ...over(d) };
    expect(earlyProgramsRefusal(deps)).toBe(why);
    const from = x.fake.log.length;
    expect(startEarlyPrograms(deps)).toBeNull();
    await x.c.run(10000);
    expect(d.state.loads).toBe(0);
    expect(x.fake.log.length).toBe(from);
    expect(peekProgramBank(x.fake.gl)).toBeNull();
  });
});

describe('Distant Trees', () => {
  it('a saved box links the far tree programs early; unticked, or under Classic, they are not in the plan', () => {
    const x = fakeContext('queued');
    const far = (preset: GfxPreset, farSceneryRow: unknown) => door(x, preset, { farSceneryRow }).input().features.farScenery === true;
    expect(door(x, 'high').input().features.farScenery).toBe(true); // High's own row
    expect([far('high', false), far('medium', true), far('classic', true), far('high', undefined)]).toEqual([false, true, false, false]);
  });
});

describe('at the door, without parallel compile', () => {
  it('links the whole plan one at a time, longest first, and the instance built after Play links nothing more', async () => {
    const x = fakeContext('queued');
    const d = door(x);
    const plan = programPlan(d.input());
    let worst = 0;
    const run = d.start()!;
    await x.c.run(60000, { each: () => { worst = Math.max(worst, x.fake.linksInFlight()); } });
    await run.done;
    const costs = names(x, plan).map(linkCostOf);
    expect(costs.length).toBe(plan.length);
    expect(costs).toEqual([...costs].sort((a, b) => b - a));
    expect(names(x, plan)[0]).toBe('landWater2');
    expect(worst).toBeGreaterThan(0);
    const bank = peekProgramBank(x.fake.gl)!;
    expect(bank.size).toBe(plan.length);

    d.state.phase = 'world';
    const from = x.fake.log.length;
    const a = await takeOver(x, 'high', d.input());
    expect(x.fake.violations.slice(0, 1).join()).toBe('');
    expect(linkedTexts(x, from)).toEqual([]);
    expect(bank.claims).toBe(plan.length);
    expect(bank.size).toBe(0);
    expect(a.coreReady).toBe(true);
    expect(a.readiness().programsReady).toBe(true);
    expect(a.standardPipelines()).not.toBeNull();
    // Logout and Play again: the instance lives for the page.
    bank.dispose();
    a.prepare(d.input().features);
    frames(x, a, 'high', d.input())();
    expect(linkedTexts(x, from)).toEqual([]);
    expect(x.fake.violations.slice(0, 1).join()).toBe('');
  });

  it('Play pressed in the middle: the link under way is kept, the tunnel\'s program goes next, and every program links once', async () => {
    const x = fakeContext('queued');
    const d = door(x);
    const plan = programPlan(d.input());
    d.start();
    await x.c.run(10000, { stop: () => names(x, plan).length === 2 });
    const queue = peekLinkQueue(x.fake.gl)!;
    expect(queue.inFlight).toBe(true);
    expect(names(x, plan)).not.toContain('mesh');
    d.state.phase = 'pending';
    await x.c.run(10000, { stop: () => names(x, plan).length === 3 });
    expect(names(x, plan)[2]).toBe('mesh');
    expect(x.fake.deleted('program').length).toBe(0);
    // install.ts `build`: it waits for the link on its way, then constructs while the rest of the bank still queues.
    expect(queue.inFlight).toBe(true);
    let built: Promise<Acgl2> | null = null;
    queue.whenQuiet(() => { d.state.phase = 'connecting'; built = takeOver(x, 'high', d.input()); });
    await x.c.run(200, { stop: () => built !== null });
    const a = await built!;
    expect(x.fake.violations.slice(0, 1).join()).toBe('');
    expect(linkedTexts(x).sort()).toEqual(plan.map(specText).sort());
    expect(a.coreReady).toBe(true);
    expect(a.readiness().programsReady).toBe(true);
  });

  it('settings changed between the door and the world: only the difference is compiled, and the wrong guesses are deleted', async () => {
    const x = fakeContext('queued');
    const d = door(x, 'medium');
    const medium = programPlan(d.input());
    d.start();
    await x.c.run(60000);
    const from = x.fake.log.length;
    d.state.phase = 'world';
    const highInput = door(x, 'high').input();
    const high = programPlan(highInput);
    const a = await takeOver(x, 'high', highInput);
    const had = new Set(medium.map(specText));
    expect(linkedTexts(x, from).sort()).toEqual(high.map(specText).filter((t) => !had.has(t)).sort());
    expect(linkedTexts(x, from).length).toBeGreaterThan(0);
    expect(x.fake.violations.slice(0, 1).join()).toBe('');
    expect(a.readiness().programsReady).toBe(true);
    // Medium's programs High does not draw: nobody claimed them.
    const bank = peekProgramBank(x.fake.gl)!;
    const wanted = new Set(high.map(specText));
    const unclaimed = medium.filter((s) => !wanted.has(specText(s))).length;
    expect(bank.size).toBe(unclaimed);
    const deleted = x.fake.deleted('program').length;
    bank.dispose();
    expect(x.fake.deleted('program').length - deleted).toBe(unclaimed);
    expect(bank.size).toBe(0);
    frames(x, a, 'high', highInput)();
    expect(x.fake.violations.slice(0, 1).join()).toBe('');
  });

  it('dropping the bank takes back every program nobody claimed, linked or still waiting, and links no more', async () => {
    const x = fakeContext('queued');
    const d = door(x);
    const plan = programPlan(d.input());
    d.start();
    await x.c.run(10000, { stop: () => names(x, plan).length === 3 });
    const bank = peekProgramBank(x.fake.gl)!;
    bank.dispose();
    await x.c.run(60000);
    expect(linkedTexts(x).length).toBe(3);
    expect(x.fake.deleted('program').length).toBe(3);
    expect(peekLinkQueue(x.fake.gl)!.busy).toBe(false);
    expect(x.fake.violations.slice(0, 1).join()).toBe('');
  });

  it('the context lost at the door: the bank is cleared without a GL call, and a restore starts it again', async () => {
    const x = fakeContext('queued');
    const d = door(x);
    const plan = programPlan(d.input());
    d.start();
    await x.c.run(10000, { stop: () => names(x, plan).length === 3 });
    const bank = peekProgramBank(x.fake.gl)!;
    const calls = x.fake.log.length;
    d.canvas.dispatchEvent(new Event('webglcontextlost'));
    x.fake.loseLinks();
    expect(x.fake.log.length).toBe(calls);
    expect(bank.size).toBe(0);
    expect(peekLinkQueue(x.fake.gl)!.busy).toBe(false);
    d.canvas.dispatchEvent(new Event('webglcontextrestored'));
    const from = x.fake.log.length;
    await x.c.run(60000);
    expect(linkedTexts(x, from).sort()).toEqual(plan.map(specText).sort());
    expect(bank.size).toBe(plan.length);
    expect(x.fake.violations.slice(0, 1).join()).toBe('');
  });

  it('a restore once the engine has the login, or after the first world frame, starts nothing', async () => {
    for (const after of ['world', 'drawn'] as const) {
      const x = fakeContext('queued');
      const d = door(x);
      d.start();
      await x.c.run(60000);
      if (after === 'world') d.state.phase = 'world'; else peekProgramBank(x.fake.gl)!.dispose();
      d.canvas.dispatchEvent(new Event('webglcontextlost'));
      x.fake.loseLinks();
      d.canvas.dispatchEvent(new Event('webglcontextrestored'));
      const from = x.fake.log.length;
      await x.c.run(60000);
      expect(linkedTexts(x, from), after).toEqual([]);
    }
  });

  it('a hidden tab (timers once a second) still gets there', async () => {
    const x = fakeContext('queued');
    const d = door(x);
    const plan = programPlan(d.input());
    d.start();
    await x.c.run(300000, { throttle: 1000 });
    expect(linkedTexts(x).length).toBe(plan.length);
    expect(x.fake.violations.slice(0, 1).join()).toBe('');
  });

  it('a program that fails to link at the door fails the same way in the instance, which holds nothing back', async () => {
    const x = fakeContext('queued', { failLinkContaining: 'u_waSkyCube' });
    const d = door(x);
    const warns: string[] = []; const w = console.warn; console.warn = (...m: unknown[]) => { warns.push(m.map(String).join(' ')); };
    try {
      d.start();
      await x.c.run(60000);
      d.state.phase = 'world';
      const a = await takeOver(x, 'high', d.input());
      expect(a.coreReady).toBe(true);
      expect(a.readiness().programsReady).toBe(true);
      expect(a.water2ProgramFailure).toContain('failed to link');
      expect(x.fake.violations.slice(0, 1).join()).toBe('');
    } finally { console.warn = w; }
  });

  it('a base program that fails at the door reaches the core listener as a failure', async () => {
    const x = fakeContext('queued', { failLinkContaining: 'u_cells' });
    const d = door(x);
    d.start();
    await x.c.run(60000);
    d.state.phase = 'world';
    let why: string | null | undefined;
    const a = new Acgl2({ gl: x.fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, linkQueue: true, look: d.input().look, particleRecords: true });
    a.onCoreReady((f) => { why = f; });
    await x.c.run(60000);
    expect(typeof why).toBe('string');
    expect(a.coreReady).toBe(false);
    expect(x.fake.violations.slice(0, 1).join()).toBe('');
  });

  it('building the plan hands the page back once a task has had its slice', async () => {
    const x = fakeContext('queued');
    let at = 0, yields = 0;
    // Each reading of the clock is a slice later than the last: every step of the plan has used its task up.
    const d = door(x, 'high', { timers: { now: () => (at += EARLY_PROGRAMS_SLICE_MS + 1), set: (fn, ms) => { yields++; return x.c.timers.set(fn, ms); } } });
    const steps = core.programPlanSteps(d.input()).length;
    d.start();
    await x.c.run(60000);
    expect(steps).toBeGreaterThan(5);
    expect(yields).toBeGreaterThanOrEqual(steps);
    expect(peekProgramBank(x.fake.gl)!.size).toBe(programPlan(d.input()).length);
  });
});

describe('the front door preview, a viewport instance on its own context', () => {
  it('takes nothing from the game context\'s bank and has no bank of its own', async () => {
    const x = fakeContext('queued');
    const d = door(x);
    const plan = programPlan(d.input());
    d.start();
    await x.c.run(60000);
    const bank = peekProgramBank(x.fake.gl)!;
    const preview = fakeContext('queued');
    const a = new Acgl2({ gl: preview.fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS, family: 'viewport', linkQueue: true });
    await preview.c.run(60000);
    a.prepare(d.input().features);
    await preview.c.run(60000);
    expect(a.coreReady).toBe(true);
    expect(linkedTexts(preview).length).toBe(3); // mesh, particle, marker
    expect(peekProgramBank(preview.fake.gl)).toBeNull();
    expect([bank.size, bank.claims]).toEqual([plan.length, 0]);
    expect(preview.fake.violations.slice(0, 1).join()).toBe('');
  });
});

describe('at the door, with parallel compile', () => {
  it('every link goes out at the door and the instance claims them all', async () => {
    const x = fakeContext('parallel');
    const d = door(x);
    const plan = programPlan(d.input());
    d.start();
    await x.c.run(1000);
    expect(linkedTexts(x).sort()).toEqual(plan.map(specText).sort());
    d.state.phase = 'world';
    const from = x.fake.log.length;
    const a = await takeOver(x, 'high', d.input());
    expect(linkedTexts(x, from)).toEqual([]);
    expect(peekProgramBank(x.fake.gl)!.size).toBe(0);
    expect(a.coreReady).toBe(true);
    expect(a.readiness().programsReady).toBe(true);
  });

  it('Play pressed while the links go out in slices: the rest still goes out, and the login moving on ends nothing', async () => {
    const x = fakeContext('parallel');
    let at = 0, sets = 0;
    const d = door(x, 'high', { timers: { now: () => (at += EARLY_PROGRAMS_SLICE_MS + 1), set: (fn, ms) => {
      if (++sets === core.programPlanSteps(d.input()).length + 4) d.state.phase = 'connecting';
      return x.c.timers.set(fn, ms);
    } } });
    const n = programPlan(d.input()).length;
    d.start();
    await x.c.run(1000);
    expect(d.state.phase).toBe('connecting');
    expect(linkedTexts(x).length).toBe(n);
  });

  it('the links are issued in slices while the door is up, and all at once once Play is pressed', async () => {
    for (const phase of ['door', 'pending', 'connecting'] as const) {
      const x = fakeContext('parallel');
      let at = 0, sets = 0;
      const d = door(x, 'high', { timers: { now: () => (at += EARLY_PROGRAMS_SLICE_MS + 1), set: (fn, ms) => { sets++; return x.c.timers.set(fn, ms); } } });
      d.state.phase = phase;
      const n = programPlan(d.input()).length, steps = core.programPlanSteps(d.input()).length;
      d.start();
      await x.c.run(1000);
      expect(linkedTexts(x).length).toBe(n);
      // The first yield, one per plan step, and at the door one per link as well.
      expect(sets, phase).toBe(phase === 'door' ? 1 + steps + n : 1 + steps);
    }
  });
});

describe('a bank link whose job throws', () => {
  const spec = { kind: 'scene' as const, name: 'mesh', vertex: 'void main() { /* v */ }', fragment: 'void main() { /* f */ }' };
  const broken = async (claimed: boolean) => {
    const x = fakeContext('queued');
    const gl = x.fake.gl, create = gl.createProgram.bind(gl);
    gl.createProgram = () => { throw new Error('no program'); };
    const bank = programBankFor(gl);
    bank.add(spec);
    const said: Array<string | null> = [];
    const held = claimed ? bank.claim(spec as never, (e) => said.push(e)) : null;
    const w = console.warn;
    console.warn = () => undefined;
    try { await x.c.run(1000); } finally { console.warn = w; gl.createProgram = create; }
    return { bank, said, held };
  };
  it('unclaimed, it is forgotten, so the set makes its own', async () => {
    const r = await broken(false);
    expect(r.bank.size).toBe(0);
    expect(r.said).toEqual([]);
  });
  it('claimed, its claimer is told why', async () => {
    const r = await broken(true);
    expect(r.held).not.toBeNull();
    expect(r.said).toEqual([expect.stringContaining('no program')]);
  });
});
