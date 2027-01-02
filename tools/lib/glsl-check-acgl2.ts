/**
 * glsl-compile-check provider `acgl2`: the raw GLSL ES 3.00 programs packages/acgl2 compiles itself (no three.js in the path).
 * Variants: the full family with the gl_DrawID programs (WEBGL_multi_draw; the page enables the extension before compiling),
 * and a narrow-device build (16 parts per row, 32 surfaces per row) proving the limits-derived constants still compile.
 */
import { GRASS_ALL_PROGRAMS, grassProgramSources, programSources, swayProgramSources, waterLevel2ProgramSources, waterProgramSources, type ProgramSource, type ShaderParams } from '../../packages/acgl2/src/shaders/index.js';
import { gradeTwinFragment, gradeTwinVivid, hasGradeTwin } from '../../packages/acgl2/src/shaders/gradeInline.js';
import { plantBakeSource } from '../../packages/acgl2/src/shaders/plantPictures.js';
import { farProgramSources } from '../../packages/acgl2/src/shaders/far.js';
import { coverDrawSource, coverPlaceSource } from '../../packages/acgl2/src/shaders/groundCover.js';
import { rainProgramSources } from '../../packages/acgl2/src/shaders/rain.js';
import { softProgramSources } from '../../packages/acgl2/src/shaders/softDepth.js';
import type { GlslProgram, GlslProgramProvider } from './glsl-check.ts';

const VARIANTS: ReadonlyArray<{ id: string; params: ShaderParams }> = [
  { id: 'full', params: { partsPerRow: 256, surfacesPerRow: 512, multiDraw: true } },
  { id: 'narrow', params: { partsPerRow: 16, surfacesPerRow: 32, multiDraw: false } },
];

/** A source as the check compiles it, under `name`: what decides the link comes with it. */
export function glslProgram(name: string, s: ProgramSource): GlslProgram {
  return { name, vertex: s.vertex, fragment: s.fragment, ...(s.feedback ? { feedback: s.feedback } : {}) };
}

/** A program and, where it has them, its grade and vivid twins. */
function pushWithTwins(out: GlslProgram[], name: string, s: ProgramSource): void {
  out.push(glslProgram(name, s));
  if (!hasGradeTwin(s.name)) return;
  out.push(glslProgram(`${name}+grade`, { ...s, fragment: gradeTwinFragment(s.fragment) }));
  const vivid = gradeTwinVivid(s);
  out.push(glslProgram(`${name}+vivid`, { ...s, ...vivid }));
}

export function acgl2Programs(): GlslProgram[] {
  const out: GlslProgram[] = [];
  for (const v of VARIANTS) {
    // landWater (Enhanced water level 1) is compiled by the core in a ProgramSet of its own, so it is not part of programSources; a compile error in it would only show as a silent fall back to plain land.
    // landWater2 (Enhanced water level 2, E12) likewise: its own ProgramSet, so a compile error would only show as the level 1 water.
    // grass (Enhanced passive grass PoC) likewise: its own ProgramSet, so a compile error would only show as no grass (and one console.warn).
    for (const s of [...programSources(v.params), ...waterProgramSources(v.params), ...waterLevel2ProgramSources(v.params), ...grassProgramSources(GRASS_ALL_PROGRAMS)]) out.push(glslProgram(`acgl2/${v.id}/${s.name}`, s));
    // the grass programs WITH the sun-shadow receiver (GrassInput.receiveShadow): a vertex-stage sampler2DShadow tap; a compile error would only show as no grass on High
    for (const s of grassProgramSources(GRASS_ALL_PROGRAMS, true)) out.push(glslProgram(`acgl2/${v.id}/${s.name}+receive`, s));
    // ground cover's capture program (transform feedback), without and with the receiver's five taps
    for (const receive of [false, true]) out.push(glslProgram(`acgl2/${v.id}/grassPlace${receive ? '+receive' : ''}`, coverPlaceSource(receive)));
    // ground cover's draw program, with the grade twins it has like the other grass programs
    pushWithTwins(out, `acgl2/${v.id}/grassCover`, coverDrawSource());
    // far scenery (the Distant Trees box, on in High): its own ProgramSet, so a compile error would only show as no far trees
    for (const p of farProgramSources(v.params)) pushWithTwins(out, `acgl2/${v.id}/${p.name}`, p);
    // falling rain drops: likewise its own ProgramSet, so a compile error would only show as the sheets staying
    for (const p of rainProgramSources()) pushWithTwins(out, `acgl2/${v.id}/${p.name}`, p);
    // the soft glow variants (softGlow, Medium and High) with their grade twins and their VIVID twins (High: vividGrade + softGlow): each is compiled by the core only while the effect is on, and a link failure
    // in a vivid twin latches the vivid grade off for the whole context, so a compile error here would only show as a High frame without vivid
    const soft = softProgramSources([...programSources(v.params), ...swayProgramSources(v.params, { single: true, multi: v.params.multiDraw === true, fadeSingle: false, fadeMulti: false })]);
    for (const s of soft) pushWithTwins(out, `acgl2/${v.id}/${s.name}`, s);
    // the particle programs that also read records on the card (ShaderParams.particleGpu): plain and soft, each with its twins
    const particle = programSources({ ...v.params, particleGpu: true }).filter((s) => s.name === 'particle');
    for (const s of [...particle, ...softProgramSources(particle)]) pushWithTwins(out, `acgl2/${v.id}/particleGpu/${s.name}`, s);
  }
  // the ground cover's plant picture bake: no variant, and its pictures would stay empty if it did not compile
  const bake = plantBakeSource();
  out.push({ name: `acgl2/${bake.name}`, vertex: bake.vertex, fragment: bake.fragment });
  return out;
}

export const ACGL2_PROVIDER: GlslProgramProvider = {
  id: 'acgl2',
  description: 'acgl2 raw GL core: land, landWater, landWater2, grass, ground cover, mesh, punch, cell (+ gl_DrawID variants), particle with records on the card, rain drops, full and narrow-device builds',
  programs: acgl2Programs,
};
