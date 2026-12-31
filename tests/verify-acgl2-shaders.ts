/**
 * @ac/acgl2 shader family: structure of the generated GLSL and the RETAIL colour model (gamma-space modulate, per-vertex linear
 * fog, one decode at the end for a linear target). acgl2 deliberately does NOT copy three's sRGB round trip or its per-fragment
 * smoothstep fog; the one test that proved the difference against a capture of three's program retired with the capture tool
 * (three was frozen). Compiling the GLSL in a browser is tools/glsl-compile-check.ts --provider acgl2 (not run from vitest); pixels are
 * tools/acgl2-gl-smoke.ts.
 */
import { describe, expect, it } from 'vitest';
import { programSources, MULTIDRAW_MAX_RUN, type ProgramSource } from '../packages/acgl2/src/shaders/index.js';
import { GLSL_COLOR_FUNCS, GLSL_COLOR_PATH, GLSL_LIGHTS_BLOCK, GLSL_VERTEX_FOG } from '../packages/acgl2/src/shaders/common.js';
import { GLSL_CELL_LIGHT } from '../packages/acgl2/src/shaders/cell.js';
import { preHighlight } from './_harness/preHighlight.ts';
import { LIGHTS_BYTES, LIGHT_SET_SIZE, MAX_LIGHTS, MAX_LIGHT_SETS } from '../packages/acgl2/src/gl/Lights.js';
import { BLOCK_TEX_WIDTH, CELL_BLOCKS_PER_ROW, CELL_BLOCKS_PER_ROW_LOG2, CELL_TEXELS_PER_BLOCK } from '../packages/acgl2/src/gl/Capabilities.js';

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

function byName(list: ProgramSource[], name: string): ProgramSource {
  const p = list.find((x) => x.name === name);
  if (!p) throw new Error(`no program ${name}`);
  return p;
}

