/**
 * The radar's weapon-ring state, owned by main.ts: the raw WeaponProfile each identify response carried (before
 * appraisedMissileVelocity swaps a placeholder for the 20 m/s throw speed), the guids a silent appraisal was
 * already asked for, and the ring radius derived from them.
 *
 * The ring only changes when the wielded weapon or its profile does, so it is recomputed at most every
 * RING_RECHECK_MS (and at once when a profile arrives), never per frame: EquipmentSystem.getAll() copies its
 * map, and the draw path allocates nothing.
 */
import type { EquippedItem } from '@ac/shared';
import { BLIP_RANGE_INSET } from '../RadarBlips.js';
import { feedRangeFor } from './RadarView.js';
import { RING_DEFAULT_METERS, appraisalToRequest, weaponRingMeters, type WeaponProfileRaw } from './weaponRing.js';

export const RING_RECHECK_MS = 500;
/** At most this many profiles are kept (the oldest goes first), like agentAppraisals, which a long session would otherwise grow without bound. */
export const MAX_PROFILES = 500;

export class RadarWeaponState {
  readonly profiles = new Map<number, WeaponProfileRaw>();
  /** Guids appraised once already (a weapon whose reply carries no profile is not asked again). Cleared with the session. */
  readonly requested = new Set<number>();
  private ring = RING_DEFAULT_METERS;
  private nextCheckAt = 0;

  /** An identify response's weapon profile, as sent. */
  noteProfile(guid: number, maxVelocity: number, estimated: number): void {
    const key = guid >>> 0;
    const old = this.profiles.get(key);
    if (old) { old.maxVelocity = maxVelocity; old.estimated = estimated; } else {
      if (this.profiles.size >= MAX_PROFILES) this.profiles.delete(this.profiles.keys().next().value!);
      this.profiles.set(key, { maxVelocity, estimated });
    }
    this.nextCheckAt = 0; // the ring may change with it
  }

  /**
   * An identify response's weapon profile exactly as sent (before appraisedMissileVelocity swaps a placeholder for 20 m/s).
   * A failed appraisal's profile (WeaponTime < 0, "Unknown") is no stat and is ignored, as is a response with none.
   */
  noteIdentify(guid: number, profile: { weaponTime: number; maxVelocity: number; maxVelocityEstimated?: number } | null | undefined): void {
    if (profile && profile.weaponTime >= 0) this.noteProfile(guid, profile.maxVelocity, profile.maxVelocityEstimated ?? 0);
  }

  /** A new character session: another character's weapons are not this one's. */
  reset(): void {
    this.profiles.clear();
    this.requested.clear();
    this.ring = RING_DEFAULT_METERS;
    this.nextCheckAt = 0;
  }

  /**
   * The ring radius in metres. At most every RING_RECHECK_MS it reads the wielded items (`equipped`) and, when the
   * missile weapon has no profile and was not asked for yet, calls `appraise(guid)` (the quiet path: no Examine window).
   */
  ringMeters(nowMs: number, equipped: () => readonly EquippedItem[], appraise: (guid: number) => void): number {
    if (nowMs < this.nextCheckAt) return this.ring;
    this.nextCheckAt = nowMs + RING_RECHECK_MS;
    const items = equipped();
    const ask = appraisalToRequest(items, this.profiles, this.requested);
    if (ask !== null) appraise(ask);
    this.ring = weaponRingMeters(items, this.profiles);
    return this.ring;
  }
}

/**
 * Metres of slack on the square's feed circle. blipInRange compares strictly (`<`), and a dot exactly in the corner
 * sits ON the circle, where float rounding decides ((75 * SQRT2)^2 comes out above 11250), so the feed reaches a hair past it.
 */
export const FEED_CORNER_SLACK = 1e-6;

/**
 * The radar feed's range: the square radar's view radius scaled to cover its corners at any zoom, indoors or out
 * (the 25 m indoor rule belongs to hearing and tells, not to what the radar shows); the disc radars keep the
 * retail 25 / 75 rule, passed in as `discRange`. RadarDotFeed's blipInRange tests against `range - BLIP_RANGE_INSET`,
 * so the square's feed adds the inset back, or a dot in the very corner would fall just outside the feed circle.
 */
export function radarFeedRange(squareViewRadius: number | null, discRange: number): number {
  return squareViewRadius === null ? discRange : feedRangeFor(squareViewRadius) + BLIP_RANGE_INSET + FEED_CORNER_SLACK;
}
