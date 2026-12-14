/**
 * The marker adopter's COPY LOOP (dreamweave/acgl2/markerAdopter.ts): what is in the marker record (packages/world-geom/src/records/markers.ts) reaches acgl2's MarkerPass
 * through `MarkerTarget`, by version counter, with removals and the per-frame item list. No overlay is involved: the record is written the way a record-native overlay writes it.
 */
import { describe, expect, it } from 'vitest';
import { MarkerAdopter, type MarkerItemShape, type MarkerTarget } from '../packages/renderer/src/dreamweave/acgl2/markerAdopter.js';
import { BLEND_ADDITIVE, MarkerRecord } from '@ac/world-geom/records/markers.js';

class Target implements MarkerTarget {
  active = false;
  meshes = new Map<number, ArrayLike<number>>();
  textures = new Map<number, unknown>();
  defineMeshCalls = 0;
  defineTextureCalls = 0;
  removedMeshes: number[] = [];
  removedTextures: number[] = [];
  items: MarkerItemShape[] = [];
  defineMesh(id: number, positions: ArrayLike<number>): boolean { this.defineMeshCalls++; this.meshes.set(id, positions); return true; }
  removeMesh(id: number): boolean { this.removedMeshes.push(id); return this.meshes.delete(id); }
  defineTexture(id: number, source: unknown): boolean { this.defineTextureCalls++; this.textures.set(id, source); return true; }
  removeTexture(id: number): boolean { this.removedTextures.push(id); return this.textures.delete(id); }
  begin(): void { this.items = []; }
  next(): MarkerItemShape {
    const it = { mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 };
    this.items.push(it);
    return it;
  }
}

const none = { quest: () => null, pins: () => null, nav: () => null, patrol: () => null };
const TRI = [0, 0, 0, 1, 0, 0, 0, 1, 0];

function setup() {
  const rec = new MarkerRecord();
  const adopter = new MarkerAdopter(none, rec);
  const mesh = rec.allocMeshId(), tex = rec.allocTextureId();
  rec.defineMesh(mesh, TRI, [0, 1, 2]);
  rec.defineTexture(tex, { width: 4, height: 4 });
  const write = (): void => {
    const it = rec.next();
    it.mesh = mesh; it.x = 1.5; it.y = 2.5; it.z = 3.5; it.yaw = 0.25; it.sx = 2; it.sy = 3; it.sz = 4; it.r = 0.5; it.g = 0.25; it.b = 0.125; it.a = 0.75;
    it.blend = BLEND_ADDITIVE; it.shade = 2; it.tex = tex; it.cull = 1; it.far = true; it.offsetFactor = -1; it.offsetUnits = -2; it.order = 7; it.count = 3;
  };
  return { rec, adopter, mesh, tex, write };
}

describe('MarkerAdopter copy loop (record -> MarkerPass)', () => {
  it('copies EVERY item field: a distinct value in each key of rec.next() arrives in the target item', () => {
    const s = setup();
    const t = new Target();
    const it = s.rec.next();
    const keys = Object.keys(it) as Array<keyof typeof it>;
    keys.forEach((k, i) => { (it as unknown as Record<string, unknown>)[k] = k === 'far' ? true : 100 + i; });
    const want = { ...it };
    s.adopter.frame(t);
    expect(t.items).toHaveLength(1);
    for (const k of keys) expect([k, t.items[0][k as keyof MarkerItemShape]]).toEqual([k, want[k]]);
    expect(keys).toContain('depth');
  });

  it('an item type without depth (acgl2 before #605) is copied without inventing the field', () => {
    const s = setup();
    const t = new Target();
    t.next = () => { const x = { mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 }; t.items.push(x); return x; };
    s.write();
    s.adopter.frame(t);
    expect('depth' in t.items[0]).toBe(false);
  });

  it('copies a new mesh, a new texture and every item field, and turns the pass on', () => {
    const s = setup();
    const t = new Target();
    s.write();
    expect(s.adopter.frame(t)).toBe(1);
    expect(t.active).toBe(true);
    expect(t.meshes.get(s.mesh)).toEqual(TRI);
    expect(t.textures.get(s.tex)).toEqual({ width: 4, height: 4 });
    expect(t.items).toMatchObject([{ mesh: s.mesh, x: 1.5, y: 2.5, z: 3.5, yaw: 0.25, sx: 2, sy: 3, sz: 4, r: 0.5, g: 0.25, b: 0.125, a: 0.75, blend: BLEND_ADDITIVE, shade: 2, tex: s.tex, cull: 1, far: true, offsetFactor: -1, offsetUnits: -2, order: 7, count: 3 }]);
  });

  it('copies a def again only when its version moved (a redefine, a touch), never otherwise', () => {
    const s = setup();
    const t = new Target();
    s.write(); s.adopter.frame(t);
    expect([t.defineMeshCalls, t.defineTextureCalls]).toEqual([1, 1]);
    s.write(); s.adopter.frame(t);
    expect([t.defineMeshCalls, t.defineTextureCalls]).toEqual([1, 1]);
    s.rec.touchTexture(s.tex);
    s.write(); s.adopter.frame(t);
    expect([t.defineMeshCalls, t.defineTextureCalls]).toEqual([1, 2]);
    s.rec.touchMesh(s.mesh);
    s.adopter.frame(t);
    expect([t.defineMeshCalls, t.defineTextureCalls]).toEqual([2, 2]);
  });

  it('clears the item list after copying: a frame writes its own items, an unwritten frame queues none and turns the pass off', () => {
    const s = setup();
    const t = new Target();
    s.write(); s.write();
    expect(s.adopter.frame(t)).toBe(2);
    expect(s.rec.itemCount).toBe(0);
    expect(s.adopter.frame(t)).toBe(0);
    expect(t.items).toEqual([]);
    expect(t.active).toBe(false);
  });

  it('forwards removals once, for defs the target holds', () => {
    const s = setup();
    const t = new Target();
    s.write(); s.adopter.frame(t);
    s.rec.removeMesh(s.mesh); s.rec.removeTexture(s.tex);
    s.adopter.frame(t);
    s.adopter.frame(t);
    expect(t.removedMeshes).toEqual([s.mesh]);
    expect(t.removedTextures).toEqual([s.tex]);
    expect(t.meshes.size).toBe(0);
  });

  it('a different target gets every def again and the old one is switched off; the same target after a release keeps its copies', () => {
    const s = setup();
    const a = new Target(), b = new Target();
    s.write(); s.adopter.frame(a);
    s.adopter.release();
    expect(a.active).toBe(false);
    s.write(); s.adopter.frame(a);
    expect(a.defineMeshCalls).toBe(1);
    s.write(); s.adopter.frame(b);
    expect(a.active).toBe(false);
    expect(b.active).toBe(true);
    expect(b.meshes.has(s.mesh)).toBe(true);
    expect(b.textures.has(s.tex)).toBe(true);
  });

  it('a null target releases and drops the frame\'s items', () => {
    const s = setup();
    const t = new Target();
    s.write(); s.adopter.frame(t);
    s.write();
    expect(s.adopter.frame(null)).toBe(0);
    expect(t.active).toBe(false);
    expect(s.rec.itemCount).toBe(0);
  });
});
