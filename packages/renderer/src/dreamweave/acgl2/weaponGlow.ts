/**
 * The host half of acgl2's elemental weapon lights (docs/acgl2-dropped-enhanced.md section 7): WHICH objects carry one. acgl2 owns the light (`ServerObjects.setGlow`: one light on an
 * object, posed with it, offered to the outdoor glow region and to the env cells' dynamic lights); this adapter decides, from the host's data, which held items and which missiles in
 * flight get one, and with what colour.
 *
 * Ported from the pre-acgl2 build's `gfx/lights/weaponLights.ts` (git show 95ea11c5:packages/renderer/src/dreamweave/gfx/lights/weaponLights.ts), which found wielded items by walking
 * three meshes (`root > part_N > wielded_*`). Here the wielded items are the feed's held copies (`ObjectFeed.forEachHeldCopy`: the layer's handle and the item's guid), so nothing reads a
 * mesh:
 *  - A wielded item whose UiEffects carry an element glows in that element's colour (`elementLightColor`: Fire, then Lightning, Frost, Acid). The UiEffects come from the player's own
 *    equipment list first (what the item panel shows), then the item's server-object mirror (`uiEffects`, set by updates), then what CreateObject sent (`wireUiEffects`)
 *    (weaponLights.ts:73-74, `weaponUiEffects`). The held copies are looked at every WEAPON_SCAN_FRAMES frames (weaponLights.ts:40, used at :159); the light's POSITION is acgl2's, which poses it with the item every frame.
 *  - A launched missile is no longer held: it is a server object of its own, and it keeps the light it had in the hand (owner report 2026-12-04, "Projectile in flight loses its glow").
 *    The host's `liveProjectiles` (tracked projectiles that still have the Missile bit and are not NoDraw, so a hit one goes dark at the hit) is read EVERY frame (weaponLights.ts:180-198, `collectMissiles`: a missile lives well under
 *    a second, a scan every 15 frames would light it late), the light at the missile's own origin.
 *
 * The switch: `record.weaponGain` (glowHost.ts writes it: 0 while the `lights` effect is off). At 0 the adapter gives acgl2 nothing and takes back what it gave, so a frame with the effect
 * off is the frame without this file: no object carries a glow, acgl2 collects nothing.
 */
import { glowRecord, type GlowRecord } from '@ac/world-geom/records/glow.js';
import { UI_EFFECTS_ACID, UI_EFFECTS_FIRE, UI_EFFECTS_FROST, UI_EFFECTS_LIGHTNING, elementLightColor } from '../gfx/lights/elementLight.js';

/** Weapon light intensity and range (weaponLights.ts:35-36, the spike's PointLight(color, 1.8, 8)). */
export const WEAPON_INTENSITY = 1.8;
export const WEAPON_RANGE = 8;
/** Where the light sits on a HELD item, in its own space (weaponLights.ts:38; a missile's is at its origin). */
export const WEAPON_LIGHT_OFFSET_Y = 0.6;
/** How often the held items are looked for (frames; weaponLights.ts:40). */
export const WEAPON_SCAN_FRAMES = 15;
/** The UiEffects bits that name an element. */
const ELEMENT_MASK = UI_EFFECTS_FIRE | UI_EFFECTS_LIGHTNING | UI_EFFECTS_FROST | UI_EFFECTS_ACID;

/** The slice of the object feed this reads (`Acgl2ObjectFeed` satisfies it; tests give a fake). */
export interface WeaponGlowFeed {
  /** Every held copy in the layer: its handle and the item's guid. */
  forEachHeldCopy(visit: (h: number, itemGuid: number) => void): void;
  /** The layer's handle of the world object `guid`, or -1. */
  handleOf(guid: number): number;
}

/** The slice of acgl2's `ServerObjects` this writes. */
export interface WeaponGlowTarget {
  /** [x y z (the object's own space), r g b, intensity, range], or null to take the light away. False for a dead handle. */
  setGlow(h: number, def: ArrayLike<number> | null): boolean;
}

/** One missile in flight, as `liveProjectiles` lists it. */
export interface WeaponGlowMissile { readonly guid: number; readonly uiEffects?: number; readonly wireUiEffects?: number }

