/**
 * DreamWeave Kill Tasks: what the window shows. Pure: no DOM, no clock of its own (the local clock is passed in, the server's
 * comes from the store). The window calls view() every frame, and gets the same object back while nothing changed.
 *
 * The rows in progress sit in slots with a fixed order: a shown row never moves. A row that fills stays in its slot, gold, for
 * a moment and then joins the "ready to turn in" line. Everything else is under one "more" line.
 *
 * Who gets a slot, in one rule: what the player asked for always gets a place; a newly credited row takes a free place, or
 * else that of the plain row credited strictly longest ago; a gold row and the routed row hold a place outside the count;
 * nothing else moves.
 */
import { formatRemaining, ON_COOLDOWN_TEXT } from './questTrackerPanelModel.js';
import type { KillTaskRow, KillTaskState } from './questTracker.js';
import type { KillTaskStore } from './killTaskStore.js';

export interface KtActiveRow { id: string; name: string; count: string; fraction: number; sub: string; text: string; npc: string; directions: boolean; tone: 'normal' | 'filled' | 'notTaken' }
export interface KtNpcRow { id: string; name: string; npc: string; directions: boolean; text: string; tone: 'ready' | 'turnedIn'; note: string }
export interface KtTimerRow { id: string; name: string; npc: string; directions: boolean; note: string; again: boolean; say: string }
export interface KtHiddenRow { id: string; name: string; count: string }
export interface KtView {
  visible: boolean;
  /** `index` is the Undo line's place among the rows of `part`: the shown ones, or those under "more". */
  undo: { id: string; name: string; part: 'active' | 'more'; index: number } | null; active: KtActiveRow[];
  ready: { count: number; label: string; open: boolean; toggles: boolean; rows: KtNpcRow[] };
  turnedIn: KtNpcRow[];
  /** `againLabel` is the part of `label` that counts `again`, '' with none. */
  more: { label: string; againLabel: string; open: boolean; active: KtActiveRow[]; hidden: KtHiddenRow[]; again: KtTimerRow[]; timers: KtTimerRow[] } | null;
}
/** A hidden task as it is stored: its last turn-in when the player hid it, 0 never. */
export interface KtHiddenChoice { id: string; turnedInAtUnix: number }
export const KT_ROWS = 5, KT_FILLED_MS = 5000, KT_UNDO_MS = 6000, KT_FOLD_SEC = 7 * 86400;

type KtSource = Pick<KillTaskStore, 'rows' | 'supported' | 'listEpoch' | 'serverNowUnix'>;
/** What the last view saw of a row, to tell what has happened to it since. */
interface Seen { state: KillTaskState; touched: number; turnedIn: number; haves: number[] }
/** The last x pressed, and what Undo needs to leave the window as it was before it. */
interface Undo {
  id: string;
  until: number;
  /** Whether it had a slot or stood under "more", and the ids above and below it there. */
  part: 'active' | 'more';
  above: string[];
  below: string[];
  /** Local ms at which its gold was to end. */
  gold: number | undefined;
  /** The waiting row that came into the freed place at the next view, and its credit then. */
  standIn: { id: string; touched: number } | null;
  fresh: boolean;
}

const EMPTY_VIEW: KtView = { visible: false, undo: null, active: [], ready: { count: 0, label: '', open: false, toggles: false, rows: [] }, turnedIn: [], more: null };

const unfinished = (s: KillTaskState): boolean => s === 'inProgress' || s === 'notTaken';
const newestFirst = (a: KillTaskRow, b: KillTaskRow): number => b.touchedAtUnix - a.touchedAtUnix;
/** A time of 0 is unknown, never old. */
const folded = (row: KillTaskRow, serverNow: number): boolean => row.touchedAtUnix > 0 && serverNow - row.touchedAtUnix >= KT_FOLD_SEC;

export class KillTasksModel {
  onHiddenChanged: ((hidden: KtHiddenChoice[]) => void) | null = null;

