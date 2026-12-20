/**
 * The Ultra linear-light colour path (U1, effect key `linearLight`): GLSL chunks and the program rewrites that select them. Nothing here changes a program built without
 * `ShaderParams.linearLight`: the Classic..High program text is the text it always was (tests/verify-acgl2-u1-neutrality.ts pins its hash against the pre-U1 tree).
 *
 * ---- The model --------------------------------------------------------------------------------------------------------------------------------------------------
 * The scene target holds LINEAR light (RGBA16F, no ceiling at 1.0) and the grade stage is the one place that tonemaps and encodes for the display (GradeStage.ts, `GRADE_LINEAR_FRAGMENT`).
 *   - Colour textures are SRGB8_ALPHA8 (TextureArrays filterSpace 'linear'): the sampler decodes each texel BEFORE it filters, and the mip chain is averaged in linear light, so a
 *     texture seen from far away keeps the brightness of the surface it paints (a gamma chain is darker once decoded: a 0/255 checker's 128 mip decodes to 0.216, its true mean is 0.5).
 *   - The retail LIGHT stays what retail authors it as: a display-domain factor (an ambient of 0.5 means "half the displayed brightness"). The vertex stage sums it exactly as it does
 *     under High (F1a moves that sum to the fragment stage; this path is indifferent to where it is computed) and the fragment stage decodes the FINISHED sum once, with the same sRGB
 *     transfer the textures were decoded with: `linear = decode(texel_g) * decode(light_g)`. For a pure power law that is exactly `decode(texel_g * light_g)`, the product the retail
 *     pipeline displays; the sRGB curve is a power law with an offset and a linear toe, so the match is close and not exact: light 1.0 (a noon sun over a clamped sum) is exact, a mid-grey lit
 *     to 0.5-0.9 lands within 1-4 of 255 levels of High, and a DARK lit surface (display product under about 0.2) comes out darker than High (0.2 x 0.5: 25 levels under High, 20 under Ultra).
 *     That is the one character change of the swap, and a true one: linear light has more contrast in the shadows. Nothing is clamped at the HDR ceiling any more (the host raises Frame.look.y to LINEAR_LIGHT_CEILING), so a sum above 1.3 survives into the float target.
 *   - Fog is mixed in linear: the fog colour (retail's display-domain colour, tinted by the haze probe exactly as under High) is decoded once and the surface is mixed toward it in linear light.
 *   - Alpha blending, the particles' additive blends and the MSAA resolve all happen on linear values, because the target stores them.
 *   - Retail's detail modulate (`retailColorDetail`) multiplies the DESTINATION by `src + 1 - a`, a display-domain factor: the detail image stays a plain RGBA8, the factor is formed in the
 *     display domain and DECODED before it scales the linear destination, so a building wall keeps retail's modulate depth (decoding the detail texel first would darken it:
 *     d = 0.5, a = 0.5 gives a factor of 1.0 in retail and 0.87 if decoded first).
 *
 * The grass is lit by the vertex light like the ground it stands on, so it takes the same colour path: its display-space tint constant is decoded before it enters `retailColorCeil`
 * (`linearGrassFragment`), and its fog mixes in linear next to the terrain's.
 *
 * Programs that compute in display space and are not lit by the vertex light (the sky objects, the horizon ring, the water variants) keep their own maths and decode ONCE at the end
 * (their `u_fogParams.z` branch, the same one a linear target always used); the sky gradient and the sky veil, which wrote raw colour, gain that decode here. The world markers draw on
 * the canvas after the composite, so they always encode.
 */
import { GLSL_COLOR_PATH, GLSL_DETAIL_FRAGMENT } from './common.js';
import type { ProgramSource } from './index.js';
import type { ShaderParams } from './common.js';
import { PX_LINEAR_MARK } from './pixelLight.js';

/** The scene is cleared to, and lit surfaces are clamped to, no more than this display-domain light (Frame.look.y) under linear light: a guard against a runaway sum, far above any real one. */
export const LINEAR_LIGHT_CEILING = 8;