/** What the host knows about items and missiles (main.ts builds it from the player's equipment and the server object manager). */
export interface WeaponGlowSources {
  /** Called once at the start of every held-item scan, before the first `ownItemUiEffects`: the place to snapshot the player's equipment once instead of once per copy. */
  beginScan?(): void;
  /** UiEffects of an item the player has equipped, from the player's own equipment list. */
  ownItemUiEffects(guid: number): number | undefined;
  /** The server object of a wielded item (its UiEffects as the host mirrored them), or undefined (an item the host holds no object for). */
  objectOf(guid: number): { readonly uiEffects?: number; readonly wireUiEffects?: number } | undefined;
  /** The drawn missiles in flight (ServerObjectManager.liveProjectileObjects: a NoDraw one is not listed). An array, so the every-frame read builds no iterator; the host passes `NO_MISSILES` when it has none. */
  liveProjectiles(): ReadonlyArray<WeaponGlowMissile>;
}

/** The "no missiles" answer: one shared frozen array, so a host without a server object manager allocates nothing per frame. */
export const NO_MISSILES: ReadonlyArray<WeaponGlowMissile> = Object.freeze([]);

/**
 * The player's equipped items' UiEffects, snapshotted once per held-item scan. The scan asks about every held copy in the layer (other players' and creatures' weapons too, which never
 * match), and `EquipmentSystem.getAll()` COPIES its list, so asking per copy built one array per copy every quarter second. `refresh()` walks the equipment once, without a copy
 * (`forEachEquipped`), into a Map that keeps its storage; `get` is then one lookup.
 */
export class OwnEquipmentEffects {
  private readonly byGuid = new Map<number, number>();
  constructor(private readonly forEachEquipped: (visit: (e: { readonly id: number; readonly uiEffects?: number }) => void) => void) {}
  private readonly collect = (e: { readonly id: number; readonly uiEffects?: number }): void => { if (e.uiEffects !== undefined) this.byGuid.set(e.id, e.uiEffects); };
  readonly refresh = (): void => { this.byGuid.clear(); this.forEachEquipped(this.collect); };
  readonly get = (guid: number): number | undefined => this.byGuid.get(guid);
}

/** The glow one handle carries now. */
class GlowState {
  /** The layer handle the glow was set on. */
  h = -1;
  /** The guid it was set for (a held copy's handle can be re-attached to another item). */
  guid = 0;
  /** The UiEffects value the colour was worked from; the colour is worked again only when it changes. */
  eff = -1;
  /** The scan stamp that last saw it: an entry the scan did not see is taken back. */
  stamp = 0;
  readonly def = new Float64Array(8);
}

export class WeaponGlowAdopter {
  private target: WeaponGlowTarget | null = null;
  private readonly held = new Map<number, GlowState>();
  private readonly missiles = new Map<number, GlowState>();
  private lastScan = -Infinity;
  private heldStamp = 0;
  private missileStamp = 0;
  /** The scan in progress (the bound visitors below read these instead of capturing them, so a scan builds no closure). */
  private scanTarget: WeaponGlowTarget | null = null;
  private scanStamp = 0;
  /** Lights given to acgl2 right now (held, missiles): diagnostics (`acDebug.acgl2Info`). */
  get glowing(): { held: number; missiles: number } { return { held: this.held.size, missiles: this.missiles.size }; }

  constructor(private readonly sources: WeaponGlowSources, readonly record: GlowRecord = glowRecord) {}

  /** The visitor of `forEachHeldCopy`: one bound function for the adopter's life. */
  private readonly onHeld = (h: number, guid: number): void => {
    const target = this.scanTarget!;
    const eff = this.effectsOf(guid) ?? 0;
    if ((eff & ELEMENT_MASK) === 0) return;
    let st = this.held.get(h);
    if (st === undefined) { st = new GlowState(); st.h = h; this.held.set(h, st); }
    st.stamp = this.scanStamp;
    if (st.guid === guid && st.eff === eff) return;
    if (!WeaponGlowAdopter.fill(st.def, eff, WEAPON_LIGHT_OFFSET_Y)) return;
    st.guid = guid; st.eff = eff;
    target.setGlow(h, st.def);
  };
  /** Sweeps: a held entry the scan did not see, a missile the host no longer lists, every entry on release. */
  private readonly sweepHeld = (st: GlowState, h: number): void => { if (st.stamp !== this.scanStamp) { this.scanTarget!.setGlow(st.h, null); this.held.delete(h); } };
  private readonly sweepMissile = (st: GlowState, guid: number): void => { if (st.stamp !== this.scanStamp) { if (st.h >= 0) this.scanTarget!.setGlow(st.h, null); this.missiles.delete(guid); } };
  private readonly dropHeld = (st: GlowState): void => { this.scanTarget!.setGlow(st.h, null); };
  private readonly dropMissile = (st: GlowState): void => { if (st.h >= 0) this.scanTarget!.setGlow(st.h, null); };

