import type { GrassStyleProgram } from '../grass/contract.js';
import type { ShaderParams } from './common.js';
import { cellFragment, cellVertex } from './cell.js';
import { contactFragment, contactVertex } from './contact.js';
import { grassFragment, grassVertex } from './grass.js';
import { grassBladeFragment, grassBladeVertex, grassCardFragment, grassCardVertex, grassShellFragment, grassShellVertex } from './grassStyles.js';
import { horizonFragment, horizonVertex } from './horizon.js';
import { landFragment, landVertex } from './land.js';
import { markerFragment, markerVertex } from './marker.js';
import { meshFragment, meshVertex } from './mesh.js';
import { particleFragment, particleVertex } from './particle.js';
import { punchFragment, punchVertex } from './punch.js';
import { shadowFragment, shadowVertex } from './shadow.js';
import { skyFragment, skyVertex } from './sky.js';
import { skyGradientFragment, skyGradientVertex } from './skyGradient.js';
import { skyVeilFragment, skyVeilStarsFragment, skyVeilStarsVertex, skyVeilVertex } from './skyVeil.js';
import { coverDrawSource, coverPlaceSource } from './groundCover.js';
import { plantBakeSource } from './plantPictures.js';

export type { ShaderParams } from './common.js';
export { MULTIDRAW_MAX_RUN } from './common.js';

export type ProgramName = 'land' | 'mesh' | 'punch' | 'shadow' | 'cell' | 'particle' | 'sky' | 'horizon' | 'marker' | 'contact' | 'skygrad' | 'veil' | 'veilstars' | 'meshMulti' | 'punchMulti' | 'cellMulti' | 'meshFade' | 'cellFade' | 'meshMultiFade' | 'cellMultiFade' | 'meshSway' | 'shadowSway' | 'meshMultiSway' | 'meshFadeSway' | 'meshMultiFadeSway' | 'landWater' | 'landWater2' | 'grass' | 'grassBlade' | 'grassCard' | 'grassShell'
  | 'grassPlace' | 'grassCover' | 'grassBake' // ground cover: the capture (shaders/groundCover.ts), its draw, and the plant pictures
  | 'far' | 'farBake' | 'farResolve' // far scenery (shaders/far.ts), a set of its own
  | 'rain' // falling rain drops (shaders/rain.ts), a set of its own
  | 'grassBake' | 'grassCover' // ground cover: the plant pictures' bake (shaders/plantPictures.ts) and the draw that reads them
  | 'meshSoft' | 'meshMultiSoft' | 'meshSwaySoft' | 'meshMultiSwaySoft' | 'cellSoft' | 'cellMultiSoft' | 'particleSoft' | 'markerSoft'; // the last eight: the soft glow variants (shaders/softDepth.ts)

export interface ProgramSource {
  name: ProgramName;
  vertex: string;
  fragment: string;
  /** Transform feedback varyings the program captures, interleaved in this order. The link reads them, so every path that links sets them first. */
  feedback?: readonly string[];
}

/** Sources for the program family. The `*Multi` variants (gl_DrawID) are only included when `p.multiDraw` is set. */
export function programSources(p: ShaderParams): ProgramSource[] {
  const base: ShaderParams = { ...p, multiDraw: false };
  const out: ProgramSource[] = [
    { name: 'land', vertex: landVertex(base), fragment: landFragment(base) },
    { name: 'mesh', vertex: meshVertex(base), fragment: meshFragment(base) },
    { name: 'punch', vertex: punchVertex(base), fragment: punchFragment() },
    { name: 'shadow', vertex: shadowVertex(base), fragment: shadowFragment(base) },
    { name: 'cell', vertex: cellVertex(base), fragment: cellFragment(base) },
    { name: 'particle', vertex: particleVertex(base), fragment: particleFragment(base) },
    { name: 'sky', vertex: skyVertex(base), fragment: skyFragment(base) },
    { name: 'horizon', vertex: horizonVertex(), fragment: horizonFragment() },
    { name: 'marker', vertex: markerVertex(), fragment: markerFragment() },
    { name: 'contact', vertex: contactVertex(), fragment: contactFragment() },
    { name: 'skygrad', vertex: skyGradientVertex(), fragment: skyGradientFragment() },
    { name: 'veil', vertex: skyVeilVertex(), fragment: skyVeilFragment() },
    { name: 'veilstars', vertex: skyVeilStarsVertex(), fragment: skyVeilStarsFragment() },
  ];
  if (p.multiDraw) out.push(...multiProgramSources(p));
  return out;
}

