/**
 * acgl2 world markers (M6), the HOST side: dreamweave/acgl2/markerAdopter.ts turns the four overlays' three meshes (quest glyphs, pin and Nav beams, pools and labels, Patrol's rings and
 * ribbon) into the plain numbers acgl2's `MarkerPass` draws, and hands the three objects it took to the frame to leave out of three's main pass. The overlays are the REAL classes
 * (QuestMarkerOverlay, PinBeamOverlay, NavWaypointOverlay, PatrolMarkerOverlay) driven the way main.ts drives them; the target is a recording fake that satisfies the `MarkerTarget` shape,
 * so what is asserted is what acgl2 RECEIVES (item fields, mesh data, the hidden list), not the records the adopter keeps. The pixels are tools/acgl2-markers-gl-smoke.ts's job.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import * as Acgl2Markers from '../packages/acgl2/src/world/Markers.ts';
import * as Adopter from '../packages/renderer/src/dreamweave/acgl2/markerAdopter.js';
import { MarkerAdopter, type MarkerItemShape, type MarkerTarget } from '../packages/renderer/src/dreamweave/acgl2/markerAdopter.js';
import { QuestMarkerOverlay } from '../packages/renderer/src/dreamweave/quests/QuestMarkerOverlay.js';
import { QuestStatus } from '../packages/renderer/src/dreamweave/quests/questStatus.js';
import { QUEST_MARKER_HINT_SCALE, QUEST_MARKER_SIZE } from '../packages/renderer/src/dreamweave/quests/questMarkers.js';
import { GLYPH_HEIGHT } from '../packages/renderer/src/dreamweave/quests/questGlyphMesh.js';
import { PIN_POOL_RADIUS, PIN_SLOT_COUNT, PLAYER_POOL_INTENSITY, PinBeamOverlay } from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { PIN_COLORS, pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { NAV_COLOR } from '../packages/renderer/src/dreamweave/nav/navWaypoint.js';
import { NAV_COLUMN_RADIUS, NavWaypointOverlay } from '../packages/renderer/src/dreamweave/nav/NavWaypointOverlay.js';
import { NavStepKind, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { PATROL_LATER_OPACITY, PATROL_NEXT_OPACITY, PatrolMarkerOverlay } from '../packages/renderer/src/dreamweave/autoplay/PatrolMarkerOverlay.js';

/** A recording `MarkerTarget`: it hands out fresh default items (as acgl2's `next()` resets them) and keeps what it was given. */
class FakeTarget implements MarkerTarget {
  active = false;
  meshes = new Map<number, { positions: number[]; indices: number[]; normals: number[] | null; colors: number[] | null; dynamic: boolean }>();
  textures = new Map<number, unknown>();
  defines = 0;
  items: MarkerItemShape[] = [];
  begun = 0;
  defineMesh(id: number, positions: ArrayLike<number>, indices: ArrayLike<number>, normals?: ArrayLike<number> | null, colors?: ArrayLike<number> | null, dynamic = false): boolean {
    this.defines++;
    this.meshes.set(id, { positions: Array.from(positions), indices: Array.from(indices), normals: normals ? Array.from(normals) : null, colors: colors ? Array.from(colors) : null, dynamic });
    return true;
  }
  removed = { meshes: 0, textures: 0 };
  removeMesh(id: number): boolean { this.removed.meshes++; return this.meshes.delete(id); }
  defineTexture(id: number, source: unknown): boolean { this.textures.set(id, source); return true; }
  removeTexture(id: number): boolean { this.removed.textures++; return this.textures.delete(id); }
  begin(): void { this.items = []; this.begun++; }
  next(): MarkerItemShape {
    const it: MarkerItemShape = {
      mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0,
    };
    this.items.push(it);
    return it;
  }
}

const labelTexture = (w: number, h: number): { texture: THREE.Texture; width: number; height: number } => {
  const t = new THREE.Texture({ width: w, height: h } as unknown as HTMLCanvasElement);
  t.needsUpdate = true;
  return { texture: t, width: w, height: h };
};
const matcapTexture = (): THREE.Texture => { const t = new THREE.Texture({ width: 8, height: 8 } as unknown as HTMLCanvasElement); t.needsUpdate = true; return t; };

