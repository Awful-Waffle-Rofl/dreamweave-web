import { describe, expect, it } from 'vitest';
import { copiedObjects, parseBuild, parseStarted, treeState } from '../tools/lib/rynthlink-run-lib.js';
import { exitCode } from '../tools/lib/rynthlink-live-lib.js';

describe('what a report says of its run', () => {
  const git = (status: string) => (args: string[]): string => (args[0] === 'rev-parse' ? 'abc123\n' : status);

  it('names the commit and whether the tree was clean, or which files were not', () => {
    expect(treeState(git(''))).toEqual({ commit: 'abc123', tree: 'clean' });
    expect(treeState(git(' M tools/a.ts\n?? tools/b.ts\n'))).toEqual({ commit: 'abc123', tree: ['tools/a.ts', 'tools/b.ts'] });
    expect(treeState(() => { throw new Error('not a git repository'); })).toEqual({ commit: null, tree: 'unknown' });
  });

  it('takes no build from a refusal', () => {
    expect(parseBuild(['ACEmulator version 1.77 build 4778'])).toBe('ACEmulator version 1.77 build 4778');
    expect(parseBuild(['The command "aceversion" is not currently enabled on this server.'])).toBeNull();
    expect(parseBuild(['> @aceversion'])).toBeNull();
    expect(parseBuild([])).toBeNull();
  });

  it('says when the server started from how long it has run', () => {
    expect(parseStarted(['Server Status:', 'Server Runtime: 1h 2m 3s'], Date.UTC(2026, 0, 1, 12, 0, 0))).toBe('2026-01-01T10:57:57.000Z');
    expect(parseStarted(['Server Status:'], 0)).toBeNull();
  });

  it('lists what the client copied to Rynth as created and deleted since a time, and nothing else', () => {
    const copied = [{ t: 50, op: 0xf745, id: 0x80000001 }, { t: 110, op: 0xf745, id: 0x80000002 }, { t: 130, op: 0xf74c, id: 0x80000002 }, { t: 160, op: 0xf747, id: 0x80000002 }];
    expect(copiedObjects(copied, 100)).toEqual([
      { afterMs: 10, what: 'created', id: '0x80000002' }, { afterMs: 60, what: 'deleted', id: '0x80000002' },
    ]);
  });

  it('fails a run for no step that is only recorded', () => {
    expect([exitCode([{ verdict: 'RECORDED' }], false), exitCode([{ verdict: 'RECORDED' }, { verdict: 'FAIL' }], false)]).toEqual([0, 1]);
  });
});
