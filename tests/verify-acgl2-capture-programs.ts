/**
 * Programs that capture (`ProgramSource.feedback`): their transform feedback varyings are program state read by the link, so every path that links must set them between
 * attachShader and linkProgram (the program set with and without the link queue, the program bank, the real-GLSL compile page), and the bank must tell two programs of equal
 * text and different varyings apart.
 */
import { describe, expect, it, vi } from 'vitest';
import { readCapabilities } from '../packages/acgl2/src/index.js';
import { peekLinkQueue } from '../packages/acgl2/src/gl/LinkQueue.js';
import { programBankFor } from '../packages/acgl2/src/gl/ProgramBank.js';
import { LOOK_GRADE, LOOK_PLAIN, LOOK_VIVID, ProgramSet, lookCopy } from '../packages/acgl2/src/gl/ProgramSet.js';
import { programPlanSteps, type ProgramBankSpec, type ProgramPlanInput } from '../packages/acgl2/src/programPlan.js';
import { programSources, type ProgramName, type ProgramSource, type ShaderParams } from '../packages/acgl2/src/shaders/index.js';
import { buildCompilePage } from '../tools/lib/glsl-check.ts';
import { glslProgram } from '../tools/lib/glsl-check-acgl2.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { fakeContext, type FakeContext } from './_harness/earlyProgramsRig.ts';

/** No shipped source captures yet: while `names` is set, `programSources` hands out `land` with them, so the plan can be driven over a capture source. */
const capture = vi.hoisted(() => ({ names: null as readonly string[] | null }));
vi.mock('../packages/acgl2/src/shaders/index.js', async (original) => {
  const real = await original<typeof import('../packages/acgl2/src/shaders/index.js')>();
  return { ...real, programSources: (p: ShaderParams) => real.programSources(p).map((s) => (capture.names !== null && s.name === 'land' ? { ...s, feedback: capture.names } : s)) };
});

const NAMES = ['o_a0', 'o_a1'];
const source = (feedback?: readonly string[]): ProgramSource => ({
  name: 'grassPlace' as ProgramName, vertex: '#version 300 es\nvoid main() {}', fragment: '#version 300 es\nvoid main() {}', ...(feedback ? { feedback } : {}),
});
const spec = (feedback?: readonly string[]): ProgramBankSpec => ({ kind: 'scene', ...source(feedback) });

type Fake = ReturnType<typeof createFakeGl>;
const LINK_CALLS = ['attachShader', 'transformFeedbackVaryings', 'linkProgram'];
const linkCalls = (fake: Fake, from = 0) => fake.log.slice(from).filter((c) => LINK_CALLS.includes(c.name));
const interleaved = (fake: Fake): number => (fake.gl as unknown as { INTERLEAVED_ATTRIBS: number }).INTERLEAVED_ATTRIBS;

async function build(mode: 'queued' | 'parallel', src: ProgramSource) {
  const x = fakeContext(mode);
  const caps = readCapabilities(x.fake.gl);
  const from = x.fake.log.length;
  const set = new ProgramSet(x.fake.gl, caps, [src], { links: mode === 'queued' ? peekLinkQueue(x.fake.gl) : null });
  await x.c.run(5000);
  expect(set.finish()).toBeNull();
  return { x, set, calls: linkCalls(x.fake, from) };
}

describe('ProgramSet links a capture program with its varyings', () => {
  for (const mode of ['parallel', 'queued'] as const) {
    it(`attach, attach, varyings, link (${mode})`, async () => {
      const r = await build(mode, source(NAMES));
      expect(r.calls.map((c) => c.name)).toEqual(['attachShader', 'attachShader', 'transformFeedbackVaryings', 'linkProgram']);
      expect(r.calls[2]!.args).toEqual([r.set.get('grassPlace').handle, NAMES, interleaved(r.x.fake)]);
    });

    it(`no call without feedback (${mode})`, async () => {
      const r = await build(mode, source());
      expect(r.calls.map((c) => c.name)).toEqual(['attachShader', 'attachShader', 'linkProgram']);
    });
  }

  it('a look copy keeps the names', () => {
    const params: ShaderParams = { partsPerRow: 256, surfacesPerRow: 512, multiDraw: false };
    const mesh: ProgramSource = { ...programSources(params).find((s) => s.name === 'mesh')!, feedback: NAMES };
    for (const look of [LOOK_PLAIN, LOOK_GRADE, LOOK_VIVID] as const) expect(lookCopy(mesh, look).feedback).toEqual(NAMES);
  });
});

