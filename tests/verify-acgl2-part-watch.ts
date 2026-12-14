/**
 * acgl2 host: the object feed's part-state memo (PartStateWatch). The feed no longer walks every part of every object every frame; it re-reads the part flags
 * (`acPartHidden`, `acPartTranslucencyQ`, `acPartUndrawn`, `acScriptPartMaterial`) and the held-copy nodes only when a writer of them said so (`notePartState`) or
 * three.js reported a child added / removed.
 *
 * WHAT THE LAYER RECEIVES. Every test runs the SAME world twice: one feed with the memo (`partWatch` on) and one that walks as it did before (`partWatch: false`),
 * each over its own copy of the objects and its own recording layer. After each step the two layers' complete call logs, the objects' drawn state and the
 * `drawables` lists must be identical. A third feed (memo on) watches the SAME nodes as the first, so two readers of one node must both stay current. The steps use the real writers (`setPartTranslucency`, `setObjectTranslucency`, `setPartMaterialValue`,
 * `inheritPartTranslucency`, `drawAllParts`) and real structure changes (`add` / `remove` of parts, meshes and held copies), so a writer that forgets to tell the
 * watch shows up as a divergence. A last test counts reads of `part.userData` to show the steady frame does not walk at all.
 */
import * as THREE from 'three';
import { drawnParts } from './_harness/drawnParts.ts';
import { recordFromRoot } from './_harness/objectRecordFixture.ts';
import { describe, expect, it } from 'vitest';
import { ItemType } from '@ac/shared';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { drawAllParts, inheritPartTranslucency, morphTranslucencyToOriginal, setObjectTranslucency, setPartTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.ts';
import { setPartMaterialValue } from '../packages/renderer/src/models/PartMaterialState.ts';
import { notePartState, watchPartState } from '../packages/renderer/src/models/PartStateWatch.ts';
import { transplantPartChildren } from '../packages/renderer/src/models/AppearanceOverrides.ts';

const ON: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, partWatch: true };
const OFF: Acgl2ObjectKnobs = { ...ON, partWatch: false };

/** Records every call, with its arguments, in order. */
class Layer implements Acgl2ObjectTarget {
  next = 1;
  readonly calls: string[] = [];
  private readonly posed = new Set<number>();
  private rec(name: string, ...a: unknown[]): void { this.calls.push(`${name}(${a.map((x) => (typeof x === 'number' ? x : JSON.stringify(x))).join(',')})`); }
  create(init: { setupId: number }): number { const h = this.next++; this.rec('create', init.setupId, h); return h; }
  setPose(h: number, entry: ArrayLike<number>): boolean { this.rec('setPose', h, entry[12], entry[13], entry[14]); this.posed.add(h); return true; }
  attach(holder: number, item: number, loc: number): boolean { this.rec('attach', holder, item, loc); return true; }
  detach(item: number): boolean { this.rec('detach', item); return true; }
  hide(h: number): boolean { this.rec('hide', h); this.posed.delete(h); return true; }
  remove(h: number): boolean { this.rec('remove', h); this.posed.delete(h); return true; }
  isFiled(h: number): boolean { return this.posed.has(h); }
  setScale(h: number, s: number): boolean { this.rec('setScale', h, s); return true; }
  setPhysicsState(h: number, s: number): boolean { this.rec('setPhysicsState', h, s); return true; }
  setTranslucency(h: number, part: number, t: number): boolean { this.rec('setTranslucency', h, part, t); return true; }
  setLuminosity(h: number, part: number, v: number): boolean { this.rec('setLuminosity', h, part, v); return true; }
  setDiffuse(h: number, part: number, d: number): boolean { this.rec('setDiffuse', h, part, d); return true; }
}

const CREATURES = [0x80000001, 0x80000002, 0x80000003];
const SWORD = 0x90000001;

interface World { map: Map<number, FeedObject>; roots: THREE.Group[]; copy: THREE.Group; swordPart: THREE.Group }