const CELL = 0xa9b4001c;
const base = pinWorld({ cellId: CELL, x: 60, y: 60, z: 30 });
const viewer = { x: base.x, y: base.y + 1.7, z: base.z };
const pinEntry = (slot: number, dx: number, dz: number, label: string) => ({ slot, flags: 0, cellId: CELL, x: 60 + dx, y: 60 + dz, z: base.y, realmId: 1, label, place: '' });
const navStep = (dx: number, dz: number): NavStep => ({ kind: NavStepKind.Walk, flags: 0, cell: CELL, x: 60 + dx, y: 60 + dz, z: base.y, realm: 1, distance: 0, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Reach the shrine' });

function world() {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1.5, 0.1, 6000);
  camera.position.set(viewer.x, viewer.y, viewer.z);
  camera.updateMatrixWorld(true);
  const quest = new QuestMarkerOverlay(scene, () => matcapTexture());
  const pins = new PinBeamOverlay(scene, (text) => labelTexture(10 + text.length * 6, 16));
  const nav = new NavWaypointOverlay(scene, (text) => labelTexture(10 + text.length * 6, 16));
  const patrol = new PatrolMarkerOverlay(scene);
  const adopter = new MarkerAdopter({ quest: () => quest, pins: () => pins, nav: () => nav, patrol: () => patrol });
  const target = new FakeTarget();
  return { scene, camera, quest, pins, nav, patrol, adopter, target };
}
const linear = (css: string): { r: number; g: number; b: number } => { const c = new THREE.Color(css); return { r: c.r, g: c.g, b: c.b }; };

describe('acgl2 world markers: the host contract', () => {
  it('repeats acgl2\'s MarkerPass constants (the module is loaded lazily, so the adopter holds copies)', () => {
    expect(Adopter.MARKER_QUAD).toBe(Acgl2Markers.MARKER_QUAD);
    expect([Adopter.BLEND_NORMAL, Adopter.BLEND_ADDITIVE, Adopter.BLEND_OPAQUE]).toEqual([Acgl2Markers.MARKER_BLEND_NORMAL, Acgl2Markers.MARKER_BLEND_ADDITIVE, Acgl2Markers.MARKER_BLEND_OPAQUE]);
    expect([Adopter.SHADE_COLOR, Adopter.SHADE_MATCAP, Adopter.SHADE_SPRITE]).toEqual([Acgl2Markers.MARKER_SHADE_COLOR, Acgl2Markers.MARKER_SHADE_MATCAP, Acgl2Markers.MARKER_SHADE_SPRITE]);
    expect([Adopter.CULL_NONE, Adopter.CULL_BACK, Adopter.CULL_FRONT]).toEqual([Acgl2Markers.MARKER_CULL_NONE, Acgl2Markers.MARKER_CULL_BACK, Acgl2Markers.MARKER_CULL_FRONT]);
  });

  it('quest markers: a matcap body and a black BackSide outline per marker, the glyph mirror baked into the mesh, the hint scale and the yaw carried over', () => {
    const w = world();
    w.quest.setMarkers([{ guid: 1, status: QuestStatus.Available, lift: 1.0, dist: 8 }, { guid: 2, status: QuestStatus.TurnIn, lift: 1.5, dist: 8 }], new Set([2]));
    const places: Record<number, { x: number; y: number; z: number }> = { 1: { x: base.x - 1, y: base.y, z: base.z + 6 }, 2: { x: base.x + 2, y: base.y, z: base.z + 4 } };
    w.quest.follow((g) => places[g] ?? null, w.camera);
    const hidden: THREE.Object3D[] = [];
    expect(w.adopter.frame(w.target, hidden)).toBe(4);
    expect(w.target.active).toBe(true);
    expect(hidden).toEqual([w.quest.markerOf(1), w.quest.markerOf(2)]);
    const [body1, outline1, body2, outline2] = w.target.items;
    const k = QUEST_MARKER_SIZE / GLYPH_HEIGHT;
    // positions: the object's place plus its lift; yaw: toward the camera
    expect([body1.x, body1.y, body1.z]).toEqual([places[1].x, places[1].y + 1.0, places[1].z]);
    expect(body1.yaw).toBeCloseTo(Math.atan2(viewer.x - places[1].x, viewer.z - places[1].z), 6);
    expect(body2.y).toBe(places[2].y + 1.5);
    // scale: positive (the mirror is baked), the hinted marker larger by the hint scale
    expect(body1.sx).toBeCloseTo(k, 6);
    expect(body2.sx).toBeCloseTo(k * QUEST_MARKER_HINT_SCALE, 6);
    expect(QUEST_MARKER_HINT_SCALE).toBeGreaterThan(1);
    // the body: opaque matcap on a texture acgl2 was given; the outline: opaque, flat 0x141414 (linear), faces culled the other way round
    expect(body1.shade).toBe(Adopter.SHADE_MATCAP);
    expect(body1.blend).toBe(Adopter.BLEND_OPAQUE);
    expect(body1.cull).toBe(Adopter.CULL_BACK);
    expect(w.target.textures.has(body1.tex)).toBe(true);
    expect(outline1.shade).toBe(Adopter.SHADE_COLOR);
    expect(outline1.cull).toBe(Adopter.CULL_FRONT);
    expect(outline1.blend).toBe(Adopter.BLEND_OPAQUE);
    expect(outline1.r).toBeCloseTo(linear('#141414').r, 6);
    expect(outline2.mesh).not.toBe(outline1.mesh); // the ask and the bang glyph have their own outline shells
    expect(body1.mesh).not.toBe(body2.mesh); // ask and bang are different glyphs
    // the mesh acgl2 holds is the glyph MIRRORED in x with the winding reversed
    let src: THREE.BufferGeometry | null = null;
    w.quest.forEachMarker((m) => { if (m.root === w.quest.markerOf(1)) src = m.bodyGeometry; });
    const geo = src as unknown as THREE.BufferGeometry;
    const held = w.target.meshes.get(body1.mesh)!;
    const px = geo.getAttribute('position').array;
    expect(held.positions.slice(0, 9)).toEqual([-px[0], px[1], px[2], -px[3], px[4], px[5], -px[6], px[7], px[8]].map((v) => Math.fround(v)));
    const idx = geo.index!.array;
    expect(held.indices.slice(0, 3)).toEqual([idx[0], idx[2], idx[1]]);
    expect(held.normals![0]).toBeCloseTo(-geo.getAttribute('normal').array[0], 6);
  });

  it('a quest marker follow() hid this frame is not queued and not hidden from three', () => {
    const w = world();
    w.quest.setMarkers([{ guid: 1, status: QuestStatus.Available, lift: 1, dist: 5 }], undefined);
    w.quest.follow(() => null, w.camera);
    const hidden: THREE.Object3D[] = [];
    expect(w.adopter.frame(w.target, hidden)).toBe(0);
    expect(hidden).toEqual([]);
    expect(w.target.active).toBe(false);
  });

  it('pins: an additive double-sided beam and pool, a far beam at far-plane depth, a label sprite on a texture, and the three meshes handed to the frame', () => {
    const w = world();
    w.pins.update([pinEntry(1, -2, 14, 'Home'), pinEntry(2, 0, 2900, 'Far one')], viewer, false, w.camera);
    const hidden: THREE.Object3D[] = [];
    const n = w.adopter.frame(w.target, hidden);
    // slot 1 near: beam + pool + label; slot 2 far: the beam only (no pool or label beyond the range)
    expect(n).toBe(4);
    expect(hidden).toEqual([w.pins.beamOf(1), w.pins.poolOf(1), w.pins.labelOf(1), w.pins.beamOf(2)]);
    const [beam, pool, label, far] = w.target.items;
    const col = linear(PIN_COLORS[0]);
    for (const it of [beam, pool, far]) {
      expect(it.blend).toBe(Adopter.BLEND_ADDITIVE);
      expect(it.cull).toBe(Adopter.CULL_NONE);
      expect(it.shade).toBe(Adopter.SHADE_COLOR);
    }
    expect([beam.r, beam.g, beam.b].map((v) => +v.toFixed(5))).toEqual([col.r, col.g, col.b].map((v) => +v.toFixed(5)));
    expect(pool.r).toBeCloseTo(col.r * PLAYER_POOL_INTENSITY, 6);
    expect([pool.sx, pool.sy, pool.sz]).toEqual([PIN_POOL_RADIUS, PIN_POOL_RADIUS, PIN_POOL_RADIUS]);
    expect(beam.far).toBe(false);
    expect(far.far).toBe(true);
    // the beam's radius follows the camera distance (constant on-screen width): the far beam is much fatter than the near one
    expect(far.sx).toBeGreaterThan(beam.sx * 4);
    expect(beam.mesh).toBe(far.mesh); // one shared beam mesh
    expect(label.shade).toBe(Adopter.SHADE_SPRITE);
    expect(label.mesh).toBe(Adopter.MARKER_QUAD);
    expect(label.blend).toBe(Adopter.BLEND_NORMAL);
    expect(label.order).toBe(11);
    expect(w.target.textures.has(label.tex)).toBe(true);
    const sprite = w.pins.labelOf(1)!;
    expect([label.x, label.y, label.z]).toEqual([sprite.position.x, sprite.position.y, sprite.position.z]);
    expect([label.sx, label.sy]).toEqual([sprite.scale.x, sprite.scale.y]);
  });

  it('pins: a label whose text changed replaces its texture (the old one is removed when three disposes it)', () => {
    const w = world();
    w.pins.update([pinEntry(1, 0, 14, 'Home')], viewer, false, w.camera);
    w.adopter.frame(w.target, []);
    const first = w.target.items.find((i) => i.shade === Adopter.SHADE_SPRITE)!.tex;
    expect(w.target.textures.has(first)).toBe(true);
    w.pins.update([pinEntry(1, 0, 14, 'Elsewhere')], viewer, false, w.camera); // new text -> new texture, the old one disposed by the overlay
    w.adopter.frame(w.target, []);
    const second = w.target.items.find((i) => i.shade === Adopter.SHADE_SPRITE)!.tex;
    expect(second).not.toBe(first);
    expect(w.target.textures.has(first)).toBe(false);
    expect(w.target.textures.has(second)).toBe(true);
  });

  it('a label disposed while the adopter is released (a frame three draws) still frees acgl2\'s copy of it', () => {
    const w = world();
    w.pins.update([pinEntry(1, 0, 14, 'Home')], viewer, false, w.camera);
    w.adopter.frame(w.target, []);
    const first = w.target.items.find((i) => i.shade === Adopter.SHADE_SPRITE)!.tex;
    expect(w.target.textures.has(first)).toBe(true);
    const beamMesh = w.target.items.find((i) => i.mesh >= 0 && i.shade !== Adopter.SHADE_SPRITE)!.mesh;
    expect(w.target.meshes.has(beamMesh)).toBe(true);
    w.adopter.frame(null, []); // ?acgl2markers=0 flipped, or acgl2 off: the adopter is released, acgl2 keeps its copies
    w.pins.update([pinEntry(1, 0, 14, 'Elsewhere')], viewer, false, w.camera); // the overlay disposes the old label texture now
    expect(w.target.textures.has(first)).toBe(false);
    w.pins.beamOf(1)!.geometry.dispose(); // and a geometry disposed in the same window
    expect(w.target.meshes.has(beamMesh)).toBe(false);
  });

  it('a geometry or texture disposed and then used again is listened to once: one removal per dispose', () => {
    const w = world();
    w.pins.update([pinEntry(1, 0, 14, 'Home')], viewer, false, w.camera);
    w.adopter.frame(w.target, []);
    const label = w.pins.labelOf(1)!;
    const tex = label.material.map!;
    const beamGeo = w.pins.beamOf(1)!.geometry;
    const listeners = (o: THREE.EventDispatcher<{ dispose: object }>): number => ((o as unknown as { _listeners?: { dispose?: unknown[] } })._listeners?.dispose?.length ?? 0); // three's own list
    let texListeners = -1, geoListeners = -1;
    for (let round = 0; round < 3; round++) {
      w.target.removed.textures = 0; w.target.removed.meshes = 0;
      tex.dispose(); beamGeo.dispose(); // the adopter's records go, and the next frame defines them again
      expect(w.target.removed.textures).toBe(1);
      expect(w.target.removed.meshes).toBe(1);
      w.adopter.frame(w.target, []);
      if (round === 0) { texListeners = listeners(tex as never); geoListeners = listeners(beamGeo as never); expect(texListeners).toBeGreaterThan(0); expect(geoListeners).toBeGreaterThan(0); }
      else { expect(listeners(tex as never)).toBe(texListeners); expect(listeners(beamGeo as never)).toBe(geoListeners); } // no listener piles up per dispose
    }
  });

  it('nav: the beam, the ground ring and the label, in the Nav colour, with the indoor column scaled by the overlay', () => {
    const w = world();
    w.nav.update({ kind: 'route', indicator: 2, current: 0, steps: [navStep(2, 80)] }, viewer, false, CELL, null, w.camera);
    const hidden: THREE.Object3D[] = [];
    expect(w.adopter.frame(w.target, hidden)).toBe(2); // beam + label; the ring shows only within NAV_RING_RANGE (60 m)
    expect(hidden).toEqual([w.nav.beamMesh, w.nav.labelSprite]);
    const nc = linear(NAV_COLOR);
    expect(w.target.items[0].r).toBeCloseTo(nc.r, 6);
    expect(w.target.items[0].blend).toBe(Adopter.BLEND_ADDITIVE);
    w.nav.update({ kind: 'route', indicator: 2, current: 0, steps: [navStep(1, 8)] }, viewer, false, CELL, null, w.camera);
    const hidden2: THREE.Object3D[] = [];
    expect(w.adopter.frame(w.target, hidden2)).toBe(3);
    expect(hidden2).toContain(w.nav.ringMesh);
    const ring = w.target.items[1];
    expect(ring.sx).toBeCloseTo(w.nav.ringMesh.scale.x, 6);
    expect(ring.mesh).not.toBe(w.target.items[0].mesh);
    void NAV_COLUMN_RADIUS;
  });

  it('patrol: flat rings (the -90 degree X turn baked in), a polygon offset, per-ring opacity, a dynamic ribbon, and only the group handed to the frame', () => {
    const w = world();
    const at = (dx: number, dz: number) => ({ x: base.x + dx, y: base.y + 0.1, z: base.z + dz });
    w.patrol.setPoints([at(-3, 6), at(2, 9), at(6, 13)], 0);
    const b = w.patrol.ribbonBuffers;
    for (let i = 0; i < 3; i++) { b.position.set([i, 0, 5, i + 1, 0, 5], i * 6); b.color.set([1, 1, 1, 1, 1, 1], i * 6); }
    w.patrol.showRibbon(6);
    const hidden: THREE.Object3D[] = [];
    expect(w.adopter.frame(w.target, hidden)).toBe(4); // ribbon + 3 rings
    expect(hidden).toEqual([w.patrol.group]);
    const [ribbon, next, later1] = w.target.items;
    expect(ribbon.count).toBe(((6 >> 1) - 1) * 6); // the overlay's draw range
    expect(w.target.meshes.get(ribbon.mesh)!.dynamic).toBe(true);
    expect([ribbon.offsetFactor, ribbon.offsetUnits]).toEqual([-2, -2]);
    expect(ribbon.blend).toBe(Adopter.BLEND_NORMAL);
    expect(ribbon.a).toBeCloseTo(0.8, 6);
    expect(next.a).toBeCloseTo(PATROL_NEXT_OPACITY, 6);
    expect(later1.a).toBeCloseTo(PATROL_LATER_OPACITY, 6);
    expect(next.sx).toBeGreaterThan(later1.sx); // the next point's ring is larger
    expect([next.x, next.y, next.z]).toEqual([at(-3, 6).x, at(-3, 6).y + 0.12, at(-3, 6).z].map((v) => Math.fround(v) === v ? v : v));
    // the ring mesh: built in the XY plane, handed over lying flat: (x, y, 0) -> (x, 0, -y)
    const ringGeo = w.patrol.ringMeshes[0].geometry;
    const p = ringGeo.getAttribute('position').array;
    const held = w.target.meshes.get(next.mesh)!.positions;
    expect(held.slice(0, 3)).toEqual([p[0], p[2], -p[1]].map((v) => Math.fround(v)));
    // the ribbon's buffers are re-sent when the overlay marks them updated (and only then)
    const before = w.target.defines;
    w.adopter.frame(w.target, []);
    expect(w.target.defines).toBe(before);
    b.position[0] = 9;
    w.patrol.showRibbon(6);
    w.adopter.frame(w.target, []);
    expect(w.target.defines).toBe(before + 1);
    expect(w.target.meshes.get(ribbon.mesh)!.positions[0]).toBe(9);
  });

  it('a geometry acgl2 cannot take (no index) leaves that marker to three: not queued, not hidden', () => {
    const w = world();
    w.pins.update([pinEntry(1, 0, 14, 'Home')], viewer, false, w.camera);
    const beam = w.pins.beamOf(1)!;
    beam.geometry = new THREE.BufferGeometry();
    beam.geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3)); // no index
    const hidden: THREE.Object3D[] = [];
    w.adopter.frame(w.target, hidden);
    expect(hidden).not.toContain(beam);
    expect(hidden).toContain(w.pins.poolOf(1)); // the pool beside it is fine
    expect(w.target.items.some((i) => i.mesh < 0 && i.shade !== Adopter.SHADE_SPRITE)).toBe(false);
  });

  it('patrol: a child acgl2 cannot take leaves the whole group to three (nothing queued, nothing hidden), never half drawn by each', () => {
    const w = world();
    const at = (dx: number, dz: number) => ({ x: base.x + dx, y: base.y + 0.1, z: base.z + dz });
    w.patrol.setPoints([at(-3, 6), at(2, 9), at(6, 13)], 0);
    const ok: THREE.Object3D[] = [];
    expect(w.adopter.frame(w.target, ok)).toBe(3);
    expect(ok).toEqual([w.patrol.group]);
    const ring = w.patrol.ringMeshes.find((r) => r.visible)!;
    const bad = new THREE.BufferGeometry();
    bad.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3)); // no index
    ring.geometry = bad;
    const hidden: THREE.Object3D[] = [];
    expect(w.adopter.frame(w.target, hidden)).toBe(0);
    expect(hidden).toEqual([]);
    expect(w.target.items).toEqual([]);
  });

  it('hands everything back on a null target (acgl2 stopped drawing), and again when the target changes', () => {
    const w = world();
    w.pins.update([pinEntry(1, 0, 14, 'Home')], viewer, false, w.camera);
    const hidden: THREE.Object3D[] = [];
    expect(w.adopter.frame(w.target, hidden)).toBeGreaterThan(0);
    expect(w.target.active).toBe(true);
    const out: THREE.Object3D[] = [];
    expect(w.adopter.frame(null, out)).toBe(0);
    expect(w.target.active).toBe(false);
    expect(out).toEqual([]);
    // a different instance starts empty: everything is defined again for it
    const other = new FakeTarget();
    w.adopter.frame(w.target, []);
    w.adopter.frame(other, []);
    expect(w.target.active).toBe(false);
    expect(other.active).toBe(true);
    expect(other.meshes.size).toBeGreaterThan(0);
    expect(other.textures.size).toBeGreaterThan(0);
  });

  it('draws nothing and keeps the pass inactive when no overlay has a visible marker', () => {
    const w = world();
    const hidden: THREE.Object3D[] = [];
    expect(w.adopter.frame(w.target, hidden)).toBe(0);
    expect(w.target.active).toBe(false);
    expect(hidden).toEqual([]);
    expect(PIN_SLOT_COUNT).toBeGreaterThan(0);
  });
});
