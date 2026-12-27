/**
 * Pure rules for step W of tools/rynthlink-real.ts: the server's switch `web_rynth_enabled` (RynthPolicy, contract
 * rynth-policy-v1), which makes every web client drop its Rynth link at once.
 */
import { verdictOf, type Verdict } from './rynthlink-live-lib.js';
import { quiet } from './rynthlink-real-lib.js';

export const SWITCH_KEY = 'web_rynth_enabled';
/** The connector's own words (rynthlink/copy.ts): the icon's status line while off and the chat line, and the line when allowed again. */
export const SWITCH_LINES = { off: 'Rynth is turned off by the server right now.', onAgain: 'Rynth is allowed again. Log out to character select to connect.' };
/** Each is [u32 opcode][u32 version 1][u32 flags], little-endian. The zone update is the control: today's server sends it. */
const OPCODES = { 0x44570016: 'subscribe', 0x44570017: 'update', 0x44570006: 'zone' } as const;
export type PolicyMessage = { kind: 'subscribe' | 'update' | 'zone'; allowed?: boolean };

/** The switch's messages, and the zone updates, inside one packet of the game connection. */
export function findPolicyMessages(bytes: Uint8Array): PolicyMessage[] {
  const out: PolicyMessage[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i + 12 <= bytes.length; i++) {
    if (bytes[i + 2] !== 0x57 || bytes[i + 3] !== 0x44) continue;
    const kind = OPCODES[view.getUint32(i, true) as keyof typeof OPCODES];
    if (!kind || view.getUint32(i + 4, true) !== 1) continue;
    out.push(kind === 'update' ? { kind, allowed: (view.getUint32(i + 8, true) & 1) !== 0 } : { kind });
  }
  return out;
}

/** W0: why the switch cannot be tried here, or null where the server has answered the subscribe. */
export function switchUnavailable(v: { subscribes: number; zoneAnswers: number; policyAnswers: number }): string | null {
  if (!v.subscribes) return 'this client sent no subscribe for the switch: the build has no policy half';
  if (!v.zoneAnswers) return 'the game connection could not be read (no zone answer seen), so no answer cannot be told from a missed one';
  if (!v.policyAnswers) return 'the server did not answer the subscribe: it has no switch';
  return null;
}

/** `@fetchbool` answers "<key> - <description>: True|False". */
export function parseSwitch(lines: readonly string[]): boolean | null {
  for (const line of lines) {
    const m = new RegExp(`${SWITCH_KEY} - .*: (True|False)\\s*$`).exec(line);
    if (m) return m[1] === 'True';
  }
  return null;
}

/** Whether the server has the setting at all, from the same answer: only one that has it can describe it. */
export function parseKnown(lines: readonly string[]): boolean | null {
  for (const line of lines) {
    const m = new RegExp(`${SWITCH_KEY} - (.*): (True|False)\\s*$`).exec(line);
    if (m) return !['', 'No Description'].includes(m[1].trim());
  }
  return null;
}

/**
 * What `@modifybool` answered. Setting the value the switch already has sends nothing to any client, so only 'changed'
 * means that an update is on its way.
 */
export function parseChange(lines: readonly string[]): 'changed' | 'already' | null {
  for (const line of lines) {
    if (/Bool property successfully updated!/.test(line)) return 'changed';
    if (new RegExp(`Bool property is already (True|False) for ${SWITCH_KEY}!`).test(line)) return 'already';
  }
  return null;
}

/** `@pop` answers "Current world population: N". */
export function parsePopulation(lines: readonly string[]): number | null {
  for (const line of lines) {
    const m = /Current world population: ([\d,]+)/.exec(line);
    if (m) return Number(m[1].replace(/,/g, ''));
  }
  return null;
}

/** Why the switch is not to be touched, or null. The server cannot say who plays with the web client. */
export function switchRefusal(v: { value: boolean | null; population: number | null; own: number; othersOk: boolean }): string | null {
  if (v.value === null) return 'no answer to @fetchbool: this needs an Admin account';
  if (!v.value) return 'the switch is already off on this server: it is not touched';
  return othersRefusal(v);
}

/** Asked again before every off: who plays can change during a run. `own` is how many of this run's characters are in the world. */
export function othersRefusal(v: { population: number | null; own: number; othersOk: boolean }): string | null {
  if (v.population === null) return 'the server did not say who is in the world';
  if (v.population > v.own && !v.othersOk) return `${v.population - v.own} other character(s) are in the world and the server cannot say which play with the web client (--others-ok runs anyway)`;
  return null;
}

/** How long step W waits for others to leave the world before it gives up. */
export const ALONE_WAIT_MS = 10 * 60_000;

