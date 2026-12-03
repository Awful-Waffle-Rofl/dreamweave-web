/**
 * VISUAL.fog-sky-tint-towns — retail fog is D3D fixed-function LINEAR vertex
 * fog over the eye-to-vertex DISTANCE (RenderDeviceD3D::SetDefaultD3DStates
 * @ 005a3800: FOGTABLEMODE 0, FOGVERTEXMODE 3 = D3DFOG_LINEAR,
 * RANGEFOGENABLE 1). three.js's stock fog is smoothstep over view depth.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import * as THREE from 'three';
import { installRetailFog, patchFogVertex, patchFogFragment, retailFogFactor } from '../packages/renderer/src/effects/RetailFog.js';

const DECOMP = 'reference/client-eol/decomp/acclient-decompiled.annotated.c';

describe('RetailFog — D3DFOG_LINEAR over the range', () => {
  it('the factor is linear between start and end (Clear day group 150–2400 m)', () => {
    expect(retailFogFactor(600, 150, 2400)).toBeCloseTo(0.2, 9);
    expect(retailFogFactor(1800, 150, 2400)).toBeCloseTo(0.7333, 3);
    expect(retailFogFactor(2000, 150, 2400)).toBeCloseTo(0.8222, 3);
    expect(retailFogFactor(100, 150, 2400)).toBe(0);
    expect(retailFogFactor(3000, 150, 2400)).toBe(1);
  });

  it('installs range distance + linear factor into three\'s chunks, idempotently, and every lit program includes them', () => {
    installRetailFog();
    installRetailFog();
    expect(THREE.ShaderChunk.fog_vertex).toContain('vFogDepth = length( mvPosition.xyz );');
    expect(THREE.ShaderChunk.fog_vertex).not.toContain('- mvPosition.z');
    expect(THREE.ShaderChunk.fog_fragment).toContain('clamp( ( vFogDepth - fogNear ) / ( fogFar - fogNear ), 0.0, 1.0 )');
    expect(THREE.ShaderChunk.fog_fragment).not.toContain('smoothstep');
    // The lambert shaders pull the chunks by #include at compile time.
    expect(THREE.ShaderLib.lambert.vertexShader).toContain('#include <fog_vertex>');
    expect(THREE.ShaderLib.lambert.fragmentShader).toContain('#include <fog_fragment>');
  });

  it('a missing anchor throws instead of silently keeping three\'s curve', () => {
    expect(() => patchFogVertex('vFogDepth = something;')).toThrow(/anchor/);
    expect(() => patchFogFragment('float fogFactor = 0.0;')).toThrow(/anchor/);
  });
});

describe.skipIf(!existsSync(DECOMP))('RetailFog — decomp pins (needs reference/client-eol)', () => {
  it('SetDefaultD3DStates sets FOGTABLEMODE none, FOGVERTEXMODE linear, RANGEFOGENABLE', () => {
    const src = readFileSync(DECOMP, 'utf8');
    const start = src.indexOf('// ===== RenderDeviceD3D::SetDefaultD3DStates @ 005a3800 =====');
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, src.indexOf('// =====', start + 10));
    expect(body).toContain('(this->m_pDirect3DDevice,0x23,0)');
    expect(body).toContain('(this->m_pDirect3DDevice,0x8c,3)');
    expect(body).toContain('(this->m_pDirect3DDevice,0x30,1)');
  });
});

// Far haze colour (Task 6): the mix line takes DW_FOG_COLOR, which defaults to fogColor unless a program defined it first.
const THREE_FOG_FRAGMENT = (() => {
  const src = readFileSync('node_modules/three/src/renderers/shaders/ShaderChunk/fog_fragment.glsl.js', 'utf8');
  return src.slice(src.indexOf('`') + 1, src.lastIndexOf('`'));
})();

/** A tiny object-like-macro preprocessor over #ifndef / #define / #endif (enough for the fog chunk's default). */
function expandFogColor(text: string): string {
  const defs = new Map<string, string>();
  const out: string[] = [];
  const skip: boolean[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^#ifndef\s+(\w+)$/))) { skip.push(defs.has(m[1]!)); continue; }
    if (t === '#endif' && skip.length) { skip.pop(); continue; }
    if (skip.some(Boolean)) continue;
    if ((m = t.match(/^#define\s+(DW_\w+)\s+(.*)$/))) { defs.set(m[1]!, m[2]!); continue; }
    out.push(line.replace(/\bDW_FOG_COLOR\b/g, () => defs.get('DW_FOG_COLOR') ?? 'DW_FOG_COLOR'));
  }
  return out.join('\n');
}

describe('RetailFog - the fog colour hook (DW_FOG_COLOR)', () => {
  const OLD_MIX = 'gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );';
  const NEW_MIX = 'gl_FragColor.rgb = mix( gl_FragColor.rgb, DW_FOG_COLOR, fogFactor );';

  it('three r186 still ships the mix line the hook replaces', () => {
    expect(THREE_FOG_FRAGMENT).toContain(OLD_MIX);
  });

  it('the patched chunk mixes toward DW_FOG_COLOR, defaulted to fogColor by #ifndef before the use', () => {
    const f = patchFogFragment(THREE_FOG_FRAGMENT);
    expect(f).toContain(NEW_MIX);
    expect(f).not.toContain(OLD_MIX);
    const def = f.indexOf('#ifndef DW_FOG_COLOR');
    expect(def).toBeGreaterThanOrEqual(0);
    expect(f.indexOf('#define DW_FOG_COLOR fogColor')).toBeGreaterThan(def);
    expect(f.indexOf(NEW_MIX)).toBeGreaterThan(f.indexOf('#define DW_FOG_COLOR fogColor'));
  });

  it('with nothing defined first, the chunk expands to the linear factor and today\'s mix toward fogColor', () => {
    const expanded = expandFogColor(patchFogFragment(THREE_FOG_FRAGMENT));
    expect(expanded).toContain(OLD_MIX);
    expect(expanded).toContain(LINEAR_FACTOR);
    expect(expanded).not.toContain('DW_FOG_COLOR');
    // Line for line, the expansion is three's chunk with only the factor line changed (Classic's text).
    expect(expanded.split('\n').filter((l) => l.trim() !== '')).toEqual(
      THREE_FOG_FRAGMENT.replace('float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );', LINEAR_FACTOR).split('\n').filter((l) => l.trim() !== ''),
    );
  });

  it('a program that defines DW_FOG_COLOR first keeps its own colour', () => {
    const expanded = expandFogColor(`#define DW_FOG_COLOR vec3( 1.0, 0.0, 1.0 )\n${patchFogFragment(THREE_FOG_FRAGMENT)}`);
    expect(expanded).toContain('gl_FragColor.rgb = mix( gl_FragColor.rgb, vec3( 1.0, 0.0, 1.0 ), fogFactor );');
  });

  it('patching is idempotent and the installed chunk carries the hook', () => {
    const once = patchFogFragment(THREE_FOG_FRAGMENT);
    expect(patchFogFragment(once)).toBe(once);
    installRetailFog();
    expect(THREE.ShaderChunk.fog_fragment).toContain(NEW_MIX);
    expect(THREE.ShaderChunk.fog_fragment.split('#ifndef DW_FOG_COLOR').length).toBe(2);
  });

  it('a chunk without the mix anchor throws', () => {
    const noMix = THREE_FOG_FRAGMENT.replace('gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );', '');
    expect(() => patchFogFragment(noMix)).toThrow(/anchor/);
  });
});

const LINEAR_FACTOR = 'float fogFactor = fogFar > fogNear ? clamp( ( vFogDepth - fogNear ) / ( fogFar - fogNear ), 0.0, 1.0 ) : step( fogNear, vFogDepth );';