function partOf(i: number): THREE.Group {
  const p = new THREE.Group(); p.name = `part_${i}`; p.add(new THREE.Mesh());
  return p;
}

function makeWorld(): World {
  const map = new Map<number, FeedObject>();
  const roots: THREE.Group[] = [];
  for (const guid of CREATURES) {
    const g = new THREE.Group(); g.name = `server_${guid.toString(16)}`;
    for (let i = 0; i < 4; i++) g.add(partOf(i));
    g.position.set(guid & 0xff, 1, 20);
    roots.push(g);
    map.set(guid, {
      guid, setupId: 0x02000001, itemType: ItemType.Creature, objectDescFlags: 0, mesh: g, record: recordFromRoot(g), basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      wielderId: 0, placement: undefined, translucency: 0, physics: undefined, physicsState: 0,
    } as unknown as FeedObject);
  }
  // A sword held by the first creature: the holder's `wielded_3` node carries the item's own parts.
  const copy = new THREE.Group(); copy.name = 'wielded_3'; copy.userData.wieldedGuid = SWORD;
  const swordPart = partOf(0); copy.add(swordPart);
  roots[0].children[1].add(copy);
  map.set(SWORD, {
    guid: SWORD, setupId: 0x02000100, itemType: ItemType.MeleeWeapon, objectDescFlags: 0, mesh: null, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
    wielderId: CREATURES[0], placement: undefined, translucency: 0, physics: { scale: 1 }, physicsState: 0,
  } as unknown as FeedObject);
  return { map, roots, copy, swordPart };
}

class Twin {
  readonly a = makeWorld();
  readonly b = makeWorld();
  readonly la = new Layer();
  readonly lb = new Layer();
  readonly lc = new Layer();
  /** The knobs the first feed runs with (a test flips it between steps). */
  knobA: Acgl2ObjectKnobs = ON;
  private readonly fa: Acgl2ObjectFeed;
  private readonly fb: Acgl2ObjectFeed;
  private readonly fc: Acgl2ObjectFeed;
  private frame = 0;
  constructor() {
    this.fa = new Acgl2ObjectFeed({ objects: () => this.a.map, frames: () => null });
    this.fb = new Acgl2ObjectFeed({ objects: () => this.b.map, frames: () => null });
    this.fc = new Acgl2ObjectFeed({ objects: () => this.a.map, frames: () => null });
    this.fa.attach(this.la); this.fb.attach(this.lb); this.fc.attach(this.lc);
  }
  /** The same change to both worlds. */
  both(fn: (w: World) => void): void { fn(this.a); fn(this.b); }
  /** One frame on each, then every observable of the two must agree. */
  step(label: string): void {
    this.frame++;
    this.fa.update(this.frame, this.knobA);
    this.fb.update(this.frame, OFF);
    this.fc.update(this.frame, ON);
    expect(this.la.calls, `${label}: layer calls`).toEqual(this.lb.calls);
    expect(this.lc.calls, `${label}: layer calls of the second reader of the same nodes`).toEqual(this.lb.calls);
    const da = drawnParts<THREE.Object3D>(this.fa, this.a.map.values()), db = drawnParts<THREE.Object3D>(this.fb, this.b.map.values());
    const names = (l: THREE.Object3D[]): string[] => l.map((o) => `${o.parent?.name}/${o.name}`);
    expect(names(da), `${label}: drawn parts`).toEqual(names(db));
    for (const g of CREATURES) expect(this.fa.isDrawn(g), `${label}: isDrawn ${g.toString(16)}`).toBe(this.fb.isDrawn(g));
    expect(this.fa.counts, `${label}: counts`).toEqual(this.fb.counts);
  }
  run(n: number, label: string): void { for (let i = 0; i < n; i++) this.step(label); }
}

const part = (w: World, root: number, i: number): THREE.Object3D => w.roots[root].children[i];

