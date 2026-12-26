/** DreamWeave Kill Tasks: the pure model that decides what the window shows. Made-up tasks only. */
import { describe, expect, it, vi } from 'vitest';
import { KT_FILLED_MS, KT_FOLD_SEC, KT_ROWS, KT_UNDO_MS, KillTasksModel, type KtView } from '../packages/renderer/src/dreamweave/quests/killTasksModel.js';
import type { KillTaskRow } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { KT_NOW, full, ktRig, ktRow } from './_harness/killTasks.js';

const names = (rows: { id: string }[]) => rows.map((r) => r.id);

/** A store, a model and the two clocks moving together. */
function rig(behindSec = 0) {
  const r = ktRig(behindSec);
  const model = new KillTasksModel();
  const hiddenSaves: string[][] = [];
  const hiddenIds = () => model.hidden().map((h) => h.id);
  model.onHiddenChanged = (hidden) => hiddenSaves.push(hidden.map((h) => h.id));
  return {
    ...r, model, hiddenSaves, hiddenIds,
    view: (cap?: number): KtView => model.view(r.store, r.clock.ms, cap),
    pass: (ms: number) => { r.clock.ms += ms; },
    hide: (id: string) => model.hide(id, r.clock.ms),
  };
}
/** A task credited `ago` seconds ago: the smaller, the newer. */
const at = (id: string, ago: number, over: Partial<KillTaskRow> = {}) => ktRow(id, { touchedAtUnix: KT_NOW - ago, ...over });
/** Five in progress (A newest, E oldest) plus F, which has no slot. */
const six = () => [at('A', 10), at('B', 20), at('C', 30), at('D', 40), at('E', 50), at('F', 60)];

describe('kill tasks model: slots', () => {
  it('uses the agreed numbers', () => {
    expect([KT_ROWS, KT_FILLED_MS, KT_UNDO_MS, KT_FOLD_SEC]).toEqual([5, 5000, 6000, 604800]);
  });

  it('fills from the first list by the newest credit', () => {
    const r = rig();
    r.list(at('F', 60), at('C', 30), at('A', 10), at('E', 50), at('B', 20), at('D', 40));
    const v = r.view();
    expect(v.visible).toBe(true);
    expect(names(v.active)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(names(v.more!.active)).toEqual(['F']);
  });

  it('a shown row never moves on a kill', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.change(at('D', 0));
    expect(names(r.view().active)).toEqual(['A', 'B', 'C', 'D', 'E']);
  });

  it('a task credited while it has no slot goes in at the top and replaces the one touched longest ago', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.change(at('C', 100)); // C is now the oldest, and sits in the middle
    r.view();
    r.change(at('F', 0));
    const v = r.view();
    expect(names(v.active)).toEqual(['F', 'A', 'B', 'D', 'E']);
    expect(names(v.more!.active)).toEqual(['C']);
  });

  it('a newly taken task goes in at the top, and one asked for with Track reads Not taken yet', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20));
    r.view();
    r.change(at('N', 0));
    expect(names(r.view().active)).toEqual(['N', 'A', 'B']);
    r.change(ktRow('T', { state: 'notTaken', touchedAtUnix: 0 }));
    const v = r.view();
    expect(names(v.active)).toEqual(['T', 'N', 'A', 'B']);
    expect(v.active[0]).toMatchObject({ tone: 'notTaken', count: '', fraction: 0, sub: '', text: 'Not taken yet. Talk to the NPC to start the count:' });
  });

  it('one kill that credits three tasks brings all three in, newest first', () => {
    const r = rig();
    r.list(...six(), at('G', 70), at('H', 80));
    r.view();
    r.change(at('F', 0), at('G', 0), at('H', 0));
    expect(names(r.view().active)).toEqual(['F', 'G', 'H', 'A', 'B']);
  });

  it('a free slot is taken at the bottom by the newest one waiting', () => {
    const r = rig();
    r.list(...six(), at('G', 55));
    r.view();
    r.change(ktRow('B', { state: 'gone' }));
    expect(names(r.view().active)).toEqual(['A', 'C', 'D', 'E', 'G']);
  });

  it('a new list keeps the order of the rows that still qualify, and nothing turns gold', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.change(at('F', 0));
    expect(names(r.view().active)).toEqual(['F', 'A', 'B', 'C', 'D']);
    r.store.clear(); // the connection dropped
    expect(r.view().visible).toBe(false);
    r.pass(30000);
    r.list(at('A', 0), at('B', 20), at('C', 30, full()), at('D', 40), at('E', 50), at('F', 5));
    const v = r.view();
    expect(names(v.active)).toEqual(['F', 'A', 'B', 'D', 'E']);
    expect(v.active.every((x) => x.tone === 'normal')).toBe(true);
    expect(names(v.ready.rows)).toEqual(['C']);
  });

  it('follows the row cap: a smaller window keeps the newest, a bigger one fills at the bottom', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.change(at('A', 200));
    expect(names(r.view(3).active)).toEqual(['B', 'C', 'D']);
    expect(names(r.view(0).active)).toEqual(['B']);
    expect(names(r.view(6).active)).toEqual(['B', 'C', 'D', 'E', 'F', 'A']);
  });
});

