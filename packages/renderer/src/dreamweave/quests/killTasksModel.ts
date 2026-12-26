/**
 * DreamWeave Kill Tasks: what the window shows. Pure: no DOM, no clock of its own (the local clock is passed in, the server's
 * comes from the store). The window calls view() every frame, and gets the same object back while nothing changed.
 *
 * The rows in progress sit in slots with a fixed order: a shown row never moves. A row that fills stays in its slot, gold, for
 * a moment and then joins the "ready to turn in" line. Everything else is under one "more" line.
 */
import { formatRemaining, ON_COOLDOWN_TEXT } from './questTrackerPanelModel.js';
import type { KillTaskRow, KillTaskState } from './questTracker.js';
import type { KillTaskStore } from './killTaskStore.js';

export interface KtActiveRow { id: string; name: string; count: string; fraction: number; sub: string; text: string; npc: string; directions: boolean; tone: 'normal' | 'filled' | 'notTaken' }
export interface KtNpcRow { id: string; name: string; npc: string; directions: boolean; text: string; tone: 'ready' | 'turnedIn'; note: string }
export interface KtTimerRow { id: string; name: string; npc: string; directions: boolean; note: string; again: boolean }
export interface KtHiddenRow { id: string; name: string; count: string }
export interface KtView {
  visible: boolean; undo: { id: string; name: string } | null; active: KtActiveRow[];
  ready: { count: number; label: string; open: boolean; toggles: boolean; rows: KtNpcRow[] };
  turnedIn: KtNpcRow[];
  more: { label: string; open: boolean; active: KtActiveRow[]; hidden: KtHiddenRow[]; timers: KtTimerRow[] } | null;
}
/** A hidden task as it is stored: its last turn-in when the player hid it, 0 never. */
export interface KtHiddenChoice { id: string; turnedInAtUnix: number }
export const KT_ROWS = 5, KT_FILLED_MS = 5000, KT_UNDO_MS = 6000, KT_FOLD_SEC = 7 * 86400;

