import type { ShaderParams } from './common.js';
import { cellFragment, cellVertex } from './cell.js';
import { landFragment, landVertex } from './land.js';
import { meshFragment, meshVertex } from './mesh.js';
import { particleFragment, particleVertex } from './particle.js';
import { punchFragment, punchVertex } from './punch.js';
import { skyFragment, skyVertex } from './sky.js';
import { VSP_SHADER_MASK } from './vsProbe.js';

export type { ShaderParams } from './common.js';
export { MULTIDRAW_MAX_RUN } from './common.js';
export { VSP_SCISSOR, VSP_FAKEPLACE, VSP_FAKEFETCH, VSP_NOSURF, VSP_NOATTR, VSP_NOALU, VSP_NOUNIFORM, VSP_NODRAW, VSP_NOEXEC, VSP_SHADER_MASK, parseVsProbe, meshProbeName } from './vsProbe.js';

export type ProgramName = 'land' | 'mesh' | 'punch' | 'cell' | 'particle' | 'sky' | 'meshMulti' | 'punchMulti' | 'cellMulti' | `meshVp${number}`;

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
    { name: 'cell', vertex: cellVertex(base), fragment: cellFragment(base) },
    { name: 'particle', vertex: particleVertex(base), fragment: particleFragment(base) },
    { name: 'sky', vertex: skyVertex(base), fragment: skyFragment(base) },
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

/** H11: the probe variant of `mesh` for a probe mask's shader bits (debug only; see shaders/vsProbe.ts). Its name is `meshVp<bits>`. */
export function meshProbeSource(p: ShaderParams, mask: number): ProgramSource {
  const bits = mask & VSP_SHADER_MASK;
  const q: ShaderParams = { ...p, multiDraw: false, vsProbe: bits };
  return { name: `meshVp${bits}`, vertex: meshVertex(q), fragment: meshFragment(q) };
}
