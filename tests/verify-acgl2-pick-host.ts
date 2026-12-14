/**
 * The host half of acgl2 picking (M5, A5.3; P5: acgl2 alone): `acgl2FindUnderRay` (dreamweave/acgl2/pick.ts) on fakes, no dats.
 *
 * Retail finds under the mouse in the draw (`GfxObjUnderSelectionRay @ 0054c740`); acgl2 answers for the objects it draws, and an object it did not draw is absent (three
 * draws nothing, so there is no second answer). UI-hidden (`RecvNotice_SmartBoxObjectFound @ 004e5ad0`) makes the NEAREST object nothing found; it never falls through.
 */
import { describe, expect, it } from 'vitest';
import type { ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { acgl2FindUnderRay, type Acgl2PickFeed, type Acgl2PickObjects, type PickRaycaster } from '../packages/renderer/src/dreamweave/acgl2/pick.js';

const obj = (guid: number, uiHidden = false): ServerObject => ({ guid, uiHidden }) as unknown as ServerObject;
const A = obj(1), H = obj(3, true);

/** A plain raycaster stand-in: the find reads only the ray and near / far. */
const caster = (origin = { x: 0, y: 0, z: 0 }, direction = { x: 0, y: 0, z: 1 }, near = 0, far = Infinity): PickRaycaster => ({ ray: { origin, direction }, near, far });

function fixture(acgl2: { guid: number; distance: number } | null, attached = true) {
  const calls = { pickAsked: 0, rayOrigin: null as null | [number, number, number], rayFar: 0 };
  const all = new Map<number, ServerObject>([[1, A], [3, H]]);
  const feed: Acgl2PickFeed = {
    attached,
    pick: (ray) => { calls.pickAsked++; calls.rayOrigin = [ray.origin.x, ray.origin.y, ray.origin.z]; calls.rayFar = ray.far; return acgl2; },
  };
  const objects: Acgl2PickObjects = { getAllObjects: () => all };
  return { feed, objects, calls };
}

describe('acgl2 pick, host find', () => {
  it('the find is acgl2\'s answer: the object, its distance, and the raycaster\'s own ray', () => {
    const f = fixture({ guid: 1, distance: 4 });
    const hit = acgl2FindUnderRay(f.feed, f.objects, caster({ x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 1 }, 0, 50), true)!;
    expect(hit.obj).toBe(A);
    expect(hit.distance).toBe(4);
    expect(f.calls.pickAsked).toBe(1);
    expect(f.calls.rayOrigin).toEqual([1, 2, 3]);
    expect(f.calls.rayFar).toBe(50);
  });

  it('nothing under the ray is null', () => {
    const f = fixture(null);
    expect(acgl2FindUnderRay(f.feed, f.objects, caster(), true)).toBeNull();
    expect(f.calls.pickAsked).toBe(1);
  });

  it('with the feed detached or absent nothing is found and acgl2 is never asked: an object acgl2 did not draw is absent', () => {
    const f = fixture({ guid: 1, distance: 1 }, false);
    expect(acgl2FindUnderRay(f.feed, f.objects, caster(), true)).toBeNull();
    expect(f.calls.pickAsked).toBe(0);
    expect(acgl2FindUnderRay(null, f.objects, caster(), true)).toBeNull();
  });

  it('an acgl2 answer for a guid the host has no ServerObject for (the player, or an object gone) is nothing found', () => {
    const f = fixture({ guid: 9, distance: 1 });
    expect(acgl2FindUnderRay(f.feed, f.objects, caster(), true)).toBeNull();
    expect(f.calls.pickAsked).toBe(1);
  });

  it('a UI-hidden nearest object is NOTHING found; the same object found by a drawn feed is, with it not UI-hidden, the find (positive control)', () => {
    const hidden = fixture({ guid: 3, distance: 2 });
    expect(acgl2FindUnderRay(hidden.feed, hidden.objects, caster(), true)).toBeNull();
    const shown = fixture({ guid: 1, distance: 2 });
    expect(acgl2FindUnderRay(shown.feed, shown.objects, caster(), true)!.obj).toBe(A);
  });

  it('on a frame acgl2 did not draw its last-frame pick data is stale: nothing is found and the feed is never asked', () => {
    const stale = fixture({ guid: 1, distance: 4 });
    expect(acgl2FindUnderRay(stale.feed, stale.objects, caster(), false)).toBeNull();
    expect(stale.calls.pickAsked).toBe(0);
    // positive control: the same feed after a drawn frame answers
    const drawn = fixture({ guid: 1, distance: 4 });
    expect(acgl2FindUnderRay(drawn.feed, drawn.objects, caster(), true)!.obj).toBe(A);
    expect(drawn.calls.pickAsked).toBe(1);
  });
});