describe('kill tasks model: filling and turning in', () => {
  it('a filled row stays gold in its slot for 5 seconds, then moves to the ready line', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.change(at('B', 0, full()));
    let v = r.view();
    expect(names(v.active)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(v.active[1]).toMatchObject({ tone: 'filled', count: '50 / 50', fraction: 1 });
    expect(v.ready.count).toBe(0);
    r.pass(4999);
    expect(r.view().active[1]).toMatchObject({ id: 'B', tone: 'filled' });
    r.pass(1);
    v = r.view();
    expect(names(v.active)).toEqual(['A', 'C', 'D', 'E', 'F']);
    expect(names(v.ready.rows)).toEqual(['B']);
  });

  it('a filled row turned in inside the 5 seconds leaves at once', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20));
    r.view();
    r.change(at('B', 0, full()));
    r.view();
    r.change(at('B', 0, { state: 'turnedIn' }));
    const v = r.view();
    expect(names(v.active)).toEqual(['A']);
    expect(names(v.turnedIn)).toEqual(['B']);
  });

  it('the owner example: 8 taken, 5 full', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20), at('C', 30), at('D', 40, full()), at('E', 50, full()), at('F', 60, full()), at('G', 70, full()), at('H', 80, full()));
    const v = r.view();
    expect(names(v.active)).toEqual(['A', 'B', 'C']);
    expect(v.ready).toMatchObject({ count: 5, label: '5 ready to turn in', open: false, toggles: true });
    expect(names(v.ready.rows)).toEqual(['D', 'E', 'F', 'G', 'H']);
    expect(v.turnedIn).toEqual([]);
    expect(v.more).toBeNull();
    expect(v.undo).toBeNull();
  });

  it('lists the most recently filled first, by when the client saw it, else by the last credit', () => {
    const r = rig();
    r.list(at('A', 10), at('Old', 900, full()), at('New', 100, full()));
    expect(names(r.view().ready.rows)).toEqual(['New', 'Old']);
    r.change(at('A', 500, full())); // filled now, though its credit reads older
    r.view();
    r.pass(KT_FILLED_MS);
    expect(names(r.view().ready.rows)).toEqual(['A', 'New', 'Old']);
  });

  it('one ready task needs no click', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20, full()));
    const v = r.view();
    expect(v.ready).toMatchObject({ count: 1, label: 'Ready to turn in', toggles: false, open: true });
    r.model.toggleReady();
    expect(r.view().ready.open).toBe(true);
  });

  it('opens itself only with nothing in progress, keeps the choice, and forgets it at zero', () => {
    const r = rig();
    r.list(at('A', 10, full()), at('B', 20, full()));
    expect(r.view().ready.open).toBe(true);
    r.model.toggleReady();
    expect(r.view().ready.open).toBe(false);
    r.change(at('C', 0));
    expect(r.view().ready.open).toBe(false);
    r.model.toggleReady();
    expect(r.view().ready.open).toBe(true);
    r.change(ktRow('A', { state: 'gone' }), ktRow('B', { state: 'gone' }));
    expect(r.view().ready).toMatchObject({ count: 0, open: false, toggles: false });
    r.change(at('D', 0, full()), at('E', 0, full()));
    expect(r.view().ready.open).toBe(false); // C is in progress, so the forgotten "open" does not come back
  });

  it('writes the turned in note from the server timer', () => {
    const r = rig(5 * 3600);
    r.list(ktRow('A', { state: 'turnedIn', turnedInAtUnix: KT_NOW - 5, availableAtUnix: KT_NOW + 20 * 3600 }), ktRow('B', { state: 'turnedIn', turnedInAtUnix: KT_NOW - 9 }));
    expect(r.view().turnedIn.map((x) => [x.id, x.tone, x.note])).toEqual([['A', 'turnedIn', 'Turned in, again in 20h'], ['B', 'turnedIn', 'Turned in']]);
  });
});

