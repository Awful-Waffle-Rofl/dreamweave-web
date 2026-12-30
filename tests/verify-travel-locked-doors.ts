/**
 * The locked-door ladder of the shared walker (AgentApi.walkTo, doorUnlock.ts), against a fake of ACE's lock rules (Lock.cs UnlockerHelper):
 * keys first (each answered before the next), then lockpicks (trained, bounded), a lever-only door named, and otherwise the walk ends at once
 * saying what is missing. Strict playtest 2026-12-17 (TrainingAcademy): the key and the door's own Use went out in one tick, ACE cancelled the
 * key's (StopExistingMoveToChains), and the client recorded "the key doesn't fit" which the server never said.
 *
 * The fake server answers each use 1.5 s after it is sent (the server first walks you to the door) and, like ACE, CANCELS a use still under
 * way when the next use arrives. Every test reads the order the fake saw (`log`), so a test cannot pass without the ladder having sent each try
 * and waited for its answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';

const inBand = (v: number, c: number, half: number): boolean => Math.abs(v - c) < half;
const DOOR = 0x8000004e;
const ITEM_KEY = 0x4000;
const FLAG_LOCKPICK = 0x20000;

interface Unlocker { guid: number; name: string; kind: 'key' | 'pick'; code?: string; uses?: number; /** A key at Structure 0: ACE answers UseDone YouCannotUseThatItem (Key.cs). */ spent?: boolean; /** A pick that arrives without the Lockpick object flag. */ noFlag?: boolean }
interface LockWorld {
  /** The door's lock code; null: no key opens it (a door with LockCode ""). */
  lockCode: string | null;
  /** Whether a pick can open it (ResistLockpick below 9999). */
  pickable: boolean;
  /** Each pick try's roll, in order (true: the lock gives). */
  rolls?: boolean[];
  /** Lockpick trained (the skill list says so, and the server answers likewise). */
  trained?: boolean;
  /** After the first unlock, the door locks itself again before the walk's Use arrives (Door.Reset). */
  relockOnce?: boolean;
  /** How long the server takes to answer a use (ms; default 1500). */
  answerMs?: number;
  /** The client is busy (a use in flight) from the send to the answer, like the real client between a use and its UseDone. */
  busyInFlight?: boolean;
  /** The server words no answer at all (a server that does not say; AC1999). */
  mute?: boolean;
  /** The pack, in order (decoys included). */
  pack: Array<Unlocker | AgentItem>;
}