type KtSource = Pick<KillTaskStore, 'rows' | 'supported' | 'listEpoch' | 'serverNowUnix'>;
/** What the last view saw of a row, to tell what has happened to it since. */
interface Seen { state: KillTaskState; touched: number; turnedIn: number; haves: number[] }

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
  /** id -> server unix seconds at which this client saw it fill. */
  private readonly readyAt = new Map<string, number>();
  /** id -> the last turn-in at the time it was hidden. */
  private hiddenIds = new Map<string, number>();
  private undo: { id: string; until: number } | null = null;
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
  private lastKey: unknown[] = [];
  /** Local ms at which a gold row or the Undo line ends. */
  private deadline = Infinity;

  view(store: KtSource, nowMs: number, rowCap: number = KT_ROWS): KtView {
    const cap = Math.max(1, Math.floor(rowCap) || 1);
    // Countdowns and the 7 day fold are read once a second of the server's clock.
    const key = [store.rows, store.supported, store.listEpoch, cap, Math.floor(store.serverNowUnix()), this.revision];
    if (nowMs < this.deadline && key.every((v, i) => v === this.lastKey[i])) return this.last;
    const next = this.build(store, nowMs, cap);
    key[5] = this.revision; // building may have forgotten a hidden id
    this.lastKey = key;
    const json = JSON.stringify(next);
    if (json !== this.lastJson) {
      this.last = next;
      this.lastJson = json;
    }
    return this.last;
  }

  hide(id: string, nowMs: number): void {
    this.hiddenIds.set(id, this.seen.get(id)?.turnedIn ?? 0);
    this.slots = this.slots.filter((x) => x !== id);
    this.filled.delete(id);
    this.asked = this.asked.filter((x) => x !== id);
    this.undo = { id, until: nowMs + KT_UNDO_MS };
    this.revision++;
    this.onHiddenChanged?.(this.hidden());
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
    this.revision++;
  }

  /** Another character or session. Says nothing to onHiddenChanged: the stored ids are still the last character's. */
  reset(): void {
    this.slots = [];
    this.seen = new Map();
    this.filled.clear();
    this.readyAt.clear();
    this.hiddenIds = new Map();
    this.undo = null;
    this.asked = [];
    this.readyChoice = null;
    this.moreOpen = false;
    this.epoch = null;
    this.last = EMPTY_VIEW;
    this.lastJson = '';
    this.lastKey = [];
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
    const newRuns = this.forgetHidden(store.rows);
    const incoming = this.observe(store, nowMs, serverNow, newRuns);
    this.arrange(store.rows, incoming, nowMs, serverNow, cap);
    this.deadline = Math.min(this.undo?.until ?? Infinity, ...this.filled.values());
    return this.compose(store.rows, serverNow);
  }

  /** Drops the hidden ids whose run is over. Returns the ids on a new run (a count went down, or a hidden one turned in since). */
  private forgetHidden(rows: ReadonlyMap<string, KillTaskRow>): Set<string> {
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
      const over = !row || row.state === 'turnedIn' || row.state === 'onCooldown' || row.state === 'readyAgain'
        // A row hidden while it read "Not taken yet" stays hidden; one that has just become so is forgotten.
        || (row.state === 'notTaken' && this.seen.has(id) && this.seen.get(id)!.state !== 'notTaken')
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
    while (this.slots.length > cap) this.evictOldest(rows);

    const asked: string[] = [];
    for (const id of this.asked) {
      const state = rows.get(id)?.state;
      if (!state || this.hiddenIds.has(id)) continue;
      if (unfinished(state)) asked.push(id);
      else if (state === 'ready') this.readyChoice = true;
      else if (state === 'onCooldown' || state === 'readyAgain') this.moreOpen = true;
    }
    this.asked = [];

    // What the player asked for first, then the newest credit.
    const byAge = incoming.map((id) => rows.get(id)!).sort(newestFirst).map((r) => r.id);
    const top = [...new Set([...asked, ...byAge])].filter((id) => !this.slots.includes(id)).slice(0, cap);
    while (this.slots.length + top.length > cap) this.evictOldest(rows);
    this.slots = [...top, ...this.slots];

    const waiting = [...rows.values()]
      .filter((r) => r.state === 'inProgress' && !this.hiddenIds.has(r.id) && !this.slots.includes(r.id) && !folded(r, serverNow))
      .sort(newestFirst);
    for (const r of waiting.slice(0, cap - this.slots.length)) this.slots.push(r.id);
    for (const id of this.filled.keys()) if (!this.slots.includes(id)) this.filled.delete(id);
  }

  /** Takes out the shown row touched longest ago (the lowest of equals). */
  private evictOldest(rows: ReadonlyMap<string, KillTaskRow>): void {
    let at = 0;
    for (let i = 1; i < this.slots.length; i++) if (rows.get(this.slots[i])!.touchedAtUnix <= rows.get(this.slots[at])!.touchedAtUnix) at = i;
    this.slots.splice(at, 1);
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
    const timers = [
      ...shown.filter((r) => r.state === 'readyAgain').sort((a, b) => a.availableAtUnix - b.availableAtUnix),
      ...shown.filter((r) => r.state === 'onCooldown').sort((a, b) => a.availableAtUnix - b.availableAtUnix),
    ].map((r) => timerRow(r, serverNow));
    const others = waiting.length + hidden.length;
    const label = [others ? `${others} more` : '', timers.length ? `${timers.length} ${timers.length === 1 ? 'timer' : 'timers'}` : ''].filter(Boolean).join(', ');
    if (!label) this.moreOpen = false;

    const undone = this.undo ? rows.get(this.undo.id) : undefined;
    return {
      visible: all.length > 0,
      undo: undone ? { id: undone.id, name: nameOf(undone) } : null,
      active,
      ready: { count, label: count > 1 ? `${count} ready to turn in` : count === 1 ? 'Ready to turn in' : '', open, toggles, rows: ready },
      turnedIn,
      more: label ? { label, open: this.moreOpen, active: waiting, hidden, timers } : null,
    };
  }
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
  const listed = notTaken || r.counters.length < 2 ? [] : counted ? [counted] : r.counters;
  return {
    id: r.id, name: nameOf(r), count, fraction,
    sub: listed.filter((c) => c.label).map((c) => `${c.label} ${Math.min(c.have, c.need)}/${c.need}`).join(', '),
    text: notTaken ? 'Not taken yet' : r.text, npc: r.npc, directions: r.directions,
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
  return { id: r.id, name: nameOf(r), npc: r.npc, directions: r.directions, note, again };
}