  /**
   * Once per frame acgl2 draws, after the object feed posed the objects (so a held copy made this frame has its handle). `target` or `feed` null is `release()`.
   * `frameNo` is the host's frame counter (the scan cadence).
   */
  frame(target: WeaponGlowTarget | null, feed: WeaponGlowFeed | null, frameNo: number): void {
    if (target === null || feed === null || !(this.record.weaponGain > 0)) { this.release(); return; }
    if (this.target !== target) {
      // A new target holds none of ours (the instance was rebuilt): forget the books, ask again at once.
      this.held.clear(); this.missiles.clear(); this.lastScan = -Infinity;
      this.target = target;
    }
    if (frameNo - this.lastScan >= WEAPON_SCAN_FRAMES || frameNo < this.lastScan) {
      this.lastScan = frameNo;
      this.scanHeld(target, feed);
    }
    this.scanMissiles(target, feed);
  }

  /** Take every light back from acgl2 (the effect went off, acgl2 stopped drawing, the instance went) and forget the books. */
  release(): void {
    const t = this.target;
    if (t !== null) {
      this.scanTarget = t;
      this.held.forEach(this.dropHeld);
      this.missiles.forEach(this.dropMissile);
      this.scanTarget = null;
    }
    this.held.clear(); this.missiles.clear();
    this.lastScan = -Infinity;
    this.target = null;
  }

  /** The UiEffects of a wielded item: the player's own equipment, then the server object's mirror, then what CreateObject sent (weaponLights.ts:73-74). */
  private effectsOf(guid: number): number | undefined {
    const own = this.sources.ownItemUiEffects(guid);
    if (own !== undefined) return own;
    const o = this.sources.objectOf(guid);
    return o?.uiEffects ?? o?.wireUiEffects;
  }

  private static fill(def: Float64Array, eff: number, offsetY: number): boolean {
    const c = elementLightColor(eff);
    if (c === null) return false;
    def[0] = 0; def[1] = offsetY; def[2] = 0; def[3] = c[0]; def[4] = c[1]; def[5] = c[2]; def[6] = WEAPON_INTENSITY; def[7] = WEAPON_RANGE;
    return true;
  }

  private scanHeld(target: WeaponGlowTarget, feed: WeaponGlowFeed): void {
    this.sources.beginScan?.();
    this.scanTarget = target;
    this.scanStamp = ++this.heldStamp;
    feed.forEachHeldCopy(this.onHeld);
    this.held.forEach(this.sweepHeld);
    this.scanTarget = null;
  }

  private scanMissiles(target: WeaponGlowTarget, feed: WeaponGlowFeed): void {
    const stamp = ++this.missileStamp;
    const ms = this.missiles;
    const list = this.sources.liveProjectiles();
    for (let i = 0; i < list.length; i++) {
      const o = list[i]!;
      const eff = o.uiEffects ?? o.wireUiEffects ?? 0;
      if ((eff & ELEMENT_MASK) === 0) continue;
      const h = feed.handleOf(o.guid);
      if (h < 0) continue; // the feed has not built it (yet): asked again next frame
      let st = ms.get(o.guid);
      if (st === undefined) { st = new GlowState(); st.guid = o.guid; ms.set(o.guid, st); }
      st.stamp = stamp;
      if (st.h === h && st.eff === eff) continue;
      if (st.h >= 0 && st.h !== h) target.setGlow(st.h, null);
      if (!WeaponGlowAdopter.fill(st.def, eff, 0)) continue;
      st.h = h; st.eff = eff;
      target.setGlow(h, st.def);
    }
    if (ms.size > 0) { this.scanTarget = target; this.scanStamp = stamp; ms.forEach(this.sweepMissile); this.scanTarget = null; }
  }
}
