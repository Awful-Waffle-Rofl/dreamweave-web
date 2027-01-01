/**
 * Guides & news: which clip is offered, and when (design "Moments"). A pure state machine in the manner of
 * tips/engine.ts: no DOM and no timers of its own; every call takes what the world looks like right now.
 *
 * A moment makes the clips that belong to it WAIT. `update` picks from the waiting ones, and every reason not to offer
 * a clip is checked there, at the time it would appear: the account turned out past `maxLevel`, its option was switched
 * off, the level is not known yet (it keeps waiting), a stance, dialog or target mode (it keeps waiting). Of several
 * that wait, the newest moment wins and the rest go to "Right now". A strip that stays 15 s or is closed goes there too.
 * A clip with `tips` never waits: only its tip card offers it (`forTip`).
 */
import type { Clip, ClipMoment, ClipSet, ClipWindow } from './contract.js';
import { freshClipsState, type ClipsChange, type ClipsState } from './clipStore.js';

/** How long a strip stays; the pointer over it stops the clock. */
export const OFFER_MS = 15_000;
/** An interrupted strip with less than this left does not come back. */
export const MIN_RETURN_MS = 3_000;
/** "Right now" lists this many. */
export const MISSED_MAX = 3;

export type Moment =
  | { type: 'zone'; zone: 'academy' | 'town' }
  | { type: 'combat' }
  | { type: 'death' }
  | { type: 'vendor' }
  /** Both 0 or a zero `oldLevel` is the login load: nothing was reached. */
  | { type: 'level'; oldLevel: number; newLevel: number }
  | { type: 'window'; window: ClipWindow };

export interface ClipEligibility {
  /** The best level known for the account (inGame.ts: the higher of the door's and the character's). Null: not known yet. */
  level: number | null;
  /** "Show new-player tips". */
  newPlayerTips: boolean;
}

export interface ClipEnv extends ClipEligibility {
  now: number;
  /** A combat stance, a dialog, target mode, death, or nowhere to put the strip. */
  blocked: boolean;
  /** The pointer is over the strip. */
  hovered: boolean;
}

function momentMatches(when: ClipMoment, m: Moment): boolean {
  switch (when.on) {
    case 'academy': return m.type === 'zone' && m.zone === 'academy';
    case 'town': return m.type === 'zone' && m.zone === 'town';
    case 'combat': return m.type === 'combat';
    case 'death': return m.type === 'death';
    case 'vendor': return m.type === 'vendor';
    case 'levelUp': return m.type === 'level' && m.oldLevel > 0 && m.newLevel > m.oldLevel;
    case 'level': return m.type === 'level' && m.oldLevel > 0 && m.oldLevel < when.level && m.newLevel >= when.level;
    case 'window': return m.type === 'window' && m.window === when.window;
    case 'none': return false;
  }
}

export const isNewPlayerClip = (clip: Clip): boolean => clip.maxLevel !== undefined;

/** `left`: the time an interrupted strip still has. */
interface Waiting { clip: Clip; seq: number; left?: number }
interface Current { clip: Clip; seq: number; left: number; last: number; hovered: boolean }

export class ClipEngine {
  private state: ClipsState;
  /** Undefined: still loading, moments are kept. Null: there is no set, nothing is offered. */
  private clips: readonly Clip[] | null | undefined = undefined;
  private early: { m: Moment; seq: number }[] = [];
  private waiting: Waiting[] = [];
  private current: Current | null = null;
  /** "Right now", newest first. Kept until watched or the page closes. */
  private missed: Clip[] = [];
  /** Clips put on a tip card in this page: which card, so the card keeps its button when it is drawn again. */
  private onTip = new Map<string, string>();
  private watchedIds = new Set<string>();
  private seq = 0;
  private inWorld = false;
  private dead = false;

  constructor(init: ClipsState = freshClipsState(), private readonly persist?: (s: ClipsState, change: ClipsChange) => void) {
    this.state = { ...init, offered: [...init.offered], offeredNew: [...init.offeredNew] };
  }

