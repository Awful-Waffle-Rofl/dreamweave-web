import type { ShaderParams } from './common.js';
import { landFragment, landVertex } from './land.js';
import { meshFragment, meshVertex } from './mesh.js';
import { punchFragment, punchVertex } from './punch.js';

export type { ShaderParams } from './common.js';
export { MULTIDRAW_MAX_RUN } from './common.js';

export type ProgramName = 'land' | 'mesh' | 'punch' | 'meshMulti' | 'punchMulti';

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
  ];
  if (p.multiDraw) {
    const m: ShaderParams = { ...p, multiDraw: true };
    out.push({ name: 'meshMulti', vertex: meshVertex(m), fragment: meshFragment(m) });
    out.push({ name: 'punchMulti', vertex: punchVertex(m), fragment: punchFragment() });
  }
  return out;
}