describe('acgl2 shader family structure', () => {
  const base = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
  const multi = programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true });

  it('the horizon fragment clamps the vertex colour to 0..1 before the sRGB encode (sliver triangles overshoot: the old ring drew blue dots)', () => {
    expect(norm(byName(base, 'horizon').fragment)).toContain('clamp( v_color, 0.0, 1.0 )');
  });

  it('land, mesh, punch and cell always; the gl_DrawID variants only with multiDraw', () => {
    expect(base.map((p) => p.name)).toEqual(['land', 'mesh', 'punch', 'shadow', 'cell', 'particle', 'sky', 'horizon', 'marker', 'contact', 'skygrad', 'veil', 'veilstars']);
    expect(multi.map((p) => p.name)).toEqual(['land', 'mesh', 'punch', 'shadow', 'cell', 'particle', 'sky', 'horizon', 'marker', 'contact', 'skygrad', 'veil', 'veilstars', 'meshMulti', 'punchMulti', 'cellMulti']);
    for (const p of multi) {
      expect(p.vertex.startsWith('#version 300 es')).toBe(true);
      expect(p.fragment.startsWith('#version 300 es')).toBe(true);
    }
  });

  it('gl_DrawID and the ANGLE extension appear in the multi variants only', () => {
    for (const p of base) { expect(p.vertex).not.toContain('gl_DrawID'); expect(p.vertex).not.toContain('GL_ANGLE_multi_draw'); }
    for (const n of ['meshMulti', 'punchMulti', 'cellMulti']) {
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
    expect(mesh).toContain('blockOffset(int(meta.x + 0.5) & 4095)'); // A4.7: the part diffuse rides above bit 12 of x
    const land = byName(base, 'land').vertex;
    expect(land).not.toContain('u_parts');
    // land is instanced like mesh/punch: a coalesced run of blocks reads block u_draw.x + gl_InstanceID
    expect(land).toContain('int blk = u_draw.x + gl_InstanceID;');
    expect(land).toContain('blockOffset(blk)');
    // lighting: the same sum RetailLighting's vertex stage computes; land fixes the ambient scale at 1
    expect(mesh).toContain('u_ambient.rgb * u_ambient.w');
    expect(land).toContain('u_ambient.rgb * 1.0');
  });

  it('the part normal goes through the inverse transpose (a non-uniform part scale lights like three.js), not the plain linear part', () => {
    for (const n of ['mesh', 'punch', 'cell']) {
      const v = byName(multi, n).vertex;
      expect(v, n).toContain('vec3 ns = nrm / max(sc2, vec3(1e-12));');
      expect(v, n).toContain('nrmWorld = normalize(vec3(dot(r0.xyz, ns), dot(r1.xyz, ns), dot(r2.xyz, ns)));');
      expect(v, n).not.toContain('dot(r0.xyz, nrm)');
    }
  });

  it('block offsets come from the u_blocks texture (no Blocks uniform block, no MAX_BLOCKS-sized array), fetched in the vertex stage only', () => {
    for (const p of multi) {
      expect(p.vertex, p.name).not.toContain('u_blockOffset');
      expect(p.fragment, p.name).not.toContain('u_blocks');
      expect(p.vertex, p.name).not.toContain('uniform Blocks');
      if (p.vertex.includes('blockOffset(')) {
        expect(p.vertex, p.name).toContain('uniform sampler2D u_blocks;');
        expect(p.vertex, p.name).toContain(`texelFetch(u_blocks, ivec2(i & ${BLOCK_TEX_WIDTH - 1}, i >> ${Math.log2(BLOCK_TEX_WIDTH)}), 0)`);
      }
    }
    expect(multi.filter((p) => p.vertex.includes('blockOffset(')).map((p) => p.name)).toEqual(['land', 'mesh', 'punch', 'shadow', 'cell', 'meshMulti', 'punchMulti', 'cellMulti']);
  });

  it('the land fragment reads 8 blocks per cell-layer row: x = (block & 7) * 128, row = block >> 3', () => {
    const f = byName(base, 'land').fragment;
    expect(f).toContain(`int cellRowX = (v_block & ${CELL_BLOCKS_PER_ROW - 1}) * ${CELL_TEXELS_PER_BLOCK};`);
    expect(f).toContain(`v_block >> ${CELL_BLOCKS_PER_ROW_LOG2}`);
  });

  it('the land fragment scales its terrain texture coordinates by the Frame landTexScale (sunDir.w), on top of the coarse-block crop', () => {
    const f = byName(base, 'land').fragment;
    expect(f).toContain('float crop = (v_side < 8 ? 0.25 : 1.0) * abs(u_sunDir.w);');
    // every terrain sample goes through crop (coordinates and gradients), so the scale reaches every layer
    expect(f).toContain('gx * crop * lodScale(), gy * crop * lodScale()).rgb'); // and the Texture Filtering mip bias (Frame.mipBias) scales the gradients
    // the alpha-map stage takes the bias too: retail sets it on all 16 sampler stages (RenderDeviceD3D::BeginScene @ 0059fc80)
    expect(f).toContain('textureGrad(u_alpha, vec3(uv, float(layerPlus1) - 1.0), gx * lodScale(), gy * lodScale())');
  });

  it('the detail sampler takes the Texture Filtering mip bias like every other stage (retail sets it on all 16): the mesh and cell fragments scale its gradients by 2^bias', () => {
    for (const name of ['mesh', 'cell']) {
      expect(byName(base, name).fragment, name).toContain('textureGrad(u_detail, v_duv, dduvx * exp2(u_sunColor.w), dduvy * exp2(u_sunColor.w))');
    }
  });

  it('every vertex shader declares invariant gl_Position (a punch and the redraw over it must produce the same depth)', () => {
    for (const p of multi) expect(p.vertex, p.name).toContain('invariant gl_Position;');
  });

  it('punch is depth-only', () => {
    const f = byName(base, 'punch').fragment;
    expect(f).not.toContain('uniform');
    expect(f).not.toContain('texture');
    expect(f).toContain('o_color = vec4(0.0);');
  });
});