  private slots: string[] = [];
  private seen = new Map<string, Seen>();
  /** id -> local ms at which the gold ends. */
  private readonly filled = new Map<string, number>();
  /** The task a route (or its refusal note) is on: its row must not leave the screen while its Stop button is the way to end it. */
  private routed: string | null = null;
  /** id -> server unix seconds at which this client saw it fill. */
  private readonly readyAt = new Map<string, number>();
  /** id -> the last turn-in at the time it was hidden. */
  private hiddenIds = new Map<string, number>();
  private undo: Undo | null = null;
  /** An Undo the next view has to act on. */
  private restore: Undo | null = null;
  /** show() calls the next view has to act on. */
  private asked: string[] = [];
  /** The player's last choice for the ready line; null none. */
  private readyChoice: boolean | null = null;
  private moreOpen = false;
  private epoch: number | null = null;
  /** Bumped by every call that changes what the view would show. */
  private revision = 0;
  private last: KtView = EMPTY_VIEW;
  private lastJson = '';
  /** What the last view was built from. Plain fields: view() runs every frame and builds nothing to compare them. */
  private atRows: KtSource['rows'] | null = null;
  private atSupported = false;
  private atEpoch = -1;
  private atCap = 0;
  private atSecond = 0;
  private atRevision = -1;
  /** Local ms at which a gold row or the Undo line ends. */
  private deadline = Infinity;

  view(store: KtSource, nowMs: number, rowCap: number = KT_ROWS): KtView {
    // No list and no Undo line: there is nothing to draw, and nothing worth reading.
    if (!store.supported && !this.undo) return EMPTY_VIEW;
    const cap = Math.max(1, Math.floor(rowCap) || 1);
    // Countdowns and the 7 day fold are read once a second of the server's clock.
    const second = Math.floor(store.serverNowUnix());
    if (nowMs < this.deadline && store.rows === this.atRows && store.supported === this.atSupported && store.listEpoch === this.atEpoch
      && cap === this.atCap && second === this.atSecond && this.revision === this.atRevision) return this.last;
    const next = this.build(store, nowMs, cap);
    this.atRows = store.rows;
    this.atSupported = store.supported;
    this.atEpoch = store.listEpoch;
    this.atCap = cap;
    this.atSecond = second;
    this.atRevision = this.revision;
    const json = JSON.stringify(next);
    if (json !== this.lastJson) {
      this.last = next;
      this.lastJson = json;
    }
    return this.last;
  }

  hide(id: string, nowMs: number): void {
    const part = this.slots.includes(id) ? 'active' : 'more';
    const list = part === 'active' ? this.slots : this.last.more?.active.map((r) => r.id) ?? [];
    const at = list.indexOf(id);
    this.undo = { id, until: nowMs + KT_UNDO_MS, part, above: list.slice(0, Math.max(0, at)), below: at < 0 ? [] : list.slice(at + 1), gold: this.filled.get(id), standIn: null, fresh: true };
    this.hiddenIds.set(id, this.seen.get(id)?.turnedIn ?? 0);
    this.drop(id);
    this.filled.delete(id);
    this.asked = this.asked.filter((x) => x !== id);
    this.revision++;
    this.onHiddenChanged?.(this.hidden());
  }

  /** The Undo line: the last x taken back, and at the next view the window as it was before it. */
  undoHide(): void {
    const undo = this.undo;
    if (!undo) return;
    this.undo = null;
    this.restore = undo;
    this.hiddenIds.delete(undo.id);
    this.revision++;
    this.onHiddenChanged?.(this.hidden());
  }

  /** The task whose route runs, or null; said before every view(). */
  holdFor(id: string | null): void {
    if (id === this.routed) return;
    this.routed = id;
    this.revision++;
  }

  /** A click on an NPC in the ready list is the player's choice to have the list open: the route's button stays on screen. */
  keepReadyOpen(id: string): void {
    if (!this.last.ready.rows.some((r) => r.id === id)) return;
    this.readyChoice = true;
    this.revision++;
  }

  /** Brings a row into view: unhides it and, at the next view, puts it at the top (or opens the part of the window holding it). */
  show(id: string): void {
    const was = this.hiddenIds.delete(id);
    if (this.undo?.id === id) this.undo = null;
    this.asked.push(id);
    this.revision++;
    if (was) this.onHiddenChanged?.(this.hidden());
  }

