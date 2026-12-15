/**
 * E7: the host half of the weapon glow allocates nothing per frame once warm (README "Allocation rules", packages/acgl2). `WeaponGlowAdopter.frame` runs every drawn frame: the held-item
 * scan (every WEAPON_SCAN_FRAMES frames, over EVERY held copy in the layer, foreign ones included) and the missile read (every frame). Its own file, away from the behaviour tests
 * (allocation probes need a quiet, warm function), modelled on verify-acgl2-markers-alloc.ts.
 *
 * The scene: 30 held copies of other creatures (no element: the common case, and the one that used to copy the player's equipment list once per copy), the player's own fire sword, a
 * glowing missile in flight, and an equipment list of 20 items. A scan frame is in every window (the window is 2000 frames, a scan is every 15).
 * The controls: the probe's own positive control, and the OLD wiring (`getAll().find` per held copy, a visitor closure per scan), which must read far above the ceiling in the same test.
 */
import { describe, expect, it } from 'vitest';
import { createGlowRecord } from '@ac/world-geom/records/glow.js';
import { UI_EFFECTS_FIRE } from '../packages/renderer/src/dreamweave/gfx/lights/elementLight.ts';
import { OwnEquipmentEffects, WEAPON_SCAN_FRAMES, WeaponGlowAdopter, type WeaponGlowFeed, type WeaponGlowMissile, type WeaponGlowSources, type WeaponGlowTarget } from '../packages/renderer/src/dreamweave/acgl2/weaponGlow.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const FOREIGN = 30;
// guids below 2^30: a Smi, so passing one through the visitor boxes nothing (an id above 2^31 is a heap number: the feed's own tests measure that cost)
const OWN_GUID = 0x10000011;
const MISSILE = 0x10000099;

interface Equip { id: number; uiEffects?: number }

function scene() {
  // the player's equipment as the real EquipmentSystem keeps it: a Map; `getAll` copies it
  const equipment = new Map<number, Equip>();
  for (let i = 0; i < 20; i++) equipment.set(i, { id: 0x10000300 + i, uiEffects: i === 17 ? UI_EFFECTS_FIRE : 0 });
  const getAll = (): Equip[] => [...equipment.values()];
  const forEachEquipped = (v: (e: Equip) => void): void => { equipment.forEach(v); };

  const handles = new Int32Array(FOREIGN + 1), guids = new Int32Array(FOREIGN + 1);
  for (let i = 0; i < FOREIGN; i++) { handles[i] = 100 + i; guids[i] = 0x10000200 + i; }
  handles[FOREIGN] = 99; guids[FOREIGN] = OWN_GUID; // the player's own sword (equipment entry 17 carries Fire)
  const feed: WeaponGlowFeed = {
    forEachHeldCopy: (visit) => { for (let i = 0; i <= FOREIGN; i++) visit(handles[i]!, guids[i]!); },
    handleOf: (g) => (g === MISSILE ? 77 : -1),
  };
  equipment.set(17, { id: OWN_GUID, uiEffects: UI_EFFECTS_FIRE });

  let sets = 0;
  const target: WeaponGlowTarget = { setGlow: () => { sets++; return true; } };
  const missiles: WeaponGlowMissile[] = [{ guid: MISSILE, uiEffects: UI_EFFECTS_FIRE }];
  const record = createGlowRecord();
  record.weaponGain = 0.8;
  const objectOf: WeaponGlowSources['objectOf'] = () => undefined;
  return { equipment, getAll, forEachEquipped, feed, target, missiles, record, objectOf, sets: () => sets };
}

describe('the weapon glow adopter allocates nothing per frame once warm', () => {
  it('the wired path (one equipment walk per scan, bound visitors, no `?? []`): under the probe ceiling over scan and non-scan frames, and the OLD wiring reads far above it', () => {
    const w = scene();
    const own = new OwnEquipmentEffects(w.forEachEquipped);
    const adopter = new WeaponGlowAdopter({ beginScan: own.refresh, ownItemUiEffects: own.get, objectOf: w.objectOf, liveProjectiles: () => w.missiles }, w.record);
    let frameNo = 1000;
    const step = (): void => { adopter.frame(w.target, w.feed, ++frameNo); };
    step();
    expect(adopter.glowing, 'the sword and the missile were given a light').toEqual({ held: 1, missiles: 1 });
    const setsAfterWarm = w.sets();
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`WeaponGlowAdopter.frame: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    expect(w.sets(), 'steady state writes nothing to acgl2: no setGlow after the first scan').toBe(setsAfterWarm);
    expect(WEAPON_SCAN_FRAMES).toBeLessThan(2000); // every window held scan frames

    // control 1: the probe is sighted
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);

    // control 2: the wiring this PR replaced: `getAll().find(...)` per held copy and a fresh missiles array, in the same adopter
    const old = scene();
    const oldAdopter = new WeaponGlowAdopter({
      ownItemUiEffects: (g) => old.getAll().find((e) => e.id === g)?.uiEffects,
      objectOf: old.objectOf,
      liveProjectiles: () => [...old.missiles],
    }, old.record);
    let n = 1000;
    const oldStep = (): void => { oldAdopter.frame(old.target, old.feed, ++n); };
    oldStep();
    const bad = allocPerFrame(oldStep, { frames: 2000, warmup: 20000 });
    console.log(`old wiring: ${describeAlloc(bad)}`);
    expect(bad.bytesPerFrame, describeAlloc(bad)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });

  it('release and the effect off allocate nothing either (a frame at weaponGain 0 once released)', () => {
    const w = scene();
    const own = new OwnEquipmentEffects(w.forEachEquipped);
    const adopter = new WeaponGlowAdopter({ beginScan: own.refresh, ownItemUiEffects: own.get, objectOf: w.objectOf, liveProjectiles: () => w.missiles }, w.record);
    adopter.frame(w.target, w.feed, 1);
    w.record.weaponGain = 0;
    let n = 1;
    const step = (): void => { adopter.frame(w.target, w.feed, ++n); };
    step();
    expect(adopter.glowing).toEqual({ held: 0, missiles: 0 });
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
  });
});