/** The encode (linear to display) a linear lit program ends with when its target holds display values (viewport scenes, `u_fogParams.z` 1). Clamped below at 0 so `pow` never sees a negative. */
export const GLSL_LINEAR_ENCODE = `vec3 acLinearToSRGB( in vec3 c ) {
  return mix( c * 12.92, 1.055 * pow( max( c, vec3( 0.0031308 ) ), vec3( 1.0 / 2.4 ) ) - 0.055, step( 0.0031308, c ) );
}
`;

/** `GLSL_COLOR_PATH` for the linear-light programs: `texel` is a LINEAR colour (SRGB8_ALPHA8 sample), `light` retail's display-domain light, the result linear (or encoded where the target is display). */
export const GLSL_COLOR_PATH_LINEAR = `${GLSL_LINEAR_ENCODE}vec3 retailColorCeil(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive, float lightMax) {
  vec3 c = texel * acSRGBToLinear( clamp( light + vec3(emissive), 0.0, emissive > 0.001 ? 1.0 : lightMax ) );
  float f = vfog.x / vfog.y;
  if (!additive && f > 0.0) c = mix( c, acSRGBToLinear( acFogColor() ), f ); // mix(c, X, 0.0) is c exactly: a fragment with no fog never samples the haze cube
  return u_fogParams.z > 0.5 ? acLinearToSRGB( c ) : c;
}
vec3 retailColor(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive) { return retailColorCeil(texel, light, emissive, vfog, additive, 1.0); }
`;

/** `GLSL_DETAIL_FRAGMENT` for the linear-light programs (see the header: the modulate factor is formed in the display domain and decoded before it scales the linear destination). */
export const GLSL_DETAIL_FRAGMENT_LINEAR = `uniform sampler2D u_detail;
vec3 retailColorDetailCeil(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive, vec4 d, float alphaRef, int pass, float lightMax) {
  float cl = emissive > 0.001 ? 1.0 : lightMax;
  vec3 l = clamp( light + vec3(emissive), 0.0, cl );
  vec3 dst = texel * acSRGBToLinear( l );
  vec3 src = clamp( d.rgb * l, 0.0, cl );
  float f = vfog.x / vfog.y;
  if (!additive && f > 0.0) {
    vec3 fogc = acFogColor();
    dst = mix( dst, acSRGBToLinear( fogc ), f );
    src = mix( src, fogc, f );
  }
  vec3 fac = ( ( pass != 1 && pass != 3 ) || d.a >= alphaRef ) ? src + vec3( 1.0 - d.a ) : vec3( 1.0 );
  vec3 c = min( dst * acSRGBToLinear( fac ), acSRGBToLinear( vec3( cl ) ) );
  return u_fogParams.z > 0.5 ? acLinearToSRGB( c ) : c;
}
vec3 retailColorDetail(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive, vec4 d, float alphaRef, int pass) { return retailColorDetailCeil(texel, light, emissive, vfog, additive, d, alphaRef, pass, 1.0); }
`;

/** The programs whose colour path is the linear one: everything lit by the retail vertex light that samples the colour arrays (the mesh and cell families in every variant, the terrain, the particles). */
const LIT = new Set<string>([
  'land', 'mesh', 'cell', 'particle',
  'meshMulti', 'cellMulti', 'meshFade', 'cellFade', 'meshMultiFade', 'cellMultiFade',
  'meshSway', 'meshMultiSway', 'meshFadeSway', 'meshMultiFadeSway',
]);
/** The grass programs: lit by the retail vertex light like the ground under them, but their colour is a display-space tint constant, not a texel (see `linearGrassFragment`). */
const GRASS = new Set<string>(['grass', 'grassBlade', 'grassCard', 'grassShell']);
/** The programs that wrote raw display colour and now decode once at the end. */
const DECODE_TAIL = new Set<string>(['skygrad', 'veil', 'veilstars']);

/** Is `name` a program whose colour path `linearLitFragment` replaces. */
export function isLinearLit(name: string): boolean { return LIT.has(name); }