  toggleReady(): void {
    if (!this.last.ready.toggles) return;
    this.readyChoice = !this.last.ready.open;
    this.revision++;
  }

  toggleMore(): void {
    this.moreOpen = !this.moreOpen;
    this.revision++;
  }

  hidden(): KtHiddenChoice[] { return [...this.hiddenIds].map(([id, turnedInAtUnix]) => ({ id, turnedInAtUnix })); }

  setHidden(hidden: readonly KtHiddenChoice[]): void {
    this.hiddenIds = new Map(hidden.map((h) => [h.id, h.turnedInAtUnix]));
    this.slots = this.slots.filter((id) => !this.hiddenIds.has(id));
    this.undo = null;
    this.restore = null;
    this.revision++;
  }

  /** Another character or session. Says nothing to onHiddenChanged: the stored ids are still the last character's. */
  reset(): void {
    this.slots = [];
    this.seen = new Map();
    this.filled.clear();
    this.routed = null;
    this.readyAt.clear();
    this.hiddenIds = new Map();
    this.undo = null;
    this.restore = null;
    this.asked = [];
    this.readyChoice = null;
    this.moreOpen = false;
    this.epoch = null;
    this.last = EMPTY_VIEW;
    this.lastJson = '';
    this.atRows = null;
    this.atRevision = -1;
    this.deadline = Infinity;
    this.revision++;
  }

  private build(store: KtSource, nowMs: number, cap: number): KtView {
    if (this.undo && nowMs >= this.undo.until) this.undo = null;
    // Without a list (a dropped connection, the feature off) everything is kept for the next one; reset() is what forgets.
    if (!store.supported) {
      this.deadline = this.undo?.until ?? Infinity;
      return EMPTY_VIEW;
    }
    const serverNow = store.serverNowUnix();
    const newRuns = this.forgetHidden(store.rows, store.listEpoch !== this.epoch);
    const incoming = this.observe(store, nowMs, serverNow, newRuns);
    this.arrange(store.rows, incoming, nowMs, serverNow, cap);
    this.deadline = Math.min(this.undo?.until ?? Infinity, ...this.filled.values());
    return this.compose(store.rows, serverNow);
  }

  /** Drops the hidden ids whose run is over. Returns the ids on a new run (a count went down, or a hidden one turned in since). */
  private forgetHidden(rows: ReadonlyMap<string, KillTaskRow>, newList: boolean): Set<string> {
    const newRuns = new Set<string>();
    for (const [id, row] of rows) {
      const prev = this.seen.get(id);
      if (prev && row.counters.some((c, i) => c.have < (prev.haves[i] ?? 0))) newRuns.add(id);
    }
    let forgot = false;
    for (const [id, turnedIn] of this.hiddenIds) {
      const row = rows.get(id);
      // Turned in since it was hidden (also while the player was away, and also the first time ever, hidden at 0): a new run.
      // A list is only sent once the quest data is loaded, so 0 means never; a 0 now is never above the stored one and says nothing.
      if (row && row.turnedInAtUnix > turnedIn) newRuns.add(id);
      // Absence says something only for a change that drops a row we were holding, or in a list with rows: the server sends an
      // empty one while the character is a mule or templated, and a row with no guide ('#...') lives in one session's feed only.
      const gone = !row && (newList ? rows.size > 0 && !id.startsWith('#') : this.seen.has(id));
      const over = gone || row?.state === 'turnedIn' || row?.state === 'onCooldown' || row?.state === 'readyAgain'
        // A row hidden while it read "Not taken yet" stays hidden; one that has just become so is forgotten.
        || (row?.state === 'notTaken' && this.seen.has(id) && this.seen.get(id)!.state !== 'notTaken')
        || newRuns.has(id);
      if (!over) continue;
      this.hiddenIds.delete(id);
      if (this.undo?.id === id) this.undo = null;
      forgot = true;
    }
    if (forgot) this.onHiddenChanged?.(this.hidden());
    return newRuns;
  }