describe('the part-state memo: what the layer receives equals the unmemoised walk', () => {
  it('a steady world, then a held copy is attached, with nothing written', () => {
    const t = new Twin();
    t.run(4, 'steady');
    expect(t.la.calls.some((c) => c.startsWith('attach('))).toBe(true); // the sword is on the holder: the walk found the copy through the memo too
  });

  it('a whole-object fade written through setObjectTranslucency reaches the layer as one translucency, and clears again', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => setObjectTranslucency(w.roots[1], 0.5)); t.step('fade 0.5');
    expect(t.la.calls.some((c) => c.startsWith('setTranslucency(') && c.endsWith(',-1,0.5)'))).toBe(true);
    t.both((w) => setObjectTranslucency(w.roots[1], 0.25)); t.step('fade 0.25');
    t.both((w) => setObjectTranslucency(w.roots[1], 0)); t.step('fade cleared');
  });

  it('one part at another translucency is written on its own part (both feeds alike); setting it back writes the whole object again', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => setPartTranslucency(part(w, 2, 2), 0.5)); t.step('mixed');
    expect(t.la.calls.some((c) => c.startsWith('setTranslucency(') && c.endsWith(',2,0.5)'))).toBe(true);
    t.both((w) => setPartTranslucency(part(w, 2, 2), 0)); t.step('back');
  });

  it('a part with no draw (translucency 1: PART_HIDDEN and the undrawn mesh), then drawn again', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => setPartTranslucency(part(w, 0, 3), 1)); t.step('hidden part');
    t.both((w) => setPartTranslucency(part(w, 0, 3), 0)); t.step('shown part');
    t.both((w) => setObjectTranslucency(w.roots[2], 1)); t.step('whole object at 1');
    t.both((w) => setObjectTranslucency(w.roots[2], 0)); t.step('whole object back');
  });

  it('script luminosity on a part (PART_SCRIPT_MATERIAL) is written on that part (both feeds alike)', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => setPartMaterialValue('luminous', part(w, 1, 0), 0.7)); t.step('script material');
    expect(t.la.calls.some((c) => c.startsWith('setLuminosity(') && c.endsWith(`,${Math.fround(0.7)})`))).toBe(true);
  });

  it('a part added later at another translucency, then removed (structure)', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => { const p = partOf(9); w.roots[1].add(p); setPartTranslucency(p, 0.5); }); t.step('part added, faded');
    t.both((w) => { w.roots[1].remove(w.roots[1].getObjectByName('part_9')!); }); t.step('part removed');
  });

  it('a mesh built after the part was hidden inherits the state and is added under it (inheritPartTranslucency)', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => setPartTranslucency(part(w, 1, 1), 1)); t.step('hidden');
    t.both((w) => { const built = new THREE.Mesh(); const p = part(w, 1, 1); inheritPartTranslucency(p, built, [p.children[0]]); p.add(built); }); t.step('level built and added');
    t.both((w) => setPartTranslucency(part(w, 1, 1), 0)); t.step('shown');
  });

  it('a mesh flagged undrawn that then leaves its part (structure only: nothing writes a flag)', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => { const p = part(w, 2, 0); (p.children[0] as THREE.Mesh).userData.acPartUndrawn = true; p.add(new THREE.Mesh()); }); t.step('undrawn kid added');
    t.both((w) => { const p = part(w, 2, 0); p.remove(p.children[1]); }); t.step('other kid removed');
  });

  it('the held copy: its own part faded, hidden and restored; a second copy appears and goes; the copy node leaves', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => setPartTranslucency(w.swordPart, 0.5)); t.step('sword part faded');
    t.both((w) => setPartTranslucency(w.swordPart, 0)); t.step('sword part back');
    t.both((w) => setPartMaterialValue('diffuse', w.swordPart, 0.4)); t.step('sword script material');
    t.both((w) => { const kid = new THREE.Mesh(); w.swordPart.add(kid); }); t.step('sword part gained a mesh');
    t.both((w) => { w.roots[0].children[1].remove(w.copy); }); t.step('copy node removed');
    t.both((w) => { w.roots[0].children[1].add(w.copy); }); t.step('copy node back');
  });

  it('drawAllParts and morphTranslucencyToOriginal on a faded object', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => setPartTranslucency(part(w, 1, 2), 1)); t.step('a part hidden');
    t.both((w) => drawAllParts(w.roots[1])); t.step('drawAllParts');
    t.both((w) => setObjectTranslucency(w.roots[2], 0.5)); t.step('faded');
    t.both((w) => { morphTranslucencyToOriginal(w.roots[2]); }); t.step('morphed');
  });

  it('transplantPartChildren (the local player\'s appearance rebuild): the held copy moves to the new part, the old part goes, flags are written on the new one', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => {
      const fresh = new THREE.Group();
      for (let i = 0; i < 4; i++) fresh.add(partOf(i));
      transplantPartChildren(w.roots[0], fresh);
    });
    t.step('transplanted');
    expect(t.a.roots[0].children[1].children).toContain(t.a.copy); // the copy node is under the NEW part_1
    t.both((w) => setPartTranslucency(part(w, 0, 1), 0.5)); t.step('new part faded');
    t.both((w) => setPartTranslucency(w.swordPart, 0.5)); t.step('held part faded');
    t.both((w) => setPartTranslucency(part(w, 0, 1), 0)); t.step('new part back');
  });

  it('a rebuilt root mesh (the object gets a new group), then a flag written on the new one', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => {
      const g = new THREE.Group(); g.name = 'rebuilt';
      for (let i = 0; i < 4; i++) g.add(partOf(i));
      g.position.set(5, 1, 20);
      (w.map.get(CREATURES[2]) as { mesh: THREE.Object3D }).mesh = g; w.roots[2] = g;
    });
    t.step('rebuilt');
    t.both((w) => setPartTranslucency(part(w, 2, 0), 0.5)); t.step('flag on the rebuilt mesh');
    t.both((w) => setObjectTranslucency(w.roots[2], 0)); t.step('cleared');
  });

  it('the knob toggled mid-run with writes in every state', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.knobA = OFF;
    t.both((w) => setPartTranslucency(part(w, 1, 0), 0.5)); t.step('knob off, flag');
    t.knobA = ON; t.step('knob on, flag already there');
    t.both((w) => setPartTranslucency(part(w, 1, 0), 0)); t.step('knob on, flag cleared');
    t.knobA = OFF;
    t.both((w) => setPartTranslucency(part(w, 2, 3), 1)); t.step('knob off, hidden part');
    t.both((w) => setPartTranslucency(part(w, 2, 3), 0));
    t.knobA = ON; t.step('knob on again, hidden part already cleared while off');
    t.both((w) => { const p = part(w, 0, 2); p.add(new THREE.Mesh()); });
    t.knobA = OFF; t.step('structure change under knob off');
    t.knobA = ON; t.step('and back on');
  });

  it('a long mixed sequence: every frame equal', () => {
    const t = new Twin();
    const writers: Array<(w: World, i: number) => void> = [
      (w, i) => setPartTranslucency(part(w, i % 3, i % 4), (i % 5) / 4),
      (w, i) => setObjectTranslucency(w.roots[i % 3], (i % 4) / 4),
      (w, i) => { const p = part(w, i % 3, (i + 1) % 4); setPartMaterialValue(i % 2 ? 'luminous' : 'diffuse', p, 0.5); },
      (w, i) => { const p = part(w, i % 3, i % 4); p.add(new THREE.Mesh()); },
      (w, i) => { const p = part(w, i % 3, i % 4); if (p.children.length > 1) p.remove(p.children[p.children.length - 1]); },
      (w, i) => setPartTranslucency(w.swordPart, (i % 3) / 4),
      (w, i) => drawAllParts(w.roots[i % 3]),
    ];
    for (let i = 0; i < 70; i++) { t.both((w) => writers[i % writers.length](w, i)); t.step(`mixed ${i}`); if (i % 3 === 0) t.step(`mixed ${i} again`); }
  });
});

