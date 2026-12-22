/** What a report says of the run it came from: the tree it ran, and the server that answered. */
import type { Verdict } from './rynthlink-live-lib.ts';
export type Tree = { commit: string | null; tree: 'clean' | 'unknown' | string[] };

/** `git` returns a command's output, or throws where the tree is no checkout. */
export function treeState(git: (args: string[]) => string): Tree {
  try {
    const commit = git(['rev-parse', 'HEAD']).trim();
    // `.sim-ready` is the queue's own mark on the tree it prepared.
    const changed = git(['status', '--porcelain']).split('\n').filter((l) => l.trim() && l !== '?? .sim-ready').map((l) => l.slice(3));
    return { commit, tree: changed.length ? changed : 'clean' };
  } catch { return { commit: null, tree: 'unknown' }; }
}

/** `@aceversion`'s answer, or null where it is absent or the server refuses it (a setting): a refusal names no build. */
export function parseBuild(lines: readonly string[]): string | null {
  const line = lines.find((l) => /version|build|commit/i.test(l) && !l.includes('@aceversion'));
  return !line || /not currently enabled|unknown command|not allowed/i.test(line) ? null : line;
}

/** When the server started, from `@serverstatus`'s "Server Runtime: 1h 2m 3s". */
export function parseStarted(lines: readonly string[], now: number): string | null {
  for (const line of lines) {
    const m = /Server Runtime: (\d+)h (\d+)m (\d+)s/.exec(line);
    if (m) return new Date(now - (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000).toISOString();
  }
  return null;
}

export const OBJECT_CREATED = 0xf745;
export const OBJECT_DELETED = 0xf747;
/** PlayerTeleport. Rynth's host forgets every object but the player and carried items when it gets one. */
export const PLAYER_TELEPORT = 0xf751;
/** Whether the character already stands on a `@teleloc` spot, so that nothing need jump there. */
export function onSpot(at: { cell: number; x: number; y: number }, spot: string, withinM = 2): boolean {
  const m = /@teleloc 0x([0-9A-Fa-f]{8}) \[([\d.-]+) ([\d.-]+)/.exec(spot);
  return !!m && (at.cell >>> 16) === (parseInt(m[1], 16) >>> 16) && Math.hypot(at.x - Number(m[2]), at.y - Number(m[3])) <= withinM;
}

/** Tries each way in turn until one has the creatures attacked again: which did, and how long after the first began. */
export async function firstBack(arms: ReadonlyArray<readonly [string, () => Promise<boolean>]>, now: () => number = Date.now): Promise<{ by: string | null; afterMs: number; tried: string[] }> {
  const from = now();
  const tried: string[] = [];
  for (const [name, arm] of arms) {
    tried.push(name);
    if (await arm()) return { by: name, afterMs: now() - from, tried };
  }
  return { by: null, afterMs: now() - from, tried };
}

/** A server message the client copied to Rynth: its opcode, and the object it names first. */
export type Copied = { t: number; op: number; id: number };

/** The objects the client told Rynth of and took back since `from` (ms), with each time after it. */
export function copiedObjects(copied: readonly Copied[], from: number): Array<{ afterMs: number; what: 'created' | 'deleted' | 'teleport'; id: string }> {
  const what = { [OBJECT_CREATED]: 'created', [OBJECT_DELETED]: 'deleted', [PLAYER_TELEPORT]: 'teleport' } as const;
  return copied.filter((c) => c.t >= from && c.op in what)
    .map((c) => ({ afterMs: c.t - from, what: what[c.op as keyof typeof what], id: c.op === PLAYER_TELEPORT ? '' : `0x${c.id.toString(16)}` }));
}

/** The actions whose payload names a target first: a melee swing, a missile shot, a spell cast at something. */
export const AIMED_ACTIONS: readonly number[] = [0x0008, 0x000a, 0x004a];
/** A target, and when: of a swing Rynth asked for, or of the last one asked for when a hit landed. */
export type Aim = { t: number; target: number };

const once = (ids: number[]): number[] => [...new Set(ids)];

/**
 * Whether one of these standing creatures was attacked since `from`, and which: a hit landed while the last swing asked
 * for was at it, or a swing was asked at it and it went as a corpse of the character's own appeared. A killing swing
 * is counted as no hit, so a creature that dies at one blow leaves only the second.
 */
export function standingAttack(v: {
  ids: readonly number[]; from: number; copied: readonly Copied[]; ownCorpses: readonly number[]; asked: readonly Aim[]; struck: readonly Aim[];
}): { attacked: boolean; asked: number[]; hit: number[]; killed: number[] } {
  const atOurs = (aims: readonly Aim[]): number[] => once(aims.filter((a) => a.t >= v.from && v.ids.includes(a.target)).map((a) => a.target));
  const asked = atOurs(v.asked);
  const hit = atOurs(v.struck);
  const corpses = v.copied.filter((c) => c.op === OBJECT_CREATED && v.ownCorpses.includes(c.id));
  // The server makes the corpse and takes the creature away together.
  const killed = asked.filter((id) => v.copied.some((d) => d.op === OBJECT_DELETED && d.id === id && d.t >= v.from && corpses.some((c) => Math.abs(c.t - d.t) <= 2000)));
  return { attacked: hit.length > 0 || killed.length > 0, asked, hit, killed };
}

/** Teleports copied to Rynth since it was first told of one of these creatures (from `from` on, where it never was). */
export function jumpsSinceMade(copied: readonly Copied[], ids: readonly number[], from = 0): number {
  const made = copied.filter((c) => c.op === OBJECT_CREATED && c.t >= from && ids.includes(c.id)).map((c) => c.t);
  const since = made.length ? Math.min(...made) : from;
  return copied.filter((c) => c.op === PLAYER_TELEPORT && c.t > since).length;
}

/** S1 to S3. A jump after they were made means the case was not set up, whatever came of it. */
export function standingVerdict(v: { stood: number; attacked: boolean; jumps: number }): Verdict {
  if (!v.stood) return 'FAIL';
  if (v.jumps) return 'SKIPPED';
  return v.attacked ? 'PASS' : 'FAIL';
}

/** W6: the link was open, the switch went off and on again, and the dummies that stood through it were attacked. */
export function stoodThroughSwitchVerdict(v: {
  openBefore: number; offAnswer: string | null; onAnswer: string | null; closedMs: number | null; stood: number; attacked: boolean; jumps: number;
}): Verdict {
  if (v.openBefore !== 1 || v.offAnswer !== 'changed' || v.onAnswer !== 'changed' || v.closedMs === null) return 'FAIL';
  return standingVerdict(v);
}
