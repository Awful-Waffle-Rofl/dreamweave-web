/**
 * The inline colour grade as a compiled TWIN of a scene program (the program-variant rule: the grade-off programs are untouched, their source byte for byte what it was). The twin is the same
 * vertex shader and the same fragment shader with its `main` renamed and a new `main` appended that calls it and then grades the colour it wrote (`acGradeCore`, shaders/gradeMath.ts, the
 * maths of the post stage). ProgramSet compiles the twins only when a frame asks for the inline grade; Acgl2 binds them (and only them) while it is on.
 *
 * The size of the picture (the vignette) rides in Frame.detail.zw (floats 38, 39: unused by the programs), set by packFrame while the inline grade is on. The grade is skipped
 * where the target does not hold display-encoded values (Frame.fogParams.z, `outputSrgb`), the one colour space the maths is written for, and wherever the Frame block carries no
 * picture size (detail.z below 1): the viewport scenes and the sky probe faces draw with their own Frame block, with the twins bound like every other pass, and must stay ungraded (a size
 * of 0 would divide the vignette by zero, and their targets are graded again inside the main picture).
 */
import { GLSL_BLOCKS, GLSL_BLOCKS_VIVID } from './common.js';
import { GLSL_GRADE_ADDITIVE, GLSL_GRADE_CORE, GLSL_GRADE_SELECT, GLSL_GRADE_VIVID, GRADE_EXPOSURE, GRADE_SATURATION } from './gradeMath.js';

/** The scene programs that write the picture the grade sees. Not the stencil punch, the shadow caster, the contact shadow, the markers (drawn after the chain) or the additive star points. */
const GRADED = new Set<string>([
  'land', 'mesh', 'cell', 'particle', 'sky', 'horizon', 'skygrad', 'veil',
  'meshMulti', 'cellMulti', 'meshFade', 'cellFade', 'meshMultiFade', 'cellMultiFade',
  'meshSway', 'meshMultiSway', 'meshFadeSway', 'meshMultiFadeSway', 'landWater', 'landWater2',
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
export function gradeTwinVivid(src: { name?: string; vertex: string; fragment: string }): { vertex: string; fragment: string } {
  const at = src.fragment.indexOf('void main()');
  if (at < 0 || src.fragment.indexOf('void main()', at + 1) >= 0) throw new Error('gradeTwinVivid: the fragment has no single void main()');
  if (!src.fragment.includes(GLSL_BLOCKS)) throw new Error('gradeTwinVivid: the fragment does not declare the Frame block');
  const frag = (src.fragment.slice(0, at) + 'void acBaseMain()' + src.fragment.slice(at + 'void main()'.length)).replace(GLSL_BLOCKS, GLSL_BLOCKS_VIVID);
  const select = `acGradeSelect( o_color.rgb, gl_FragCoord.xy, u_detailTiling.zw, u_gradeA, u_gradeB, vec2( ${GRADE_EXPOSURE.toFixed(1)}, ${GRADE_SATURATION} ) )`;
  // The sky program draws additive quads (the Moon B halo, the sun): their black must stay black (GLSL_GRADE_ADDITIVE). The flag is the surface's own additive bit, the one the sky fragment reads.
  const additive = src.name !== undefined && ADDITIVE_QUADS.has(src.name);
  const grade = additive
    ? `acGradeAdditive( o_color.rgb, gl_FragCoord.xy, u_detailTiling.zw, u_gradeA, u_gradeB, vec2( ${GRADE_EXPOSURE.toFixed(1)}, ${GRADE_SATURATION} ), mod( texelFetch( u_surfaces, surfaceTexel( v_slot ) + ivec2( 1, 0 ), 0 ).w, 2.0 ) >= 1.0 ? 1.0 : 0.0 )`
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

/** The graded programs whose draws include ADDITIVE blending of a quad with a black border, so the vivid twin keeps black black there (see GLSL_GRADE_ADDITIVE). */
const ADDITIVE_QUADS = new Set<string>(['sky']);