  /** Compares the rows with the last view's: turns filled rows gold and returns the ids that have earned the top slot. */
  private observe(store: KtSource, nowMs: number, serverNow: number, newRuns: Set<string>): string[] {
    const isList = store.listEpoch !== this.epoch;
    this.epoch = store.listEpoch;
    const incoming: string[] = [];
    const seen = new Map<string, Seen>();
    for (const [id, row] of store.rows) {
      const prev = this.seen.get(id);
      seen.set(id, { state: row.state, touched: row.touchedAtUnix, turnedIn: row.turnedInAtUnix, haves: row.counters.map((c) => c.have) });
      if (row.state !== 'ready') {
        this.filled.delete(id);
        this.readyAt.delete(id);
      }
      if (isList) continue; // a list is where things stand, not something that just happened
      if (row.state === 'ready' && prev && unfinished(prev.state)) {
        this.readyAt.set(id, serverNow);
        if (this.slots.includes(id)) this.filled.set(id, nowMs + KT_FILLED_MS);
      }
      if (!unfinished(row.state) || this.hiddenIds.has(id) || folded(row, serverNow)) continue;
      if (!prev || prev.state !== row.state || row.touchedAtUnix > prev.touched || newRuns.has(id)) incoming.push(id);
    }
    for (const id of this.readyAt.keys()) if (!store.rows.has(id)) this.readyAt.delete(id);
    this.seen = seen;
    return incoming;
  }

  private arrange(rows: ReadonlyMap<string, KillTaskRow>, incoming: string[], nowMs: number, serverNow: number, cap: number): void {
    for (const [id, until] of this.filled) if (nowMs >= until) this.filled.delete(id);
    this.slots = this.slots.filter((id) => {
      const row = rows.get(id);
      return !!row && !this.hiddenIds.has(id) && (unfinished(row.state) || this.filled.has(id));
    });
    while (this.plainCount() > cap) this.drop(this.oldestPlain(rows)!); // a smaller window
    this.putBack(rows, nowMs, cap);

    const asked: string[] = [];
    for (const id of this.asked) {
      const state = rows.get(id)?.state;
      if (!state || this.hiddenIds.has(id)) continue;
      if (unfinished(state)) asked.push(id);
      else if (state === 'ready') this.readyChoice = true;
      else if (state === 'onCooldown' || state === 'readyAgain') this.moreOpen = true;
    }
    this.asked = [];

    // What the player asked for first, then the newest credit. All of them go in at the top.
    const byAge = incoming.map((id) => rows.get(id)!).sort(newestFirst).map((r) => r.id);
    const top: string[] = [];
    for (const id of new Set([...asked, ...byAge])) {
      if (this.slots.includes(id) || top.length >= cap) continue;
      if (this.plainCount() + top.length >= cap) {
        const oldest = this.oldestPlain(rows);
        if (oldest === undefined || (!asked.includes(id) && rows.get(id)!.touchedAtUnix <= rows.get(oldest)!.touchedAtUnix)) continue;
        this.drop(oldest);
      }
      top.push(id);
    }
    this.slots = [...top, ...this.slots];

    // A place still free takes the newest row waiting, at the bottom. Here a gold row counts: nothing comes in until it goes.
    const waiting = [...rows.values()]
      .filter((r) => r.state === 'inProgress' && !this.hiddenIds.has(r.id) && !this.slots.includes(r.id) && !folded(r, serverNow))
      .sort(newestFirst);
    for (const r of waiting.slice(0, Math.max(0, cap - this.slots.length))) {
      this.slots.push(r.id);
      if (this.undo?.fresh && this.undo.part === 'active') this.undo.standIn ??= { id: r.id, touched: r.touchedAtUnix };
    }
    if (this.undo) this.undo.fresh = false;
    for (const id of this.filled.keys()) if (!this.slots.includes(id)) this.filled.delete(id);
  }

