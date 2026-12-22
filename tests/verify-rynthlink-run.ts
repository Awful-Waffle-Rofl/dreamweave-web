import { describe, expect, it } from 'vitest';
import { copiedObjects, firstBack, onSpot, parseBuild, parseStarted, treeState, jumpsSinceMade, standingAttack, standingVerdict, stoodThroughSwitchVerdict } from '../tools/lib/rynthlink-run-lib.js';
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

  // 0x11 and 0x12 stand; 0x99 is some other creature; 0xc0 is the corpse of the character's own kill.
  const base = { ids: [0x11, 0x12], from: 100, copied: [] as Array<{ t: number; op: number; id: number }>, ownCorpses: [] as number[], asked: [] as Array<{ t: number; target: number }>, struck: [] as Array<{ t: number; target: number }> };
  const aim = (target: number, t = 200): Array<{ t: number; target: number }> => [{ t, target }];
  const died = (id: number, corpseAt = 301): Array<{ t: number; op: number; id: number }> => [{ t: corpseAt, op: 0xf745, id: 0xc0 }, { t: 300, op: 0xf747, id }];

  it('counts a hit only while the swing is at one of the standing creatures', () => {
    expect(standingAttack({ ...base, asked: aim(0x11), struck: aim(0x11) })).toEqual({ attacked: true, asked: [0x11], hit: [0x11], killed: [] });
    expect(standingAttack({ ...base, asked: aim(0x99), struck: aim(0x99) }).attacked).toBe(false);
    expect(standingAttack({ ...base, asked: aim(0x11, 50), struck: aim(0x11, 50) }).attacked).toBe(false);
  });

  it('counts a creature that died at one blow only with a swing at it and its corpse, the character\'s own', () => {
    const kill = { ...base, asked: aim(0x12), copied: died(0x12), ownCorpses: [0xc0] };
    expect(standingAttack(kill)).toEqual({ attacked: true, asked: [0x12], hit: [], killed: [0x12] });
    expect(standingAttack({ ...kill, ownCorpses: [] }).attacked).toBe(false);
    expect(standingAttack({ ...kill, asked: aim(0x99) }).attacked).toBe(false);
    expect(standingAttack({ ...kill, copied: died(0x99) }).attacked).toBe(false);
    // A corpse from another moment is not this creature's.
    expect(standingAttack({ ...kill, copied: died(0x12, 9000) }).attacked).toBe(false);
    expect(standingAttack({ ...kill, from: 400 }).attacked).toBe(false);
    // Gone before the case began, however it is aimed at since.
    expect(standingAttack({ ...kill, from: 150, copied: [{ t: 120, op: 0xf745, id: 0xc0 }, { t: 120, op: 0xf747, id: 0x12 }] }).attacked).toBe(false);
  });

  it('counts the teleports after the creatures were made, and none before', () => {
    const copied = [{ t: 10, op: 0xf751, id: 0 }, { t: 20, op: 0xf745, id: 0x11 }, { t: 30, op: 0xf745, id: 0x99 }];
    expect(jumpsSinceMade(copied, [0x11])).toBe(0);
    expect(jumpsSinceMade([...copied, { t: 25, op: 0xf751, id: 0 }], [0x11])).toBe(1);
    // Never told of them: every teleport since the case began.
    expect(jumpsSinceMade(copied, [0x12], 5)).toBe(1);
  });

  it('skips a case with a jump after its creatures were made, whatever came of it', () => {
    const v = { stood: 2, attacked: true, jumps: 0 };
    expect([standingVerdict(v), standingVerdict({ ...v, attacked: false }), standingVerdict({ ...v, stood: 0 })]).toEqual(['PASS', 'FAIL', 'FAIL']);
    expect([standingVerdict({ ...v, jumps: 1 }), standingVerdict({ ...v, attacked: false, jumps: 1 })]).toEqual(['SKIPPED', 'SKIPPED']);
  });

  it('passes dummies that stood through the switch only with the link open before it and both flips changing it', () => {
    const v = { openBefore: 1, offAnswer: 'changed', onAnswer: 'changed', closedMs: 1, stood: 2, attacked: true, jumps: 0 };
    expect(stoodThroughSwitchVerdict(v)).toBe('PASS');
    for (const bad of [{ openBefore: 0 }, { offAnswer: 'already' }, { onAnswer: null }, { closedMs: null }, { attacked: false }, { stood: 0 }]) {
      expect(stoodThroughSwitchVerdict({ ...v, ...bad })).toBe('FAIL');
    }
    expect(stoodThroughSwitchVerdict({ ...v, jumps: 1 })).toBe('SKIPPED');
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
