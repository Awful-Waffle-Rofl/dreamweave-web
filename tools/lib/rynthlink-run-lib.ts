/** What a report says of the run it came from: the tree it ran, and the server that answered. */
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

/**
 * Whether the creatures were attacked: a hit landed, or one of them went while swings ended. A killing swing ends in
 * ActionCancelled and is counted as no hit, so a creature that dies at one blow leaves only its own going.
 */
export const wasAttacked = (v: { hits: number; attacks: number; gone: number }): boolean => v.hits > 0 || (v.gone > 0 && v.attacks > 0);

/** A server message the client copied to Rynth: its opcode, and the object it names first. */
export type Copied = { t: number; op: number; id: number };

/** The objects the client told Rynth of and took back since `from` (ms), with each time after it. */
export function copiedObjects(copied: readonly Copied[], from: number): Array<{ afterMs: number; what: 'created' | 'deleted' | 'teleport'; id: string }> {
  const what = { [OBJECT_CREATED]: 'created', [OBJECT_DELETED]: 'deleted', [PLAYER_TELEPORT]: 'teleport' } as const;
  return copied.filter((c) => c.t >= from && c.op in what)
    .map((c) => ({ afterMs: c.t - from, what: what[c.op as keyof typeof what], id: c.op === PLAYER_TELEPORT ? '' : `0x${c.id.toString(16)}` }));
}
