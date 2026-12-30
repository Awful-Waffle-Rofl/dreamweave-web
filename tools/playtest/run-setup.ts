/**
 * The run setup of a strict playtest: what the run character must have BEFORE a guide starts, read from a config file (`run-setup.json` next to this file by
 * default, `--run-setup <file>` for another, `--no-run-setup` for none). The runner holds no wcid and no property id of its own: it ensures "these items are in
 * the pack" and "these blocking flags are clear", whatever the config names.
 *
 *   items       an item the character must hold. Every attempt's setup gives one when none is held (`give <wcid>` with `ifMissing`, spliced in through
 *               `ExecOptions.extraSetup`, the same channel the strict kit uses). It has to be per attempt: each guide's own setup begins with `reset inv`, which empties the
 *               pack, so a gem given once at the start of the run would be gone before the first step. The run also reads the pack once before the guides and logs whether
 *               the character holds the item now.
 *   clearFlags  a character PropertyBool that blocks the run (the Training Academy's `RecallsDisabled`, PropertyBool 107, which makes the server's nav offer no recall at
 *               all). Cleared once per session before the first guide, by the real ACE Developer command `@setproperty` (ACE DeveloperCommands.cs HandleSetProperty):
 *               it acts on the LAST APPRAISED object, so the runner appraises the character first (`ac_appraise self`), then sends
 *               `@setproperty <PropertyBool.Name> false` and waits for the server's own confirmation line (`<name> (<guid>): <prop> = false`). A flag is a character
 *               property no appraisal carries (it is not an [AssessmentProperty]), so the runner cannot read whether it is set: it clears every configured flag every run, and
 *               clearing one that is already clear is harmless.
 * A failed command is a setup failure (exit 2), never ignored: an unconfirmed clear would let the run walk 2.4 km where a recall exists.
 */
import { readFileSync } from 'node:fs';
import type { Action } from './planner.ts';
import type { AdminResult, ShardControl, ShardResult } from './shard-control.ts';

/** The tracked default config, next to this file. */
export const DEFAULT_RUN_SETUP_FILE = new URL('./run-setup.json', import.meta.url);

export interface RunSetupItem {
  wcid: number;
  /** For the log lines. */
  name: string;
}

export interface RunSetupFlag {
  /** `<Type>.<Name>` as ACE's `@setproperty` takes it (`PropertyBool.RecallsDisabled`). Only PropertyBool is supported: the flag is cleared by setting it false. */
  property: string;
  /** The property's numeric id (PropertyBool 107), shown in the log line so it can be told from a renamed enum member. */
  id: number;
  /** What the flag is set to (default false, "cleared"). */
  value?: boolean;
}

/**
 * The character's own targeting flag, which every strict run sets whatever its setup file says (`--no-run-setup` included): false, monsters leave the character alone
 * (`attackable` false), or true, the attackable mode. Sessions share the test characters, so each run sets the state it wants. `@setproperty` calls the same
 * `UpdateProperty` as `@attackable` does (ACE DeveloperCommands.cs HandleSetProperty, AdvocateCommands.cs HandleAttackable).
 */
export const protectionFlag = (attackable: boolean): RunSetupFlag => ({ property: 'PropertyBool.Attackable', id: 19, value: attackable });

/** The money a strict run may give: `perBuy` of the coin `wcid` for every purchase a plan holds, in setup, and only what the purse is short of. */
export interface RunSetupMoney extends RunSetupItem {
  perBuy: number;
}

export interface RunSetup {
  money?: RunSetupMoney;
  items: RunSetupItem[];
  clearFlags: RunSetupFlag[];
}

export class RunSetupError extends Error {
  constructor(message: string) { super(message); this.name = 'RunSetupError'; }
}

const PROPERTY_BOOL = /^PropertyBool\.[A-Za-z][A-Za-z0-9]*$/;

