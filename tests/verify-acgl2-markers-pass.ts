/**
 * acgl2 world markers (M6), the GPU side: `MarkerPass` (packages/acgl2/src/world/Markers.ts) on the fake GL. What the pass does with the plain numbers the host hands it:
 * one upload per texture and none the next frame, the delete after a removeTexture (the "freed when a label changes" requirement), the draw order (opaque first, then blended by
 * renderOrder and far to near), the polygon-offset pipelines, the re-upload after a lost context, and the garbage and idle frees that must run while the pass is inactive.
 * The pixels are tools/acgl2-markers-gl-smoke.ts's job; the host conversion is tests/verify-acgl2-markers.ts's.
 */
import { describe, expect, it } from 'vitest';
import { MARKER_BLEND_ADDITIVE, MARKER_BLEND_NORMAL, MARKER_BLEND_OPAQUE, MARKER_QUAD, MARKER_SHADE_COLOR, MARKER_SHADE_SPRITE, MARKER_TEXTURE_IDLE_FRAMES, type MarkerItem } from '../packages/acgl2/src/world/Markers.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

/** A pass on the fake GL with its view known, and a helper that reads the log from a mark. */
function pass() {
  const r = rig();
  const m = r.a.markers!;
  const f = frame([0, 0, 0]);
  const cam = new Float64Array([0, 0, 0]);
  const begin = (): void => { m.beginFrame(f.view); };
  /** A mesh of `tris` triangles (its index count is 3 * tris: the draw call that drew it says which mesh it was). */
  const mesh = (id: number, tris: number): void => {
    const pos: number[] = [], idx: number[] = [];
    for (let t = 0; t < tris; t++) { pos.push(0, 0, t, 1, 0, t, 0, 1, t); idx.push(t * 3, t * 3 + 1, t * 3 + 2); }
    expect(m.defineMesh(id, pos, idx)).toBe(true);
  };
  const item = (mesh: number, set: Partial<MarkerItem> = {}): MarkerItem => Object.assign(m.next(), { mesh }, set);
  const count = (name: string, from: number): number => r.fake.count(name, from);
  const draws = (from: number): number[] => r.fake.since(from).filter((c) => c.name === 'drawElements').map((c) => c.args[1] as number);
  return { r, m, f, cam, begin, mesh, item, count, draws, mark: () => r.fake.log.length };
}

const RGBA_2X2 = { width: 2, height: 2, data: new Uint8Array(16).fill(255) };

describe('MarkerPass on the fake GL: textures', () => {
  it('uploads a texture once, not again the next frame, and deletes it after removeTexture', () => {
    const p = pass();
    expect(p.m.defineTexture(1, RGBA_2X2)).toBe(true);
    p.begin(); p.m.begin(); p.m.active = true;
    p.item(MARKER_QUAD, { shade: MARKER_SHADE_SPRITE, tex: 1, blend: MARKER_BLEND_NORMAL, z: 5 });
    const at = p.mark();
    expect(p.m.draw(p.cam)).toBe(1);
    expect(p.count('createTexture', at)).toBe(1);
    expect(p.count('texImage2D', at)).toBe(1);
    const at2 = p.mark();
    p.begin(); p.m.begin();
    p.item(MARKER_QUAD, { shade: MARKER_SHADE_SPRITE, tex: 1, blend: MARKER_BLEND_NORMAL, z: 5 });
    expect(p.m.draw(p.cam)).toBe(1);
    expect(p.count('texImage2D', at2)).toBe(0); // nothing re-uploaded
    expect(p.count('createTexture', at2)).toBe(0);
    // the label changed: the host removes the old picture, and the next draw frees its GL texture
    expect(p.m.removeTexture(1)).toBe(true);
    const at3 = p.mark();
    p.begin(); p.m.begin();
    p.item(MARKER_QUAD, { shade: MARKER_SHADE_SPRITE, tex: 1, blend: MARKER_BLEND_NORMAL, z: 5 });
    expect(p.m.draw(p.cam)).toBe(0); // its item names a texture that is gone: skipped, not drawn
    expect(p.m.stats.skipped).toBe(1);
    expect(p.count('deleteTexture', at3)).toBe(1);
  });

  it('a lost context re-uploads the textures and meshes on the next draw', () => {
    const p = pass();
    p.mesh(1, 1);
    p.m.defineTexture(1, RGBA_2X2);
    const once = (): void => { p.begin(); p.m.begin(); p.m.active = true; p.item(1, { shade: MARKER_SHADE_SPRITE, tex: 1, blend: MARKER_BLEND_NORMAL, z: 5 }); p.m.draw(p.cam); };
    once();
    const at = p.mark();
    once();
    expect(p.count('texImage2D', at)).toBe(0);
    p.m.contextLost();
    const at2 = p.mark();
    once();
    expect(p.count('createTexture', at2)).toBe(1);
    expect(p.count('texImage2D', at2)).toBe(1);
    expect(p.count('createBuffer', at2)).toBeGreaterThan(0); // the meshes went back up too
  });

  it('while the pass is inactive it still frees a removed texture, and a texture nobody drew for the idle window', () => {
    const p = pass();
    p.m.defineTexture(1, RGBA_2X2);
    p.m.defineTexture(2, RGBA_2X2);
    p.begin(); p.m.begin(); p.m.active = true;
    p.item(MARKER_QUAD, { shade: MARKER_SHADE_SPRITE, tex: 1, blend: MARKER_BLEND_NORMAL, z: 5 });
    p.item(MARKER_QUAD, { shade: MARKER_SHADE_SPRITE, tex: 2, blend: MARKER_BLEND_NORMAL, z: 5 });
    p.m.draw(p.cam); // both uploaded
    // the host removes texture 2 and the adopter goes quiet (every marker gone): active false
    p.m.removeTexture(2);
    p.m.active = false;
    const at = p.mark();
    p.begin();
    expect(p.m.draw(p.cam)).toBe(0);
    expect(p.count('deleteTexture', at)).toBe(1); // the garbage loop ran with the pass inactive
    // texture 1 stays defined but unused: after the idle window its GL texture goes
    const at2 = p.mark();
    for (let i = 0; i < MARKER_TEXTURE_IDLE_FRAMES + 130; i++) { p.begin(); p.m.draw(p.cam); }
    expect(p.count('deleteTexture', at2)).toBe(1);
    // and it comes back when a marker uses it again
    const at3 = p.mark();
    p.begin(); p.m.begin(); p.m.active = true;
    p.item(MARKER_QUAD, { shade: MARKER_SHADE_SPRITE, tex: 1, blend: MARKER_BLEND_NORMAL, z: 5 });
    expect(p.m.draw(p.cam)).toBe(1);
    expect(p.count('texImage2D', at3)).toBe(1);
  });
});

