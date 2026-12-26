/** Shared builders for the Kill Tasks tests: made-up tasks only. */
import { KillTaskStore } from '../../packages/renderer/src/dreamweave/quests/killTaskStore.js';
import type { KillTaskRow } from '../../packages/renderer/src/dreamweave/quests/questTracker.js';

/** The server clock of every contract golden. */
export const KT_NOW = 1795000000;

export function ktRow(id: string, over: Partial<KillTaskRow> = {}): KillTaskRow {
  return {
    id, state: 'inProgress', anyCounter: false, directions: true, noGuide: false, touchedAtUnix: KT_NOW - 60, turnedInAtUnix: 0, availableAtUnix: 0,
    title: `Hunt ${id}`, npc: `Hunter ${id}`, text: '', counters: [{ have: 10, need: 50, label: 'Sample Olthoi' }], ...over,
  };
}

export const full = (have = 50): Partial<KillTaskRow> => ({ state: 'ready', counters: [{ have, need: 50, label: 'Sample Olthoi' }] });

/** A store with a hand-moved clock. `skewSec` is how far the player's PC clock is BEHIND the server. */
export function ktRig(skewSec = 0) {
  const clock = { ms: (KT_NOW - skewSec) * 1000 };
  const store = new KillTaskStore(() => clock.ms);
  const header = (): number => Math.floor(clock.ms / 1000) + skewSec;
  return {
    clock, store,
    list: (...rows: KillTaskRow[]) => store.apply({ version: 7, kind: 'killTasks', serverNowUnix: header(), part: 0, parts: 1, rows }),
    change: (...rows: KillTaskRow[]) => store.apply({ version: 7, kind: 'killTasks', serverNowUnix: header(), part: 0, parts: 0, rows }),
    part: (part: number, parts: number, ...rows: KillTaskRow[]) => store.apply({ version: 7, kind: 'killTasks', serverNowUnix: header(), part, parts, rows }),
  };
}
