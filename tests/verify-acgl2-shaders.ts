/**
 * @ac/acgl2 shader family: structure of the generated GLSL, and its colour output transform and fog checked against what a real
 * three.js program prints (tools/acgl2-capture-three-programs.ts builds three's own retail-lit materials through the stub GL).
 * Compiling the GLSL in a browser is tools/glsl-compile-check.ts --provider acgl2 (not run from vitest).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { programSources, MULTIDRAW_MAX_RUN, type ProgramSource } from '../packages/acgl2/src/shaders/index.js';
import { GLSL_COLOR_FUNCS, GLSL_COLOR_PATH } from '../packages/acgl2/src/shaders/common.js';
import { report, type CaptureReport } from '../tools/acgl2-capture-three-programs.ts';

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

function byName(list: ProgramSource[], name: string): ProgramSource {
  const p = list.find((x) => x.name === name);
  if (!p) throw new Error(`no program ${name}`);
  return p;
}

describe('acgl2 shader family structure', () => {
  const base = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
  const multi = programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true });

  it('land, mesh and punch always; the gl_DrawID variants only with multiDraw', () => {
    expect(base.map((p) => p.name)).toEqual(['land', 'mesh', 'punch']);
    expect(multi.map((p) => p.name)).toEqual(['land', 'mesh', 'punch', 'meshMulti', 'punchMulti']);
    for (const p of multi) {
      expect(p.vertex.startsWith('#version 300 es')).toBe(true);
      expect(p.fragment.startsWith('#version 300 es')).toBe(true);
    }
  });

  it('gl_DrawID and the ANGLE extension appear in the multi variants only', () => {
    for (const p of base) { expect(p.vertex).not.toContain('gl_DrawID'); expect(p.vertex).not.toContain('GL_ANGLE_multi_draw'); }
    for (const n of ['meshMulti', 'punchMulti']) {
      const p = byName(multi, n);
      expect(p.vertex).toContain('#extension GL_ANGLE_multi_draw : require');
      expect(p.vertex).toContain('u_multiPart[gl_DrawID]');
      expect(p.vertex).toContain(`u_multiPart[${MULTIDRAW_MAX_RUN}]`);
    }
    expect(byName(multi, 'mesh').vertex).toContain('u_draw.x + gl_InstanceID');
  });

  it('the per-draw input is ONE ivec2 u_draw; the alpha test is a uniform branch, not a define', () => {
    for (const n of ['mesh', 'land', 'punch']) {
      const p = byName(base, n);
      expect((p.vertex.match(/uniform ivec2 /g) ?? []).length, n).toBe(1);
      expect(p.vertex).toContain('uniform ivec2 u_draw;');
    }
    const frag = byName(base, 'mesh').fragment;
    expect(frag).toContain('uniform int u_pass;');
    expect(frag).toContain('if (u_pass == 1 && texel.a < s0.z) discard;');
    for (const p of multi) {
      expect(p.vertex + p.fragment, p.name).not.toMatch(/#\s*(ifdef|ifndef|if|define)\b/);
    }
  });

  it('limits-derived constants are baked in per device', () => {
    const narrow = programSources({ partsPerRow: 16, surfacesPerRow: 32 });
    expect(byName(narrow, 'mesh').vertex).toContain('const int PARTS_PER_ROW = 16;');
    expect(byName(narrow, 'mesh').vertex).toContain('const int SURFACES_PER_ROW = 32;');
    expect(byName(base, 'mesh').vertex).toContain('const int PARTS_PER_ROW = 256;');
  });

  it('the vertex shaders fetch the part and block offset; land uses the block offset with no part matrix', () => {
    const mesh = byName(base, 'mesh').vertex;
    expect(mesh).toContain('texelFetch(u_parts');
    expect(mesh).toContain('u_blockOffset[int(meta.x + 0.5)]');
    const land = byName(base, 'land').vertex;
    expect(land).not.toContain('u_parts');
    expect(land).toContain('u_blockOffset[u_draw.x]');
    // lighting: the same sum RetailLighting's vertex stage computes; land fixes the ambient scale at 1
    expect(mesh).toContain('u_ambient.rgb * u_ambient.w');
    expect(land).toContain('u_ambient.rgb * 1.0');
  });

  it('punch is depth-only', () => {
    const f = byName(base, 'punch').fragment;
    expect(f).not.toContain('uniform');
    expect(f).not.toContain('texture');
    expect(f).toContain('o_color = vec4(0.0);');
  });
});

describe('acgl2 colour output and fog match what three.js generates', () => {
  let srgb: CaptureReport;
  let linear: CaptureReport;
  beforeAll(() => {
    srgb = report();
    linear = report({ linear: true });
  });

  it('three prints, for every retail program, the sRGB encode, the retail light line and the identity output matrix', () => {
    for (const p of srgb.programs) {
      expect(p.outputDefines, p.name).not.toContain('TONE_MAPPING');
      expect(p.outputDefines, p.name).not.toContain('DITHERING');
      expect(p.outputDefines, p.name).not.toContain('PREMULTIPLIED_ALPHA');
      expect(norm(p.outputTexelFn), p.name).toContain('return sRGBTransferOETF( vec4( value.rgb * mat3( 1.0000,-0.0000,-0.0000,-0.0000,1.0000,0.0000,0.0000,0.0000,1.0000 ), value.a ) );');
      expect(p.fragmentTail, p.name).toContain('vec3 acLight = clamp( AC_VERTEX_LIGHT + totalEmissiveRadiance, 0.0, 1.0 );');
      expect(p.fragmentTail, p.name).toContain('vec3 acTexel = sRGBTransferOETF( vec4( diffuseColor.rgb, 1.0 ) ).rgb;');
      expect(p.fragmentTail, p.name).toContain('vec3 outgoingLight = acSRGBToLinear( acTexel * acLight );');
    }
    for (const p of linear.programs) expect(norm(p.outputTexelFn), p.name).toContain('LinearTransferOETF');
  });

  it('acgl2\'s colour functions are three\'s, character for character (captured text found inside ours)', () => {
    const ours = norm(GLSL_COLOR_FUNCS);
    for (const p of srgb.programs) {
      expect(norm(p.sRGBTransferOETF).length, 'captured OETF').toBeGreaterThan(40);
      expect(ours, p.name).toContain(norm(p.sRGBTransferOETF));
      expect(ours, p.name).toContain(norm(p.acSRGBToLinear));
    }
  });

  it('acgl2 runs the same chain in the same order: light clamp, texel encode, light multiply, decode, output encode, then fog', () => {
    const path = norm(GLSL_COLOR_PATH);
    const order = [
      'clamp( light + vec3(emissive), 0.0, 1.0 )',
      'sRGBTransferOETF( vec4( texelLinear, 1.0 ) ).rgb',
      'acSRGBToLinear( acTexel * acLight )',
      'u_fogParams.z > 0.5 ? sRGBTransferOETF( vec4( outgoingLight, 1.0 ) ).rgb : outgoingLight',
      'smoothstep( u_fogParams.x, u_fogParams.y, depth )',
      'mix( c, u_fogColor.rgb, fogFactor )',
    ];
    let at = -1;
    for (const frag of order) {
      const i = path.indexOf(frag);
      expect(i, frag).toBeGreaterThan(at);
      at = i;
    }
  });

  it('fog: three uses smoothstep(near, far, view depth) per fragment on a depth varying, mixed AFTER the output encode', () => {
    for (const p of srgb.programs) {
      expect(p.fragmentTail, p.name).toContain('float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );');
      expect(p.fragmentTail, p.name).toContain('gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );');
      const tail = p.fragmentTail;
      expect(tail.indexOf('linearToOutputTexel( gl_FragColor )'), p.name).toBeLessThan(tail.indexOf('smoothstep( fogNear, fogFar, vFogDepth )'));
      expect(p.vertexFog, p.name).toContain('vFogDepth = - mvPosition.z;');
      expect(p.outputDefines, p.name).toContain('USE_FOG');
      expect(p.outputDefines, p.name).not.toContain('FOG_EXP2');
    }
    // ours: the depth varying is clip w (= -view z for a perspective projection)
    const mesh = byName(programSources({ partsPerRow: 256, surfacesPerRow: 512 }), 'mesh');
    expect(mesh.vertex).toContain('v_fogDepth = gl_Position.w;');
  });

  it('the clip-list program discards below alphaTest on the sampled alpha, as acgl2\'s pass 1 does', () => {
    const clip = srgb.programs.find((p) => p.name === 'object-clip-alphatest')!;
    expect(clip.outputDefines).not.toContain('OPAQUE');
    const opaque = srgb.programs.find((p) => p.name === 'object')!;
    expect(opaque.outputDefines).toContain('OPAQUE');
    // opaque programs force alpha 1 (acgl2 pass 0), the clip program does not
    const mesh = byName(programSources({ partsPerRow: 256, surfacesPerRow: 512 }), 'mesh').fragment;
    expect(mesh).toContain('float alpha = u_pass == 0 ? 1.0');
  });
});
