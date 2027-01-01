/**
 * DreamWeave fork: the buff assist's round (assist.ts BUFF_ASSIST; docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md,
 * "Buffing"): which caster is brought out for a due buff, what it took out of the hands and is still to be put back, and
 * which casters were refused in this run. The steps themselves are vtMacro.ts's.
 */
import type { AgentItem, AgentResult } from '../types.ts';
import type { DisplacedGear } from './assist.ts';
import { wieldedWeapon, wornShield } from './wieldedWeapon.ts';

/** A caster with no answer to its examination this long (ms) is wielded unexamined, when there is no other. */
export const BUFF_WAND_EXAMINE_MS = 5000;
/** A put-back the client or server turned down waits this long (ms) before it is asked again; the fight goes on meanwhile. */
export const PUT_BACK_RETRY_MS = 5000;
/** After a monster on you breaks a round off, the next waits for this many quiet ms (a pressing one does not). */
export const BUFF_LULL_MS = 5000;
/** A round waiting for mana is left for a monster in range after this long (ms), and left whatever after BUFF_MANA_ROUND_MS. */
export const BUFF_MANA_PATIENCE_MS = 5000;
export const BUFF_MANA_ROUND_MS = 30_000;
/**
 * A round left for want of mana is taken up again after this long (ms) with a monster about (in Monster Range or on you);
 * with none, as soon as the mana covers a due buff.
 */
export const BUFF_MANA_REST_MS = 60_000;
/** How long (ms) a wield of the buff caster that landed nothing counts: it bars its own buffs, and two bar them all. */
export const BUFF_BARREN_MS = 10 * 60_000;
/** One wield of the buff caster for a round: when, and for which families. */
interface Wield { at: number; categories: ReadonlySet<number> }
/** A wield that failed with no reason given (no answer, not confirmed) this many times counts as refused. */
const UNANSWERED_WIELDS = 2;
/**
 * A wield that ended with no answer may still land: the client waits for the dequip it asked for first, and `equip` gives
 * up after 4 s. The record of what it takes off is kept this long (ms) though the weapon still shows in hand.
 */
const LATE_WIELD_MS = 30_000;
const WIELD_UNANSWERED = /no answer from the server/i;

/** ACE ItemType Caster. */
const IT_CASTER = 0x8000;
export const isCaster = (i: { itemType?: number }): boolean => ((i.itemType ?? 0) & IT_CASTER) !== 0;

/** The server's refusal of the item for you (ACE CheckWieldRequirements), or of the item itself. */
const REFUSED_FOR_YOU = /not skilled enough|not powerful enough|another race|can't be wielded|cannot be wielded/i;
/** A failed wield that says nothing about the caster: a busy client, a swing under way, the packs or gear as they are. */
const NOT_THE_CASTER = /too busy|try again|cannot unwield|completely full|must remove your|already wearing/i;

export type BuffWandItem = Pick<AgentItem, 'guid' | 'name' | 'where' | 'itemType' | 'appraised' | 'wieldReqs'>;

/**
 * A wield asked for and not yet answered counts as under way this long at most (ms). AgentApi.equip ends by itself (each
 * wait in it is a counted loop, together well under this); the bound is for a request that does not.
 */
export const BUFF_WIELD_MAX_MS = 60_000;

/**
 * The caster for a buff: the one in hand, else `preferred` (the run's own wand), else any other carried caster whose wield
 * requirements are not known to be unmet, in inventory order. An unexamined one is examined first (`examine`); one in
 * `unanswered` (examined to no avail) is taken only when there is no other. A `refused` one never is. Null: none.
 */
export function pickBuffWand<T extends BuffWandItem>(
  items: readonly T[], o: { preferred: number | null; refused: ReadonlySet<number>; unanswered?: ReadonlySet<number> },
): { wand: T } | { examine: number[] } | null {
  const casters = items.filter((i) => isCaster(i) && !o.refused.has(i.guid));
  const inHand = casters.find((i) => i.where === 'equipped');
  if (inHand) return { wand: inHand };
  const able = casters.filter((i) => !(i.wieldReqs ?? []).some((r) => r.met === false));
  const preferred = able.find((i) => i.guid === o.preferred);
  if (preferred) return { wand: preferred };
  const waiting = (i: T): boolean => !i.appraised && !o.unanswered?.has(i.guid);
  for (const i of able) {
    if (i.appraised) return { wand: i };
    if (waiting(i)) return { examine: able.filter(waiting).map((x) => x.guid) };
  }
  return able.length ? { wand: able[0] } : null;
}

