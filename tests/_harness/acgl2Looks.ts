/**
 * Which colour look each acgl2 program on the fake GL is (0 plain, 1 grade twin, 2 vivid twin), which look a Frame block asks for, and per-program control of its link: held (parallel
 * compile still running) or failing. Reads only what the fake GL recorded, so it says what was compiled, not what the code meant.
 */
import { FRAME_OFFSET, FRAME_FLOATS } from '../../packages/acgl2/src/gl/Ubo.js';
import { hasGradeTwin, gradeTwinFragment, gradeTwinVivid } from '../../packages/acgl2/src/shaders/gradeInline.js';
import type { ProgramSource } from '../../packages/acgl2/src/shaders/index.js';
import type { ProgramSet } from '../../packages/acgl2/src/gl/ProgramSet.js';
import type { Acgl2 } from '../../packages/acgl2/src/index.js';
import type { createFakeGl } from './acgl2FakeGl.ts';

type Fake = ReturnType<typeof createFakeGl>;
type SourcePredicate = (vertex: string, fragment: string) => boolean;

export const COMPLETION = 0x91b1;

export interface Tamper {
  /** Programs whose link is reported as still running. */
  hold: SourcePredicate | null;
  /** Programs whose link fails. */
  fail: SourcePredicate | null;
}

/** Wrap the fake's link queries. Install it before the programs it has to know about are made (right after `createFakeGl`). */
export function tamper(fake: Fake): Tamper {
  const t: Tamper = { hold: null, fail: null };
  const gl = fake.gl as unknown as Record<string, (...a: unknown[]) => unknown>;
  const source = new Map<unknown, string>(), shaders = new Map<unknown, unknown[]>();
  const { shaderSource, attachShader, getProgramParameter } = gl;
  const LINK = (fake.gl as unknown as { LINK_STATUS: number }).LINK_STATUS;
  const test = (p: unknown, pred: SourcePredicate): boolean => { const l = shaders.get(p) ?? []; return pred(source.get(l[0]) ?? '', source.get(l[1]) ?? ''); };
  gl.shaderSource = (sh, src) => { source.set(sh, String(src)); return shaderSource.call(fake.gl, sh, src); };
  gl.attachShader = (pr, sh) => { const l = shaders.get(pr) ?? []; l.push(sh); shaders.set(pr, l); return attachShader.call(fake.gl, pr, sh); };
  gl.getProgramParameter = (pr, pname) => {
    if (pname === COMPLETION && t.hold !== null && test(pr, t.hold)) return false;
    const real = getProgramParameter.call(fake.gl, pr, pname);
    return pname === LINK && t.fail !== null && test(pr, t.fail) ? false : real;
  };
  return t;
}

export const lookOfText = (fragment: string): 0 | 1 | 2 => (fragment.includes('acGradeSelect(') ? 2 : fragment.includes('void acBaseMain()') ? 1 : 0);

/** The vertex and fragment text of a program, from the fake's log. */
export function programText(fake: Fake, handle: unknown): [string, string] {
  const shaders = fake.log.filter((c) => c.name === 'attachShader' && c.args[0] === handle).map((c) => c.args[1]);
  const out = shaders.map((sh) => String(fake.log.filter((c) => c.name === 'shaderSource' && c.args[0] === sh).at(-1)!.args[1]));
  return [out[0], out[1]];
}
export const lookOfProgram = (fake: Fake, handle: unknown): 0 | 1 | 2 => lookOfText(programText(fake, handle)[1]);

/** The source text of `src` at `look`, as one key. */
export function keyOf(src: ProgramSource, look: 0 | 1 | 2): string {
  const s = look === 0 ? src : look === 1 ? { ...src, fragment: gradeTwinFragment(src.fragment) } : { ...src, ...gradeTwinVivid(src) };
  return `${s.vertex}\n----\n${s.fragment}`;
}
/** A predicate true for the given programs at the given looks. */
export function copiesOf(sources: ProgramSource[], looks: Array<0 | 1 | 2>): SourcePredicate {
  const keys = new Set<string>();
  for (const s of sources) for (const l of looks) if (l === 0 || hasGradeTwin(s.name)) keys.add(keyOf(s, l));
  return (v, f) => keys.has(`${v}\n----\n${f}`);
}

/** For each of `sources`, the looks of every link the fake saw of it, in order. */
export function linksByName(fake: Fake, sources: ProgramSource[], from = 0): Map<string, number[]> {
  const byKey = new Map<string, { name: string; look: number }>();
  for (const s of sources) for (const l of [0, 1, 2] as const) if (l === 0 || hasGradeTwin(s.name)) byKey.set(keyOf(s, l), { name: s.name, look: l });
  const out = new Map<string, number[]>(sources.map((s) => [s.name, []]));
  for (const c of fake.log.slice(from)) {
    if (c.name !== 'linkProgram') continue;
    const hit = byKey.get(programText(fake, c.args[0]).join('\n----\n'));
    if (hit) out.get(hit.name)!.push(hit.look);
  }
  return out;
}

export const setsOf = (a: Acgl2): ProgramSet[] => (a as unknown as { gradeSets(): ReadonlyArray<ProgramSet | null> }).gradeSets().filter((s): s is ProgramSet => s !== null);

/** The looks of every graded program the live sets have bound, as `set:name:look` rows. */
export function boundLooks(fake: Fake, a: Acgl2): Array<{ set: number; name: string; look: number }> {
  const out: Array<{ set: number; name: string; look: number }> = [];
  setsOf(a).forEach((s, i) => { for (const [name, p] of s.programs) if (hasGradeTwin(name)) out.push({ set: i, name, look: lookOfProgram(fake, p.handle) }); });
  return out;
}

/** The look the world's Frame block asks the programs for: no picture size = none, else the vivid flag. */
export function frameLook(fake: Fake, a: Acgl2): 0 | 1 | 2 {
  const b = fake.bufferBytes(a.ubos!.frameBuffer)!;
  const f = new Float32Array(b.buffer, b.byteOffset, FRAME_FLOATS);
  return f[FRAME_OFFSET.gradeWidth] < 1 ? 0 : f[FRAME_OFFSET.gradeA + 3] > 0.5 ? 2 : 1;
}

/** The programs that would draw BELOW the Frame block's look (a frame mixing looks has some): empty is right. */
export function below(fake: Fake, a: Acgl2): string[] {
  const want = frameLook(fake, a);
  return boundLooks(fake, a).filter((r) => r.look < want).map((r) => `${r.name}@${r.look} under ${want}`);
}
