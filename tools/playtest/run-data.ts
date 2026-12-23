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
import type { Action, Plan } from './planner.ts';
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

/** True when a leaf of `c` is one the player's own action fires (a kill, enter, talk, hand-in or item): a stamp written by an NPC does not complete it. */
function hasDetectorLeaf(c: Condition): boolean {
  if ('allOf' in c) return c.allOf.some(hasDetectorLeaf);
  if ('anyOf' in c) return c.anyOf.some(hasDetectorLeaf);
  return 'kill' in c || 'enter' in c || 'talk' in c || 'handIn' in c || 'hasItem' in c;
}

/**
 * `(guideId, stepId) => true` only when the step is positively a detector step: it exists, links no inner guide, and its condition has a kill, enter, talk, hand-in or
 * item leaf. A wrapper step (`guide`) and an unknown step id are false, as is a stamp step, so a failure there keeps the stamp-based reading (`stepStampReader` answers
 * null for all of them and cannot tell them apart).
 */
export function stepReadsDetector(pb: Playbook): (guideId: string, stepId: string) => boolean {
  return (guideId, stepId) => {
    const step = pb.guides[guideId]?.steps.find((s) => s.id === stepId);
    return step !== undefined && step.guide === undefined && hasDetectorLeaf(step.done);
  };
}

function itemLeaves(c: Condition, out: Set<number>): void {
  if ('hasItem' in c) out.add(c.hasItem);
  else if ('handIn' in c) for (const w of Array.isArray(c.handIn) ? c.handIn : [c.handIn]) out.add(w);
  else if ('allOf' in c) c.allOf.forEach((x) => itemLeaves(x, out));
  else if ('anyOf' in c) c.anyOf.forEach((x) => itemLeaves(x, out));
}

/**
 * Every item wcid a guide's plan can take into the pack, from data only: each item an action names (`fightLoot` corpse loot, a `pickUp` of a ground, generator
 * or chest item, an agent `give` / `useItem` item, a shard `give <wcid>` verb in setup or a fallback) and each item a step, `complete` or `requires` condition
 * wants (`hasItem`, `handIn`), at any depth. A superset of what a run really picks up on purpose: erasing the quest of an item the server never stamps is harmless.
 */
export function planItemWcids(pb: Playbook, guideId: string, plan: Plan | undefined): number[] {
  const out = new Set<number>();
  const g = pb.guides[guideId];
  if (g) {
    for (const s of g.steps) itemLeaves(s.done, out);
    itemLeaves(g.complete, out);
    g.requires.forEach((c) => itemLeaves(c, out));
  }
  const action = (a: Action | undefined): void => {
    if (!a) return;
    if (a.kind === 'fightLoot') out.add(a.item);
    else if (a.kind === 'takeFrom' || a.kind === 'buy') out.add(a.item.wcid);
    else if (a.kind === 'agent' && a.op !== 'travel') {
      if (a.op === 'pickUp' || a.op === 'useItem') out.add(a.target.wcid);
      if (a.op === 'give' && a.item) out.add(a.item.wcid);
      action(a.fallback);
    } else if (a.kind === 'shard') {
      const t = a.verb.trim().split(/\s+/);
      if (t[0] === 'give' && /^\d+$/.test(t[1] ?? '')) out.add(Number(t[1]));
    }
  };
  for (const a of plan?.setup ?? []) action(a);
  for (const st of plan?.steps ?? []) for (const a of st.actions) action(a);
  return [...out].filter((w) => Number.isInteger(w) && w > 0).sort((a, b) => a - b);
}

/** The quest each of `wcids` stamps on pickup per `pb.pickupQuests`, lowercase and cut at '@' as the server stamps it (the server's stamp lookup is case-insensitive); none without the field. */
export function pickupQuestNames(pb: Playbook, wcids: readonly number[]): string[] {
  const out = new Set<string>();
  for (const w of wcids) {
    const q = pb.pickupQuests?.[String(w)];
    if (q === undefined) continue;
    const name = q.split('@')[0].trim().toLowerCase();
    if (name !== '') out.add(name);
  }
  return [...out];
}

/**
 * `guideId => the stamps the guide's own NPCs write` (the playbook's writers, inverted): the NPCs the plan's agent actions talk to or give to, plus the
 * guide's giver. `reset quests` erases only the stamps a guide's steps READ, but an NPC's emote branches on stamps it wrote itself (Alcott answers a
 * second visit with a different line and never writes the stamp the step reads), so a rerun from the previous round's state fails as `content` unless
 * these are erased too. Lowercase names, sorted; the server's stamp lookup is case-insensitive.
 *
 * The playbook's optional `pickupQuests` adds the quest of every item the plan obtains (`planItemWcids`): an item's Quest string is stamped on pickup, and a spent
 * one-time quest (max_Solves 1) or a running timer refuses the next pickup, so the rerun could not loot it. The list goes through the same hooks as the NPC stamps
 * (executor withGateErases on every attempt, a chain's first setup, and retryGate's rule against erasing what an earlier chain guide reads). Without the field nothing changes.
 */
export function gateStampReader(pb: Playbook, plans: ReadonlyMap<string, Plan>): (guideId: string) => string[] {
  const cache = new Map<string, string[]>();
  return (guideId) => {
    const hit = cache.get(guideId);
    if (hit) return hit;
    const npcs = new Set<number>();
    const g = pb.guides[guideId];
    if (g?.giver) npcs.add(g.giver.wcid);
    // A talk for an item erases exactly the stamps the export says that talk writes, not everything its NPC ever writes.
    const talked: string[] = [];
    for (const st of plans.get(guideId)?.steps ?? []) for (const a of st.actions) {
      if (a.kind !== 'agent' || a.op === 'travel' || a.op === 'pickUp') continue;
      if (a.talk !== undefined) { talked.push(...(a.talk.stamps ?? [])); continue; }
      for (const c of a.candidates ?? [a.target]) npcs.add(c.wcid);
    }
    const names = new Set(Object.entries(pb.writers).filter(([, list]) => list.some((w) => npcs.has(w.wcid))).map(([k]) => k));
    for (const n of pickupQuestNames(pb, planItemWcids(pb, guideId, plans.get(guideId)))) names.add(n);
    for (const n of talked) if (n.trim() !== '') names.add(n.trim().toLowerCase());
    const out = [...names].sort();
    cache.set(guideId, out);
    return out;
  };
}

function allStamps(c: Condition, out: string[]): void {
  if ('stamp' in c) out.push(c.stamp.toLowerCase());
  else if ('stampCount' in c) out.push(c.stampCount.toLowerCase());
  else if ('allOf' in c) c.allOf.forEach((x) => allStamps(x, out));
  else if ('anyOf' in c) c.anyOf.forEach((x) => allStamps(x, out));
}

/**
 * `guideId => every stamp the guide's conditions read` (each step's `done`, `complete` and `requires`, at any depth), lowercase, sorted, unique. Unlike
 * stepStampReader this keeps the stamp leaves of a step that also reads a detector (a hand-in step's `anyOf` stamp): a chain retry must not erase those.
 */
export function guideReadStamps(pb: Playbook): (guideId: string) => string[] {
  return (guideId) => {
    const g = pb.guides[guideId];
    if (!g) return [];
    const out: string[] = [];
    for (const s of g.steps) allStamps(s.done, out);
    allStamps(g.complete, out);
    g.requires.forEach((c) => allStamps(c, out));
    return [...new Set(out)].sort();
  };
}