describe('the locked-door ladder (keys, lockpicks, lever-only, nothing)', () => {
  let host: FakeHost;
  let api: AgentApi;
  let log: string[];
  let lines: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    log = [];
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  const name = (g: number): string => host.inv.find((i) => i.guid === g)?.name ?? `#${g.toString(16)}`;

  /** A 7 m box round the goal with one doorway (west wall) holding a locked door, ACE's lock rules behind it. */
  function lockedRoom(w: LockWorld): { door: ReturnType<FakeHost['add']>; state: { locked: boolean; open: boolean; unlocks: number }; give: (u: Unlocker) => void } {
    const state = { locked: true, open: false, unlocks: 0 };
    let relockPending = false;
    let inFlight: ReturnType<typeof setTimeout> | null = null;
    host.wall = (x, y) => {
      const onWall = (inBand(x, 76.5, 0.4) || inBand(x, 83.5, 0.4)) && y > 36.1 && y < 43.9 || (inBand(y, 36.5, 0.4) || inBand(y, 43.5, 0.4)) && x > 76.1 && x < 83.9;
      return onWall && !(inBand(x, 76.5, 0.5) && y > 39.4 && y < 40.6 && state.open);
    };
    host.me.x = 70; host.me.y = 40;
    const door = host.add({ guid: DOOR, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, x: 75.8, y: 40 });
    host.add({ guid: 0x8000004f, name: 'Straw Drudge', itemType: 0x10, cell: 0xa9b40105, x: 80, y: 40 });
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, opts?: { closed?: unknown[] }) =>
      (opts?.closed?.length ? null : [{ x: 76.5, y: 40, z: 94 }, to])) as typeof host.route;
    for (const i of w.pack) {
      const u = i as Unlocker;
      host.inv.push('kind' in u
        ? { guid: u.guid, name: u.name, where: 'pack', itemType: ITEM_KEY, ...(u.kind === 'pick' && !u.noFlag ? { objectDescFlags: FLAG_LOCKPICK } : {}) }
        : (i as AgentItem));
    }
    if (w.trained !== undefined) host.skillList = () => [{ id: 23, name: 'Lockpick', training: w.trained ? 'trained' : 'untrained', base: 100, buffed: 100 }];
    const unlockers = new Map(w.pack.filter((i): i is Unlocker => 'kind' in i).map((u) => [u.guid, { ...u }]));
    const answer = (text: string, code?: number, codeName?: string): void => {
      log.push(`answer: ${text}`);
      api.pushChat(text);
      if (code !== undefined) api.pushUseDone(code, codeName ?? 'WeenieError', text);
    };
    const usesLeft = (u: Unlocker, what: 'key' | 'lockpicks'): string => {
      if (u.uses === undefined) return '';
      u.uses--;
      if (u.uses <= 0) { host.inv.splice(host.inv.findIndex((i) => i.guid === u.guid), 1); return `\nYour ${what} ${what === 'key' ? 'is' : 'are'} used up.`; }
      return `\nYour ${what} ${what === 'key' ? 'has' : 'have'} ${u.uses} use${u.uses > 1 ? 's' : ''} left.`;
    };
    // The server's answer to a key or a lockpick used on the door (Lock.cs UnlockerHelper.UseUnlocker / LockHelper.Unlock).
    const decide = (u: Unlocker): void => {
      if (state.open) return answer("You can't lock or unlock what is open!", 0x4b1, 'YouCannotLockWhatIsOpen');
      if (u.spent) return answer('You cannot use that item!', 0x58d, 'YouCannotUseThatItem');
      if (u.kind === 'key') {
        if (w.lockCode === null) return answer("You can't lock or unlock that!", 0x4b0, 'YouCannotLockOrUnlockThat');
        if (u.code !== w.lockCode) return answer("The key doesn't fit this lock.", 0x4b2, 'KeyDoesntFitThisLock');
        if (!state.locked) return answer('The lock is already unlocked.', 0x4af, 'LockAlreadyUnlocked');
        state.locked = false; state.unlocks++; relockPending = !!w.relockOnce && state.unlocks === 1;
        return answer(`The Door has been unlocked.${usesLeft(u, 'key')}`);
      }
      if (!w.trained) return answer("You aren't trained in lockpicking!", 0x4b4, 'YouArentTrainedInLockpicking');
      if (!w.pickable) return answer("You can't lock or unlock that!", 0x4b0, 'YouCannotLockOrUnlockThat');
      if ((w.rolls ?? []).shift()) {
        state.locked = false; state.unlocks++;
        return answer(`You have successfully picked the lock!  It is now unlocked.\n ${usesLeft(u, 'lockpicks')}`);
      }
      return answer(`You have failed to pick the lock.  It is still locked.  ${usesLeft(u, 'lockpicks')}`);
    };
    if (w.busyInFlight) host.busy = () => inFlight !== null;
    const use = host.use;
    host.use = (g: number) => {
      if (g === DOOR) {
        // ACE: any new Use stops the use still walking to its target (StopExistingMoveToChains), and it answers nothing.
        if (inFlight) { clearTimeout(inFlight); inFlight = null; log.push('cancelled the use still under way'); }
        if (relockPending && !state.locked) { state.locked = true; relockPending = false; }
        if (state.locked) { log.push('use door: locked'); api.pushChat('The door is locked!'); }
        else { log.push('use door: opens'); state.open = true; door.physicsState = 0x4; }
      }
      return use(g);
    };
    host.useWithTarget = (src: number, target: number) => {
      host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`);
      if (target !== DOOR) return true;
      const u = unlockers.get(src);
      log.push(`send ${name(src)}`);
      if (inFlight) { clearTimeout(inFlight); inFlight = null; log.push('cancelled the use still under way'); }
      if (!u) { host.sent.push('(not an unlocker)'); return true; }
      inFlight = setTimeout(() => { inFlight = null; if (!w.mute) decide(u); }, w.answerMs ?? 1500);
      return true;
    };
    const give = (u: Unlocker): void => {
      unlockers.set(u.guid, { ...u });
      host.inv.push({ guid: u.guid, name: u.name, where: 'pack', itemType: ITEM_KEY, ...(u.kind === 'pick' ? { objectDescFlags: FLAG_LOCKPICK } : {}) });
    };
    return { door, state, give };
  }

  const walk = async (): Promise<Awaited<ReturnType<AgentApi['walkTo']>>> => {
    const p = api.walkTo('Straw Drudge', { within: 1.5 });
    run(api, host, 150_000);
    return p;
  };
  const sends = (): string[] => host.sent.filter((s) => s.startsWith('usewith'));
  const key = (guid: number, nm: string, code: string, uses?: number): Unlocker => ({ guid, name: nm, kind: 'key', code, ...(uses !== undefined ? { uses } : {}) });
  const pick = (guid: number, nm: string, uses = 10): Unlocker => ({ guid, name: nm, kind: 'pick', uses });
  /** An item that is no key whatever its name says. */
  const decoy = (guid: number, nm: string): AgentItem => ({ guid, name: nm, where: 'pack', itemType: 0x20 });

  it('several keys, the wrong ones first: each key is used on its own and answered before the next; the right one is no "key" by name; the door is opened only after it unlocked', async () => {
    const { state } = lockedRoom({
      lockCode: 'academy', pickable: false,
      pack: [decoy(0x80000041, 'Key Lime Pie'), key(0x80000042, 'Rusty Key', 'cellar'), key(0x80000043, 'Silver Key', 'attic'), key(0x80000044, 'Ring of Entry', 'academy')],
    });
    const r = await walk();
    expect(r.ok, r.message).toBe(true);
    // The path under test ran, in this order, each try after the answer to the one before.
    expect(log.filter((l) => !l.startsWith('cancelled'))).toEqual([
      'use door: locked',
      'send Rusty Key', "answer: The key doesn't fit this lock.",
      'send Silver Key', "answer: The key doesn't fit this lock.",
      'send Ring of Entry', expect.stringMatching(/^answer: The Door has been unlocked\./),
      'use door: opens',
    ]);
    expect(log, 'nothing was cancelled: no use went out while another was under way').not.toContain('cancelled the use still under way');
    expect(sends()).toEqual(['usewith 80000042 8000004e', 'usewith 80000043 8000004e', 'usewith 80000044 8000004e']);
    expect(host.sent.some((s) => s.startsWith('usewith 80000041')), 'the pie was never tried: a name with "key" in it is no key').toBe(false);
    expect(state.open).toBe(true);
  });

  it('a single-use key: it unlocks, is used up, and the door opens (the walk is through)', async () => {
    lockedRoom({ lockCode: 'academy', pickable: false, pack: [key(0x80000044, 'Ring of Entry', 'academy', 1)] });
    const r = await walk();
    expect(r.ok, r.message).toBe(true);
    expect(sends()).toEqual(['usewith 80000044 8000004e']);
    expect(log.some((l) => /Your key is used up/.test(l)), 'the fake used the key up').toBe(true);
    expect(host.inv.some((i) => i.guid === 0x80000044)).toBe(false);
  });

  it('a door that locks itself again before the walk opens it: the ladder runs again and the key that worked goes FIRST (no wrong key re-tried)', async () => {
    lockedRoom({
      lockCode: 'academy', pickable: false, relockOnce: true,
      pack: [key(0x80000042, 'Rusty Key', 'cellar'), key(0x80000044, 'Silver Key', 'academy', 5)],
    });
    const r = await walk();
    expect(r.ok, r.message).toBe(true);
    // First run: the wrong key, then the right one; the door relocked before the Use; second run: the right one first.
    expect(sends()).toEqual(['usewith 80000042 8000004e', 'usewith 80000044 8000004e', 'usewith 80000044 8000004e']);
    expect(log.filter((l) => /^use door/.test(l))).toEqual(['use door: locked', 'use door: locked', 'use door: opens']);
  });

  it('a relocking door whose only key was single-use: the second ladder finds nothing and the walk ends, naming the door and what is missing', async () => {
    lockedRoom({ lockCode: 'academy', pickable: false, relockOnce: true, pack: [key(0x80000044, 'Ring of Entry', 'academy', 1)] });
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(sends()).toEqual(['usewith 80000044 8000004e']);
    expect(r.reason).toMatchObject({ kind: 'locked-door', doors: [{ guid: DOOR }] });
    expect(r.reason?.missing, r.message).toMatch(/no key in your pack/);
  });

  it('no key and no pick: the walk ends AT ONCE (well inside the old 100 s of searching), with a structured reason naming the door and the lack, and nothing is sent', async () => {
    lockedRoom({ lockCode: 'academy', pickable: false, pack: [decoy(0x80000041, 'Key Lime Pie')] });
    const t0 = host.t;
    const p = api.walkTo('Straw Drudge', { within: 1.5 });
    let done = false;
    void p.then(() => { done = true; });
    for (let i = 0; i < 1500 && !done; i++) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
    const r = await p;
    expect(r.ok).toBe(false);
    expect(host.t - t0, 'ended at once, not after minutes of searching').toBeLessThan(30_000);
    expect(sends()).toEqual([]);
    expect(r.reason).toMatchObject({ kind: 'locked-door', doors: [{ guid: DOOR, name: 'Door' }] });
    expect(r.reason?.missing).toMatch(/no key in your pack; no lockpick in your pack/);
    expect(r.message).toMatch(/Door #8000004e/);
    expect(r.message).toMatch(/locked: no key in your pack; no lockpick in your pack/);
  });

  it('only wrong keys and no pick: every key was tried once and answered, none consumed, and the end says which', async () => {
    lockedRoom({ lockCode: 'academy', pickable: true, trained: true, pack: [key(0x80000042, 'Rusty Key', 'cellar', 3), key(0x80000043, 'Silver Key', 'attic', 3)] });
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(sends()).toEqual(['usewith 80000042 8000004e', 'usewith 80000043 8000004e']);
    expect(host.inv.map((i) => i.guid)).toEqual([0x80000042, 0x80000043]); // a wrong key costs nothing (Lock.cs: IncorrectKey consumes nothing)
    expect(r.reason?.missing).toMatch(/no key that fits \(tried Rusty Key, Silver Key/);
    expect(r.reason?.missing).toMatch(/no lockpick in your pack/);
  });

  it('a lock no key opens (no lock code): the first key is refused with "can\'t lock or unlock that" and the other keys are not tried', async () => {
    lockedRoom({ lockCode: null, pickable: false, pack: [key(0x80000042, 'Rusty Key', 'cellar'), key(0x80000043, 'Silver Key', 'attic')] });
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(sends()).toEqual(['usewith 80000042 8000004e']);
    expect(r.reason?.missing).toMatch(/this lock takes no key/);
  });

  it('a lockpick: tried after the keys, each pick answered before the next; picks fail twice, then the lock gives, and the walk goes through', async () => {
    const { state } = lockedRoom({ lockCode: 'academy', pickable: true, trained: true, rolls: [false, false, true], pack: [key(0x80000042, 'Rusty Key', 'cellar'), pick(0x80000050, 'Good Lockpick')] });
    const r = await walk();
    expect(r.ok, r.message).toBe(true);
    expect(sends()).toEqual(['usewith 80000042 8000004e', 'usewith 80000050 8000004e', 'usewith 80000050 8000004e', 'usewith 80000050 8000004e']);
    expect(log.filter((l) => !l.startsWith('cancelled'))).toEqual([
      'use door: locked',
      'send Rusty Key', "answer: The key doesn't fit this lock.",
      'send Good Lockpick', expect.stringMatching(/^answer: You have failed to pick the lock/),
      'send Good Lockpick', expect.stringMatching(/^answer: You have failed to pick the lock/),
      'send Good Lockpick', expect.stringMatching(/^answer: You have successfully picked the lock/),
      'use door: opens',
    ]);
    expect(state.open).toBe(true);
  });

  it('picks that never give are bounded: exactly five tries, each answered, then the walk ends saying the picks failed', async () => {
    lockedRoom({ lockCode: 'academy', pickable: true, trained: true, rolls: [false, false, false, false, false, false, false, false], pack: [pick(0x80000050, 'Good Lockpick', 50)] });
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(sends()).toHaveLength(5);
    expect(r.reason?.missing).toMatch(/5 picks failed and it is still locked/);
    expect(log.filter((l) => /^answer: You have failed/.test(l))).toHaveLength(5);
  });

  it('an unpickable lock (key-only): one pick is refused, no more are tried, and the end says it cannot be picked', async () => {
    lockedRoom({ lockCode: 'academy', pickable: false, trained: true, pack: [pick(0x80000050, 'Good Lockpick')] });
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(sends()).toEqual(['usewith 80000050 8000004e']);
    expect(r.reason?.missing).toMatch(/it cannot be picked/);
  });

  it('Lockpick untrained (the skill list says so): no pick is sent at all, and the end says so', async () => {
    lockedRoom({ lockCode: 'academy', pickable: true, trained: false, pack: [pick(0x80000050, 'Good Lockpick')] });
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(sends()).toEqual([]);
    expect(r.reason?.missing).toMatch(/not trained in Lockpick/);
  });

  it('Lockpick untrained but the client cannot say: one pick goes out and the server\'s "aren\'t trained" ends the ladder', async () => {
    lockedRoom({ lockCode: 'academy', pickable: true, trained: false, pack: [pick(0x80000050, 'Good Lockpick')] });
    host.skillList = undefined;
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(sends()).toEqual(['usewith 80000050 8000004e']);
    expect(r.reason?.missing).toMatch(/not trained in Lockpick/);
  });

  it('a door found locked stays out of the routes while the same keys are carried, and is tried again once a new key is picked up', async () => {
    const { give } = lockedRoom({ lockCode: 'academy', pickable: false, pack: [key(0x80000042, 'Rusty Key', 'cellar')] });
    const r1 = await walk();
    expect(r1.ok).toBe(false);
    expect(sends()).toHaveLength(1);
    // Same pack: the next walk does not try the door again (found locked this session, and nothing has changed).
    const r2 = await walk();
    expect(r2.ok).toBe(false);
    expect(sends(), 'no key tried again with the same pack').toHaveLength(1);
    expect(r2.message).toMatch(/found locked this session/);
    // A new key in the pack: the door is a way again, the ladder runs, and the new key opens it.
    give(key(0x80000044, 'Ring of Entry', 'academy'));
    const r3 = await walk();
    expect(sends(), 'the ladder ran again: the old key was not tried twice, the new one was').toEqual(['usewith 80000042 8000004e', 'usewith 80000044 8000004e']);
    expect(r3.ok, r3.message).toBe(true);
  });

  it('a door only a lever opens: the walk never uses it or a key on it, and its answer names it as lever-only', async () => {
    const lever = USEABLE_NO;
    host.wall = (x, y) => (inBand(x, 76.5, 0.4) || inBand(x, 83.5, 0.4)) && y > 36.1 && y < 43.9 || (inBand(y, 36.5, 0.4) || inBand(y, 43.5, 0.4)) && x > 76.1 && x < 83.9;
    host.me.x = 70; host.me.y = 40;
    host.add({ guid: 0x70145013, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, useability: lever, x: 75.8, y: 40 });
    host.add({ guid: 0x8000004f, name: 'Straw Drudge', itemType: 0x10, cell: 0xa9b40105, x: 80, y: 40 });
    host.inv.push({ guid: 0x80000042, name: 'Rusty Key', where: 'pack', itemType: ITEM_KEY });
    host.route = ((_fc: number, _f: unknown, _tc: number, to: { x: number; y: number; z: number }, opts?: { closed?: unknown[] }) =>
      (opts?.closed?.length ? null : [{ x: 76.5, y: 40, z: 94 }, to])) as typeof host.route;
    const r = await walk();
    expect(r.ok).toBe(false);
    expect(host.sent, 'neither the door nor a key was used').toEqual([]);
    expect(r.reason).toMatchObject({ kind: 'lever-only', doors: [{ guid: 0x70145013, name: 'Door' }] });
    expect(r.message).toMatch(/Door #70145013 won't open by hand/);
  });
  describe('a key whose answer never comes (PR 1021 review)', () => {
    let busy: boolean;
    /** The key is sent and nothing is told; the client stays busy until a Use of the door, when `freed`. `works`: the lock did open. */
    const mute = (works: boolean, freed: boolean) => {
      busy = false;
      const room = lockedRoom({ lockCode: 'academy', pickable: false, pack: [key(0x80000044, 'Ring of Entry', 'academy')] });
      host.busy = () => busy;
      host.useWithTarget = (src: number, target: number) => { host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`); busy = true; if (works) room.state.locked = false; return true; };
      const use = host.use;
      host.use = (g: number) => { if (g === DOOR && freed) busy = false; return use(g); };
      return room;
    };

    it('the door is tried once with an ordinary use before the walk gives up, and opens', async () => {
      const { state } = mute(true, true);
      const r = await walk();
      expect(r.ok, r.message).toBe(true);
      expect(state.open).toBe(true);
      expect(sends()).toHaveLength(2);
    });

    it('a door still locked is not left out until the pack changes: the next walk tries the key again', async () => {
      mute(false, true);
      expect((await walk()).ok).toBe(false);
      expect(sends()).toHaveLength(2);
      busy = false;
      await walk();
      expect(sends().length).toBeGreaterThan(2);
    });

    it('a client still busy after the walk ends the next loot with that reason, sending nothing', async () => {
      mute(false, false);
      expect((await walk()).ok).toBe(false);
      host.add({ guid: 0x80000099, name: 'Chest', itemType: 0x200, x: host.me.x, y: host.me.y });
      host.sent.length = 0;
      const p = api.loot('Chest', null);
      run(api, host, 5_000);
      expect(await p).toMatchObject({ ok: false, unanswered: true });
      expect(host.sent).toEqual([]);
    });
  });

  describe('review fixes (PR 750): a slow or silent server, a spent key, a pick without its flag, a lock that takes no key', () => {
    const clean = (): string[] => log.filter((l) => !l.startsWith('cancelled'));

    it('F3: the right key answers after 12 s (a slow walk to the door): it is credited, not struck off, and the door is not used while the key is in flight', async () => {
      const { state } = lockedRoom({ lockCode: 'academy', pickable: false, answerMs: 12_000, busyInFlight: true, pack: [key(0x80000044, 'Ring of Entry', 'academy')] });
      const r = await walk();
      expect(r.ok, r.message).toBe(true);
      expect(clean()).toEqual(['use door: locked', 'send Ring of Entry', expect.stringMatching(/^answer: The Door has been unlocked\./), 'use door: opens']);
      expect(log, 'the door\'s Use never cancelled the key\'s').not.toContain('cancelled the use still under way');
      expect(sends()).toEqual(['usewith 80000044 8000004e']);
      expect(state.open).toBe(true);
    });

    it('F3: a wrong key whose answer comes late is not mistaken for silence, and its line is not credited to the next key', async () => {
      lockedRoom({ lockCode: 'academy', pickable: false, answerMs: 12_000, busyInFlight: true, pack: [key(0x80000042, 'Rusty Key', 'cellar'), key(0x80000044, 'Ring of Entry', 'academy')] });
      const r = await walk();
      expect(r.ok, r.message).toBe(true);
      expect(clean()).toEqual([
        'use door: locked',
        'send Rusty Key', "answer: The key doesn't fit this lock.",
        'send Ring of Entry', expect.stringMatching(/^answer: The Door has been unlocked\./),
        'use door: opens',
      ]);
    });

    it('F3: a key the server never words an answer to is struck off for THIS walk only: a later walk (new key picked up) tries it again', async () => {
      const { give } = lockedRoom({ lockCode: 'academy', pickable: false, mute: true, pack: [key(0x80000042, 'Rusty Key', 'cellar')] });
      const r1 = await walk();
      expect(r1.ok).toBe(false);
      expect(sends(), 'walk 1: tried once (silent), not again by the second ladder run').toEqual(['usewith 80000042 8000004e']);
      give(key(0x80000044, 'Silver Key', 'attic'));
      const r2 = await walk();
      expect(r2.ok).toBe(false);
      expect(sends().slice(1), 'walk 2: the silent key is tried again (not struck off for the session), then the new one').toEqual(['usewith 80000042 8000004e', 'usewith 80000044 8000004e']);
    });

    it('F8: a spent key (ACE Key.cs answers YouCannotUseThatItem) is skipped, says nothing about the lock, and the next key is tried at once', async () => {
      lockedRoom({ lockCode: 'academy', pickable: false, pack: [{ ...key(0x80000042, 'Used-up Key', 'academy'), spent: true }, key(0x80000044, 'Ring of Entry', 'academy')] });
      const r = await walk();
      expect(r.ok, r.message).toBe(true);
      expect(clean()).toEqual([
        'use door: locked',
        'send Used-up Key', 'answer: You cannot use that item!',
        'send Ring of Entry', expect.stringMatching(/^answer: The Door has been unlocked\./),
        'use door: opens',
      ]);
    });

    it('F8: a lockpick that arrives without its object flag is first tried as a key; its failure line makes it a pick WITHOUT skipping the keys still untried', async () => {
      lockedRoom({
        lockCode: 'academy', pickable: true, trained: true, rolls: [false, false, false, false, false],
        pack: [{ ...pick(0x80000050, 'Flagless Lockpick'), noFlag: true }, key(0x80000044, 'Ring of Entry', 'academy')],
      });
      const r = await walk();
      expect(r.ok, r.message).toBe(true);
      expect(sends(), 'the pick, then the key (not four more picks)').toEqual(['usewith 80000050 8000004e', 'usewith 80000044 8000004e']);
    });

    it('F8: a lock that takes no key is remembered for the door: a later walk (new key picked up) tries no key on it', async () => {
      const { give } = lockedRoom({ lockCode: null, pickable: false, pack: [key(0x80000042, 'Rusty Key', 'cellar'), key(0x80000043, 'Silver Key', 'attic')] });
      const r1 = await walk();
      expect(r1.ok).toBe(false);
      expect(sends(), 'walk 1: one key refused with "can\'t lock or unlock that", the rest not tried').toEqual(['usewith 80000042 8000004e']);
      give(key(0x80000044, 'Ring of Entry', 'academy'));
      const r2 = await walk();
      expect(r2.ok).toBe(false);
      expect(sends(), 'walk 2: no key sent at all').toEqual(['usewith 80000042 8000004e']);
      expect(r2.reason).toMatchObject({ kind: 'locked-door' });
    });

    it('F11: another door\'s "has been unlocked" line in the try\'s window is not this door\'s success', async () => {
      lockedRoom({ lockCode: 'academy', pickable: false, pack: [key(0x80000042, 'Rusty Key', 'cellar'), key(0x80000044, 'Ring of Entry', 'academy')] });
      const use = host.useWithTarget;
      host.useWithTarget = (a: number, t: number) => { const ok = use(a, t); if (a === 0x80000042) setTimeout(() => api.pushChat('The Vault has been unlocked.'), 400); return ok; };
      const r = await walk();
      expect(r.ok, r.message).toBe(true);
      expect(sends(), 'the first key was judged by the door\'s own answer: wrong, so the second was tried').toEqual(['usewith 80000042 8000004e', 'usewith 80000044 8000004e']);
      expect(clean().slice(0, 3)).toEqual(['use door: locked', 'send Rusty Key', "answer: The key doesn't fit this lock."]);
    });
  });
});
