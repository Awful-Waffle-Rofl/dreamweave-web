/**
 * Tripwire: every call site of a WebGL entry point that is slow per call in Firefox must be listed below, with a class and a reason.
 *
 * Why: Firefox makes a synchronous round trip to its graphics process for calls that return data, 80-260 us each, where Edge answers them in
 * under 2 us. A per-frame poll of 10-40 of them cost 2-6 ms a frame in Firefox and nothing in Edge (the doorway query poll, #407), and an Edge-only
 * perf lab cannot see it. This test cannot tell a per-frame call from a one-time call, or see inside three.js: it only forces whoever adds a site to
 * say which class it is and why that is fine. It would not catch a wrong classification.
 *
 * Keying: an entry is (file, call, count). Not a line number (any edit above the site would break the test) and not an enclosing function (it needs a
 * parser, and renaming a function would break the test). A count means a second site of the same call in an already-listed file also fails, which is
 * the case that matters. The failure message still names every file:line of that call, so the new one is easy to find.
 *
 * The scanner is tools/lib/gl-sync-calls.ts (it holds the call list and the Firefox cost table).
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GL_SYNC_CALLS, findGlSyncCalls, scanGlSyncCalls, type GlSyncSite } from '../tools/lib/gl-sync-calls.ts';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_ROOT = join(REPO, 'packages/renderer/src');

/**
 * one-time:         runs at start-up or once per run, never per frame.
 * diagnostics:      runs only while a debug / measurement tool is switched on; players do not pay for it.
 * gated-per-frame:  runs every frame in play, behind a gate that turns it off where it is expensive.
 */
export type GlSyncClass = 'one-time' | 'diagnostics' | 'gated-per-frame';

export interface GlSyncEntry {
  /** Path relative to packages/renderer/src. */
  file: string;
  call: string;
  /** How many call sites of `call` the file has. */
  count: number;
  class: GlSyncClass;
  reason: string;
}

export const GL_SYNC_ALLOWLIST: readonly GlSyncEntry[] = [
  {
    file: 'dreamweave/world/doorwayQuery.ts', call: 'getQueryParameter', count: 2, class: 'gated-per-frame',
    reason: 'The doorway query poll (QUERY_RESULT_AVAILABLE, then QUERY_RESULT) runs every frame per doorway; probeQueryReadCost times a read at start and turns the rule off where a read is dear (Firefox).',
  },
  {
    file: 'dreamweave/world/doorwayQuery.ts', call: 'getQueryParameter', count: 1, class: 'one-time',
    reason: 'probeQueryReadCost: READ_PROBE_CALLS x READ_PROBE_TRIALS timed reads of a fresh query, once, to decide whether the poll is affordable.',
  },
  {
    file: 'dreamweave/perf/blackFrameSampler.ts', call: 'clientWaitSync', count: 1, class: 'diagnostics',
    reason: 'Black-frame watcher fence poll with a zero timeout (never blocks); runs only while the watcher is on.',
  },
  {
    file: 'dreamweave/perf/blackFrameSampler.ts', call: 'getBufferSubData', count: 1, class: 'diagnostics',
    reason: 'Black-frame watcher reads the signalled pack buffer; runs only while the watcher is on.',
  },
  {
    file: 'dreamweave/perf/blackFrameSampler.ts', call: 'readPixels', count: 1, class: 'diagnostics',
    reason: 'Black-frame watcher queues thin canvas rows into a pixel-pack buffer (asynchronous, no CPU wait); runs only while the watcher is on.',
  },
];

const CLASSES: readonly string[] = ['one-time', 'diagnostics', 'gated-per-frame'];

/** The allowlist folded to (file, call) -> total listed count; an entry may be split in two so each has its own class and reason. */
function listedCounts(entries: readonly GlSyncEntry[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of entries) m.set(`${e.file}\0${e.call}`, (m.get(`${e.file}\0${e.call}`) ?? 0) + e.count);
  return m;
}

