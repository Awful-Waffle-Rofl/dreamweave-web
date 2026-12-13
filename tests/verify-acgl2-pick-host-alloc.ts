/**
 * acgl2 host pick (A5.3): `acgl2FindUnderRay` allocates nothing per pick once warm, measured with the allocation probe (README "Allocation rules").
 *
 * The cause of the ~70 B per pick this replaces (A5.3 review R2-1): the per-feed skip filter was made inside `drawnFilterOf`, whose body defined the closure. In V8 a
 * function whose body defines a closure allocates its context on EVERY call, even when the closure is not made on that call. The fix makes the filter in its own
 * function, so the per-pick function holds no closure. `closureInBody` below is the old shape, kept as a positive control: the probe must read it above the bound.
 *
 * Both halves of the find are stubs that allocate nothing themselves (a feed whose `pick` returns one reused record, a three half that answers nothing), so a
 * reading is `acgl2FindUnderRay`'s own.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { acgl2FindUnderRay, type Acgl2PickFeed, type Acgl2PickObjects } from '../packages/renderer/src/dreamweave/acgl2/pick.ts';
import type { ServerObject } from '../packages/renderer/src/world/ServerObjectManager.ts';
import { allocPerFrame, describeAlloc, positiveControl, CONTROL_MIN_BYTES_PER_FRAME } from './_harness/allocProbe.ts';

const GUID = 0x80000105;
const obj = { guid: GUID, uiHidden: false } as unknown as ServerObject;
const world = new Map<number, ServerObject>([[GUID, obj]]);

function stubs(): { feed: Acgl2PickFeed; objects: Acgl2PickObjects } {
  const hit = { guid: GUID, distance: 3 };
  const feed: Acgl2PickFeed = { attached: true, isDrawn: () => true, pick: () => hit };
  const objects: Acgl2PickObjects = { pickNearest: () => null, getAllObjects: () => world };
  return { feed, objects };
}

/** The shape that cost ~70 B per call: a per-feed cache whose accessor defines the closure in its own body. */
let cacheFeed: Acgl2PickFeed | null = null;
let cacheFn: ((guid: number) => boolean) | undefined;
function closureInBody(feed: Acgl2PickFeed): (guid: number) => boolean {
  if (cacheFeed !== feed || cacheFn === undefined) { cacheFeed = feed; cacheFn = (guid: number): boolean => feed.isDrawn(guid); }
  return cacheFn;
}

describe('acgl2 host pick: what a find allocates', () => {
  it('acgl2FindUnderRay with a hit allocates nothing per pick once warm; the probe reads a closure-in-body accessor and its own control above the bound', () => {
    const { feed, objects } = stubs();
    const rc = new THREE.Raycaster(new THREE.Vector3(0, 1, -5), new THREE.Vector3(0, 0, 1));
    let found = 0;
    const once = (): void => { if (acgl2FindUnderRay(feed, objects, rc) !== null) found++; };
    once();
    expect(found).toBe(1); // the find resolves the guid and answers: the zero is not an idle loop's
    const res = allocPerFrame(once, { frames: 2000, windows: 8, warmup: 30000 });
    console.log(`PICKHOST_ALLOC find ${res.bytesPerFrame.toFixed(2)} B/pick, floor ${res.noiseFloor.toFixed(2)}`); // eslint-disable-line no-console
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);

    // Positive controls, through the same machinery: the probe's own, and the old closure-in-body shape in the same loop.
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    let sink = 0;
    const old = allocPerFrame(() => { if (closureInBody(feed)(GUID)) sink++; once(); }, { frames: 2000, windows: 8, warmup: 30000 });
    void sink;
    console.log(`PICKHOST_ALLOC closure-in-body accessor ${old.bytesPerFrame.toFixed(2)} B/pick`); // eslint-disable-line no-console
    expect(old.bytesPerFrame, describeAlloc(old)).toBeGreaterThan(res.bytesPerFrame + 16);
  }, 120_000);
});