export class BuffRound {
  /** A round is under way: the assist has brought its caster out, or cast, and buffs are still due. */
  underWay = false;
  /** The round recasts a buff with under REBUFF_S left (vtMacro.ts): no fight holds or cuts it, until it ends. */
  pressing = false;
  /** A round was left for want of mana: with a monster about, no new one before this (ms). The mana does not lift it. */
  private barredUntil = -Infinity;
  get manaBarred(): boolean { return this.now() < this.barredUntil; }
  /** A wield for the round is in flight: what is worn is between the two, and nothing is judged from it. */
  private wieldingSince: number | null = null;
  /** The caster whose wield ended with no answer, and until when it may still land. */
  private late: { guid: number; until: number } | null = null;
  get wielding(): boolean { return this.wieldingSince !== null && this.now() - this.wieldingSince < BUFF_WIELD_MAX_MS; }
  set wielding(on: boolean) { this.wieldingSince = on ? this.now() : null; }
  /** A put-back was turned down: not asked again before this (ms, the macro's clock). */
  putBackAfter = -Infinity;
  /** The caster the assist wielded, while it is in hand: it is never taken for the weapon to buff. */
  brought: number | null = null;
  private gear: DisplacedGear | null = null;
  /** When a monster on you last broke a round off, or held off the one it broke (ms). */
  private brokeAt = -Infinity;
  /** Since when a due buff has waited for mana, and until when a round left for it rests (ms). */
  private drySince: number | null = null;
  private restUntil = -Infinity;
  /** The wields with no cast landed, oldest first; the one of the round under way; those a want of mana emptied. */
  private empty: Wield[] = [];
  private current: Wield | null = null;
  private readonly starved = new Set<Wield>();
  /** The families the last wield was for. */
  private wieldedFor = new Set<number>();
  /**
   * Families due with the weapon in hand and not with the caster: what was left of each with the caster, when that was seen,
   * whether your effects list shows it (a buff on an item does not), and the weapon and armor it was seen on.
   */
  private readonly coveredBy = new Map<number, { left: number; at: number; listed: boolean; gear: string }>();
  /** This run's casters the server turned down, and the unanswered wields counted toward it. */
  private readonly refused = new Set<number>();
  private readonly failed = new Map<number, number>();
  /** When each caster's examination was asked for. */
  private readonly asked = new Map<number, number>();

  /** `pending`: a wield the client shows and the server has not answered (AgentApi.wieldPending). */
  constructor(private readonly now: () => number, private readonly pending: (guid: number) => boolean = () => false) {}

  /** A new run: the casters are tried afresh. What is still to be put back stays. */
  newRun(): void {
    this.underWay = false;
    this.pressing = false;
    this.barredUntil = -Infinity;
    this.brokeAt = -Infinity;
    this.drySince = null;
    this.restUntil = -Infinity;
    this.empty = [];
    this.current = null;
    this.starved.clear();
    this.wieldedFor.clear();
    this.coveredBy.clear();
    // A caster wielded into an empty hand, with nothing owed, is your weapon from here on.
    if (!this.gear) this.brought = null;
    this.putBackAfter = -Infinity;
    this.refused.clear();
    this.failed.clear();
    this.asked.clear();
  }

  /**
   * Whether buffs wait for the fight: a monster is on you (`attacked`), or one broke a round off less than BUFF_LULL_MS ago.
   * Not asked for a pressing round: it would end it.
   */
  lull(attacked: boolean): boolean {
    const t = this.now();
    if (!attacked) return t - this.brokeAt < BUFF_LULL_MS;
    if (this.underWay || t - this.brokeAt < BUFF_LULL_MS) this.brokeAt = t;
    // A round a monster broke off is no empty wield: it goes out again after the quiet.
    if (this.underWay) this.notEmpty();
    this.underWay = false;
    this.drySince = null;
    return true;
  }

