/**
 * The inline colour grade as a compiled TWIN of a scene program (the program-variant rule: the grade-off programs are untouched, their source byte for byte what it was). The twin is the same
 * vertex shader and the same fragment shader with its `main` renamed and a new `main` appended that calls it and then grades the colour it wrote (`acGradeCore`, shaders/gradeMath.ts, the
 * maths of the post stage). ProgramSet builds a program as its twin only when the inline grade is wanted, and then holds that ONE copy (in place of the plain program) for graded and ungraded frames.
 *
 * The size of the picture (the vignette) rides in Frame.detail.zw (floats 38, 39: unused by the programs), set by packFrame while the inline grade is on. The grade is skipped
 * where the target does not hold display-encoded values (Frame.fogParams.z, `outputSrgb`), the one colour space the maths is written for, and wherever the Frame block carries no
 * picture size (detail.z below 1): the viewport scenes and the sky probe faces draw with their own Frame block, with the same programs as every other pass, and must stay ungraded (a size
 * of 0 would divide the vignette by zero, and their targets are graded again inside the main picture).
 */
import { GLSL_BLOCKS, GLSL_BLOCKS_VIVID } from './common.js';
import { GLSL_GRADE_ADDITIVE, GLSL_GRADE_CORE, GLSL_GRADE_SELECT, GLSL_GRADE_VIVID, GRADE_EXPOSURE, GRADE_SATURATION } from './gradeMath.js';

/** The scene programs that write the picture the grade sees. Not the stencil punch, the shadow caster, the contact shadow, the markers (drawn after the chain) or the additive star points. */
const GRADED = new Set<string>([
  'land', 'mesh', 'cell', 'particle', 'sky', 'horizon', 'skygrad', 'veil',
  'meshMulti', 'cellMulti', 'meshFade', 'cellFade', 'meshMultiFade', 'cellMultiFade',
  'meshSway', 'meshMultiSway', 'meshFadeSway', 'meshMultiFadeSway',
  'meshSoft', 'meshMultiSoft', 'meshSwaySoft', 'meshMultiSwaySoft', 'cellSoft', 'cellMultiSoft', 'particleSoft', // the soft glow variants (shaders/softDepth.ts): fade first, then the grade
  'landWater', 'landWater2', 'grass', 'grassBlade', 'grassCard', 'grassShell', 'grassCover', 'far', 'rain',
]);

/** Is `name` a program that has a grade twin. */
export function hasGradeTwin(name: string): boolean { return GRADED.has(name); }

/** The twin's fragment source: `fragment` with its main renamed and a grading main appended. Throws when the source has no single `void main()` (a program that cannot be wrapped). */
export function gradeTwinFragment(fragment: string): string {
  const at = fragment.indexOf('void main()');
  if (at < 0 || fragment.indexOf('void main()', at + 1) >= 0) throw new Error('gradeTwinFragment: the fragment has no single void main()');
  const body = fragment.slice(0, at) + 'void acBaseMain()' + fragment.slice(at + 'void main()'.length);
  return `${body}
${GLSL_GRADE_CORE}void main() {
  acBaseMain();
  if ( u_fogParams.z > 0.5 && u_detailTiling.z >= 1.0 ) o_color.rgb = acGradeCore( o_color.rgb, gl_FragCoord.xy, u_detailTiling.zw, ${GRADE_EXPOSURE.toFixed(1)}, ${GRADE_SATURATION} );
}
`;
}

/**
 * The VIVID twin (W1): the plain twin's wrapper with the grade chosen by Frame.gradeA.w between `acGradeVivid` and `acGradeCore` (shaders/gradeMath.ts `acGradeSelect`). The Frame block of BOTH stages is
 * GLSL_BLOCKS_VIVID (two more vec4s). Built only while the `vividGrade` effect is on; with it off the plain twin above is what links, its text unchanged from before the effect existed.
 */
export function gradeTwinVivid(src: { vertex: string; fragment: string }): { vertex: string; fragment: string } {
  const at = src.fragment.indexOf('void main()');
  if (at < 0 || src.fragment.indexOf('void main()', at + 1) >= 0) throw new Error('gradeTwinVivid: the fragment has no single void main()');
  if (!src.fragment.includes(GLSL_BLOCKS)) throw new Error('gradeTwinVivid: the fragment does not declare the Frame block');
  // An additive draw (a program that reads the surface's additive bit into `bool additive`) must keep black black: GLSL_GRADE_ADDITIVE. The rule is carried by the program's own text, not by its
  // name: the flag is captured from the line the base main already writes (so a faded program's slot expression is never copied), OR'd with `u_gradeAdd`, the draw's blend when the host forces an
  // additive blend whatever the surface says (the sky draws every arc object additively). A program with no such line draws nothing additively and keeps the plain dispatch. More or less than one
  // such line is a program the twin cannot vouch for: it throws, so `ProgramSet` records a twin failure instead of grading an additive draw wrongly.
  const flagLines = src.fragment.split(ADDITIVE_LINE).length - 1;
  if (flagLines > 1 || (flagLines === 0 && /\bbool\s+additive\s*=/.test(src.fragment))) throw new Error(`gradeTwinVivid: the fragment has ${flagLines} \`${ADDITIVE_LINE}\` lines (the vivid twin needs exactly one to find the additive flag)`);
  const additive = flagLines === 1;
  let base = src.fragment.slice(0, at) + 'void acBaseMain()' + src.fragment.slice(at + 'void main()'.length);
  // The declarations go ahead of the function that holds the additive line: the base main (renamed acBaseMain) for a base program, `acSoftBase` for a soft variant (shaders/softDepth.ts), whose
  // main is a wrapper that comes after it.
  const declAt = base.includes('void acSoftBase()') ? 'void acSoftBase()' : 'void acBaseMain()';
  if (additive) base = base.replace(ADDITIVE_LINE, `${ADDITIVE_LINE} g_acAdd = max( additive ? 1.0 : 0.0, u_gradeAdd );`).replace(declAt, `float g_acAdd = 0.0;\nuniform float u_gradeAdd;\n${declAt}`);
  const frag = base.replace(GLSL_BLOCKS, GLSL_BLOCKS_VIVID);
  const select = `acGradeSelect( o_color.rgb, gl_FragCoord.xy, u_detailTiling.zw, u_gradeA, u_gradeB, vec2( ${GRADE_EXPOSURE.toFixed(1)}, ${GRADE_SATURATION} ) )`;
  const grade = additive
    ? `acGradeAdditive( o_color.rgb, gl_FragCoord.xy, u_detailTiling.zw, u_gradeA, u_gradeB, vec2( ${GRADE_EXPOSURE.toFixed(1)}, ${GRADE_SATURATION} ), g_acAdd )`
    : select;
  return {
    vertex: src.vertex.replace(GLSL_BLOCKS, GLSL_BLOCKS_VIVID),
    fragment: `${frag}
${GLSL_GRADE_CORE}${GLSL_GRADE_VIVID}${GLSL_GRADE_SELECT}${additive ? GLSL_GRADE_ADDITIVE : ''}void main() {
  acBaseMain();
  if ( u_fogParams.z > 0.5 && u_detailTiling.z >= 1.0 ) o_color.rgb = ${grade};
}
`,
  };
}

/** The line every program that blends additively writes once (sky, particle, mesh and its fade variants, cell and its fade variants): the surface's additive bit. */
export const ADDITIVE_LINE = 'bool additive = mod(s1.w, 2.0) >= 1.0;';
