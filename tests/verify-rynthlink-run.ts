import { describe, expect, it } from 'vitest';
import { copiedObjects, firstBack, onSpot, parseBuild, parseStarted, treeState, wasAttacked } from '../tools/lib/rynthlink-run-lib.js';
import { exitCode } from '../tools/lib/rynthlink-live-lib.js';

describe('what a report says of its run', () => {
  const git = (status: string) => (args: string[]): string => (args[0] === 'rev-parse' ? 'abc123\n' : status);

  it('names the commit and whether the tree was clean, or which files were not', () => {
    expect(treeState(git(''))).toEqual({ commit: 'abc123', tree: 'clean' });
    expect(treeState(git('?? .sim-ready\n'))).toEqual({ commit: 'abc123', tree: 'clean' });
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

  it('names a teleport among them, with no object', () => {
    expect(copiedObjects([{ t: 5, op: 0xf751, id: 7 }], 0)).toEqual([{ afterMs: 5, what: 'teleport', id: '' }]);
  });

  it('counts a creature killed at one blow as attacked, and one that only went as not', () => {
    expect(wasAttacked({ hits: 1, attacks: 1, gone: 0 })).toBe(true);
    expect(wasAttacked({ hits: 0, attacks: 1, gone: 1 })).toBe(true);
    expect(wasAttacked({ hits: 0, attacks: 0, gone: 1 })).toBe(false);
    expect(wasAttacked({ hits: 0, attacks: 1, gone: 0 })).toBe(false);
  });

  it('jumps nowhere when the character already stands on the spot', () => {
    const spot = '@teleloc 0xAAB10027 [96 144 126] 1 0 0 0';
    expect(onSpot({ cell: 0xAAB10027, x: 96.5, y: 143 }, spot)).toBe(true);
    // Another cell of the same landblock is still this spot; three metres off, or another landblock, is not.
    expect(onSpot({ cell: 0xAAB10026, x: 96, y: 143 }, spot)).toBe(true);
    expect(onSpot({ cell: 0xAAB10026, x: 96, y: 141 }, spot)).toBe(false);
    expect(onSpot({ cell: 0xAAB10027, x: 93, y: 144 }, spot)).toBe(false);
    expect(onSpot({ cell: 0xAAB20027, x: 96, y: 144 }, spot)).toBe(false);
    expect(onSpot({ cell: 0xAAB10027, x: 96, y: 144 }, '@telepoi Holtburg')).toBe(false);
  });

  it('tries the ways back in turn, and says which did and after how long', async () => {
    let t = 0;
    const order: string[] = [];
    const arm = (name: string, hit: boolean): [string, () => Promise<boolean>] => [name, async () => { order.push(name); t += 10; return hit; }];
    expect(await firstBack([arm('a', false), arm('b', true), arm('c', true)], () => t)).toEqual({ by: 'b', afterMs: 20, tried: ['a', 'b'] });
    expect(order).toEqual(['a', 'b']);
    expect(await firstBack([arm('a', false)], () => t)).toEqual({ by: null, afterMs: 10, tried: ['a'] });
  });

  it('fails a run for no step that is only recorded', () => {
    expect([exitCode([{ verdict: 'RECORDED' }], false), exitCode([{ verdict: 'RECORDED' }, { verdict: 'FAIL' }], false)]).toEqual([0, 1]);
  });
});