/** Asks until nobody else is in the way, for `ms`: null then, else the last reason and how long it waited. */
export async function untilAlone(look: () => Promise<string | null>, o: { ms: number; every: number; sleep: (ms: number) => Promise<unknown>; now?: () => number }): Promise<string | null> {
  const now = o.now ?? Date.now;
  const end = now() + o.ms;
  let why = await look();
  while (why && now() < end) {
    await o.sleep(o.every);
    why = await look();
  }
  return why ? `${why} (waited ${Math.round(o.ms / 60_000)} minutes)` : null;
}

/** Why an off is not to be done, or null. `oursOff`: this run turned it off and has not seen it back on. */
export function offStop(value: boolean | null, oursOff: boolean): string | null {
  if (value === true) return null;
  if (value === null) return 'the switch could not be read before an off';
  return oursOff ? 'the switch is still off from this run' : 'somebody else has turned the switch off: it is left as it is';
}

/**
 * An off in the middle of a fight, after a wait that may have outlasted the fight: others are looked for, then a hit
 * must still land; where none does, the fight is started again and both are asked again.
 */
export async function flipInAFight(o: {
  others: () => Promise<string | null>; rose: () => Promise<boolean>; fight: () => Promise<unknown>; tries?: number;
}): Promise<{ why: string | null; rising: boolean }> {
  for (let i = 0; ; i++) {
    const why = await o.others();
    if (why) return { why, rising: false };
    if (await o.rose()) return { why: null, rising: true };
    if (i + 1 >= (o.tries ?? 2)) return { why: null, rising: false };
    await o.fight();
  }
}

/** A run asked for W alone that did not do all of W must not read as a pass. */
export function wOnlyNotGreen(only: readonly string[] | null, steps: ReadonlyArray<{ id: string; verdict: string }>, notRun: string): boolean {
  if (only?.length !== 1 || only[0] !== 'W') return false;
  return !!notRun || steps.some((s) => s.id.startsWith('W') && s.verdict === 'SKIPPED');
}

/** Whether the second session is on the first one's server: the first saw the population rise by exactly that one. */
export const sameServer = (before: number | null, after: number | null): boolean => before !== null && after === before + 1;

type Activity = { samples: number; attacks: number; movedM: number };

/** W1. Off in a fight: closed within 2 s, then 10 s of nothing, said once, the box kept, Auto Fight usable. */
export function offVerdict(v: {
  fought: boolean; rising: boolean; autoHit: boolean; openAtFlip: number; closedMs: number | null; after: Activity; aliveAfter: number; row: string; offRow: string; offLines: number; lostLines: number;
  ticked: boolean; autoStarted: boolean; autoStopped: boolean;
}): Verdict {
  // A link that was already gone when the switch was flipped proves nothing about the switch.
  return verdictOf(v.fought && v.rising && v.autoHit && v.openAtFlip === 1 && v.closedMs !== null && v.closedMs <= 2000 && quiet(v.after, 8) && v.aliveAfter > 0 && v.row === v.offRow
    && v.offLines === 1 && v.lostLines === 0 && v.ticked && v.autoStarted && v.autoStopped);
}

/** W2. Still off through character select and back: nothing is opened and nothing acts. */
export function stillOffVerdict(v: { socketsMade: number; open: number; after: Activity }): Verdict {
  return verdictOf(v.socketsMade === 0 && v.open === 0 && quiet(v.after, 8));
}

/** W3. On again in the world: said once, no link until character select, then linked and fighting. */
export function onAgainVerdict(v: { onLines: number; socketsInWorld: number; openAtSelect: number; row: string; foughtAgain: boolean }): Verdict {
  return verdictOf(v.onLines === 1 && v.socketsInWorld === 0 && v.openAtSelect === 1 && v.row === 'Connected.' && v.foughtAgain);
}

/** W4. Both changes heard at character select. */
export function atSelectVerdict(v: { openBefore: number; closedMs: number | null; reopened: boolean; row: string }): Verdict {
  return verdictOf(v.openBefore === 1 && v.closedMs !== null && v.closedMs <= 2000 && v.reopened && v.row === 'Connected.');
}

/**
 * W5. A page that loads while the switch is off, with RynthAi left running into it: the link opens, the server answers
 * the new page, the connector drops the link and says so in its row, and nothing acts although Rynth is still up.
 */
export function freshPageVerdict(v: {
  fought: boolean; socketsMade: number; newAnswers: number; row: string; offRow: string; rynthRunning: boolean;
  after: Activity; openAtEnd: number; attacksSinceEntry: number;
}): Verdict {
  return verdictOf(v.fought && v.socketsMade >= 1 && v.newAnswers >= 1 && v.row === v.offRow && v.rynthRunning
    && quiet(v.after, 8) && v.openAtEnd === 0 && v.attacksSinceEntry === 0);
}