/** What a creature viewport draws with (`Acgl2Init.family` 'viewport'): its models (`mesh`), its particle layer (`particle`) and its own marker pass (`marker`). */
const VIEWPORT_PROGRAMS: ReadonlySet<ProgramName> = new Set<ProgramName>(['mesh', 'particle', 'marker']);
export function viewportProgramSources(p: ShaderParams): ProgramSource[] {
  return programSources({ ...p, multiDraw: false }).filter((s) => VIEWPORT_PROGRAMS.has(s.name));
}

/** Just the gl_DrawID variants (compiled lazily by Acgl2 when multidraw is switched on). */
export function multiProgramSources(p: ShaderParams): ProgramSource[] {
  const m: ShaderParams = { ...p, multiDraw: true };
  return [
    { name: 'meshMulti', vertex: meshVertex(m), fragment: meshFragment(m) },
    { name: 'punchMulti', vertex: punchVertex(m), fragment: punchFragment() },
    { name: 'cellMulti', vertex: cellVertex(m), fragment: cellFragment(m) },
  ];
}

/**
 * V4: the detail-fade variants of the mesh and cell programs (`ShaderParams.fade`), the only programs that read a fade code. The Executor binds them for a record whose
 * surface slot carries a nonzero code, so every other record runs the plain programs above, text-identical to the build without V4. Compiled lazily by Acgl2 the first time
 * a frame asks for the fade (Classic never links them). `single` is the plain-draw pair, `multi` the gl_DrawID pair.
 */
export function fadeProgramSources(p: ShaderParams, single: boolean, multi: boolean): ProgramSource[] {
  const out: ProgramSource[] = [];
  if (single) {
    const f: ShaderParams = { ...p, multiDraw: false, fade: true };
    out.push({ name: 'meshFade', vertex: meshVertex(f), fragment: meshFragment(f) }, { name: 'cellFade', vertex: cellVertex(f), fragment: cellFragment(f) });
  }
  if (multi) {
    const m: ShaderParams = { ...p, multiDraw: true, fade: true };
    out.push({ name: 'meshMultiFade', vertex: meshVertex(m), fragment: meshFragment(m) }, { name: 'cellMultiFade', vertex: cellVertex(m), fragment: cellFragment(m) });
  }
  return out;
}

/** Which of the V5 foliage-sway variants `swayProgramSources` builds (each flag is one program group). */
export interface SwayWant {
  /** `meshSway` and the shadow caster `shadowSway`. */
  single?: boolean;
  /** `meshMultiSway`, the gl_DrawID form. */
  multi?: boolean;
  /** `meshFadeSway`: V4's detail-fade mesh variant with the sway added, so a fading scenery part keeps swaying. */
  fadeSingle?: boolean;
  /** `meshMultiFadeSway`, its gl_DrawID form. */
  fadeMulti?: boolean;
}

/**
 * The foliage-sway variants of the mesh and shadow caster programs (V5): the same text with `partSway()` added to the vertex position. They live in a ProgramSet of their own
 * (Acgl2.swayProgramsReady), compiled the first frame the host's `foliage` switch is on and bound only while it is on and they are linked, so a build that never turns it on
 * (Classic) runs today's programs unchanged. The fade+sway pair is built only when the detail fade is also wanted.
 */