describe('kill tasks model: the rest', () => {
  it('puts waiting tasks and timers under one line', () => {
    const r = rig();
    r.list(...six(), at('G', 70), at('H', 80),
      ktRow('Later', { state: 'onCooldown', availableAtUnix: KT_NOW + 20 * 3600 }), ktRow('Sooner', { state: 'onCooldown', availableAtUnix: KT_NOW + 3600 }),
      ktRow('Back', { state: 'readyAgain', availableAtUnix: KT_NOW - 3600 }));
    const v = r.view();
    expect(v.more!.label).toBe('3 more, 1 ready to take again, 2 timers');
    expect(v.more!.open).toBe(false);
    expect(v.more!.againLabel).toBe('1 ready to take again');
    expect(v.more!.again.map((t) => [t.id, t.note])).toEqual([['Back', 'Ready again']]);
    expect(v.more!.timers.map((t) => [t.id, t.note])).toEqual([['Sooner', '1h left'], ['Later', '20h left']]);
    r.model.toggleMore();
    expect(r.view().more!.open).toBe(true);
  });

  it('words the line for one timer and for tasks only', () => {
    const r = rig();
    r.list(ktRow('A', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200 }));
    expect(r.view().more!.label).toBe('1 timer');
    const s = rig();
    s.list(...six(), at('G', 70), at('H', 80));
    expect(s.view().more!.label).toBe('3 more');
    const t = rig();
    t.list(at('A', 1));
    expect(t.view().more).toBeNull();
  });

  it('gives no slot to a task untouched for 7 days by the server clock, whatever the PC clock says', () => {
    for (const behind of [0, 10 * 3600, -10 * 3600]) {
      const r = rig(behind);
      r.list(at('Fresh', KT_FOLD_SEC - 2), at('Old', KT_FOLD_SEC), at('Unknown', 0, { touchedAtUnix: 0 }));
      const v = r.view();
      expect(names(v.active), `${behind}`).toEqual(['Fresh', 'Unknown']);
      expect(names(v.more!.active), `${behind}`).toEqual(['Old']);
    }
  });

  it('counts the server clock, not the PC clock, on the timers', () => {
    const r = rig(3 * 3600);
    r.list(ktRow('A', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200 }));
    expect(r.view().more!.timers[0].note).toBe('2h left');
    r.pass(3600 * 1000);
    expect(r.view().more!.timers[0].note).toBe('1h left');
  });
});