  /**
   * Whether a round is to be left for want of mana. `dry`: the buff to cast next costs more than you have; `near`: a
   * monster is in Monster Range. Once left it stays left, whatever the range reads with the weapon back in hand, until
   * the rest is over or the mana is back.
   */
  leaveForMana(dry: boolean, near: boolean, covers: boolean): boolean {
    const t = this.now();
    if (!dry) {
      if (covers) this.fed();
      this.drySince = null;
      this.restUntil = -Infinity;
      return false;
    }
    this.starve();
    if (t < this.restUntil) return true;
    this.drySince ??= t;
    const waited = t - this.drySince;
    if (waited < BUFF_MANA_ROUND_MS && !(near && waited >= BUFF_MANA_PATIENCE_MS)) return false;
    this.drySince = null;
    this.restUntil = this.barredUntil = t + BUFF_MANA_REST_MS;
    return true;
  }

  /** A pressing round is out of mana with a monster on you: it is left at once, and the mana is let come back. */
  pressDry(): void {
    this.starve();
    this.drySince = null;
    this.barredUntil = this.now() + BUFF_MANA_REST_MS;
  }

  /** The mana is there for a due buff: the wields a want of it emptied are not counted, however the round was left. */
  fed(): void {
    // (The one still under way stays: it may yet land nothing.)
    this.empty = this.empty.filter((x) => x === this.current || !this.starved.has(x));
    this.starved.clear();
  }

  /** A want of mana has emptied the wield under way, if there is one. */
  starve(): void { if (this.current) this.starved.add(this.current); }
  /** The round is no longer under way: its wield is judged as it stands. */
  ended(): void {
    this.current = null;
    this.pressing = false;
  }

  /**
   * Whether the caster may be wielded for these due families. A wield that landed nothing bars those it was for, and two of
   * them bar all, each for BUFF_BARREN_MS: so no cause swaps the caster and the weapon for ever, and one buff that will not
   * land does not let another lapse.
   */
  mayWield(categories: number[]): boolean {
    const t = this.now();
    this.empty = this.empty.filter((x) => t - x.at < BUFF_BARREN_MS);
    return this.empty.length < 2 && categories.some((c) => !this.empty.some((x) => x.categories.has(c)));
  }
  /** The caster is about to be wielded for these families. */
  wieldingFor(categories: number[]): void { this.wieldedFor = new Set(categories); }
  /** The caster is in hand for a round: nothing has landed yet. */
  broughtOut(): void {
    this.current = { at: this.now(), categories: this.wieldedFor };
    this.empty.push(this.current);
  }
  /** The engine cut the round short (an overdue corpse, a server switch, Buff switched off): its wield is not counted. */
  cut(): void { this.notEmpty(); }
  /** A cast landed. */
  landed(): void {
    this.notEmpty();
    this.starved.clear();
  }
  /** The wield of the round under way is not counted as empty. */
  private notEmpty(): void {
    this.empty = this.empty.filter((x) => x !== this.current);
    this.current = null;
  }

  /**
   * With the caster in hand: a family it was brought out for that has more than `enough` seconds left here is covered
   * (the weapon's set wants a level the caster cannot cast). `gear`: the weapon and armor the buffs go on.
   */
  seenWithCaster(category: number, left: number | null, listed: boolean, enough: number, gear: string): void {
    if (this.wieldedFor.has(category) && left !== null && left > enough) this.coveredBy.set(category, { left, at: this.now(), listed, gear });
  }

  /**
   * With the weapon in hand: the seconds left of a covered family while it is not to bring the caster out, or null. It is
   * covered while what the caster showed has more than `threshold` left, read off your effects (`live`, null: not on you)
   * where they show it; a buff on an item only while the weapon and armor are those it was seen on.
   */
  covered(category: number, threshold: number, live: number | null, gear: string): number | null {
    const c = this.coveredBy.get(category);
    if (!c) return null;
    if (!c.listed && c.gear !== gear) { this.coveredBy.delete(category); return null; }
    const left = c.listed ? live : c.left - (this.now() - c.at) / 1000;
    return left !== null && left > threshold ? left : null;
  }

  /** The round is over: with nothing owed, the caster in hand is from now on the weapon. */
  over(items: AgentItem[]): void {
    this.settle(items);
    this.ended();
    if (!this.gear && !this.wielding && !this.late) this.brought = null;
  }