/** Parse and validate a config. Unknown top-level keys other than `_comment` are an error, so a misspelt key cannot silently turn the setup off. */
export function parseRunSetup(text: string): RunSetup {
  let v: unknown;
  try { v = JSON.parse(text); } catch (e) { throw new RunSetupError(`run setup is not JSON: ${(e as Error).message}`); }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new RunSetupError('run setup must be a JSON object');
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'items' && k !== 'clearFlags' && k !== 'money' && k !== '_comment') throw new RunSetupError(`run setup: unknown key "${k}" (expected items, clearFlags, money)`);
  const list = (key: string): unknown[] => {
    const x = o[key] ?? [];
    if (!Array.isArray(x)) throw new RunSetupError(`run setup: "${key}" must be an array`);
    return x;
  };
  const items = list('items').map((raw, i): RunSetupItem => {
    const e = raw as { wcid?: unknown; name?: unknown };
    if (typeof raw !== 'object' || raw === null || !Number.isInteger(e.wcid) || (e.wcid as number) <= 0) throw new RunSetupError(`run setup: items[${i}] needs a positive integer wcid`);
    return { wcid: e.wcid as number, name: typeof e.name === 'string' && e.name !== '' ? e.name : `wcid ${e.wcid}` };
  });
  const clearFlags = list('clearFlags').map((raw, i): RunSetupFlag => {
    const e = raw as { property?: unknown; id?: unknown };
    if (typeof raw !== 'object' || raw === null || typeof e.property !== 'string' || !PROPERTY_BOOL.test(e.property)) throw new RunSetupError(`run setup: clearFlags[${i}].property must look like PropertyBool.Name`);
    if (!Number.isInteger(e.id) || (e.id as number) < 0) throw new RunSetupError(`run setup: clearFlags[${i}].id must be the property's numeric id`);
    return { property: e.property, id: e.id as number };
  });
  if (o.money === undefined) return { items, clearFlags };
  const m = o.money as { wcid?: unknown; name?: unknown; perBuy?: unknown };
  if (typeof m !== 'object' || m === null || !Number.isInteger(m.wcid) || (m.wcid as number) <= 0 || !Number.isInteger(m.perBuy) || (m.perBuy as number) <= 0) throw new RunSetupError('run setup: money needs a positive integer wcid and a positive integer perBuy');
  return { items, clearFlags, money: { wcid: m.wcid as number, name: typeof m.name === 'string' && m.name !== '' ? m.name : `wcid ${m.wcid}`, perBuy: m.perBuy as number } };
}

export function loadRunSetup(path: string | URL = DEFAULT_RUN_SETUP_FILE): RunSetup {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e) { throw new RunSetupError(`cannot read the run setup ${String(path)}: ${(e as Error).message}`); }
  return parseRunSetup(text);
}

/**
 * The per-attempt setup actions: one `give` per configured item, skipped by the executor when the pack already holds it. A chain run resets the pack only before its
 * first guide, so a later guide keeps a part-used item (a key with uses spent) as it is and is not given a fresh one.
 */
export function runSetupActions(cfg: RunSetup): Action[] {
  return cfg.items.map((i): Action => ({ kind: 'shard', verb: `give ${i.wcid}`, ifMissing: true }));
}

/** Add the run setup's gives to a runner kit (or make a kit of them): `{ extraSetup, kitEquip }` as `ExecOptions` takes them. */
export function withRunSetup<E>(kit: { extraSetup: Action[]; kitEquip: E[]; kitFallback?: E[] } | null, cfg: RunSetup): { extraSetup: Action[]; kitEquip: E[]; kitFallback?: E[]; purse?: RunSetupMoney } | null {
  const extra = runSetupActions(cfg);
  if (extra.length === 0 && cfg.money === undefined) return kit;
  return { ...kit, extraSetup: [...extra, ...(kit?.extraSetup ?? [])], kitEquip: kit?.kitEquip ?? [], ...(cfg.money !== undefined ? { purse: cfg.money } : {}) };
}

/** What `applyRunSetup` needs of a session. */
export interface RunSetupPorts {
  control: Pick<ShardControl, 'call'> & { admin(line: string, o: { expect: RegExp; fail?: RegExp; timeoutMs?: number }): Promise<AdminResult> };
  /** `ac_appraise`; the target `self` is the character. Absent or `ok: false`: the flag clear cannot aim `@setproperty`. */
  appraise?(target: string): Promise<{ ok: boolean; text: string }>;
  /** The run character's name, as the server prints it: a flag clear counts as done only when the server's confirmation line names THIS object. */
  who: string;
  log(line: string): void;
}

/**
 * God mode (`@god`, which acts on the caller): level 999 and every attribute, vital and skill far past the cap, so a run does not depend on what an earlier session left
 * the shared character in. Both answers mean the character is a god now. The server sends the new level, skills, attributes and vitals before the first
 * (ACE AdminCommands.cs DoGodMode), and answers only after a shard save, so the line is waited for. It leaves PropertyBool.Attackable alone.
 */
const GOD_DONE = /^(You are now a god!!!|You are already a god\.)/;
const GOD_FAILURE = /^Error saving player\. Godmode not available\.|^Godmode is not available at this time\.|Unknown command|not authorized/i;
const GOD_TIMEOUT_MS = 30_000;
/** The level `@god` sets (ACE DoGodMode). */
export const GOD_LEVEL = 999;