describe('kill tasks model: hiding', () => {
  const setup = () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.hide('B');
    return r;
  };

  it('takes the row out, fills the slot and offers Undo for 6 seconds', () => {
    const r = setup();
    let v = r.view();
    expect(names(v.active)).toEqual(['A', 'C', 'D', 'E', 'F']);
    expect(v.undo).toEqual({ id: 'B', name: 'Hunt B', part: 'active', index: 1 });
    expect(v.more!.hidden).toEqual([{ id: 'B', name: 'Hunt B', count: '10 / 50' }]);
    expect(v.more!.label).toBe('1 more');
    expect(r.hiddenIds()).toEqual(['B']);
    expect(r.hiddenSaves).toEqual([['B']]);
    r.pass(5999);
    expect(r.view().undo).not.toBeNull();
    r.pass(1);
    v = r.view();
    expect(v.undo).toBeNull();
    expect(names(v.more!.hidden)).toEqual(['B']);
  });

  it('a kill does not bring it back, and a full count leaves it under hidden', () => {
    const r = setup();
    r.view();
    r.change(at('B', 0, { counters: [{ have: 11, need: 50, label: 'Sample Beast' }] }));
    expect(names(r.view().active)).not.toContain('B');
    r.change(at('B', 0, full()));
    const v = r.view();
    expect(names(v.active)).not.toContain('B');
    expect(v.ready.count).toBe(0);
    expect(v.more!.hidden).toEqual([{ id: 'B', name: 'Hunt B', count: '50 / 50' }]);
    expect(r.hiddenIds()).toEqual(['B']);
  });

  it('show puts it back at the top', () => {
    const r = setup();
    r.view();
    r.model.show('B');
    const v = r.view();
    expect(names(v.active)).toEqual(['B', 'A', 'C', 'D', 'E']);
    expect(v.undo).toBeNull();
    expect(r.hiddenIds()).toEqual([]);
    expect(r.hiddenSaves).toEqual([['B'], []]);
  });

  it.each(['turnedIn', 'onCooldown', 'readyAgain', 'notTaken', 'gone'] as const)('forgets the hidden id when the row is %s', (state) => {
    const r = setup();
    r.view();
    r.change(at('B', 0, { state }));
    const v = r.view();
    expect(r.hiddenIds()).toEqual([]);
    expect(r.hiddenSaves).toEqual([['B'], []]);
    expect(v.undo).toBeNull();
  });

  it('forgets the hidden id when a count goes down, and shows the new run at the top', () => {
    const r = setup();
    r.view();
    r.change(at('B', 0, { counters: [{ have: 1, need: 50, label: 'Sample Beast' }] }));
    expect(names(r.view().active)).toEqual(['B', 'A', 'C', 'D', 'E']);
    expect(r.hiddenIds()).toEqual([]);
  });

  it('keeps stored ids over a reconnect and drops the ones the list no longer has', () => {
    const r = rig();
    r.model.setHidden(['B', 'Stale'].map((id) => ({ id, turnedInAtUnix: 0 })));
    expect(r.view().visible).toBe(false);
    expect(r.hiddenIds()).toEqual(['B', 'Stale']); // no list yet: nothing is known to be gone
    r.list(at('A', 10), at('B', 20));
    expect(names(r.view().active)).toEqual(['A']);
    expect(r.hiddenIds()).toEqual(['B']);
  });

  it('ends the choice when the task was turned in since it was hidden, even while away', () => {
    const r = rig();
    r.list(...six().map((x) => ({ ...x, turnedInAtUnix: KT_NOW - 90000 })));
    r.view();
    r.hide('B');
    expect(r.model.hidden()).toEqual([{ id: 'B', turnedInAtUnix: KT_NOW - 90000 }]);
    // Another session: the stored choice, and a list that shows the next run already under way.
    const s = rig();
    s.model.setHidden(r.model.hidden());
    s.list(at('A', 10), at('B', 20, { turnedInAtUnix: KT_NOW - 100 }));
    expect(names(s.view().active)).toEqual(['A', 'B']);
    expect(s.model.hidden()).toEqual([]);
    expect(s.hiddenSaves).toEqual([[]]);
  });

  it('ends the choice on a task never turned in when it was hidden and turned in since', () => {
    const r = rig();
    r.model.setHidden([{ id: 'B', turnedInAtUnix: 0 }]);
    r.list(at('A', 10), at('B', 20, { turnedInAtUnix: KT_NOW - 100 }));
    expect(names(r.view().active)).toEqual(['A', 'B']);
    expect(r.model.hidden()).toEqual([]);
    expect(r.hiddenSaves).toEqual([[]]);
  });

  it('a turn-in time of 0 now, or the same one, changes nothing', () => {
    for (const [stored, shown] of [[0, 0], [KT_NOW - 100, 0], [KT_NOW - 100, KT_NOW - 100]]) {
      const r = rig();
      r.model.setHidden([{ id: 'B', turnedInAtUnix: stored }]);
      r.list(at('A', 10), at('B', 20, { turnedInAtUnix: shown }));
      expect(names(r.view().active), `${stored} ${shown}`).toEqual(['A']);
      expect(r.model.hidden()).toEqual([{ id: 'B', turnedInAtUnix: stored }]);
    }
  });

  it('can hide a Not taken row and show it again', () => {
    const r = rig();
    r.list(at('A', 10));
    r.view();
    r.change(ktRow('T', { state: 'notTaken', touchedAtUnix: 0 }));
    r.view();
    r.hide('T');
    expect(names(r.view().active)).toEqual(['A']);
    expect(names(r.view().more!.hidden)).toEqual(['T']);
    r.model.show('T');
    expect(names(r.view().active)).toEqual(['T', 'A']);
  });

  it('show on a task that takes no slot opens the part of the window that holds it', () => {
    const r = rig();
    r.list(at('A', 10), at('R1', 20, full()), at('R2', 30, full()), ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200 }));
    r.view();
    r.model.show('R1');
    let v = r.view();
    expect([v.ready.open, v.more!.open]).toEqual([true, false]);
    r.model.show('W');
    v = r.view();
    expect(v.more!.open).toBe(true);
    expect(names(v.active)).toEqual(['A']);
  });
});