  /**
   * Undo: the row goes back to its place. The one that stood in for it goes back to waiting if the window would now be too
   * full, unless it has been credited since.
   */
  private putBack(rows: ReadonlyMap<string, KillTaskRow>, nowMs: number, cap: number): void {
    const undo = this.restore;
    this.restore = null;
    if (undo?.part !== 'active' || this.hiddenIds.has(undo.id) || this.slots.includes(undo.id)) return;
    const row = rows.get(undo.id);
    const gold = row?.state === 'ready' && undo.gold !== undefined && nowMs < undo.gold;
    if (!row || (!gold && !unfinished(row.state))) return;
    if (gold) this.filled.set(undo.id, undo.gold!);
    const next = undo.below.find((id) => this.slots.includes(id));
    this.slots.splice(next === undefined ? this.slots.length : this.slots.indexOf(next), 0, undo.id);
    const standIn = undo.standIn;
    if (standIn && this.slots.length > cap && !this.filled.has(standIn.id) && rows.get(standIn.id)?.touchedAtUnix === standIn.touched) this.drop(standIn.id);
    while (this.plainCount() > cap) this.drop(this.oldestPlain(rows, undo.id)!);
  }

  private drop(id: string): void { this.slots = this.slots.filter((x) => x !== id); }

  /** A gold row and the routed row hold a place outside the count. */
  private outside(id: string): boolean { return this.filled.has(id) || id === this.routed; }

  /** The shown rows that count against the cap. */
  private plainCount(): number { return this.slots.reduce((n, id) => n + (this.outside(id) ? 0 : 1), 0); }

  /** The plain shown row credited longest ago (the lowest of equals), passing over `keep`. */
  private oldestPlain(rows: ReadonlyMap<string, KillTaskRow>, keep?: string): string | undefined {
    let oldest: string | undefined;
    for (const id of this.slots) {
      if (id === keep || this.outside(id)) continue;
      if (oldest === undefined || rows.get(id)!.touchedAtUnix <= rows.get(oldest)!.touchedAtUnix) oldest = id;
    }
    return oldest;
  }

  /** The Undo line goes where the hidden row was, among the rows that were round it; at the top when that place is gone. */
  private undoPlace(active: string[], waiting: string[]): { part: 'active' | 'more'; index: number } {
    const { part, above, below } = this.undo!;
    const top = { part: 'active' as const, index: 0 };
    if (part === 'more' && !this.moreOpen) return top;
    const list = part === 'more' ? waiting : active;
    const next = below.find((id) => list.includes(id));
    if (next !== undefined) return { part, index: list.indexOf(next) };
    const prev = [...above].reverse().find((id) => list.includes(id));
    if (prev !== undefined) return { part, index: list.indexOf(prev) + 1 };
    return above.length === 0 ? { part, index: 0 } : top;
  }

  private compose(rows: ReadonlyMap<string, KillTaskRow>, serverNow: number): KtView {
    const all = [...rows.values()];
    const shown = all.filter((r) => !this.hiddenIds.has(r.id));
    const active = this.slots.map((id) => activeRow(rows.get(id)!, this.filled.has(id)));

    const filledAt = (r: KillTaskRow): number => this.readyAt.get(r.id) ?? r.touchedAtUnix;
    const ready = shown.filter((r) => r.state === 'ready' && !this.filled.has(r.id)).sort((a, b) => filledAt(b) - filledAt(a)).map((r) => npcRow(r, 'ready', ''));
    if (ready.length === 0) this.readyChoice = null;
    const count = ready.length;
    const toggles = count > 1;
    const open = count === 1 || (toggles && (this.readyChoice ?? active.length === 0));

    const turnedIn = shown.filter((r) => r.state === 'turnedIn').sort((a, b) => b.turnedInAtUnix - a.turnedInAtUnix).map((r) => {
      const left = formatRemaining(r.availableAtUnix - serverNow);
      return npcRow(r, 'turnedIn', r.availableAtUnix > 0 && left ? `Turned in, again in ${left}` : 'Turned in');
    });

    const waiting = shown.filter((r) => unfinished(r.state) && !this.slots.includes(r.id)).sort(newestFirst).map((r) => activeRow(r, false));
    const hidden: KtHiddenRow[] = [];
    for (const id of this.hiddenIds.keys()) {
      const r = rows.get(id);
      if (r && (unfinished(r.state) || r.state === 'ready')) hidden.push({ id, name: nameOf(r), count: countOf(r).count });
    }
    const byTimer = (state: KillTaskState): KtTimerRow[] =>
      shown.filter((r) => r.state === state).sort((a, b) => a.availableAtUnix - b.availableAtUnix).map((r) => timerRow(r, serverNow));
    const again = byTimer('readyAgain');
    const timers = byTimer('onCooldown');
    const others = waiting.length + hidden.length;
    const againLabel = again.length ? `${again.length} ready to take again` : '';
    const label = [others ? `${others} more` : '', againLabel, timers.length ? `${timers.length} ${timers.length === 1 ? 'timer' : 'timers'}` : ''].filter(Boolean).join(', ');
    if (!label) this.moreOpen = false;

    const undone = this.undo ? rows.get(this.undo.id) : undefined;
    return {
      visible: all.length > 0,
      undo: undone ? { id: undone.id, name: nameOf(undone), ...this.undoPlace(this.slots, waiting.map((r) => r.id)) } : null,
      active,
      ready: { count, label: count > 1 ? `${count} ready to turn in` : count === 1 ? 'Ready to turn in' : '', open, toggles, rows: ready },
      turnedIn,
      more: label ? { label, againLabel, open: this.moreOpen, active: waiting, hidden, again, timers } : null,
    };
  }
}

