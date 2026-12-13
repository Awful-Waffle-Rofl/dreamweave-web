/**
 * The host half of acgl2 picking (M5, A5.3): `mergeFinds` and `acgl2FindUnderRay` (dreamweave/acgl2/pick.ts) on fakes, no dats.
 *
 * Retail finds under the mouse in the draw (`GfxObjUnderSelectionRay @ 0054c740`); acgl2 answers for the objects it draws, three for the rest, and the
 * nearest of the two is the find. UI-hidden (`RecvNotice_SmartBoxObjectFound @ 004e5ad0`) makes the NEAREST object nothing found; it never falls through.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';
import { acgl2FindUnderRay, mergeFinds, type Acgl2PickFeed, type Acgl2PickObjects } from '../packages/renderer/src/dreamweave/acgl2/pick.js';

const obj = (guid: number, uiHidden = false): ServerObject => ({ guid, uiHidden }) as unknown as ServerObject;
const A = obj(1), B = obj(2), H = obj(3, true);

describe('acgl2 pick, host merge', () => {
  it('the nearer of acgl2\'s and three\'s answer wins; a tie goes to acgl2; either alone stands; neither is null', () => {
    expect(mergeFinds({ obj: A, distance: 5 }, { obj: B, distance: 6 })!.obj).toBe(A);
    expect(mergeFinds({ obj: A, distance: 7 }, { obj: B, distance: 6 })!.obj).toBe(B);
    expect(mergeFinds({ obj: A, distance: 6 }, { obj: B, distance: 6 })!.obj).toBe(A);
    expect(mergeFinds({ obj: A, distance: 1 }, null)!.obj).toBe(A);
    expect(mergeFinds(null, { obj: B, distance: 1 })!.obj).toBe(B);
    expect(mergeFinds(null, null)).toBeNull();
  });

  it('a UI-hidden nearest object is NOTHING found, on either side, and does not fall through to the object behind it', () => {
    expect(mergeFinds({ obj: H, distance: 2 }, { obj: B, distance: 6 })).toBeNull();
    expect(mergeFinds({ obj: A, distance: 9 }, { obj: H, distance: 2 })).toBeNull();
    expect(mergeFinds({ obj: H, distance: 9 }, { obj: B, distance: 6 })!.obj).toBe(B); // hidden BEHIND something is irrelevant
  });

  function fixture(drawn: Set<number>, acgl2: { guid: number; distance: number } | null, three: { obj: ServerObject; distance: number } | null, attached = true) {
    const calls = { skipGiven: undefined as undefined | ((g: number) => boolean), pickAsked: 0, rayOrigin: null as null | [number, number, number], rayFar: 0 };
    const all = new Map<number, ServerObject>([[1, A], [2, B], [3, H]]);
    const feed: Acgl2PickFeed = {
      attached,
      isDrawn: (g) => drawn.has(g),
      pick: (ray) => { calls.pickAsked++; calls.rayOrigin = [ray.origin.x, ray.origin.y, ray.origin.z]; calls.rayFar = ray.far; return acgl2; },
    };
    const objects: Acgl2PickObjects = {
      pickNearest: (_rc, skip) => { calls.skipGiven = skip; return three; },
      getAllObjects: () => all,
    };
    return { feed, objects, calls };
  }

  it('three is asked to skip exactly the objects acgl2 drew, and acgl2 gets the raycaster\'s own ray', () => {
    const f = fixture(new Set([1]), { guid: 1, distance: 4 }, { obj: B, distance: 6 });
    const rc = new THREE.Raycaster(new THREE.Vector3(1, 2, 3), new THREE.Vector3(0, 0, 1), 0, 50);
    const hit = acgl2FindUnderRay(f.feed, f.objects, rc)!;
    expect(hit.obj).toBe(A);
    expect(hit.distance).toBe(4);
    expect(f.calls.skipGiven!(1)).toBe(true);
    expect(f.calls.skipGiven!(2)).toBe(false);
    expect(f.calls.rayOrigin).toEqual([1, 2, 3]);
    expect(f.calls.rayFar).toBe(50);
  });

  it('with the feed detached the find is three\'s alone and acgl2 is never asked', () => {
    const f = fixture(new Set([1]), { guid: 1, distance: 1 }, { obj: B, distance: 6 }, false);
    const hit = acgl2FindUnderRay(f.feed, f.objects, new THREE.Raycaster())!;
    expect(hit.obj).toBe(B);
    expect(f.calls.skipGiven).toBeUndefined();
    expect(f.calls.pickAsked).toBe(0);
    expect(acgl2FindUnderRay(null, f.objects, new THREE.Raycaster())!.obj).toBe(B);
  });

  it('an acgl2 answer for a guid the host no longer has is ignored (three\'s answer stands)', () => {
    const f = fixture(new Set([9]), { guid: 9, distance: 1 }, { obj: B, distance: 6 });
    expect(acgl2FindUnderRay(f.feed, f.objects, new THREE.Raycaster())!.obj).toBe(B);
  });

  it('acgl2 hit nearer than a UI-hidden object behind it is found; behind a UI-hidden object it is nothing', () => {
    const near = fixture(new Set([1]), { guid: 1, distance: 2 }, { obj: H, distance: 6 });
    expect(acgl2FindUnderRay(near.feed, near.objects, new THREE.Raycaster())!.obj).toBe(A);
    const behind = fixture(new Set([1]), { guid: 1, distance: 9 }, { obj: H, distance: 6 });
    expect(acgl2FindUnderRay(behind.feed, behind.objects, new THREE.Raycaster())).toBeNull();
  });

  it('threeOff: an object acgl2 did not draw is not found through three, and a drawn object still is (positive control)', () => {
    const rc = new THREE.Raycaster();
    // B is on three only (not drawn by acgl2): with threeOff on it is absent, and three's raycast is never asked.
    const off = fixture(new Set([1]), null, { obj: B, distance: 6 });
    expect(acgl2FindUnderRay(off.feed, off.objects, rc, true)).toBeNull();
    expect(off.calls.skipGiven).toBeUndefined();
    // the same page with threeOff off still finds B on three (the knob is what removes it)
    const on = fixture(new Set([1]), null, { obj: B, distance: 6 });
    expect(acgl2FindUnderRay(on.feed, on.objects, rc, false)!.obj).toBe(B);
    // positive control: A is drawn by acgl2, and is found with threeOff on
    const drawn = fixture(new Set([1]), { guid: 1, distance: 4 }, { obj: B, distance: 2 });
    expect(acgl2FindUnderRay(drawn.feed, drawn.objects, rc, true)!.obj).toBe(A);
    expect(acgl2FindUnderRay(drawn.feed, drawn.objects, rc, true)!.distance).toBe(4);
  });

  it('threeOff with the feed detached or absent: three is still not asked ("undrawn is absent"), the find is null', () => {
    const detached = fixture(new Set([1]), null, { obj: B, distance: 6 }, false);
    expect(acgl2FindUnderRay(detached.feed, detached.objects, new THREE.Raycaster(), true)).toBeNull();
    expect(detached.calls.skipGiven).toBeUndefined();
    expect(acgl2FindUnderRay(null, detached.objects, new THREE.Raycaster(), true)).toBeNull();
    // control: threeOff off, the same detached feed lets three answer
    expect(acgl2FindUnderRay(detached.feed, detached.objects, new THREE.Raycaster(), false)!.obj).toBe(B);
  });

  it('threeOff on a frame acgl2 did not draw: its last-frame pick data is stale, so nothing is found and the feed is never asked', () => {
    const rc = new THREE.Raycaster();
    const stale = fixture(new Set([1]), { guid: 1, distance: 4 }, { obj: B, distance: 6 });
    expect(acgl2FindUnderRay(stale.feed, stale.objects, rc, true, false)).toBeNull();
    expect(stale.calls.pickAsked).toBe(0);
    // positive control: the same feed after a drawn frame answers
    const drawn = fixture(new Set([1]), { guid: 1, distance: 4 }, { obj: B, distance: 6 });
    expect(acgl2FindUnderRay(drawn.feed, drawn.objects, rc, true, true)!.obj).toBe(A);
    expect(drawn.calls.pickAsked).toBe(1);
    // the stale rule is a threeOff rule: with threeOff off the flag changes nothing
    const off = fixture(new Set([1]), { guid: 1, distance: 4 }, { obj: B, distance: 6 });
    expect(acgl2FindUnderRay(off.feed, off.objects, rc, false, false)!.obj).toBe(A);
  });

  it('acgl2 switched off live with the knob on: threeOff is false again (the host predicate), so three picks again', () => {
    const rc = new THREE.Raycaster();
    const f = fixture(new Set([1]), null, { obj: B, distance: 6 }, false);
    expect(acgl2FindUnderRay(f.feed, f.objects, rc, false, false)!.obj).toBe(B);
  });
});
