/**
 * Where a hovering health bar's value comes from (docs/superpowers/specs/2026-12-26-health-bars-design.md): the
 * selection's retail UpdateHealth reply, then the fellowship data, then the health feed. Pure: no DOM, no clock.
 */
import type { HealthStore } from './healthStore.js';

export interface FellowVitals { guid: number; healthCurrent?: number; healthMax?: number }

/**
 * The fill of one creature's bar, 0 to 1; 0 means no bar (dead, unknown, or the player's own guid). The first source
 * that knows a value wins, even when that value is 0.
 */
export function resolveHealthFraction(
  isSelf: boolean, selection: number | undefined, fellow: FellowVitals | undefined, feedPercent: number | undefined,
): number {
  if (isSelf) return 0;
  let f: number;
  if (selection !== undefined) f = selection;
  else if (fellow?.healthCurrent !== undefined && fellow.healthMax! > 0) f = fellow.healthCurrent / fellow.healthMax!;
  else if (feedPercent !== undefined) f = feedPercent / 100;
  else return 0;
  return f > 0 ? (f < 1 ? f : 1) : 0; // NaN reads as unknown
}

const PLAYER_FLAG = 0x8; // ObjectDescriptionFlag.Player
const ATTACKABLE_FLAG = 0x10; // ObjectDescriptionFlag.Attackable
const CREATURE_TYPE = 0x10; // ItemType.Creature

/**
 * Whether the feed speaks for this object, so "no entry" means full health: an attackable creature or a pet, never a
 * player. A vendor, an item or a door has no entry too, and must not read as full.
 */
export function healthFeedCovers(o: { itemType: number; objectDescFlags?: number; petOwner?: number } | null | undefined): boolean {
  if (!o || !(o.itemType & CREATURE_TYPE)) return false;
  const flags = o.objectDescFlags ?? 0;
  if (flags & PLAYER_FLAG) return false;
  return (flags & ATTACKABLE_FLAG) !== 0 || !!o.petOwner;
}

export interface HealthBarDeps {
  /** The retail UpdateHealth reply for `guid`, 0 to 1, when it is the selection and a reply arrived. */
  selectionHealth(guid: number): number | undefined;
  fellows(): ReadonlyArray<FellowVitals> | null;
  isPet(guid: number): boolean;
  /** healthFeedCovers of the live object. */
  feedCovers(guid: number): boolean;
  /** Ask the server for the fellows' vitals updates (or stop asking) on the bars' behalf. */
  wantFellowVitals(on: boolean): void;
}

/** What CombatOverlay reads to draw the bars. */
export interface HealthBarSource {
  /** See resolveHealthFraction. */
  fractionOf(guid: number): number;
  /** A fellow or a pet (the green fill); everything else is a monster (red). */
  friendly(guid: number): boolean;
  /** Every creature other than the selection that could be hurt: feed entries, then fellows. */
  forEachHurt(visit: (guid: number) => void): void;
  /** Changes when a bar may have to appear or go, so the overlay chooses again without waiting for its next tick. */
  signature(): number;
}

export class HealthBarModel implements HealthBarSource {
  constructor(
    private readonly store: HealthStore,
    private readonly deps: HealthBarDeps,
    private readonly selfGuid: () => number,
    private readonly selectedGuid: () => number,
  ) {}

  private fellowOf(guid: number): FellowVitals | undefined {
    const list = this.deps.fellows();
    if (list) for (let i = 0; i < list.length; i++) if ((list[i].guid >>> 0) === guid) return list[i];
    return undefined;
  }

  fractionOf(guid: number): number {
    guid >>>= 0;
    const selection = guid === (this.selectedGuid() >>> 0) ? this.deps.selectionHealth(guid) : undefined;
    let feed = this.store.get(guid);
    if (feed === undefined && this.store.ready && this.deps.feedCovers(guid)) feed = 100;
    return resolveHealthFraction(guid === (this.selfGuid() >>> 0), selection, this.fellowOf(guid), feed);
  }

  friendly(guid: number): boolean {
    return this.fellowOf(guid >>> 0) !== undefined || this.deps.isPet(guid >>> 0);
  }

  forEachHurt(visit: (guid: number) => void): void {
    this.store.forEachGuid(visit);
    const list = this.deps.fellows();
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const guid = list[i].guid >>> 0;
      if (this.store.get(guid) === undefined) visit(guid); // never offered twice
    }
  }

  signature(): number {
    let h = this.store.hurtVersion;
    const list = this.deps.fellows();
    if (list) {
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        if (f.healthCurrent !== undefined && f.healthCurrent < f.healthMax!) h = (Math.imul(h, 31) + f.guid) | 0;
      }
    }
    const selected = this.selectedGuid();
    return (Math.imul(h, 31) + (selected !== 0 && this.fractionOf(selected) > 0 ? 1 : 0)) | 0;
  }
}