describe('kill tasks model: the row', () => {
  const one = (over: Partial<KillTaskRow>) => {
    const r = rig();
    r.list(ktRow('X', over));
    return r.view().active[0];
  };
  const two = [{ have: 12, need: 50, label: 'Red Beast' }, { have: 60, need: 50, label: 'Blue Beast' }];

  it('drops the npc from the end of the title and nothing else', () => {
    expect(one({ title: 'Hunt: Sample (Hunter Sample)', npc: 'Hunter Sample' }).name).toBe('Hunt: Sample');
    expect(one({ title: 'Sample Door (Upper)', npc: 'Hunter Sample' }).name).toBe('Sample Door (Upper)');
    expect(one({ title: 'Sample Hunt ()', npc: '' }).name).toBe('Sample Hunt ()');
  });

  it('sums an all-counters task and lists each creature', () => {
    expect(one({ counters: two })).toMatchObject({ count: '62 / 100', fraction: 0.62, sub: 'Red Beast 12/50, Blue Beast 50/50' });
  });

  it('counts the nearest counter of an any-counter task', () => {
    const c = [{ have: 12, need: 50, label: 'Red Beast' }, { have: 9, need: 10, label: 'Blue Beast' }];
    expect(one({ anyCounter: true, counters: c })).toMatchObject({ count: '9 / 10', fraction: 0.9, sub: 'Blue Beast' });
  });

  it('has no second line for one counter or unlabelled counters', () => {
    expect(one({}).sub).toBe('');
    expect(one({ anyCounter: true }).sub).toBe('Sample Beast'); // one creature of several: its name, the count is on the right
    const asked = rig();
    asked.list(ktRow('N', { anyCounter: true, state: 'notTaken' }));
    asked.model.show('N'); // a list alone gives a task not taken no slot
    expect(asked.view().active[0]!.sub).toBe('');
    expect(one({ anyCounter: true, counters: [{ have: 1, need: 5, label: '' }] }).sub).toBe('');
    expect(one({ counters: two.map((c) => ({ ...c, label: '' })) }).sub).toBe('');
    expect(one({ counters: [] })).toMatchObject({ count: '', fraction: 0 });
  });

  it('carries the npc, the directions flag and the step text', () => {
    expect(one({ npc: 'Hunter Sample', directions: false, text: 'Bring the trophy.' })).toMatchObject({ npc: 'Hunter Sample', directions: false, text: 'Bring the trophy.' });
  });
});

describe('kill tasks model: the session', () => {
  it('is not visible without a list or without a row', () => {
    const r = rig();
    expect(r.view().visible).toBe(false);
    r.list();
    expect(r.view().visible).toBe(false);
    r.change(at('A', 0));
    expect(r.view().visible).toBe(true);
  });

  it('returns the same object until something changes', () => {
    const r = rig();
    r.list(...six(), ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 20 * 3600 + 1800 + 30 }));
    const v = r.view();
    expect(r.view()).toBe(v);
    r.pass(16);
    expect(r.view()).toBe(v);
    r.pass(5000); // the countdown text has not changed
    expect(r.view()).toBe(v);
    r.change(at('A', 10)); // the same row again
    expect(r.view()).toBe(v);
    r.pass(3600 * 1000);
    expect(r.view()).not.toBe(v);
    const w = r.view();
    r.model.toggleMore();
    expect(r.view()).not.toBe(w);
  });

  it('shows nothing of the last character after a reset', () => {
    const r = rig();
    r.list(at('A', 10), at('B', 20), at('R1', 30, full()), at('R2', 40, full()));
    r.view();
    r.model.toggleReady();
    r.model.toggleMore();
    r.hide('B');
    r.view();
    r.hiddenSaves.length = 0;
    r.model.reset();
    expect(r.hiddenSaves).toEqual([]); // the last character's stored ids are not overwritten
    expect(r.hiddenIds()).toEqual([]);
    r.store.clear();
    r.list(at('B', 20), at('A', 30), at('R1', 30, full()), at('R2', 40, full()));
    const v = r.view();
    expect(names(v.active)).toEqual(['B', 'A']);
    expect(v.undo).toBeNull();
    expect(v.ready.open).toBe(false);
    expect(v.more).toBeNull();
  });
});