/** The problems between what the scan found and what the allowlist says. Empty means they agree. */
export function glSyncProblems(sites: readonly GlSyncSite[], entries: readonly GlSyncEntry[]): string[] {
  const problems: string[] = [];
  const listed = listedCounts(entries);
  const found = new Map<string, GlSyncSite[]>();
  for (const s of sites) {
    const k = `${s.file}\0${s.call}`;
    found.set(k, [...(found.get(k) ?? []), s]);
  }
  for (const [k, at] of found) {
    const have = listed.get(k) ?? 0;
    if (at.length > have) {
      const where = at.map((s) => `${s.file}:${s.line}`).join(', ');
      problems.push(
        `${at[0].file}: ${at.length} call(s) of .${at[0].call}() found (${where}) but ${have} listed. In Firefox ${at[0].call} costs ${GL_SYNC_CALLS[at[0].call]}. `
        + `A per-frame call of this kind cost 2-6 ms a frame in Firefox and nothing in Edge. Add an entry to GL_SYNC_ALLOWLIST in tests/verify-gl-sync-call-sites.ts `
        + `{ file, call, count, class: 'one-time' | 'diagnostics' | 'gated-per-frame', reason } (raise count if the file is already listed), and say in the reason why the cost is acceptable, `
        + `or avoid the call (see dreamweave/world/doorwayQuery.ts probeQueryReadCost for a cost gate).`,
      );
    }
  }
  for (const [k, have] of listed) {
    const seen = found.get(k)?.length ?? 0;
    if (seen < have) {
      const [file, call] = k.split('\0');
      problems.push(`${file}: stale allowlist entry: ${have} .${call}() site(s) listed but ${seen} found. Remove or lower the entry in GL_SYNC_ALLOWLIST (tests/verify-gl-sync-call-sites.ts).`);
    }
  }
  for (const e of entries) {
    if (!CLASSES.includes(e.class)) problems.push(`${e.file} ${e.call}: unknown class '${e.class}'`);
    if (!(e.call in GL_SYNC_CALLS)) problems.push(`${e.file} ${e.call}: not a scanned call (see GL_SYNC_CALLS in tools/lib/gl-sync-calls.ts)`);
    if (e.reason.trim().length < 20) problems.push(`${e.file} ${e.call}: reason is empty or too short to mean anything`);
    if (!Number.isInteger(e.count) || e.count < 1) problems.push(`${e.file} ${e.call}: count must be a positive integer`);
  }
  return problems;
}

describe('WebGL calls that are slow in Firefox: allowlist', () => {
  it('every call site in packages/renderer/src is listed with a class and a reason, and every entry still has its site', () => {
    expect(glSyncProblems(scanGlSyncCalls(SRC_ROOT), GL_SYNC_ALLOWLIST)).toEqual([]);
  });

  it('the scan sees the known sites (so an empty scan cannot pass for a clean tree)', () => {
    const sites = scanGlSyncCalls(SRC_ROOT);
    expect(sites.length).toBeGreaterThanOrEqual(6);
  });

  // The detector, on synthetic sources.
  it('an unlisted site fails, naming file:line, the call, its Firefox cost and how to add an entry', () => {
    const sites = findGlSyncCalls('x/new.ts', 'const a = 1;\nfunction f(gl) {\n  return gl.getError();\n}\n');
    const problems = glSyncProblems(sites, []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('x/new.ts:3');
    expect(problems[0]).toContain('.getError()');
    expect(problems[0]).toContain('93-115 us');
    expect(problems[0]).toContain('GL_SYNC_ALLOWLIST');
  });

  it('a second site of an already-listed call fails', () => {
    const sites = findGlSyncCalls('x/a.ts', 'gl.readPixels(0);\nthis.gl.readPixels(1);\n');
    const entry: GlSyncEntry = { file: 'x/a.ts', call: 'readPixels', count: 1, class: 'diagnostics', reason: 'a long enough reason text' };
    expect(glSyncProblems(sites, [entry])).toHaveLength(1);
    expect(glSyncProblems(sites, [{ ...entry, count: 2 }])).toEqual([]);
  });

  it('a listed entry with no matching site is stale and fails', () => {
    const entry: GlSyncEntry = { file: 'x/gone.ts', call: 'finish', count: 1, class: 'one-time', reason: 'a long enough reason text' };
    const problems = glSyncProblems([], [entry]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('stale');
  });

  it('moving a site to another line does not matter', () => {
    const entry: GlSyncEntry = { file: 'x/a.ts', call: 'readPixels', count: 1, class: 'diagnostics', reason: 'a long enough reason text' };
    expect(glSyncProblems(findGlSyncCalls('x/a.ts', 'gl.readPixels(0);'), [entry])).toEqual([]);
    expect(glSyncProblems(findGlSyncCalls('x/a.ts', '\n\n\n\nconst z = 1;\ngl.readPixels(0);'), [entry])).toEqual([]);
  });

  it('does not count comments, strings, identifiers that merely contain the name, or non-GL finish/getError', () => {
    const src = [
      '// gl.readPixels(0) in a comment',
      '/* gl.finish() */',
      "const s = 'gl.getError()';",
      'const t = TargetError; const u = lastGetError(); foo.xreadPixels(1);',
      'feed.finish(); this.finish(true); terrain?.finish(); sock.getError();',
      'gl.getParameter(gl.VIEWPORT);',
    ].join('\n');
    expect(findGlSyncCalls('x/n.ts', src)).toEqual([]);
  });

  it('counts gl-like receivers, optional chaining, and WebGL-only names on any receiver', () => {
    const src = 'this.gl.finish();\n_gl?.getError();\nctx.getQueryParameter(q, 1);\nc.clientWaitSync(s, 0, 0);\nrt.getBufferSubData(1, 0, b);';
    expect(findGlSyncCalls('x/p.ts', src).map((s) => s.call)).toEqual(['finish', 'getError', 'getQueryParameter', 'clientWaitSync', 'getBufferSubData']);
  });
});