/** Make the session's character a god. Throws RunSetupError, with the server's words when it gave any, unless a success line came. */
export async function applyGodMode(ports: { control: Pick<RunSetupPorts['control'], 'admin'>; log(line: string): void }): Promise<void> {
  const r = await ports.control.admin('@god', { expect: GOD_DONE, fail: GOD_FAILURE, timeoutMs: GOD_TIMEOUT_MS });
  if (!r.ok) throw new RunSetupError(`@god was not confirmed: ${r.text}`);
  ports.log(`[run] setup: god mode: ${r.text}`);
}

/** The server's own failure lines for `@setproperty` (DeveloperCommands.cs HandleSetProperty, CommandHandlerHelper.GetLastAppraisedObject). */
const SETPROPERTY_FAILURE = /GetLastAppraisedObject\(\)|Unknown |Couldn't find|not authorized/i;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The one command that clears a flag, the line that confirms it, and the line that proves it hit ANOTHER object. `@setproperty` acts on the LAST APPRAISED object and the
 * agent appraises monsters, corpses and doors on its own, so the server's `<obj.Name> (<guid>): <prop> = false` for a monster looks just like the character's: only
 * a line that starts with the character's own name confirms (a leading `+`, which the server prints on staff names, is optional on both sides) (HandleSetProperty answers `{obj.Name} ({obj.Guid}): {prop} = {value}`; ObjectGuid.ToString is `X8`, so the guid prints WITHOUT 0x: `+Simb Five (50000019): ...`, and a 0x is tolerated). The audit-channel line that follows it starts with the ISSUER's name (`X changed a property for Y (guid): ...`): it never confirms, and for another object Y it counts as a wrong-object line.
 */
export function clearFlagCommand(f: RunSetupFlag, who: string): { line: string; expect: RegExp; other: RegExp } {
  const value = f.value === true;
  const tail = `\\((?:0x)?[0-9A-Fa-f]+\\): ${escapeRe(f.property)} = ${value}\\s*$`;
  return { line: `@setproperty ${f.property} ${value}`, expect: new RegExp(`^\\+?${escapeRe(who.replace(/^\+/, ''))} ${tail}`, 'i'), other: new RegExp(`${tail}`, 'i') };
}

/**
 * Run the session-level part of the setup: read and log each item, then clear each flag. Throws RunSetupError at the first command the server did not confirm.
 * Logs one line per action. The appraisal and the `@setproperty` go back to back for each flag; a confirmation that names another object (the target moved between them)
 * repeats the pair once.
 */
export async function applyRunSetup(cfg: RunSetup, ports: RunSetupPorts): Promise<void> {
  for (const item of cfg.items) {
    // Informational only: every attempt's setup decides by its own read (`give` with ifMissing). A reply that is not an answer (PEND while the quest rows load, ERR) is a warning.
    let r: ShardResult;
    try { r = await ports.control.call('assert', ['item', String(item.wcid), '>=1']); } catch (e) { throw new RunSetupError(`cannot read the pack for ${item.name} (${item.wcid}): ${(e as Error).message}`); }
    if (r.status === 'PASS') ports.log(`[run] setup: the character holds ${item.name} (${item.wcid}); every attempt's setup gives one only when none is held`);
    else if (r.status === 'FAIL') ports.log(`[run] setup: the character holds no ${item.name} (${item.wcid}); every attempt's setup gives one (the guide's own reset inv empties the pack first)`);
    else ports.log(`[run] setup: WARNING: could not read whether the character holds ${item.name} (${item.wcid}): assert item ${r.status}${r.reason ? ` ${r.reason}` : ''}; every attempt's setup still gives one when none is held`);
  }
  if (cfg.clearFlags.length === 0) return;
  if (ports.appraise === undefined) throw new RunSetupError('cannot clear a flag: this session has no appraise (@setproperty acts on the last appraised object)');
  if (ports.who === '') throw new RunSetupError('cannot clear a flag: the session does not know the character\'s name, so a confirmation could not be told from another object\'s');
  for (const f of cfg.clearFlags) {
    const { line, expect, other } = clearFlagCommand(f, ports.who);
    for (let attempt = 1; ; attempt++) {
      const a = await ports.appraise('self').catch((e: Error) => ({ ok: false, text: e.message }));
      if (!a.ok) throw new RunSetupError(`cannot clear a flag: appraising the character failed: ${a.text.slice(0, 200)}`);
      const r = await ports.control.admin(line, { expect, fail: new RegExp(`${SETPROPERTY_FAILURE.source}|${other.source}`, 'i') });
      if (r.ok) { ports.log(`[run] setup: ${f.value === true ? 'set' : 'cleared'} ${f.property} (id ${f.id}): ${r.text}`); break; }
      if (attempt === 1 && other.test(r.text)) { ports.log(`[run] setup: ${line} reached another object (${r.text}); appraising the character again and repeating it once`); continue; }
      throw new RunSetupError(`${line} was not confirmed (${f.property}, id ${f.id}): ${r.text}`);
    }
  }
}
