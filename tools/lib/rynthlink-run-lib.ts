/** What a report says of the run it came from: the tree it ran, and the server that answered. */
export type Tree = { commit: string | null; tree: 'clean' | 'unknown' | string[] };

/** `git` returns a command's output, or throws where the tree is no checkout. */
export function treeState(git: (args: string[]) => string): Tree {
  try {
    const commit = git(['rev-parse', 'HEAD']).trim();
    const changed = git(['status', '--porcelain']).split('\n').filter((l) => l.trim()).map((l) => l.slice(3));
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
/** A server message the client copied to Rynth: its opcode, and the object it names first. */
export type Copied = { t: number; op: number; id: number };

/** The objects the client told Rynth of and took back since `from` (ms), with each time after it. */
export function copiedObjects(copied: readonly Copied[], from: number): Array<{ afterMs: number; what: 'created' | 'deleted'; id: string }> {
  return copied.filter((c) => c.t >= from && (c.op === OBJECT_CREATED || c.op === OBJECT_DELETED))
    .map((c) => ({ afterMs: c.t - from, what: c.op === OBJECT_CREATED ? 'created' : 'deleted', id: `0x${c.id.toString(16)}` }));
}
