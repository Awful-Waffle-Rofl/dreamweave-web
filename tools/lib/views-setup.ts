/**
 * views-setup: the live views tool's own game-state setup (tools/acgl2-live-views.ts). Each session sets up the state it needs and owes no cleanup,
 * so before the PARTS stage reads anything the item it asked for (`--wield-wcid N --wield-name NAME`) must be in the local player's main hand.
 * `ensureHeld` takes it from wherever it is:
 *   1. already in a main-hand slot: nothing to do;
 *   2. in the inventory (the main pack or a side pack: the client lists every carried item): auto-wield it (the retail double-click path);
 *   3. absent: `@ci <wcid>` (create inventory: the god-capable test account), wait for it to arrive, then auto-wield it.
 * After each step it waits for the equipment to show the item. When none of that works it throws a SetupError whose text starts with `SETUP`
 * and names what the page held, so the failure reads as a setup problem and not as a PARTS failure.
 */

import { MAIN_HAND_MASK } from './required-state.ts';

const MAIN_HAND_BITS = MAIN_HAND_MASK;

export interface SetupItem { id: number; name: string; wcid: number; container: number }
export interface SetupWorn { name: string; slot: number }
export interface SetupState { inventory: SetupItem[]; worn: SetupWorn[] }

/** Page-side read: the carried items and the worn ones, one evaluate. A source string (tsx injects helpers into closures the page lacks). */
export const READ_SETUP_JS = `(() => { const a = window.__ac; const ps = a && a.playerState; if (!ps) return null;
  let inventory = [], worn = [];
  try { inventory = ps.inventory.getAll().map((i) => ({ id: i.id >>> 0, name: String(i.name), wcid: i.weenieClassId >>> 0, container: i.containerId >>> 0 })); } catch (e) {}
  try { worn = ps.equipment.getAll().map((i) => ({ name: String(i.name), slot: i.slot >>> 0 })); } catch (e) {}
  return { inventory, worn }; })()`;

export interface SetupPage {
  evaluate(js: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
}

export class SetupError extends Error {
  constructor(message: string) { super(message); this.name = 'SetupError'; }
}

const eq = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Pure: is an item named `name` in a main-hand slot? */
export const isHeld = (s: SetupState | null, name: string): boolean => !!s && s.worn.some((w) => (w.slot & MAIN_HAND_BITS) !== 0 && eq(w.name, name));

/** Pure: the carried (not worn) copy of `name` the auto-wield would pick: the exact-name match `acDebug.wieldByName` uses. */
export const carriedCopy = (s: SetupState | null, name: string): SetupItem | null => s?.inventory.find((i) => i.name === name) ?? null;

/** Pure: a short description of what the page holds, for a SETUP failure. */
export function describeState(s: SetupState | null, wcid: string): string {
  if (!s) return 'no player state on the page';
  const sameWcid = s.inventory.filter((i) => String(i.wcid) === wcid).map((i) => `${i.name}#${i.id.toString(16)}@${i.container.toString(16)}`);
  return `inventory=${s.inventory.length} items, with wcid ${wcid}: [${sameWcid.join(', ')}]; main hand: [${s.worn.filter((w) => (w.slot & MAIN_HAND_BITS) !== 0).map((w) => w.name).join(', ')}]; worn=${s.worn.length}`;
}

const read = async (page: SetupPage): Promise<SetupState | null> => await page.evaluate(READ_SETUP_JS).catch(() => null) as SetupState | null;

/** Poll until `pred` holds on a read state, up to `ms`; returns the last read. */
async function until(page: SetupPage, ms: number, pred: (s: SetupState | null) => boolean): Promise<SetupState | null> {
  let s = await read(page);
  for (let t = 0; !pred(s) && t < ms; t += 500) { await page.waitForTimeout(500); s = await read(page); }
  return s;
}

export interface EnsureHeldResult { how: 'already-held' | 'wielded-from-inventory' | 'created-and-wielded'; wieldCalls: unknown[] }

/** Make the item `name` (weenie `wcid`) held in the local player's main hand, or throw a SetupError. */
export async function ensureHeld(page: SetupPage, wcid: string, name: string, opts: { settleMs?: number; waitMs?: number } = {}): Promise<EnsureHeldResult> {
  const settleMs = opts.settleMs ?? 5000, waitMs = opts.waitMs ?? 10000;
  const wieldCalls: unknown[] = [];
  const wield = async (): Promise<void> => { wieldCalls.push(await page.evaluate(`window.acDebug.wieldByName(${JSON.stringify(name)})`)); };
  // 1. the character's items arrive one message at a time after the in-world gate: give them a moment before judging.
  let s = await until(page, settleMs, (x) => isHeld(x, name) || !!carriedCopy(x, name));
  if (isHeld(s, name)) return { how: 'already-held', wieldCalls };
  let how: EnsureHeldResult['how'] = 'wielded-from-inventory';
  // 2. absent: create it through the admin command, then wait for it to show in the inventory.
  if (!carriedCopy(s, name)) {
    how = 'created-and-wielded';
    await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(`@ci ${wcid}`)})`);
    s = await until(page, waitMs, (x) => isHeld(x, name) || !!carriedCopy(x, name));
    if (isHeld(s, name)) return { how, wieldCalls };
    if (!carriedCopy(s, name)) throw new SetupError(`SETUP: "${name}" (wcid ${wcid}) is not in the inventory and "@ci ${wcid}" did not put it there within ${waitMs} ms; ${describeState(s, wcid)}`);
  }
  // 3. wield it; a refused or slow wield is retried once.
  for (let attempt = 0; attempt < 2; attempt++) {
    await wield();
    s = await until(page, waitMs, (x) => isHeld(x, name));
    if (isHeld(s, name)) return { how, wieldCalls };
  }
  throw new SetupError(`SETUP: "${name}" is in the inventory but did not reach the main hand after 2 wields (wieldByName returned ${JSON.stringify(wieldCalls)}); ${describeState(s, wcid)}`);
}

/** Pure: the slots of the worn main-hand items that are not `name`. A caster goes in the Held slot, and magic mode is refused while a melee, missile or two-handed weapon is the ready weapon. */
export const otherMainHandSlots = (s: SetupState | null, name: string): number[] => (s ? s.worn.filter((w) => (w.slot & MAIN_HAND_BITS) !== 0 && !eq(w.name, name)).map((w) => w.slot) : []);

/**
 * Make the caster `name` (weenie `wcid`) the only main-hand item: unwield whatever else is there (the previous session's Lugian Hammer on a shared test account), then `ensureHeld`.
 * Without it the client refuses the combat-mode change a cast needs and sends no cast.
 */
export async function ensureCaster(page: SetupPage, wcid: string, name: string, opts: { settleMs?: number; waitMs?: number } = {}): Promise<EnsureHeldResult> {
  const first = await until(page, opts.settleMs ?? 5000, (x) => x !== null && (isHeld(x, name) || !!carriedCopy(x, name) || x.worn.length > 0));
  const others = otherMainHandSlots(first, name);
  for (const slot of others) await page.evaluate(`window.acDebug.unwield(${slot})`);
  if (others.length > 0) await until(page, opts.waitMs ?? 10000, (x) => otherMainHandSlots(x, name).length === 0);
  return ensureHeld(page, wcid, name, opts);
}