/** `fragment` with the colour-path chunks swapped for the linear ones. Throws when the program has no `GLSL_COLOR_PATH` (a program that cannot be rewritten must not ship half linear). */
export function linearLitFragment(fragment: string): string {
  if (fragment.startsWith('#version') && fragment.includes(PX_LINEAR_MARK)) return fragment; // F1a (shaders/pixelLightLinear.ts): the per-pixel family built its own linear colour path, its light sum is already linear
  if (!fragment.includes(GLSL_COLOR_PATH)) throw new Error('linearLitFragment: the fragment has no GLSL_COLOR_PATH');
  let out = fragment.split(GLSL_COLOR_PATH).join(GLSL_COLOR_PATH_LINEAR);
  if (out.includes(GLSL_DETAIL_FRAGMENT)) out = out.split(GLSL_DETAIL_FRAGMENT).join(GLSL_DETAIL_FRAGMENT_LINEAR);
  return out;
}

/**
 * A grass fragment under linear light: the colour path becomes the linear one (so the fog mixes in linear, like the ground under the blades) and the tint it feeds `retailColorCeil` (a
 * display-space constant: `v_col`, or `col` once shaded) is decoded first, because that function now takes a LINEAR texel. At light 1 the pixel is the tint, exactly as under High.
 */
export function linearGrassFragment(fragment: string): string {
  const out = linearLitFragment(fragment);
  const re = /retailColorCeil\((v_col|col),/g;
  if (!re.test(out)) throw new Error('linearGrassFragment: the fragment has no retailColorCeil(tint, ...) call');
  return out.replace(/retailColorCeil\((v_col|col),/g, 'retailColorCeil(acSRGBToLinear($1),');
}

/** The shader params of the linear-light program family: the base params, the texture sampler decoding (SRGB8_ALPHA8 arrays) and the linear colour path. */
export function linearParams(base: ShaderParams): ShaderParams { return { ...base, linearTex: false, linearLight: true }; }

/** The decode a raw-colour program ends with under linear light: `main` renamed and a new `main` that decodes what it wrote, where the target holds linear (`u_fogParams.z` 0). Needs the Frame block. */
export function linearDecodeTail(fragment: string): string {
  const at = fragment.indexOf('void main()');
  if (at < 0 || fragment.indexOf('void main()', at + 1) >= 0) throw new Error('linearDecodeTail: the fragment has no single void main()');
  const body = fragment.slice(0, at) + 'void acRawMain()' + fragment.slice(at + 'void main()'.length);
  return `${body}
vec3 acTailDecode( in vec3 c ) {
  return mix( c / 12.92, pow( ( max( c, vec3( 0.04045 ) ) + 0.055 ) / 1.055, vec3( 2.4 ) ), step( 0.04045, c ) );
}
void main() {
  acRawMain();
  if ( u_fogParams.z < 0.5 ) o_color.rgb = acTailDecode( o_color.rgb );
}
`;
}

/** The marker program under linear light: it draws on the canvas after the composite, whatever the world's target holds, so its colour is always encoded. */
export function markerAlwaysEncode(fragment: string): string {
  const from = 'u_fogParams.z > 0.5 ? acLinearToSRGB( lin ) : lin';
  if (!fragment.includes(from)) throw new Error('markerAlwaysEncode: the marker fragment has no encode branch');
  return fragment.split(from).join('acLinearToSRGB( lin )');
}

/** One program source rewritten for linear light (identity for a program that has no linear form). */
export function linearizeProgram(src: ProgramSource): ProgramSource {
  if (LIT.has(src.name)) return { ...src, fragment: linearLitFragment(src.fragment) };
  if (GRASS.has(src.name)) return { ...src, fragment: linearGrassFragment(src.fragment) };
  if (DECODE_TAIL.has(src.name)) return { ...src, fragment: linearDecodeTail(src.fragment) };
  if (src.name === 'marker') return { ...src, fragment: markerAlwaysEncode(src.fragment) };
  return src;
}