describe('kill tasks model: who gets a place', () => {
  const same = () => ['A', 'B', 'C', 'D', 'E', 'F'].map((id) => at(id, 10));

  it('a gold row holds a place outside the count: no row in progress loses its place to it', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.change(at('A', 0, full()), at('F', 0));
    for (const ms of [0, 1000, 1000, 1000, 1999]) {
      r.pass(ms);
      const v = r.view();
      expect(names(v.active), `${ms}`).toEqual(['F', 'A', 'B', 'C', 'D', 'E']);
      expect(v.active[1]!.tone).toBe('filled');
    }
    r.pass(1);
    expect(names(r.view().active)).toEqual(['F', 'B', 'C', 'D', 'E']);
  });

  it('rows credited at the same time do not take each other\'s place', () => {
    const r = rig();
    r.list(...same());
    expect(names(r.view().active)).toEqual(['A', 'B', 'C', 'D', 'E']);
    for (let kill = 1; kill <= 3; kill++) {
      r.pass(1000);
      r.change(...same().map((x) => ({ ...x, touchedAtUnix: KT_NOW + kill, counters: [{ have: 10 + kill, need: 50, label: 'Sample Beast' }] })));
      expect(names(r.view().active), `kill ${kill}`).toEqual(['A', 'B', 'C', 'D', 'E']);
    }
  });

  it('what the player asked for gets a place even when every shown row is newer', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.model.show('F');
    expect(names(r.view().active)).toEqual(['F', 'A', 'B', 'C', 'D']);
  });

  it('Undo gives the row its place back and sends the stand-in back to waiting', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.hide('B');
    expect(names(r.view().active)).toEqual(['A', 'C', 'D', 'E', 'F']);
    r.model.undoHide();
    const v = r.view();
    expect(names(v.active)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(names(v.more!.active)).toEqual(['F']);
    expect(v.undo).toBeNull();
    expect(r.hiddenIds()).toEqual([]);
    expect(r.hiddenSaves).toEqual([['B'], []]);
  });

  it('Undo after a newer credit took the free place puts the row back beside its neighbour and drops the oldest plain row', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.hide('B');
    r.view();
    r.change(at('G', 0));
    expect(names(r.view().active)).toEqual(['G', 'A', 'C', 'D', 'E']);
    r.model.undoHide();
    expect(names(r.view().active)).toEqual(['G', 'A', 'B', 'C', 'D']);
  });

  it('Undo sends the stand-in back even when it is newer than a shown row, unless it was credited while there', () => {
    for (const credited of [false, true]) {
      const r = rig();
      r.list(...six());
      r.view();
      r.store.clear();
      r.list(at('A', 10), at('B', 20), at('C', 30), at('D', 40), at('E', 50), at('F', 45)); // a new list moves nothing
      r.view();
      r.hide('B');
      expect(names(r.view().active)).toEqual(['A', 'C', 'D', 'E', 'F']);
      if (credited) r.change(at('F', 0));
      r.view();
      r.model.undoHide();
      expect(names(r.view().active), `${credited}`).toEqual(credited ? ['A', 'B', 'C', 'D', 'F'] : ['A', 'B', 'C', 'D', 'E']);
    }
  });

  it('Undo never gives the place it brings back to someone else', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.hide('E');
    r.view();
    r.change(at('G', 0));
    expect(names(r.view().active)).toEqual(['G', 'A', 'B', 'C', 'D']);
    r.model.undoHide();
    expect(names(r.view().active)).toEqual(['G', 'A', 'B', 'C', 'E']);
  });

  it('Undo of a row that was waiting leaves the shown rows alone; of a gold row it is gold again', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.hide('F');
    r.view();
    r.model.undoHide();
    expect(names(r.view().active)).toEqual(['A', 'B', 'C', 'D', 'E']);
    r.change(at('B', 0, full()));
    r.view();
    r.hide('B');
    r.view();
    r.pass(1000);
    r.model.undoHide();
    const v = r.view();
    expect(names(v.active)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(v.active[1]!.tone).toBe('filled');
    r.pass(KT_FILLED_MS - 1000);
    expect(names(r.view().ready.rows)).toEqual(['B']);
  });
});

