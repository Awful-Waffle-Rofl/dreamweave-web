/**
 * acgl2 host: the object feed's part-state memo (PartStateWatch). The feed no longer walks every part of every object every frame; it re-reads the part flags
 * (`acPartHidden`, `acPartTranslucencyQ`, `acPartUndrawn`, `acScriptPartMaterial`) and the held-copy nodes only when a writer of them said so (`notePartState`) or
 * three.js reported a child added / removed.
 *
 * WHAT THE LAYER RECEIVES. Every test runs the SAME world twice: one feed with the memo (`partWatch` on) and one that walks as it did before (`partWatch: false`),
 * each over its own copy of the objects and its own recording layer. After each step the two layers' complete call logs, the objects' drawn state and the
 * `drawables` lists must be identical. The steps use the real writers (`setPartTranslucency`, `setObjectTranslucency`, `setPartMaterialValue`,
 * `inheritPartTranslucency`, `drawAllParts`) and real structure changes (`add` / `remove` of parts, meshes and held copies), so a writer that forgets to tell the
 * watch shows up as a divergence. A last test counts reads of `part.userData` to show the steady frame does not walk at all.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ItemType } from '@ac/shared';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { drawAllParts, inheritPartTranslucency, morphTranslucencyToOriginal, setObjectTranslucency, setPartTranslucency } from '../packages/renderer/src/models/ObjectTranslucency.ts';
import { setPartMaterialValue } from '../packages/renderer/src/models/PartMaterialState.ts';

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
      guid, setupId: 0x02000001, itemType: ItemType.Creature, objectDescFlags: 0, mesh: g, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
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
  private readonly fa: Acgl2ObjectFeed;
  private readonly fb: Acgl2ObjectFeed;
  private frame = 0;
  constructor() {
    this.fa = new Acgl2ObjectFeed({ objects: () => this.a.map, frames: () => null });
    this.fb = new Acgl2ObjectFeed({ objects: () => this.b.map, frames: () => null });
    this.fa.attach(this.la); this.fb.attach(this.lb);
  }
  /** The same change to both worlds. */
  both(fn: (w: World) => void): void { fn(this.a); fn(this.b); }
  /** One frame on each, then every observable of the two must agree. */
  step(label: string): void {
    this.frame++;
    this.fa.update(this.frame, ON);
    this.fb.update(this.frame, OFF);
    expect(this.la.calls, `${label}: layer calls`).toEqual(this.lb.calls);
    const da: THREE.Object3D[] = [], db: THREE.Object3D[] = [];
    this.fa.drawables(da); this.fb.drawables(db);
    const names = (l: THREE.Object3D[]): string[] => l.map((o) => `${o.parent?.name}/${o.name}`);
    expect(names(da), `${label}: drawables`).toEqual(names(db));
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

  it('one part at another translucency keeps the object on three; setting it back takes it again', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => setPartTranslucency(part(w, 2, 2), 0.5)); t.step('mixed');
    expect(t.la.calls.filter((c) => c.startsWith('hide(')).length).toBeGreaterThan(0);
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

  it('script luminosity on a part (PART_SCRIPT_MATERIAL) keeps the object on three', () => {
    const t = new Twin();
    t.run(3, 'warm');
    t.both((w) => setPartMaterialValue('luminous', part(w, 1, 0), 0.7)); t.step('script material');
    expect(t.la.calls.some((c) => c.startsWith('hide('))).toBe(true);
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

describe('the steady frame does not walk the parts', () => {
  /** Count reads of every part's `userData` over `frames` updates of a world nobody writes to. */
  function readsOver(knobs: Acgl2ObjectKnobs, frames: number): number {
    const w = makeWorld();
    const layer = new Layer();
    const feed = new Acgl2ObjectFeed({ objects: () => w.map, frames: () => null });
    feed.attach(layer);
    let n = 0;
    feed.update(1, knobs); feed.update(2, knobs); feed.update(3, knobs); // created, memo built
    for (const root of w.roots) for (const p of root.children) {
      const ud = p.userData;
      Object.defineProperty(p, 'userData', { get() { n++; return ud; }, configurable: true });
    }
    for (let f = 0; f < frames; f++) feed.update(4 + f, knobs);
    return n;
  }
  it('with the memo: no part is read; without it: every part of every object, every frame', () => {
    expect(readsOver(ON, 20)).toBe(0);
    expect(readsOver(OFF, 20)).toBeGreaterThanOrEqual(20 * CREATURES.length * 4);
  });
});
