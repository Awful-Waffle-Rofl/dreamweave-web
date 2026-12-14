/**
 * C1b-3e-2 - the player's own find (world/PickOcclusion.ownFindUnderRay) and acgl2FindUnderRay's `own` out-parameter, three-free.
 *
 * Retail (SWEEP1006B.player-input.player-own-body-can-t): the select test records the nearest drawn part with a physics id, the player's included; the player is found when
 * its model is hit and nearer than the nearest server object, the item in its hand is found as that item, and a model the camera has faded out is never found.
 * What changed in C1b-3e-2: the answer comes from acgl2's layer pick (the player is in the layer like every object) instead of a raycast over the model's three meshes.
 * The rule against the old path's goldens (rays through a real three scene) is in tests/verify-world-geom-pick.ts; the layer pick through the real feed is in
 * tests/verify-acgl2-object-feed.ts. This file pins the rule table and the caller order of the host's find.
 */
import { describe, expect, it } from 'vitest';
import { createOwnFind, ownFindUnderRay, type OwnPickHit } from '../packages/renderer/src/world/PickOcclusion.js';
import { acgl2FindUnderRay, type Acgl2PickFeed, type Acgl2PickObjects } from '../packages/renderer/src/dreamweave/acgl2/pick.js';
import type { ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';

const SELF = 0x50000001, SWORD = 0x80000011, NPC = 0x80000200;
const holds = (g: number): boolean => g === SWORD;

describe('ownFindUnderRay: retail\'s own-body rule on acgl2\'s answer', () => {
  it('the body is found as the player (id 0), an item in the hand as the item', () => {
    expect(ownFindUnderRay({ guid: SELF, distance: 3 }, SELF, true, undefined, holds)).toEqual({ id: 0, distance: 3 });
    expect(ownFindUnderRay({ guid: SWORD, distance: 2 }, SELF, true, undefined, holds)).toEqual({ id: SWORD, distance: 2 });
  });
  it('a server object found nearer wins; the player wins when nearer, and a tie goes to the object (selfWinsPick: strictly nearer)', () => {
    expect(ownFindUnderRay({ guid: SELF, distance: 3 }, SELF, true, 2, holds)).toBeNull();
    expect(ownFindUnderRay({ guid: SELF, distance: 3 }, SELF, true, 3, holds)).toBeNull();
    expect(ownFindUnderRay({ guid: SELF, distance: 3 }, SELF, true, 4, holds)).toEqual({ id: 0, distance: 3 });
  });
  it('a model faded out by the camera is not found, and nothing answered is no find', () => {
    expect(ownFindUnderRay({ guid: SELF, distance: 3 }, SELF, false, undefined, holds)).toBeNull();
    expect(ownFindUnderRay({ guid: 0, distance: 0 }, SELF, true, undefined, holds)).toBeNull();
  });
  it('a guid that is neither the player nor an item in its hand (an object the layer still held as the host dropped it) is no own find', () => {
    expect(ownFindUnderRay({ guid: 0x80000999, distance: 1 }, SELF, true, undefined, holds)).toBeNull();
  });
});

describe('the host\'s find in order: acgl2FindUnderRay fills `own`, ownFindUnderRay decides', () => {
  const ray = { ray: { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 } }, near: 0, far: Infinity } as never;
  const npc = { guid: NPC, uiHidden: false } as unknown as ServerObject;
  const hidden = { guid: 0x80000300, uiHidden: true } as unknown as ServerObject;
  const objects = (): Acgl2PickObjects => ({
    getAllObjects: () => new Map<number, ServerObject>([[NPC, npc], [0x80000300, hidden]]),
  });
  const feed = (answer: { guid: number; distance: number } | null): Acgl2PickFeed => ({ attached: true, pick: () => answer });
  const find = (answer: { guid: number; distance: number } | null, own: OwnPickHit, drewFrame = true) => {
    const pick = acgl2FindUnderRay(feed(answer), objects(), ray, drewFrame, own);
    return { pick, self: createOwnFind({ selfGuid: () => SELF, findable: () => true, holds }, own)(pick?.distance) };
  };

  it('the player nearest: no server object, an own hit that is found', () => {
    const own: OwnPickHit = { guid: -1, distance: -1 };
    const r = find({ guid: SELF, distance: 2 }, own);
    expect(r.pick).toBeNull();
    expect(r.self).toEqual({ id: 0, distance: 2 });
  });
  it('a server object nearest: it is the find, there is no own hit', () => {
    const own: OwnPickHit = { guid: SELF, distance: 9 }; // left over from an earlier find: cleared
    const r = find({ guid: NPC, distance: 2 }, own);
    expect(r.pick?.obj.guid).toBe(NPC);
    expect(own.guid).toBe(0);
    expect(r.self).toBeNull();
  });
  it('the item in the hand nearest answers as the item; a held item of another holder is a ServerObject and is not an own hit', () => {
    const own: OwnPickHit = { guid: 0, distance: 0 };
    expect(find({ guid: SWORD, distance: 1.5 }, own).self).toEqual({ id: SWORD, distance: 1.5 });
    const objs: Acgl2PickObjects = { getAllObjects: () => new Map<number, ServerObject>([[0x80000400, { guid: 0x80000400, uiHidden: false } as unknown as ServerObject]]) };
    const pick = acgl2FindUnderRay(feed({ guid: 0x80000400, distance: 1 }), objs, ray, true, own);
    expect(pick?.obj.guid).toBe(0x80000400);
    expect(own.guid).toBe(0);
  });
  it('a server object nearer than the player is the nearest layer hit, so the player behind it is no own hit; a server object behind the player leaves the player the find', () => {
    const own: OwnPickHit = { guid: 0, distance: 0 };
    // acgl2's layer answers the nearest part of everything it drew: the order is the layer's, not a comparison made here
    expect(find({ guid: NPC, distance: 1 }, own).self).toBeNull();
    expect(own.guid).toBe(0);
    expect(find({ guid: SELF, distance: 2 }, own).self).toEqual({ id: 0, distance: 2 });
  });
  it('a UI-hidden object nearest is nothing found and the player behind it is not found either (retail 004e5ad0: the nearest object found is nothing, it does not fall through)', () => {
    const own: OwnPickHit = { guid: 0, distance: 0 };
    const r = find({ guid: 0x80000300, distance: 1 }, own);
    expect(r.pick).toBeNull();
    expect(r.self).toBeNull();
    expect(own.guid).toBe(0);
  });
  it('the layer answering nothing (no feed, a frame acgl2 did not draw: the answer is stale) leaves no own hit', () => {
    const own: OwnPickHit = { guid: SELF, distance: 1 };
    expect(find(null, own).self).toBeNull();
    expect(own.guid).toBe(0);
    const stale: OwnPickHit = { guid: SELF, distance: 1 };
    expect(find({ guid: SELF, distance: 2 }, stale, false).self).toBeNull(); // positive control: the same answer on a drawn frame is found (the first case)
    expect(stale.guid).toBe(0);
    const own2: OwnPickHit = { guid: SELF, distance: 1 };
    expect(acgl2FindUnderRay(null, objects(), ray, true, own2)).toBeNull();
    expect(own2.guid).toBe(0);
  });
});

