import type { ShaderParams } from './common.js';
import { cellFragment, cellVertex } from './cell.js';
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

export type { ShaderParams } from './common.js';
export { MULTIDRAW_MAX_RUN } from './common.js';

export type ProgramName = 'land' | 'mesh' | 'punch' | 'shadow' | 'cell' | 'particle' | 'sky' | 'horizon' | 'marker' | 'skygrad' | 'veil' | 'veilstars' | 'meshMulti' | 'punchMulti' | 'cellMulti' | 'meshFade' | 'cellFade' | 'meshMultiFade' | 'cellMultiFade';

export interface ProgramSource {
  name: ProgramName;
  vertex: string;
  fragment: string;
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
    { name: 'skygrad', vertex: skyGradientVertex(), fragment: skyGradientFragment() },
    { name: 'veil', vertex: skyVeilVertex(), fragment: skyVeilFragment() },
    { name: 'veilstars', vertex: skyVeilStarsVertex(), fragment: skyVeilStarsFragment() },
  ];
  if (p.multiDraw) out.push(...multiProgramSources(p));
  return out;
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