  /**
   * What is stored now (another tab wrote it) replaces what this page held. A clip that waits here and was offered
   * there is not offered again; one with time left is this page's own, interrupted offer and stays.
   */
  adopt(s: ClipsState): void {
    this.state = { ...s, offered: [...s.offered], offeredNew: [...s.offeredNew] };
    this.waiting = this.waiting.filter((w) => w.left !== undefined || !this.wasOffered(w.clip));
  }

  // -- read side -------------------------------------------------------------------------------------------

  get shown(): Clip | null { return this.current?.clip ?? null; }
  get isPatchOff(): boolean { return this.state.patchOff; }
  get isDead(): boolean { return this.dead; }
  get isInWorld(): boolean { return this.inWorld; }
  get hasWork(): boolean { return this.current !== null || this.waiting.length > 0; }
  snapshot(): ClipsState { return { ...this.state, offered: [...this.state.offered], offeredNew: [...this.state.offeredNew] }; }

  private wasOffered(clip: Clip): boolean {
    return (isNewPlayerClip(clip) ? this.state.offeredNew : this.state.offered).includes(clip.id);
  }

  /** Whether this clip may be shown to this player at all: 'unknown' while the level it depends on is not known. */
  eligibility(clip: Clip, env: ClipEligibility): 'yes' | 'no' | 'unknown' {
    if (clip.maxLevel === undefined) return this.state.patchOff ? 'no' : 'yes';
    if (!env.newPlayerTips) return 'no';
    if (env.level === null) return 'unknown';
    return env.level > clip.maxLevel ? 'no' : 'yes';
  }

  /** "Right now": the newest offers not taken that may still be offered to this player. */
  rightNow(env: ClipEligibility): Clip[] {
    return this.missed.filter((c) => this.eligibility(c, env) === 'yes').slice(0, MISSED_MAX);
  }

  /** Whether a moment of this kind could still make a clip wait (the host polls the zone only then). */
  wantsZone(env: ClipEligibility): boolean {
    return !!this.clips?.some((c) => (c.when.on === 'academy' || c.when.on === 'town') && !c.tips && !this.wasOffered(c) && this.eligibility(c, env) !== 'no');
  }

  // -- the world ---------------------------------------------------------------------------------------------

  enter(): void {
    this.inWorld = true;
    this.dead = false;
    this.clearTransient();
  }

  leave(): void {
    this.inWorld = false;
    this.dead = false;
    this.clearTransient();
  }

  died(): void { if (this.inWorld) this.dead = true; }
  revived(): void { this.dead = false; }

  private clearTransient(): void {
    this.waiting = [];
    this.current = null;
    this.early = [];
  }

  /** The set is on its way (again): moments from now on are kept for it. */
  awaitSet(): void {
    if (!this.clips) this.clips = undefined;
  }

  /** The set arrived (or there is none). Moments that came while it loaded are played now, in their order. */
  setClips(set: ClipSet | null): void {
    this.clips = set?.clips ?? null;
    const early = this.early;
    this.early = [];
    for (const e of early) this.enqueue(e.m, e.seq);
  }

  moment(m: Moment): void {
    if (!this.inWorld) return;
    const seq = ++this.seq;
    if (this.clips === undefined) this.early.push({ m, seq });
    else this.enqueue(m, seq);
  }

  private enqueue(m: Moment, seq: number): void {
    for (const clip of this.clips ?? []) {
      if (clip.tips?.length || !momentMatches(clip.when, m)) continue;
      if (this.wasOffered(clip) || this.current?.clip.id === clip.id) continue;
      if (this.waiting.some((w) => w.clip.id === clip.id) || this.missed.some((c) => c.id === clip.id)) continue;
      this.waiting.push({ clip, seq });
    }
  }

  // -- the tick ------------------------------------------------------------------------------------------------