export function swayProgramSources(p: ShaderParams, w: SwayWant): ProgramSource[] {
  const out: ProgramSource[] = [];
  if (w.single) {
    const s: ShaderParams = { ...p, multiDraw: false, sway: true };
    out.push({ name: 'meshSway', vertex: meshVertex(s), fragment: meshFragment(s) }, { name: 'shadowSway', vertex: shadowVertex(s), fragment: shadowFragment(s) });
  }
  if (w.multi) {
    const m: ShaderParams = { ...p, multiDraw: true, sway: true };
    out.push({ name: 'meshMultiSway', vertex: meshVertex(m), fragment: meshFragment(m) });
  }
  if (w.fadeSingle) {
    const f: ShaderParams = { ...p, multiDraw: false, sway: true, fade: true };
    out.push({ name: 'meshFadeSway', vertex: meshVertex(f), fragment: meshFragment(f) });
  }
  if (w.fadeMulti) {
    const f: ShaderParams = { ...p, multiDraw: true, sway: true, fade: true };
    out.push({ name: 'meshMultiFadeSway', vertex: meshVertex(f), fragment: meshFragment(f) });
  }
  return out;
}

/**
 * The `landWater` program (Enhanced water level 1): `land` with the water variant's fragment shader. Compiled in a ProgramSet of its own, when a frame first asks for level 1 water or after
 * level 2 has failed (`Acgl2.prepare` starts it ahead of a level 1 frame), so a link failure costs the water and not the world; never part of `programSources`, so a frame without water
 * has the programs it always had.
 */
export function waterProgramSources(p: ShaderParams): ProgramSource[] {
  const w: ShaderParams = { ...p, multiDraw: false, water: true };
  return [{ name: 'landWater', vertex: landVertex(w), fragment: landFragment(w) }];
}

/**
 * The `landWater2` program (Enhanced water level 2, E12): `landWater` plus the reflection, ripples, glints, foam and depth tint. Its own ProgramSet, created only on a frame that asks for level 2,
 * so a link failure here costs the level 2 look (the level 1 water takes over: plain land draws until `landWater` has linked, unless it already had) and a level 1 frame compiles nothing extra.
 */
export function waterLevel2ProgramSources(p: ShaderParams): ProgramSource[] {
  const w: ShaderParams = { ...p, multiDraw: false, water: true, waterLevel2: true };
  return [{ name: 'landWater2', vertex: landVertex(w), fragment: landFragment(w) }];
}

/** The grass looks that are one program each, in the order they are listed in a set (the GLSL compile check lists all of them). Ground cover (`grassCover`) is three programs and is listed beside them. */
export const GRASS_ALL_PROGRAMS: readonly GrassStyleProgram[] = ['grass', 'grassBlade', 'grassCard', 'grassShell'];

/**
 * The grass programs (Enhanced passive grass PoC, shaders/grass.ts and shaders/grassStyles.ts): attribute-less, one instanced draw each. One ProgramSet of its own, created only on the first frame whose
 * `FrameInput.grass` is set and holding only the programs `need` names (default: the `grass` blades), so a link failure costs the grass and not the world, a link failure in a look nobody selected cannot cost
 * the look that is shipped, and a frame without grass compiles nothing extra. Never part of `programSources`. The set is listed in `GRASS_ALL_PROGRAMS` order whatever order `need` has.
 */
export function grassProgramSources(need: Iterable<GrassStyleProgram> = ['grass'], receive = false): ProgramSource[] {
  const want = new Set(need);
  const out: ProgramSource[] = [];
  if (want.has('grass')) out.push({ name: 'grass', vertex: grassVertex(receive), fragment: grassFragment() });
  if (want.has('grassBlade')) out.push({ name: 'grassBlade', vertex: grassBladeVertex(receive), fragment: grassBladeFragment() });
  if (want.has('grassCard')) out.push({ name: 'grassCard', vertex: grassCardVertex(receive), fragment: grassCardFragment() });
  if (want.has('grassShell')) out.push({ name: 'grassShell', vertex: grassShellVertex(receive), fragment: grassShellFragment() });
  // ground cover: the capture (the only one the receiver changes), the draw, and the bake of the plant pictures
  if (want.has('grassCover')) out.push(coverPlaceSource(receive), coverDrawSource(), plantBakeSource());
  return out;
}