describe('kill tasks model: a hidden choice lasts', () => {
  it('outlives an empty list', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.hide('B');
    r.view();
    r.list();
    r.view();
    r.pass(1000);
    r.view();
    r.list(...six());
    expect(names(r.view().active)).not.toContain('B');
    expect(r.hiddenIds()).toEqual(['B']);
  });

  it('on a row with no guide outlives a new list that lacks it, but not a change that drops it', () => {
    const r = rig();
    r.list(at('A', 10), at('#s', 20));
    r.view();
    r.hide('#s');
    r.view();
    r.store.clear();
    r.view();
    r.list(at('A', 10));
    r.view();
    r.change(at('#s', 0));
    expect(names(r.view().active)).toEqual(['A']);
    expect(r.hiddenIds()).toEqual(['#s']);
    r.change(ktRow('#s', { state: 'gone' }));
    r.view();
    expect(r.hiddenIds()).toEqual([]);
  });
});

describe('kill tasks: idle frames and broken lists', () => {
  it('a frame with no list reads nothing from the clock', () => {
    const r = rig();
    let reads = 0;
    const source = { rows: r.store.rows, supported: false, listEpoch: 0, serverNowUnix: () => { reads++; return KT_NOW; } };
    for (let i = 0; i < 3; i++) expect(r.model.view(source, i * 16).visible).toBe(false);
    expect(reads).toBe(0);
  });

  it('a frame with nothing changed builds no list to compare', () => {
    const r = rig();
    r.list(...six());
    const v = r.view();
    const every = vi.spyOn(Array.prototype, 'every');
    const again = r.view();
    const calls = every.mock.calls.length;
    every.mockRestore();
    expect(again).toBe(v);
    expect(calls).toBe(0);
  });

  it('parts stamped at different times are not one list', () => {
    const r = rig();
    r.part(0, 2, at('A', 10));
    r.pass(5000);
    r.part(1, 2, at('B', 20));
    expect(r.store.supported).toBe(false);
    r.part(0, 2, at('A', 10));
    r.part(1, 2, at('B', 20));
    expect([...r.store.rows.keys()]).toEqual(['A', 'B']);
  });
});

describe('kill tasks model: the row a route runs to', () => {
  /** A to E in progress, and T asked for with Track: T, then the four newest. */
  const tracked = () => {
    const r = rig();
    r.list(...six().slice(0, 5), ktRow('T', { state: 'notTaken', touchedAtUnix: 0 }));
    r.view();
    r.model.show('T');
    expect(names(r.view().active)).toEqual(['T', 'A', 'B', 'C', 'D']);
    return r;
  };

  it('holds a place outside the count until the route ends', () => {
    const r = tracked();
    r.model.holdFor('T');
    r.change(at('F', 0));
    expect(names(r.view().active)).toEqual(['F', 'T', 'A', 'B', 'C', 'D']);
    expect(names(r.view(1).active)).toEqual(['F', 'T']);
    r.view(6);
    r.model.holdFor(null);
    expect(names(r.view().active)).toEqual(['F', 'A', 'B', 'C', 'D']);
    expect(names(r.view().more!.active)).toContain('T');
  });

  it('under "more" it stays there, and nothing moves when its route starts or ends', () => {
    const r = tracked();
    r.change(at('F', 0));
    const before = names(r.view().active);
    expect(names(r.view().more!.active)).toContain('T');
    for (const id of ['T', null]) {
      r.model.holdFor(id);
      expect(names(r.view().active), `${id}`).toEqual(before);
      expect(names(r.view().more!.active), `${id}`).toContain('T');
    }
    r.model.holdFor('T');
    r.change(at('G', -1));
    expect(names(r.view().active)).toEqual(['G', ...before.slice(0, 4)]);
    expect(names(r.view().more!.active)).toContain('T');
  });

  it('costs no rebuild while the route is the same, none included', () => {
    const r = tracked();
    let reads = 0;
    const source = { get rows() { return r.store.rows; }, supported: true, get listEpoch() { return r.store.listEpoch; }, serverNowUnix: () => { reads++; return KT_NOW; } };
    for (const id of [null, 'T']) {
      r.model.holdFor(id);
      r.model.view(source, r.clock.ms);
      reads = 0;
      r.model.holdFor(id);
      r.model.view(source, r.clock.ms);
      expect(reads, `${id}`).toBe(1);
    }
  });
});