  /**
   * The caster to buff with among `items` (those whose wield is not on hold), asking `examine` for each unexamined one
   * once. 'wait': an examination is awaited; null: there is none you can use.
   */
  pick(items: readonly AgentItem[], preferred: number | null, examine: (guid: number) => void): number | 'wait' | null {
    const t = this.now();
    const unanswered = new Set([...this.asked].filter(([, at]) => t - at >= BUFF_WAND_EXAMINE_MS).map(([g]) => g));
    const r = pickBuffWand(items, { preferred, refused: this.refused, unanswered });
    if (!r) return null;
    if ('wand' in r) return r.wand.guid;
    for (const g of r.examine) {
      if (this.asked.has(g)) continue;
      this.asked.set(g, t);
      examine(g);
    }
    return 'wait';
  }

  /** `caster` is about to be wielded: what is in hand is kept, to be put back (the first of a round's wields only). */
  taking(items: AgentItem[], caster: number): void {
    this.settle(items);
    this.brought = caster;
    if (this.gear) { this.gear = { ...this.gear, caster }; return; }
    const hand = wieldedWeapon(items);
    if (hand?.kind === 'caster') return;
    const weapon = hand?.item.guid ?? null;
    const offhand = wornShield(items)?.guid ?? null;
    if (weapon !== null || offhand !== null) this.gear = { weapon, offhand, caster };
  }

  /** What the wield of `guid` answered: a refusal keeps it out of this run. */
  noteWield(guid: number, r: AgentResult, inHand: boolean): void {
    if (REFUSED_FOR_YOU.test(r.message)) { this.refused.add(guid); return; }
    if (r.ok || inHand) { this.failed.delete(guid); this.late = null; return; }
    if (WIELD_UNANSWERED.test(r.message)) this.late = { guid, until: this.now() + LATE_WIELD_MS };
    if (NOT_THE_CASTER.test(r.message)) return;
    const n = (this.failed.get(guid) ?? 0) + 1;
    this.failed.set(guid, n);
    if (n >= UNANSWERED_WIELDS) this.refused.add(guid);
  }

  /** What is still to be put back, judged from what is carried and worn now; null: nothing. */
  displaced(items: AgentItem[]): DisplacedGear | null {
    this.settle(items);
    const g = this.gear;
    if (!g || this.wielding) return g;
    const back = this.backIn(items);
    // All still in hand: the record of a late wield, with nothing to put back yet.
    if (back(g.weapon) && back(g.offhand)) return null;
    return { weapon: back(g.weapon) ? null : g.weapon, offhand: back(g.offhand) ? null : g.offhand, caster: g.caster };
  }

  /**
   * The record ends once the gear is back (or no longer carried), and when anything else has been taken in hand since, a
   * war wand included: that was a choice, and is not undone. Taking the very caster the round used looks like the round
   * still under way, so the weapon still comes back then.
   */
  private settle(items: AgentItem[]): void {
    if (this.wielding) return;
    // A late wield that has landed: it was answered after all. One not landed in time is given up on.
    if (this.late && items.some((i) => i.guid === this.late!.guid && i.where === 'equipped')) {
      this.failed.delete(this.late.guid);
      this.refused.delete(this.late.guid);
      this.late = null;
    } else if (this.late && this.now() >= this.late.until) this.late = null;
    if (this.brought !== null && !this.late && !items.some((i) => i.guid === this.brought && i.where === 'equipped')) this.brought = null;
    const g = this.gear;
    if (!g) return;
    const back = this.backIn(items);
    const hand = wieldedWeapon(items);
    // (With a weapon owed, its second weapon found in the MAIN hand is the player's own choice too.)
    const changed = !!hand && hand.item.guid !== g.caster && hand.item.guid !== g.weapon && (g.weapon !== null || hand.item.guid !== g.offhand);
    if (changed || (!this.late && back(g.weapon) && back(g.offhand))) this.gear = null;
    if (changed) { this.late = null; this.brought = null; }
  }

  /**
   * Whether a kept piece needs no putting back: there was none, it is worn again, or it is no longer carried. One the
   * client only shows as worn is still owed: the server's refusal would take it out of the hand again.
   */
  private backIn(items: AgentItem[]): (guid: number | null) => boolean {
    return (guid) => {
      if (guid === null) return true;
      const it = items.find((i) => i.guid === guid);
      return !it || (it.where === 'equipped' && !this.pending(guid));
    };
  }
}
