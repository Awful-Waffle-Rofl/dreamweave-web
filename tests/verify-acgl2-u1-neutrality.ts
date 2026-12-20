/**
 * U1 pixel neutrality: Classic..High (and every program built without `ShaderParams.linearLight`) are byte-identical to the pre-U1 tree.
 *
 * The expected values are sha256 prefixes (16 hex digits) of every generated shader source, captured by running the generator on the tree BEFORE any U1 edit (origin/main 56a3d6361 plus U0a's
 * preset commits, which touch no shader): the standard, multi-draw, detail-fade, sway, water, water level 2 and grass families, the `linearTex` measurement mode, every grade twin, the
 * gamma grade and the post copy shaders. They are not computed from the current code, so a change to a non-Ultra program, or to a chunk a non-Ultra program shares, fails here with the name of the program.
 * The Ultra family is pinned in the other direction: it differs from the base in exactly the programs the linear path rewrites.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fadeProgramSources, grassProgramSources, GRASS_ALL_PROGRAMS, multiProgramSources, programSources, swayProgramSources, waterLevel2ProgramSources, waterProgramSources } from '../packages/acgl2/src/shaders/index.ts';
import { GRADE_FRAGMENT } from '../packages/acgl2/src/shaders/grade.ts';
import { gradeTwinFragment } from '../packages/acgl2/src/shaders/gradeInline.ts';
import { POST_COPY_DEPTH_FRAGMENT, POST_COPY_FRAGMENT, POST_VERTEX } from '../packages/acgl2/src/post/shaders.ts';
import { GLSL_GRADE_CORE, gradeCoreGlsl, GRADE_SOURCE_RAMP } from '../packages/acgl2/src/shaders/gradeMath.ts';

const h = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);
const P = { partsPerRow: 64, surfacesPerRow: 128 };

const GOLDEN: Record<string, string> = {
  'base:land:v': '5c503aa4d6c3e709',
  'base:land:f': '7c153fc1f6ab2fae',
  'base:mesh:v': '419a09c277847b6d',
  'base:mesh:f': '0feabfd22788ccbf',
  'base:punch:v': '17e3152913dd4726',
  'base:punch:f': '42dc6a2f60f36685',
  'base:shadow:v': '15a2a803e31fc30b',
  'base:shadow:f': '889dd2f0a93066c0',
  'base:cell:v': 'cc2b10c8a6c76107',
  'base:cell:f': 'de1a19f654ceea47',
  'base:particle:v': '9f8bf84f056e97f8',
  'base:particle:f': '967276190475eef5',
  'base:sky:v': '5ef8e2c82a76f43d',
  'base:sky:f': 'd664bb8fec058d51',
  'base:horizon:v': 'cdef6d33c22177a7',
  'base:horizon:f': '1b9865c88692c68a',
  'base:marker:v': '6698ef10f1fd3e4b',
  'base:marker:f': '9928a0c682f7ae06',
  'base:contact:v': 'f59d27daa2029ecf',
  'base:contact:f': 'a03ca70fecf763bc',
  'base:skygrad:v': 'f307d110362b232b',
  'base:skygrad:f': '17f94333d9313c9a',
  'base:veil:v': '8d23ef38d433ccec',
  'base:veil:f': 'e93e95c084031546',
  'base:veilstars:v': '613098d952db626d',
  'base:veilstars:f': 'cc649e4624a08bb7',
  'base-measure:land:v': '5c503aa4d6c3e709',
  'base-measure:land:f': '084311ff670c9646',
  'base-measure:mesh:v': '419a09c277847b6d',
  'base-measure:mesh:f': '58f814c18acf2fa3',
  'base-measure:punch:v': '17e3152913dd4726',
  'base-measure:punch:f': '42dc6a2f60f36685',
  'base-measure:shadow:v': '15a2a803e31fc30b',
  'base-measure:shadow:f': '889dd2f0a93066c0',
  'base-measure:cell:v': 'cc2b10c8a6c76107',
  'base-measure:cell:f': 'b55d2d2e3dc3a8b0',
  'base-measure:particle:v': '9f8bf84f056e97f8',
  'base-measure:particle:f': '373a72c3f8cda265',
  'base-measure:sky:v': '5ef8e2c82a76f43d',
  'base-measure:sky:f': '48a1d4da62339b46',
  'base-measure:horizon:v': 'cdef6d33c22177a7',
  'base-measure:horizon:f': '1b9865c88692c68a',
  'base-measure:marker:v': '6698ef10f1fd3e4b',
  'base-measure:marker:f': '9928a0c682f7ae06',
  'base-measure:contact:v': 'f59d27daa2029ecf',
  'base-measure:contact:f': 'a03ca70fecf763bc',
  'base-measure:skygrad:v': 'f307d110362b232b',
  'base-measure:skygrad:f': '17f94333d9313c9a',
  'base-measure:veil:v': '8d23ef38d433ccec',
  'base-measure:veil:f': 'e93e95c084031546',
  'base-measure:veilstars:v': '613098d952db626d',
  'base-measure:veilstars:f': 'cc649e4624a08bb7',
  'multi:meshMulti:v': '7ce34fd4ea70507f',
  'multi:meshMulti:f': '0feabfd22788ccbf',
  'multi:punchMulti:v': '5266a1ead8ee7635',
  'multi:punchMulti:f': '42dc6a2f60f36685',
  'multi:cellMulti:v': 'c10b92c991894dab',
  'multi:cellMulti:f': 'de1a19f654ceea47',
  'fade:meshFade:v': 'c15ff236a2549ad1',
  'fade:meshFade:f': 'a233c2302ab60d09',
  'fade:cellFade:v': '2246d87fdbb5b74a',
  'fade:cellFade:f': '1b8424b917f7f0b3',
  'fade:meshMultiFade:v': 'b75dde184376a628',
  'fade:meshMultiFade:f': 'a233c2302ab60d09',
  'fade:cellMultiFade:v': '6294304074724567',
  'fade:cellMultiFade:f': '1b8424b917f7f0b3',
  'sway:meshSway:v': 'a1dde3c7af7cb20c',
  'sway:meshSway:f': '0feabfd22788ccbf',
  'sway:shadowSway:v': '596e1345d8f9420d',
  'sway:shadowSway:f': '889dd2f0a93066c0',
  'sway:meshMultiSway:v': '4d5f489bad17c7f7',
  'sway:meshMultiSway:f': '0feabfd22788ccbf',
  'sway:meshFadeSway:v': 'bb7290965361ccd5',
  'sway:meshFadeSway:f': 'a233c2302ab60d09',
  'sway:meshMultiFadeSway:v': '8aceafe871e1ec40',
  'sway:meshMultiFadeSway:f': 'a233c2302ab60d09',
  'water:landWater:v': '5c503aa4d6c3e709',
  'water:landWater:f': '53885db25a7acbd3',
  'water2:landWater2:v': '5c503aa4d6c3e709',
  'water2:landWater2:f': '1f57121c386525e6',
  'grass:grass:v': '47d5b75836e0afb6',
  'grass:grass:f': '29bcd48893e14ec6',
  'grass:grassBlade:v': '0d6dc5f21541e0bc',
  'grass:grassBlade:f': 'c231285b7d2d0006',
  'grass:grassCard:v': '68f9f18c3565c506',
  'grass:grassCard:f': 'f511c4f05c2afa5a',
  'grass:grassShell:v': '17e84e3dc7b88f73',
  'grass:grassShell:f': '519b9ba339ecaa8d',
  'twin:land': '717363fd5374d92b',
  'twin:mesh': 'ad8cb06c9be652f3',
  'twin:punch': '731bdce9f40c0131',
  'twin:shadow': '4cab7ca6d4cc4bb8',
  'twin:cell': '2753632b97b9b4ab',
  'twin:particle': '5cf05c664d5b1ea8',
  'twin:sky': 'edd38fa3b8137b0f',
  'twin:horizon': 'e510e16f522c8b30',
  'twin:marker': '5c8a65054961eddb',
  'twin:contact': '689dd29abe3abe3a',
  'twin:skygrad': '90ea03b3d1ee0728',
  'twin:veil': 'afcf660fcb610ae6',
  'twin:veilstars': '26327a4f728ea07e',
  'grade': '1f1c13f694b4a1b8',
  'post.vertex': 'b8f4d3a317b64228',
  'post.copy': 'c84c245b51b21cfc',
  'post.copydepth': 'd19731215724516e',
};

type Src = Array<{ name: string; vertex: string; fragment: string }>;
function collect(base: Record<string, string>, tag: string, list: Src): void {
  for (const s of list) { base[`${tag}:${s.name}:v`] = h(s.vertex); base[`${tag}:${s.name}:f`] = h(s.fragment); }
}

function current(p: typeof P & { linearLight?: boolean } = P): Record<string, string> {
  const out: Record<string, string> = {};
  collect(out, 'base', programSources(p));
  collect(out, 'base-measure', programSources({ ...p, linearTex: true }));
  collect(out, 'multi', multiProgramSources(p));
  collect(out, 'fade', fadeProgramSources(p, true, true));
  collect(out, 'sway', swayProgramSources(p, { single: true, multi: true, fadeSingle: true, fadeMulti: true }));
  collect(out, 'water', waterProgramSources(p));
  collect(out, 'water2', waterLevel2ProgramSources(p));
  collect(out, 'grass', grassProgramSources(GRASS_ALL_PROGRAMS));
  for (const s of programSources(p)) out[`twin:${s.name}`] = h(gradeTwinFragment(s.fragment));
  out['grade'] = h(GRADE_FRAGMENT);
  out['post.vertex'] = h(POST_VERTEX);
  out['post.copy'] = h(POST_COPY_FRAGMENT);
  out['post.copydepth'] = h(POST_COPY_DEPTH_FRAGMENT);
  return out;
}

describe('U1 neutrality: every non-Ultra shader source is the pre-U1 text', () => {
  it('the golden covers every family (a vacuous table would pass anything)', () => {
    expect(Object.keys(GOLDEN).length).toBe(105);
    for (const tag of ['base:', 'base-measure:', 'multi:', 'fade:', 'sway:', 'water:', 'water2:', 'grass:', 'twin:']) expect(Object.keys(GOLDEN).some((k) => k.startsWith(tag)), tag).toBe(true);
  });
  it('each program source built without linearLight hashes to its pre-U1 value', () => {
    const now = current();
    expect(Object.keys(now).sort()).toEqual(Object.keys(GOLDEN).sort());
    const moved = Object.keys(GOLDEN).filter((k) => now[k] !== GOLDEN[k]);
    expect(moved).toEqual([]);
  });
  it('`linearLight: false` is the same as absent', () => {
    expect(current({ ...P, linearLight: false })).toEqual(current());
  });
  it('the gamma grade core is the pre-U1 text: GLSL_GRADE_CORE is `gradeCoreGlsl` of the shipped ramp', () => {
    expect(GLSL_GRADE_CORE).toBe(gradeCoreGlsl(GRADE_SOURCE_RAMP));
    expect(h(GRADE_FRAGMENT)).toBe(GOLDEN['grade']);
  });
});

describe('U1: the Ultra family differs, and only where the linear path rewrites', () => {
  it('the lit programs and the three raw-colour programs change; the rest of the family is the base text', () => {
    const base = programSources(P);
    const ultra = programSources({ ...P, linearLight: true });
    expect(ultra.map((s) => s.name)).toEqual(base.map((s) => s.name));
    const changed = ultra.filter((s, i) => s.fragment !== base[i].fragment).map((s) => s.name).sort();
    expect(changed).toEqual(['cell', 'land', 'marker', 'mesh', 'particle', 'sky', 'skygrad', 'veil', 'veilstars']);
    // vertex stages are untouched by the colour path rewrite (F1a owns them)
    for (let i = 0; i < base.length; i++) expect(ultra[i].vertex, base[i].name).toBe(base[i].vertex);
  });
});