describe('kill tasks model: Undo with room for both', () => {
  it('leaves the stand-in where it is when two rows have left since the x', () => {
    const r = rig();
    r.list(...six(), at('G', 70));
    r.view();
    r.hide('C');
    expect(names(r.view().active)).toEqual(['A', 'B', 'D', 'E', 'F']);
    r.change(ktRow('D', { state: 'gone' }));
    r.view();
    r.change(ktRow('E', { state: 'gone' }));
    expect(names(r.view().active)).toEqual(['A', 'B', 'F', 'G']);
    r.model.undoHide();
    expect(names(r.view().active)).toEqual(['A', 'B', 'F', 'G', 'C']);
  });
});

describe('kill tasks model: a task that has to be taken from its NPC', () => {
  const NEW_COUNT = 'Talk to the NPC to start a new count:';
  const NEVER_TAKEN = 'Not taken yet. Talk to the NPC to start the count:';
  const NOBODY = 'Talk to the quest giver to start a new count.';
  const again = (id: string, over: Partial<KillTaskRow> = {}) => ktRow(id, { state: 'readyAgain', availableAtUnix: KT_NOW - 60, ...over });
  const untaken = (id: string, over: Partial<KillTaskRow> = {}) => ktRow(id, { state: 'notTaken', touchedAtUnix: 0, ...over });
  const show = (row: KillTaskRow) => {
    const r = rig();
    r.list();
    r.view();
    r.change(row);
    return r.view();
  };

  it('says to talk to the NPC, before the NPC is named', () => {
    expect(show(again('R')).more!.again[0]!.say).toBe(NEW_COUNT);
    expect(show(untaken('N')).active[0]!.text).toBe(NEVER_TAKEN);
  });

  it('with no NPC name a task never taken says so, then the server\'s own words or who to see', () => {
    const own = 'Speak with the collector.';
    expect(show(untaken('N', { npc: '', text: own })).active[0]!.text).toBe(`Not taken yet. ${own}`);
    expect(show(untaken('N', { npc: '' })).active[0]!.text).toBe('Not taken yet. Talk to the quest giver to start the count.');
  });

  it('with no NPC name a ready-again task shows its note, then the server\'s own words or who to see', () => {
    const own = 'Speak with the collector again.';
    const withOwn = show(again('R', { npc: '', text: own })).more!.again[0]!;
    expect([withOwn.note, withOwn.say]).toEqual(['Ready again', own]);
    const without = show(again('R', { npc: '' })).more!.again[0]!;
    expect([without.note, without.say]).toEqual(['Ready again', NOBODY]);
  });

  it('counts the ready-again tasks apart from the timers, and leaves out what there is none of', () => {
    const r = rig();
    r.list(again('R'), again('S'));
    expect(r.view().more!.label).toBe('2 ready to take again');
    expect(r.view().more!.timers).toEqual([]);
    const s = rig();
    s.list(ktRow('W', { state: 'onCooldown', availableAtUnix: KT_NOW + 7200 }));
    expect([s.view().more!.label, s.view().more!.againLabel]).toEqual(['1 timer', '']);
  });
});

describe('kill tasks model: where the Undo line goes', () => {
  const where = (v: KtView) => [v.undo!.part, v.undo!.index];

  it('where the hidden row was, among its neighbours', () => {
    for (const [id, index] of [['A', 0], ['C', 2], ['E', 4]] as const) {
      const r = rig();
      r.list(...six());
      r.view();
      r.hide(id);
      expect(where(r.view()), id).toEqual(['active', index]);
    }
  });

  it('moves with its neighbours when a newer credit goes in at the top', () => {
    const r = rig();
    r.list(...six().slice(0, 4), at('G', 100));
    r.view();
    r.hide('C');
    r.view();
    r.change(at('N', 0));
    const v = r.view();
    expect(names(v.active)).toEqual(['N', 'A', 'B', 'D', 'G']);
    expect(where(v)).toEqual(['active', 3]);
  });

  it('under "more" in its place there, and at the top once that part is closed', () => {
    const r = rig();
    r.list(...six(), at('G', 70), at('H', 80));
    r.view();
    r.model.toggleMore();
    expect(names(r.view().more!.active)).toEqual(['F', 'G', 'H']);
    r.hide('G');
    expect(where(r.view())).toEqual(['more', 1]);
    r.model.toggleMore();
    expect(where(r.view())).toEqual(['active', 0]);
  });

  it('at the top when everything round it has gone', () => {
    const r = rig();
    r.list(...six());
    r.view();
    r.hide('C');
    r.view();
    r.store.clear();
    r.view();
    r.list(at('C', 30), at('X', 1), at('Y', 2));
    expect(where(r.view())).toEqual(['active', 0]);
  });
});