describe('notePartState and the registry', () => {
  it('a node at any depth below the owner marks the owner\'s watch; a sibling subtree does not', () => {
    const owner = new THREE.Group(), other = new THREE.Group();
    const part = new THREE.Group(), holder = new THREE.Group(), mesh = new THREE.Mesh();
    owner.add(part); part.add(holder); holder.add(mesh);
    const w = watchPartState(owner), wo = watchPartState(other);
    w.state = false; wo.state = false;
    notePartState(mesh);
    expect(w.state).toBe(true);
    expect(wo.state).toBe(false);
    w.state = false; notePartState(part); expect(w.state).toBe(true);
    // Nested owners (a holder's root, and a held copy's `wielded_<n>` node under one of its parts): a note from the item's part marks BOTH, not only the nearest.
    const wielded = new THREE.Group(), itemPart = new THREE.Group();
    part.add(wielded); wielded.add(itemPart);
    const ww = watchPartState(wielded);
    w.state = false; ww.state = false;
    notePartState(itemPart);
    expect([w.state, ww.state]).toEqual([true, true]);
    ww.dispose(); w.dispose(); wo.dispose();
  });

  it('two watches on one node are both marked, and disposing one leaves the other', () => {
    const owner = new THREE.Group(), part = new THREE.Group(); owner.add(part);
    const w1 = watchPartState(owner), w2 = watchPartState(owner);
    w1.state = false; w2.state = false; notePartState(part);
    expect([w1.state, w2.state]).toEqual([true, true]);
    w1.dispose(); w1.dispose(); // twice: harmless
    w1.state = false; w2.state = false; notePartState(part);
    expect(w2.state).toBe(true);
    expect(w1.state).toBe(false); // a disposed watch is no longer in the registry
    w2.struct = false; w2.state = false; w2.listen(); owner.add(new THREE.Group());
    expect([w2.struct, w2.state]).toEqual([true, true]);
    w2.dispose();
  });
});

