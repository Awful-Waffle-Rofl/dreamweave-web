/**
 * The data the run-guides CLI reads besides the playbook, as pure functions: chain files, guide lists, `--shard i/n` slices, and the table of stamps a
 * step reads (the executor's content-versus-guide-data call). Only `loadChainFile` touches the disk.
 *
 * Chain file (tools/playtest/chains/onboarding.json): `{ "schema": 1, "id": "<name>", "guides": [ { "id": "<guideId>", "on": "leave" | "complete" }, ... ] }`.
 * `on` says how a guide hands over to the NEXT entry in the list (README "Chaining"): `leave` = the guide's `untrackOnLeave` area is left (the runner
 * does it with `goto step <next> <its first step>`); `complete` = the tracker latches the guide complete. The last entry has no `on`.
 */
import { readFileSync } from 'node:fs';
import type { Condition, Playbook } from './playbook.ts';
import type { ChainLink, ChainSpec } from './executor.ts';

export class ChainError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`invalid chain (${issues.length} problem${issues.length === 1 ? '' : 's'}):\n  - ${issues.join('\n  - ')}`);
    this.name = 'ChainError';
    this.issues = issues;
  }
}

/** `reset quests` takes at most 64 ids (ACE AutoTestArgs.MaxIds). */
export const MAX_CHAIN_GUIDES = 64;

/** Validate chain JSON text against the playbook and resolve each link's next guide and its first step. Throws ChainError. */
export function parseChain(text: string, pb: Playbook): ChainSpec {
  const issues: string[] = [];
  let v: unknown;
  try { v = JSON.parse(text); } catch (e) { throw new ChainError([`not valid JSON: ${(e as Error).message}`]); }
  const o = v as { schema?: unknown; id?: unknown; guides?: unknown } | null;
  if (typeof o !== 'object' || o === null) throw new ChainError(['the chain must be a JSON object']);
  if (o.schema !== 1) issues.push(`schema: expected 1, found ${JSON.stringify(o.schema)}`);
  if (typeof o.id !== 'string' || o.id === '') issues.push('id: a non-empty string is required');
  if (!Array.isArray(o.guides) || o.guides.length === 0 || o.guides.length > MAX_CHAIN_GUIDES) {
    issues.push(`guides: an array of 1-${MAX_CHAIN_GUIDES} entries is required`);
    throw new ChainError(issues);
  }
  const entries = o.guides as Array<{ id?: unknown; on?: unknown }>;
  const seen = new Set<string>();
  entries.forEach((e, i) => {
    const at = `guides[${i}]`;
    if (typeof e !== 'object' || e === null || typeof e.id !== 'string') { issues.push(`${at}: needs a string id`); return; }
    const g = pb.guides[e.id];
    if (g === undefined) issues.push(`${at}: ${e.id} is not in the playbook`);
    if (seen.has(e.id)) issues.push(`${at}: ${e.id} is listed twice`);
    seen.add(e.id);
    const last = i === entries.length - 1;
    if (last) {
      if (e.on !== undefined && e.on !== null) issues.push(`${at}: the last guide has nothing to hand over to, so it takes no "on"`);
    } else if (e.on !== 'leave' && e.on !== 'complete') issues.push(`${at}: "on" must be leave or complete`);
    else if (e.on === 'leave' && g !== undefined && !g.untrackOnLeave) issues.push(`${at}: ${e.id} has no untrackOnLeave, so "on": "leave" cannot happen`);
  });
  if (issues.length > 0) throw new ChainError(issues);
  const links: ChainLink[] = entries.map((e, i) => {
    const nextId = i + 1 < entries.length ? (entries[i + 1].id as string) : null;
    return {
      id: e.id as string,
      on: i + 1 < entries.length ? (e.on as 'leave' | 'complete') : null,
      next: nextId === null ? null : { id: nextId, step0: pb.guides[nextId].steps[0].id },
    };
  });
  return { id: o.id as string, links };
}

export function loadChainFile(path: string, pb: Playbook): ChainSpec {
  return parseChain(readFileSync(path, 'utf8'), pb);
}

/** Guide ids from a `--list` file: ids separated by newlines, commas or spaces; `#` starts a comment. */
export function parseGuideList(text: string): string[] {
  const ids: string[] = [];
  for (const line of text.split(/\r?\n/)) for (const tok of line.replace(/#.*/, '').split(/[\s,]+/)) if (tok !== '') ids.push(tok);
  return ids;
}

/** `i/n` (1-based i) for `--shard`; null when malformed. */
export function parseShard(s: string): { i: number; n: number } | null {
  const m = /^(\d{1,3})\/(\d{1,3})$/.exec(s);
  if (!m) return null;
  const i = Number(m[1]);
  const n = Number(m[2]);
  return i >= 1 && n >= 1 && i <= n ? { i, n } : null;
}

/** The ids of shard `i` of `n`: every n-th id starting at the i-th, so the shards are disjoint, cover the list, and keep its order. */
export function shardSlice<T>(ids: readonly T[], shard: { i: number; n: number }): T[] {
  return ids.filter((_, k) => k % shard.n === shard.i - 1);
}

function leafStamps(c: Condition, out: string[]): boolean {
  if ('stamp' in c) { out.push(c.stamp); return true; }
  if ('stampCount' in c) { out.push(c.stampCount); return true; }
  if ('allOf' in c) return c.allOf.every((x) => leafStamps(x, out));
  if ('anyOf' in c) return c.anyOf.every((x) => leafStamps(x, out));
  return false;
}

/**
 * `(guideId, stepId) => the stamps the step's condition reads`, or null when it also reads anything else (a kill, talk, hand-in, item, enter or
 * manual leaf: such a step completes by a detector, so which stamps an NPC wrote says nothing about it) or the step is unknown.
 */
export function stepStampReader(pb: Playbook): (guideId: string, stepId: string) => string[] | null {
  return (guideId, stepId) => {
    const step = pb.guides[guideId]?.steps.find((s) => s.id === stepId);
    if (!step || step.guide !== undefined) return null;
    const out: string[] = [];
    return leafStamps(step.done, out) ? out : null;
  };
}
