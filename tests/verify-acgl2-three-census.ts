/**
 * The three.js residue census (tools/lib/acgl2-three-census-lib.ts): the page task parses and is backtick-free, and the classification
 * (owner, A/B/C verdict) and the per-frame table behave as the report relies on. No browser.
 */
import { describe, expect, it } from 'vitest';
import { censusTaskJs, formatCensus, formatResidue, ownerOf, residueOf, sourceOf, summarizeCensus, verdictOf, type CensusRow } from '../tools/lib/acgl2-three-census-lib.ts';

function row(p: Partial<CensusRow>): CensusRow {
  return {
    frame: 0, pass: 'main', type: 'Mesh', name: 'm', chain: ['m'], rootName: 'root', rootType: 'Group', guid: null, wcid: null, player: false, wielded: false,
    material: 'MeshBasicMaterial', materialName: '', program: 'basic', blending: 1, transparent: false, alphaTest: 0, depthWrite: true, layers: 1, cameraLayers: 1,
    renderOrder: 0, triangles: 10, calls: 1, rt: false, instances: 1, acgl2Drew: null, diag: null, batch: null, ...p,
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
  it('the player and wielded items are named, and a tagged overlay is intended three (C)', () => {
    expect(ownerOf(row({ guid: null, player: true }))).toBe('player');
    expect(ownerOf(row({ guid: 7, wielded: true, rootName: 'server_#_x' }))).toBe('wielded');
    const o = row({ chain: ['pin-label'], name: 'pin-label', rootName: 'pin-label' });
    expect(ownerOf(o)).toBe('ui-overlay');
    expect(verdictOf(o)).toBe('C');
  });
  it('the horizon ring, the post chain and the sky dome are named, and the post chain is intended three (C)', () => {
    expect(ownerOf(row({ chain: ['dw-horizon-sector'], name: 'dw-horizon-sector', rootName: 'dw-horizon-ring' }))).toBe('horizon-ring');
    const post = row({ pass: 'other:Mesh', material: 'ShaderMaterial', rootName: '', chain: ['<Mesh>'], name: '' });
    expect(ownerOf(post)).toBe('post-process');
    expect(verdictOf(post)).toBe('B');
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

describe('M6 residue: every non-overlay three render counts', () => {
  const overlays = ['quest-marker', 'pin-beam', 'pin-pool', 'pin-label', 'nav-beam', 'nav-ring', 'nav-label', 'patrol-markers', 'quest-marker-warmup'];
  it('each of the four overlays is exempt, found by its root name or any ancestor', () => {
    for (const n of overlays) {
      expect(sourceOf(row({ name: n, chain: [n], rootName: n }))).toBe('overlay');
      expect(sourceOf(row({ name: 'mesh', chain: ['mesh', n], rootName: 'x' }))).toBe('overlay');
    }
  });
  it('a loosely overlay-like name is NOT exempt (only the tagged overlays are)', () => {
    for (const n of ['nameplate_label', 'selection_ring', 'billboard_x', 'marker', 'hud']) {
      expect(sourceOf(row({ name: n, chain: [n], rootName: n }))).not.toBe('overlay');
    }
  });
  it('hook-time renders (shadow pass, a named offscreen scene) are residue with their own source', () => {
    expect(sourceOf(row({ pass: 'shadow', rt: true }))).toBe('shadow-pass');
    expect(sourceOf(row({ pass: 'other:water_mirror', rt: true }))).toBe('hook:water_mirror');
    expect(sourceOf(row({ pass: 'other:sky_capture', rt: true }))).toBe('hook:sky_capture');
  });
  it('post / composite quads and the sky pre-pass are residue, the main pass is by owner', () => {
    expect(sourceOf(row({ pass: 'other:Mesh', material: 'ShaderMaterial', rootName: '' }))).toBe('post-composite');
    expect(sourceOf(row({ pass: 'other:Scene', material: 'ShaderMaterial', rootName: '' }))).toBe('sky-prepass');
    expect(sourceOf(row({ pass: 'main', chain: ['terrain_a'], name: 'terrain_a' }))).toBe('main:terrain');
  });
  it('residueOf counts only non-overlay draws of the frame and breaks them down by source', () => {
    const rows = [
      row({ pass: 'shadow' }), row({ pass: 'shadow', triangles: 5 }),
      row({ pass: 'other:Mesh', material: 'ShaderMaterial', rootName: '' }),
      row({ pass: 'other:water_mirror' }),
      row({ name: 'nav-ring', chain: ['nav-ring'], rootName: 'nav-ring' }),
      row({ frame: 1, pass: 'shadow' }),
    ];
    const r = residueOf(rows, 0);
    expect(r.total).toBe(4);
    expect(r.overlay).toBe(1);
    expect(r.bySource).toEqual([
      { source: 'shadow-pass', draws: 2, triangles: 15 },
      { source: 'hook:water_mirror', draws: 1, triangles: 10 },
      { source: 'post-composite', draws: 1, triangles: 10 },
    ]);
    expect(formatResidue(r).split('\n')[0]).toBe('residue 4 draws (overlay exempt: 1)');
    expect(residueOf([row({ name: 'pin-beam', chain: ['pin-beam'], rootName: 'pin-beam' })], 0).total).toBe(0);
  });
  it('the page task records the draw count per render() itself and tags offscreen draws', () => {
    const js = censusTaskJs(true, 'acgl2', 1, 1);
    expect(js).toContain('rt: r.getRenderTarget() !== null');
    expect(js).toContain('calls: ent.draws');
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