describe('ProgramBank keys a capture program by its varyings', () => {
  const other = ['o_a1', 'o_a0'];
  async function banked(...specs: ProgramBankSpec[]) {
    const x: FakeContext = fakeContext('queued');
    const bank = programBankFor(x.fake.gl);
    for (const s of specs) bank.add(s);
    await x.c.run(5000);
    return { x, bank };
  }
  const varyingsOf = (fake: Fake, program: unknown): unknown => fake.log.find((c) => c.name === 'transformFeedbackVaryings' && c.args[0] === program)?.args[1];

  it('equal text, different lists: two programs, each linked with its own, each claimed by its own', async () => {
    const { x, bank } = await banked(spec(NAMES), spec(other), spec());
    expect(bank.size).toBe(3);
    expect(linkCalls(x.fake).map((c) => c.name).filter((n) => n === 'linkProgram').length).toBe(3);
    const b = bank.claim(source(other), null)!, a = bank.claim(source(NAMES), null)!, plain = bank.claim(source(), null)!;
    expect(new Set([a.program, b.program, plain.program]).size).toBe(3);
    expect(varyingsOf(x.fake, a.program)).toEqual(NAMES);
    expect(varyingsOf(x.fake, b.program)).toEqual(other);
    expect(varyingsOf(x.fake, plain.program)).toBeUndefined();
    const order = linkCalls(x.fake).filter((c) => c.args[0] === a.program).map((c) => c.name);
    expect(order).toEqual(['attachShader', 'attachShader', 'transformFeedbackVaryings', 'linkProgram']);
  });

  it('a claim never returns the program with the other list', async () => {
    const { bank } = await banked(spec(NAMES));
    expect(bank.claim(source(other), null)).toBeNull();
    expect(bank.claim(source(), null)).toBeNull();
    expect(bank.size).toBe(1);
    expect(bank.claim(source(NAMES), null)).not.toBeNull();
  });

  it('a program without feedback is not handed to a capture source', async () => {
    const { bank } = await banked(spec());
    expect(bank.claim(source(NAMES), null)).toBeNull();
    expect(bank.claim(source(), null)).not.toBeNull();
  });
});

describe('the plan and the compile check carry the names', () => {
  it('programPlanSteps passes feedback through', () => {
    const input: ProgramPlanInput = {
      features: { sway: false, detailFade: false, softGlow: false, water: 0, grass: null, godRays: false },
      look: 'none', oneCopy: true, params: { partsPerRow: 256, surfacesPerRow: 512, multiDraw: false }, multiDraw: false, queued: true,
    };
    let planned: ProgramBankSpec[];
    capture.names = NAMES;
    try { planned = programPlanSteps(input)[0]!(); } finally { capture.names = null; }
    expect(planned.find((s) => s.name === 'land')!.feedback).toEqual(NAMES);
    expect('feedback' in planned.find((s) => s.name === 'mesh')!).toBe(false);
  });

  it('the provider keeps the names', () => {
    expect(glslProgram('acgl2/x', source(NAMES)).feedback).toEqual(NAMES);
    expect('feedback' in glslProgram('acgl2/x', source())).toBe(false);
  });

  it('the compile page sets them before it links', () => {
    const html = buildCompilePage([{ name: 'capture', vertex: 'v', fragment: 'f', feedback: NAMES }, { name: 'plain', vertex: 'v', fragment: 'f' }]);
    const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
    const fake = createFakeGl();
    const document = { createElement: () => ({ getContext: () => fake.gl }), getElementById: () => ({ textContent: '' }) };
    new Function('document', script)(document);
    const calls = linkCalls(fake);
    expect(calls.map((c) => c.name)).toEqual(['attachShader', 'attachShader', 'transformFeedbackVaryings', 'linkProgram', 'attachShader', 'attachShader', 'linkProgram']);
    expect(calls[2]!.args.slice(1)).toEqual([NAMES, interleaved(fake)]);
  });
});