describe('the steady frame does not walk the parts', () => {
  /** Count reads of the `userData` of the objects' parts and of the held copy's part over `frames` updates of a world nobody writes to. */
  function readsOver(knobs: Acgl2ObjectKnobs, frames: number): { objects: number; copy: number } {
    const w = makeWorld();
    const layer = new Layer();
    const feed = new Acgl2ObjectFeed({ objects: () => w.map, frames: () => null });
    feed.attach(layer);
    const n = { objects: 0, copy: 0 };
    feed.update(1, knobs); feed.update(2, knobs); feed.update(3, knobs); // created, memo built
    const count = (p: THREE.Object3D, key: 'objects' | 'copy'): void => {
      const ud = p.userData;
      Object.defineProperty(p, 'userData', { get() { n[key]++; return ud; }, configurable: true });
    };
    for (const root of w.roots) for (const p of root.children) count(p, 'objects');
    count(w.swordPart, 'copy');
    for (let f = 0; f < frames; f++) feed.update(4 + f, knobs);
    return n;
  }
  it('an object\'s parts are never read by the feed (the record holds their state), with the memo or without it', () => {
    expect(readsOver(ON, 20).objects).toBe(0);
    expect(readsOver(OFF, 20).objects).toBe(0);
  });
  it('a held copy is still three\'s: with the memo no part of it is read; without it, every frame', () => {
    expect(readsOver(ON, 20).copy).toBe(0);
    expect(readsOver(OFF, 20).copy).toBeGreaterThanOrEqual(20);
  });
});