describe('acgl2 colour path is retail\'s gamma-space model', () => {
  const frag = (n: string): string => byName(programSources({ partsPerRow: 256, surfacesPerRow: 512 }), n).fragment;

  it('texel * clamp(light + emissive) with no sRGB round trip, fog mixed in the same space, one decode at the end', () => {
    const path = norm(GLSL_COLOR_PATH);
    const order = [
      'vec3 c = texel * clamp( light + vec3(emissive), 0.0, emissive > 0.001 ? 1.0 : lightMax );', // E5: a luminous surface keeps retail's 1.0; a lit one may reach the HDR ceiling (1.0 unless the frame says more)
      'if (!additive && f > 0.0) c = mix( c, acFogColor(), f );', // acFogColor() is u_fogColor.rgb with the haze tint off (tests/verify-acgl2-haze.ts)
      'return u_fogParams.z > 0.5 ? c : acSRGBToLinear( c );',
    ];
    let at = -1;
    for (const part of order) {
      const i = path.indexOf(part);
      expect(i, part).toBeGreaterThan(at);
      at = i;
    }
    // exactly one transfer function exists (gamma -> linear, for a target three treats as linear); no OETF / 0.41666 encode
    const all = norm(GLSL_COLOR_FUNCS) + path;
    expect(all).not.toContain('sRGBTransferOETF');
    expect(all).not.toContain('0.41666');
    expect((all.match(/pow\(/g) ?? []).length).toBe(1);
    for (const n of ['mesh', 'land']) {
      // The receiver (M6): the light the colour is built from goes through shadedLight, which returns v_light itself while the receiver is off.
      expect(frag(n), n).toMatch(/retailColorCeil\(texel\.rgb, (lit|shadedLight\(v_light\))/);
      expect(frag(n), n).toContain('shadedLight(v_light)');
      expect(frag(n), n).not.toContain('smoothstep');
    }
  });

  it('the default programs never decode or encode a texel (retail samples display-encoded bytes); only the linearTex measurement variant re-encodes', () => {
    for (const n of ['mesh', 'land', 'cell']) {
      expect(frag(n), n).not.toContain('acLinearToSRGB');
      const lin = byName(programSources({ partsPerRow: 256, surfacesPerRow: 512, linearTex: true }), n).fragment;
      expect(lin, n).toContain('acLinearToSRGB(');
    }
    const lin = (n: string): string => byName(programSources({ partsPerRow: 256, surfacesPerRow: 512, linearTex: true }), n).fragment;
    expect(lin('mesh')).toContain('texel.rgb = acLinearToSRGB( texel.rgb );');
    expect(lin('land')).toContain('return acLinearToSRGB( textureGrad(u_terr');
    expect(lin('cell')).toContain('texel.rgb = acLinearToSRGB( texel.rgb );');
  });

  it('fog is LINEAR in the eye distance (range fog), computed PER VERTEX, and travels as vec2(f * w, w) for screen-space interpolation', () => {
    expect(norm(GLSL_VERTEX_FOG)).toContain('clamp((range - u_fogParams.x) / max(u_fogParams.y - u_fogParams.x, 1e-6), 0.0, 1.0)');
    expect(norm(GLSL_VERTEX_FOG)).toContain('u_fogColor.w > 0.5 ?');
    expect(norm(GLSL_VERTEX_FOG)).toContain('return vec2(f * w, w);');
    for (const n of ['mesh', 'land']) {
      const p = byName(programSources({ partsPerRow: 256, surfacesPerRow: 512 }), n);
      expect(p.vertex, n).toContain('out vec2 v_fog;');
      expect(p.vertex, n).toContain('v_fog = vertexFog(length(rel), gl_Position.w);');
      expect(p.fragment, n).toContain('in vec2 v_fog;');
      expect(p.fragment, n).not.toContain('v_fogDepth');
      expect(p.vertex, n).not.toContain('smoothstep');
    }
  });

  it('additive surfaces skip fog (flags bit 0), the opaque pass forces alpha 1, the clip pass tests the record\'s reference', () => {
    const mesh = frag('mesh');
    expect(mesh).toContain('bool additive = mod(s1.w, 2.0) >= 1.0;');
    expect(mesh).toContain('float alpha = u_pass == 0 ? 1.0');
    expect(mesh).toContain('if (u_pass == 1 && texel.a < s0.z) discard;');
  });

});

describe('acgl2 cell program (A2.0): baked colour + ambient + dynamic lights, per vertex', () => {
  const base = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
  const cell = byName(base, 'cell');

  it('reads attribute 3 as the baked colour, the Lights block and the part meta texel, and declares no sun term', () => {
    expect(cell.vertex).toContain('layout(location = 3) in vec4 a_color;');
    expect(cell.vertex).toContain('uniform Lights {');
    expect(cell.vertex).toContain('int lset = int(floor(g_partMeta.y + 0.5));');
    // An object's clip / alpha batch (u_pass 1 / 2) takes the delayed-list light (ambient + sun); everything else its light set, sun-free.
    expect(cell.vertex).toContain('v_light = (u_pass != 0 && lset >= 255) ? cellDelayedObjectLight(n, partDiffuse()) : cellLight(rel, n, a_color.rgb, lset, partDiffuse());');
    expect(cell.vertex).toContain('uniform int u_pass;');
    expect(norm(GLSL_CELL_LIGHT.slice(GLSL_CELL_LIGHT.indexOf('vec3 cellLight(')))).not.toContain('u_sunColor');
    expect(cell.vertex).toContain('return u_ambient.rgb * u_ambient.w;'); // cellAmbient: cell geometry AND objects take the object-scaled render ambient (SetWorldAmbientLight)
    expect(cell.vertex).not.toContain('u_ambient.rgb * (obj ? u_ambient.w : 1.0)'); // the geometry-takes-the-bare-ambient form is gone
    expect(cell.vertex).toContain('v_part = g_partMeta.zw;');
    expect(cell.fragment).toContain('float alpha = u_pass == 0 ? 1.0 : texel.a * (1.0 - s1.x) * partAlpha(v_part.x);');
    expect(cell.fragment).toContain('float emissive = partEmissive(s0.w, v_part.y);'); // A4.0: the surface's own luminosity wins when above 0 (RenderMeshSubset @ 0059ca10)
    expect(preHighlight(cell.fragment)).toContain('retailColor(texel.rgb, v_light, emissive, fragFog(v_fog, v_fogRel), additive)'); // the hover highlight reads the tinted copy `litHl` of v_light; its edit is undone first (tests/_harness/preHighlight.ts)
  });

  it('the light sum is clamp(baked + ambient + dynamic term) and skips static lights and out-of-range indices', () => {
    const f = norm(GLSL_CELL_LIGHT);
    expect(f).toContain('bool obj = set >= 255;');
    expect(f).toContain('if (obj) set -= 256;');
    expect(f).toContain('vec3 sum = (obj ? vec3(0.0) : baked) + cellAmbient() * hemiTint(n);'); // hemiTint is exactly 1 with the hemisphere tint off (tests/verify-acgl2-hemi.ts)
    expect(f).toContain('if (set >= 0 && set < u_lightCount.y)');
    expect(f).toContain('if (idx < 0 || idx >= u_lightCount.x) break;');
    expect(f).toContain('if (l.col.w > 0.5 && !obj) continue;');
    expect(f).toContain('if (d >= l.pos.w || d <= 0.0) continue;');
    expect(f).toContain('sum += l.col.rgb * (max(0.0, dot(n, lv) / d) / d) * dif;');
    expect(f).toContain('return clamp(sum, 0.0, 1.0);');
    expect(f).toContain(`k < ${LIGHT_SET_SIZE}`);
  });

  it('the block declares exactly the sizes gl/Lights.ts packs, and fits the 16384 bytes a uniform block is guaranteed', () => {
    expect(GLSL_LIGHTS_BLOCK).toContain(`Light u_lights[${MAX_LIGHTS}];`);
    expect(GLSL_LIGHTS_BLOCK).toContain(`ivec4 u_lightSets[${MAX_LIGHT_SETS * 2}];`);
    expect(GLSL_LIGHTS_BLOCK).toContain('Light u_glow[8];');
    expect(LIGHTS_BYTES).toBe(16 + MAX_LIGHTS * 32 + MAX_LIGHT_SETS * 2 * 16 + 8 * 32); // + the 8 glow lights
    expect(LIGHTS_BYTES).toBeLessThanOrEqual(16384);
  });

  it('of the world programs only cell, land and mesh declare the Lights block (land and mesh read the glow region, per fragment; the grass programs are a set of their own: verify-acgl2-grass-glow.ts)', () => {
    const multi = programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true });
    expect(multi.filter((p) => (p.vertex + p.fragment).includes('uniform Lights')).map((p) => p.name)).toEqual(['land', 'mesh', 'cell', 'meshMulti', 'cellMulti']);
  });
});