/** How to start a task that is not running. The server drops the count at a turn-in: kills add nothing until the NPC gives a new one. */
function toStart(r: KillTaskRow, seeNpc: string, noName: string): string {
  return r.npc ? seeNpc : r.text || noName;
}

/** The title without a trailing " (npc)". */
function nameOf(r: KillTaskRow): string {
  const tail = ` (${r.npc})`;
  return r.npc && r.title.endsWith(tail) ? r.title.slice(0, -tail.length) : r.title;
}

/** The count and bar: the sums when all counters are needed, else the counter nearest its need. A count above its need reads full. */
function countOf(r: KillTaskRow): { count: string; fraction: number; counted: KillTaskRow['counters'][number] | null } {
  if (r.state === 'notTaken' || r.counters.length === 0) return { count: '', fraction: 0, counted: null };
  const ratio = (c: { have: number; need: number }): number => (c.need > 0 ? Math.min(1, c.have / c.need) : 1);
  const counted = r.anyCounter ? r.counters.reduce((best, c) => (ratio(c) > ratio(best) ? c : best)) : null;
  const of = counted ? [counted] : r.counters;
  const have = of.reduce((n, c) => n + Math.min(c.have, c.need), 0);
  const need = of.reduce((n, c) => n + c.need, 0);
  return { count: `${have} / ${need}`, fraction: need > 0 ? have / need : 1, counted };
}

function activeRow(r: KillTaskRow, filled: boolean): KtActiveRow {
  const { count, fraction, counted } = countOf(r);
  const notTaken = r.state === 'notTaken';
  // One creature of several: its name alone, the count is on the right. All needed: each with its count, when there are two.
  const each = notTaken || r.counters.length < 2 ? [] : r.counters.filter((c) => c.label);
  return {
    id: r.id, name: nameOf(r), count, fraction,
    sub: counted ? counted.label : each.map((c) => `${c.label} ${Math.min(c.have, c.need)}/${c.need}`).join(', '),
    text: notTaken ? `Not taken yet. ${toStart(r, 'Talk to the NPC to start the count:', 'Talk to the quest giver to start the count.')}` : r.text, npc: r.npc, directions: r.directions,
    tone: filled ? 'filled' : notTaken ? 'notTaken' : 'normal',
  };
}

function npcRow(r: KillTaskRow, tone: KtNpcRow['tone'], note: string): KtNpcRow {
  return { id: r.id, name: nameOf(r), npc: r.npc, directions: r.directions, text: r.text, tone, note };
}

function timerRow(r: KillTaskRow, serverNow: number): KtTimerRow {
  const again = r.state === 'readyAgain';
  const left = formatRemaining(r.availableAtUnix - serverNow);
  const note = again ? 'Ready again' : r.availableAtUnix <= 0 ? ON_COOLDOWN_TEXT : left ? `${left} left` : 'less than a minute left';
  return { id: r.id, name: nameOf(r), npc: r.npc, directions: r.directions, note, again, say: again ? toStart(r, 'Talk to the NPC to start a new count:', 'Talk to the quest giver to start a new count.') : '' };
}
