/**
 * three-anchors: the exact-text anchor engine shared by the build-time transforms of node_modules/three/build/three.module.js
 * (tools/lib/three-counters.ts, tools/lib/three-texonly.ts). A transform is a list of `Edit`s; each names one exact piece of three's own source,
 * says how many times it must occur, and says what replaces it. The engine refuses (throws, naming every offender) when any anchor occurs a different
 * number of times than declared, when two anchors overlap, or when the module already carries the transform's mark, so a three upgrade that moves or
 * renames an anchor fails the build instead of silently skipping an edit.
 *
 * Two transforms compose: `injectThreeCounters(injectThreeTexOnly(src))` works because each transform keeps the TEXT of every anchor it does not own
 * (it only adds code before or after its own anchors, on the same line), so the second transform still finds its anchors the declared number of times.
 * A transform's appended runtime therefore must not contain any anchor text of another transform either (the composition test checks the counts).
 */

/** The module the transforms apply to (any path spelling; a Vite id may carry a `?query`). */
export const THREE_MODULE_ID_RE = /[\\/]node_modules[\\/]three[\\/]build[\\/]three\.module\.js(?:\?.*)?$/;

/** The same module for an esbuild `onLoad` filter (Go regexp: no query, no lookaround). */
export const THREE_MODULE_PATH_RE = /[\\/]node_modules[\\/]three[\\/]build[\\/]three\.module\.js$/;

export interface Edit {
  /** What the edit is for (also names the failure). */
  name: string;
  /** Exact text of three r186. Keep it to one line so the hook goes on the same line. */
  anchor: string;
  /** How many times the anchor occurs in three.module.js. */
  count: number;
  /** The text that replaces the anchor; `n` is the 0-based occurrence index when count > 1. */
  to: (n: number) => string;
}

/** `anchor` followed by a hook, on the same line. */
export const after = (name: string, anchor: string, hook: string): Edit => ({ name, anchor, count: 1, to: () => `${anchor} ${hook}` });
/** A hook, then `anchor`, on the same line. */
export const before = (name: string, anchor: string, hook: string): Edit => ({ name, anchor, count: 1, to: () => `${hook} ${anchor}` });

/** Every index at which `anchor` occurs in `code` (non-overlapping, left to right). */
export function occurrences(code: string, anchor: string): number[] {
  const at: number[] = [];
  for (let i = code.indexOf(anchor); i >= 0; i = code.indexOf(anchor, i + anchor.length)) at.push(i);
  return at;
}

export interface AnchoredTransform {
  /** The tool's name, first in every error (`three-counters`). */
  readonly tool: string;
  /** Where its EDITS live, named in the drift error. */
  readonly editsFile: string;
  /** First text of a transformed module (a second pass is refused). */
  readonly mark: string;
}

/**
 * The transformed source of three.module.js: `mark`, the module with every edit applied, then `runtime`. Throws when `code` already carries `mark`, when
 * an anchor does not occur exactly its declared number of times (the message names every such edit and its anchor), or when two anchors overlap.
 * The mark sits on the first line, so every later line keeps its number; only columns on the edited lines shift.
 */
export function applyAnchoredEdits(t: AnchoredTransform, code: string, edits: readonly Edit[], runtime: string): string {
  if (code.includes(t.mark)) throw new Error(`${t.tool}: the module is already transformed`);
  const found = edits.map((e) => ({ e, at: occurrences(code, e.anchor) }));
  const bad = found.filter((f) => f.at.length !== f.e.count);
  if (bad.length) {
    throw new Error(`${t.tool}: ${bad.length} anchor(s) do not match this three build (an upgrade moved them; update EDITS in ${t.editsFile}):\n` +
      bad.map((f) => `  ${f.e.name}: want ${f.e.count} occurrence(s), found ${f.at.length}: ${JSON.stringify(f.e.anchor)}`).join('\n'));
  }
  const patches: Array<{ at: number; len: number; to: string }> = [];
  for (const { e, at } of found) at.forEach((i, n) => patches.push({ at: i, len: e.anchor.length, to: e.to(n) }));
  patches.sort((a, b) => b.at - a.at);
  for (let i = 1; i < patches.length; i++) {
    if (patches[i].at + patches[i].len > patches[i - 1].at) throw new Error(`${t.tool}: two anchors overlap`);
  }
  let out = code;
  for (const p of patches) out = out.slice(0, p.at) + p.to + out.slice(p.at + p.len);
  return `${t.mark}${out}\n${runtime}\n`;
}
