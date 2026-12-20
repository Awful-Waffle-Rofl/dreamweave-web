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
}

export interface RunSetup {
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
  for (const k of Object.keys(o)) if (k !== 'items' && k !== 'clearFlags' && k !== '_comment') throw new RunSetupError(`run setup: unknown key "${k}" (expected items, clearFlags)`);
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
  return { items, clearFlags };
}

export function loadRunSetup(path: string | URL = DEFAULT_RUN_SETUP_FILE): RunSetup {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e) { throw new RunSetupError(`cannot read the run setup ${String(path)}: ${(e as Error).message}`); }
  return parseRunSetup(text);
}

/** The per-attempt setup actions: one `give` per configured item, skipped by the executor when the pack already holds it. */
export function runSetupActions(cfg: RunSetup): Action[] {
  return cfg.items.map((i): Action => ({ kind: 'shard', verb: `give ${i.wcid}`, ifMissing: true }));
}

/** Add the run setup's gives to a runner kit (or make a kit of them): `{ extraSetup, kitEquip }` as `ExecOptions` takes them. */
export function withRunSetup<E>(kit: { extraSetup: Action[]; kitEquip: E[] } | null, cfg: RunSetup): { extraSetup: Action[]; kitEquip: E[] } | null {
  const extra = runSetupActions(cfg);
  if (extra.length === 0) return kit;
  return { extraSetup: [...extra, ...(kit?.extraSetup ?? [])], kitEquip: kit?.kitEquip ?? [] };
}

/** What `applyRunSetup` needs of a session. */
export interface RunSetupPorts {
  control: Pick<ShardControl, 'call'> & { admin(line: string, o: { expect: RegExp; fail?: RegExp; timeoutMs?: number }): Promise<AdminResult> };
  /** `ac_appraise`; the target `self` is the character. Absent or `ok: false`: the flag clear cannot aim `@setproperty`. */
  appraise?(target: string): Promise<{ ok: boolean; text: string }>;
  log(line: string): void;
}

/** The server's own failure lines for `@setproperty` (DeveloperCommands.cs HandleSetProperty, CommandHandlerHelper.GetLastAppraisedObject). */
const SETPROPERTY_FAILURE = /GetLastAppraisedObject\(\)|Unknown |Couldn't find|not authorized/i;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The one command that clears a flag, and the line that confirms it (HandleSetProperty answers `<obj.Name> (<guid>): <prop> = <value>`). */
export function clearFlagCommand(f: RunSetupFlag): { line: string; expect: RegExp } {
  return { line: `@setproperty ${f.property} false`, expect: new RegExp(`\\): ${escapeRe(f.property)} = false\\s*$`, 'i') };
}

/**
 * Run the session-level part of the setup: read and log each item, then clear each flag. Throws RunSetupError at the first command the server did not confirm.
 * Logs one line per action.
 */
export async function applyRunSetup(cfg: RunSetup, ports: RunSetupPorts): Promise<void> {
  for (const item of cfg.items) {
    let r: ShardResult;
    try { r = await ports.control.call('assert', ['item', String(item.wcid), '>=1']); } catch (e) { throw new RunSetupError(`cannot read the pack for ${item.name} (${item.wcid}): ${(e as Error).message}`); }
    if (r.status === 'PASS') ports.log(`[run] setup: the character holds ${item.name} (${item.wcid}); every attempt's setup gives one only when none is held`);
    else if (r.status === 'FAIL') ports.log(`[run] setup: the character holds no ${item.name} (${item.wcid}); every attempt's setup gives one (the guide's own reset inv empties the pack first)`);
    else throw new RunSetupError(`cannot read the pack for ${item.name} (${item.wcid}): assert item ${r.status}${r.reason ? ` ${r.reason}` : ''}`);
  }
  if (cfg.clearFlags.length === 0) return;
  if (ports.appraise === undefined) throw new RunSetupError('cannot clear a flag: this session has no appraise (@setproperty acts on the last appraised object)');
  const a = await ports.appraise('self').catch((e: Error) => ({ ok: false, text: e.message }));
  if (!a.ok) throw new RunSetupError(`cannot clear a flag: appraising the character failed: ${a.text.slice(0, 200)}`);
  for (const f of cfg.clearFlags) {
    const { line, expect } = clearFlagCommand(f);
    const r = await ports.control.admin(line, { expect, fail: SETPROPERTY_FAILURE });
    if (!r.ok) throw new RunSetupError(`${line} was not confirmed (${f.property}, id ${f.id}): ${r.text}`);
    ports.log(`[run] setup: cleared ${f.property} (id ${f.id}): ${r.text}`);
  }
}