describe('createOwnFind: the one composition the host\'s three callers share', () => {
  const hit = (guid: number, distance: number): OwnPickHit => ({ guid, distance });
  const host = (o: { self?: number; findable?: boolean } = {}) => ({ selfGuid: () => o.self ?? SELF, findable: () => o.findable ?? true, holds });
  it('reads the player guid, findable and holds at call time, in the order ownFindUnderRay takes them', () => {
    let self = 0, findable = true; // findable from the start: only the missing player guid may be the reason for the nulls below
    const h = hit(SELF, 3);
    const find = createOwnFind({ selfGuid: () => self, findable: () => findable, holds }, h);
    expect(find(undefined)).toBeNull(); // no player guid yet (before entering the world)
    h.guid = SWORD; // even an item the player holds is not found before its guid is known
    expect(find(undefined)).toBeNull();
    h.guid = SELF;
    self = SELF;
    findable = false;
    expect(find(undefined)).toBeNull(); // the model is faded out or not built
    findable = true;
    expect(find(undefined)).toEqual({ id: 0, distance: 3 });
    expect(find(2)).toBeNull(); // a nearer server object wins
  });
  it('answers a held item with its guid, and a guid the player does not hold with nothing', () => {
    expect(createOwnFind(host(), hit(SWORD, 1))(undefined)).toEqual({ id: SWORD, distance: 1 });
    expect(createOwnFind(host(), hit(0x80000999, 1))(undefined)).toBeNull();
  });
  it('reads the hit object it was built with each call (the host reuses one OwnPickHit that acgl2FindUnderRay refills)', () => {
    const h = hit(0, 0);
    const find = createOwnFind(host(), h);
    expect(find(undefined)).toBeNull();
    h.guid = SELF; h.distance = 4;
    expect(find(undefined)).toEqual({ id: 0, distance: 4 });
  });
});