  /** The clip the strip should show now, or null. */
  update(env: ClipEnv): Clip | null {
    const cur = this.current;
    if (cur) {
      if (!cur.hovered) cur.left -= env.now - cur.last;
      cur.last = env.now;
      cur.hovered = env.hovered;
      if (this.eligibility(cur.clip, env) === 'no') this.current = null;
      else if (cur.left <= 0) { this.current = null; this.addMissed(cur.clip); }
      else if (env.blocked || this.dead) {
        // It waits for the end of what blocks it, behind any newer moment.
        this.current = null;
        // With too little time left it would only blink on its way back: "Right now" has it.
        if (cur.left < MIN_RETURN_MS) this.addMissed(cur.clip);
        else this.waiting.push({ clip: cur.clip, seq: cur.seq, left: cur.left });
      }
    }
    this.waiting = this.waiting.filter((w) => this.eligibility(w.clip, env) !== 'no');
    // The newest first; one moment's clips keep the set's order.
    const ready = this.waiting.filter((w) => this.eligibility(w.clip, env) === 'yes').sort((a, b) => b.seq - a.seq);
    const [newest, ...older] = ready;
    for (const w of older) {
      this.markOffered(w.clip);
      this.addMissed(w.clip);
    }
    if (older.length) this.waiting = this.waiting.filter((w) => !older.includes(w));
    if (newest && !this.current && this.inWorld && !this.dead && !env.blocked) {
      this.waiting = this.waiting.filter((w) => w !== newest);
      this.markOffered(newest.clip);
      this.current = { clip: newest.clip, seq: newest.seq, left: newest.left ?? OFFER_MS, last: env.now, hovered: env.hovered };
    }
    return this.shown;
  }

  // -- the player's actions --------------------------------------------------------------------------------------

  /** The strip's close button. */
  close(): void {
    const cur = this.current;
    if (!cur) return;
    this.current = null;
    this.addMissed(cur.clip);
  }

  /** The player opened this clip, from wherever: it is no longer on offer. */
  watched(clip: Clip): void {
    this.watchedIds.add(clip.id);
    this.markOffered(clip);
    if (this.current?.clip.id === clip.id) this.current = null;
    this.waiting = this.waiting.filter((w) => w.clip.id !== clip.id);
    this.missed = this.missed.filter((c) => c.id !== clip.id);
  }

  /**
   * The clip for a tip card's "Show me" button, or null. Once per browser like every offer, except that the card it was
   * first put on keeps it when that card is drawn again.
   */
  forTip(tipId: string, env: ClipEligibility): Clip | null {
    return this.clips?.find((c) => c.tips?.includes(tipId) && this.eligibility(c, env) === 'yes'
      && (!this.wasOffered(c) || this.onTip.get(c.id) === tipId)) ?? null;
  }

  /** The card is up with the button on it. */
  offeredOnTip(clip: Clip, tipId: string): void {
    this.onTip.set(clip.id, tipId);
    this.markOffered(clip);
  }

  /** The player closed the card: a clip not watched from it was an offer not taken. */
  tipClosed(tipId: string): void {
    for (const [id, on] of this.onTip) {
      if (on !== tipId || this.watchedIds.has(id)) continue;
      const clip = this.clips?.find((c) => c.id === id);
      if (clip) this.addMissed(clip);
    }
  }

  setPatchOff(off: boolean): void {
    if (this.state.patchOff === off) return;
    this.state.patchOff = off;
    this.persist?.(this.snapshot(), { patchOff: off });
  }

  /** "Show new-player tips again": the new-player clips already offered are forgotten. */
  resetNewPlayer(): void {
    this.state.offeredNew = [];
    this.missed = this.missed.filter((c) => !isNewPlayerClip(c));
    for (const clip of this.clips ?? []) if (isNewPlayerClip(clip)) { this.onTip.delete(clip.id); this.watchedIds.delete(clip.id); }
    this.persist?.(this.snapshot(), { resetNew: true });
  }

  private markOffered(clip: Clip): void {
    if (this.wasOffered(clip)) return;
    (isNewPlayerClip(clip) ? this.state.offeredNew : this.state.offered).push(clip.id);
    this.persist?.(this.snapshot(), isNewPlayerClip(clip) ? { offeredNew: clip.id } : { offered: clip.id });
  }

  private addMissed(clip: Clip): void {
    this.missed = [clip, ...this.missed.filter((c) => c.id !== clip.id)];
  }
}