describe('MarkerPass on the fake GL: draw order and pipelines', () => {
  it('draws opaque first, then blended by renderOrder, then far to near (the draw calls name the meshes by their index counts)', () => {
    const p = pass();
    p.mesh(1, 1); p.mesh(2, 2); p.mesh(3, 3); p.mesh(4, 4);
    p.begin(); p.m.begin(); p.m.active = true;
    // queued in an order that is none of the expected ones
    p.item(3, { blend: MARKER_BLEND_ADDITIVE, order: 1, z: 50 }); // later renderOrder: last
    p.item(1, { blend: MARKER_BLEND_ADDITIVE, order: 0, z: 10 }); // near: after the far one of the same order
    p.item(4, { blend: MARKER_BLEND_OPAQUE, order: 5, z: 90 }); // opaque: first whatever its order and distance
    p.item(2, { blend: MARKER_BLEND_NORMAL, order: 0, z: 30 }); // far: before the near one
    const at = p.mark();
    expect(p.m.draw(p.cam)).toBe(4);
    expect(p.draws(at)).toEqual([12, 6, 3, 9]);
  });

  it('keeps the host order among opaque items and among blended items of equal order and distance (a stable sort)', () => {
    const p = pass();
    p.mesh(1, 1); p.mesh(2, 2); p.mesh(3, 3);
    p.begin(); p.m.begin(); p.m.active = true;
    p.item(2, { blend: MARKER_BLEND_NORMAL, z: 10 });
    p.item(1, { blend: MARKER_BLEND_NORMAL, z: 10 });
    p.item(3, { blend: MARKER_BLEND_NORMAL, z: 10 });
    const at = p.mark();
    p.m.draw(p.cam);
    expect(p.draws(at)).toEqual([6, 3, 9]);
  });

  it('applies an item\'s polygon offset through its pipeline, and none for an item without one', () => {
    const p = pass();
    p.mesh(1, 1);
    p.begin(); p.m.begin(); p.m.active = true;
    p.item(1, { blend: MARKER_BLEND_NORMAL, z: 10, offsetFactor: -2, offsetUnits: -3 });
    const at = p.mark();
    p.m.draw(p.cam);
    const offsets = p.r.fake.since(at).filter((c) => c.name === 'polygonOffset').map((c) => c.args);
    expect(offsets).toEqual([[-2, -3]]);
    // a plain item of the same blend and cull rebuilds the pipeline without it (the key is blend and cull, the offset is compared)
    p.begin(); p.m.begin();
    p.item(1, { blend: MARKER_BLEND_NORMAL, z: 10 });
    const at2 = p.mark();
    p.m.draw(p.cam);
    expect(p.r.fake.since(at2).filter((c) => c.name === 'polygonOffset' && (c.args[0] !== 0 || c.args[1] !== 0))).toEqual([]);
    const fill = (at: number, name: string): number => p.r.fake.since(at).filter((c) => c.name === name && c.args[0] === 0x8037).length; // POLYGON_OFFSET_FILL
    expect(fill(at2, 'disable')).toBe(1); // switched off for the plain item
    // and back: the offset is applied again, not remembered as off
    p.begin(); p.m.begin();
    p.item(1, { blend: MARKER_BLEND_NORMAL, z: 10, offsetFactor: -2, offsetUnits: -3 });
    const at3 = p.mark();
    p.m.draw(p.cam);
    expect(fill(at3, 'enable')).toBe(1); // and on again (the cache keeps the last factor and units, so the enable is what shows)
  });

  it('draws nothing, and uploads nothing for items, while the pass is inactive or the view is unknown', () => {
    const p = pass();
    p.mesh(1, 1);
    p.begin(); p.m.begin(); p.item(1, { blend: MARKER_BLEND_NORMAL, z: 10, shade: MARKER_SHADE_COLOR }); // active stays false
    const at = p.mark();
    expect(p.m.draw(p.cam)).toBe(0);
    expect(p.draws(at)).toEqual([]);
    p.m.active = true;
    p.m.beginFrame(undefined); // no view this frame
    p.m.begin(); p.item(1, { blend: MARKER_BLEND_NORMAL, z: 10 });
    expect(p.m.draw(p.cam)).toBe(0);
  });
});
