/**
 * The three.js residue census (tools/lib/acgl2-three-census-lib.ts): the page task parses and is backtick-free, and the classification
 * (owner, A/B/C verdict) and the per-frame table behave as the report relies on. No browser.
 */
import { describe, expect, it } from 'vitest';
import { censusTaskJs, formatCensus, ownerOf, summarizeCensus, verdictOf, type CensusRow } from '../tools/lib/acgl2-three-census-lib.ts';

function row(p: Partial<CensusRow>): CensusRow {
  return {
    frame: 0, pass: 'main', type: 'Mesh', name: 'm', chain: ['m'], rootName: 'root', rootType: 'Group', guid: null, wcid: null, player: false, wielded: false,
    material: 'MeshBasicMaterial', materialName: '', program: 'basic', blending: 1, transparent: false, alphaTest: 0, depthWrite: true, layers: 1, cameraLayers: 1,
    renderOrder: 0, triangles: 10, calls: 1, instances: 1, acgl2Drew: null, diag: null, batch: null, ...p,
  };
}

describe('census page task', () => {
  it('has no backtick (it sits in a template string) and is a well-formed expression', () => {
    const js = censusTaskJs(true, 'acgl2', 5, 2);
    expect(js.includes('`')).toBe(false);
    expect(() => new Function(`return ${js}`)).not.toThrow();
    expect(js).toContain('const on = true');
    expect(censusTaskJs(false, 'three', 1, 1)).toContain('const on = false');
  });
});

describe('owner and verdict', () => {
  it('a server object root acgl2 drew is a double draw (A); one it did not draw is not yet ported (B)', () => {
    const drew = row({ guid: 0x80001234, rootName: 'server_#_Gigas', acgl2Drew: true });
    const notDrew = row({ guid: 0x80001234, rootName: 'server_#_Gigas', acgl2Drew: false });
    expect(ownerOf(drew)).toBe('server-object');
    expect(verdictOf(drew)).toBe('A');
    expect(verdictOf(notDrew)).toBe('B');
  });
  it('a shadow-pass draw of a drawn root is not counted as a pixel double draw', () => {
    expect(verdictOf(row({ pass: 'shadow', guid: 1, rootName: 'server_#_x', acgl2Drew: true }))).toBe('B');
  });
  it('a batch draw is A only when it shows parts under roots acgl2 drew', () => {
    const b = (under: number) => row({ name: 'dw-objbatch', batch: { shown: 5, roots: 2, rootsDrawnByAcgl2: under > 0 ? 1 : 0, partsUnderDrawnRoots: under, sample: [] } });
    expect(ownerOf(b(0))).toBe('object-batch');
    expect(verdictOf(b(0))).toBe('B');
    expect(verdictOf(b(3))).toBe('A');
  });
  it('the player and wielded items are named, and an overlay is intended three (C)', () => {
    expect(ownerOf(row({ guid: null, player: true }))).toBe('player');
    expect(ownerOf(row({ guid: 7, wielded: true, rootName: 'server_#_x' }))).toBe('wielded');
    const o = row({ chain: ['nameplate_label'], name: 'nameplate_label' });
    expect(ownerOf(o)).toBe('ui-overlay');
    expect(verdictOf(o)).toBe('C');
  });
  it('the horizon ring, the post chain and the sky dome are named, and the post chain is intended three (C)', () => {
    expect(ownerOf(row({ chain: ['dw-horizon-sector'], name: 'dw-horizon-sector', rootName: 'dw-horizon-ring' }))).toBe('horizon-ring');
    const post = row({ pass: 'other:Mesh', material: 'ShaderMaterial', rootName: '', chain: ['<Mesh>'], name: '' });
    expect(ownerOf(post)).toBe('post-process');
    expect(verdictOf(post)).toBe('C');
    const dome = row({ pass: 'other:Scene', material: 'ShaderMaterial', rootName: '', chain: ['<Mesh>'], name: '' });
    expect(ownerOf(dome)).toBe('sky-dome');
    expect(verdictOf(dome)).toBe('B');
  });
  it('terrain, sky, water, particles and cells are told apart by their chain names', () => {
    expect(ownerOf(row({ chain: ['terrain_pool_3'], name: 'terrain_pool_3' }))).toBe('terrain');
    expect(ownerOf(row({ chain: ['skydome'], name: 'skydome', rootName: 'skydome' }))).toBe('sky');
    expect(ownerOf(row({ chain: ['water_plane'], name: 'water_plane', rootName: 'water_plane' }))).toBe('water');
    expect(ownerOf(row({ chain: ['particle_x'], name: 'particle_x', rootName: 'emitter_root' }))).toBe('particles');
    expect(ownerOf(row({ chain: ['envcell_#'], name: 'envcell_#', rootName: 'envcell_#' }))).toBe('cell');
    expect(ownerOf(row({ chain: ['zzz'], name: 'zzz', rootName: 'zzz' }))).toBe('other');
  });
});

describe('summary', () => {
  it('folds rows of one frame by pass, owner, verdict, program and layer, largest triangles first, and ignores other frames', () => {
    const rows = [
      row({ chain: ['terrain_a'], name: 'terrain_a', triangles: 100 }),
      row({ chain: ['terrain_b'], name: 'terrain_b', triangles: 50 }),
      row({ chain: ['skydome'], name: 'skydome', rootName: 'skydome', triangles: 300, program: 'sky' }),
      row({ frame: 1, triangles: 999 }),
    ];
    const s = summarizeCensus(rows, 0);
    expect(s.map((l) => [l.owner, l.draws, l.triangles])).toEqual([['sky', 1, 300], ['terrain', 2, 150]]);
    expect(formatCensus(s).split('\n')).toHaveLength(2 + 2);
  });
});
