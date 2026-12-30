/**
 * DreamWeave front door, step 5: the hand-off to the game engine (frontdoor/handoff.ts) and the door API it drives
 * (suspend / resume / refresh / idle in frontDoor.ts), plus bootEntry.ts attaching the mounted door.
 *
 * main.ts is not importable in a test, so the engine side is a fake that makes the calls main.ts makes, in its order:
 * runLauncher -> takeLogin -> (connect) -> characterList -> autoEnter -> worldEntered; logout / Exit Game / a refusal
 * -> leaving -> runLauncher -> takeLogin again. main.ts's decisions at each hook are handoff.ts's pure `hook*`
 * functions, tested directly. Time is a manual clock throughout (ACE's termination window is 3 s of it).
 */
import { DoorLinks, TUNNEL_WAIT_MS } from '../packages/renderer/src/dreamweave/frontdoor/doorLinks.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { HeadlessListOptions, ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { createFrontDoor, SESSION_WATCHDOG_MS, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import {
  EOR_LOGIN_PROFILE, BinaryWriter, type ConnectionEvent, type ConnectionListener, type NetConnection,
} from '@ac/network';
import { DoorConnection } from '../packages/renderer/src/dreamweave/frontdoor/doorConnection.js';
import {
  hookAdoptConnection, hookConnectAdopts, hookConnectDelay, hookLeaveEnd, hookLeaveSession,
  ACE_RELEASE_MS, FrontDoorHandoff, hookDropSessionEvent, hookLogOffLeaves, hookPreWorldFailureToDoor, hookSkipsDoor, doorBannerText, hookLeaveMayReload, makeDoorLossSteps, routeLossToDoor, REFRESH_DELAY_MS,
  type EngineSlot, type HandoffDoor, type HandoffLogin, type LeaveOptions,
} from '../packages/renderer/src/dreamweave/frontdoor/handoff.js';
import { PROXY_REFUSED_HINT, DAT_MISMATCH_HINT } from '../packages/renderer/src/session/AccountBoot.js';
import { ACCOUNT_ONLINE_ELSEWHERE_HINT } from '../packages/renderer/src/launcher/worldDirectory.js';
import { STATUS_ONLINE_MS, STATUS_RETRY_MS } from '../packages/renderer/src/dreamweave/frontdoor/serverStatus.js';
import { WorldReporter, type WorldEvent } from '../packages/renderer/src/telemetry/WorldReporter.js';
import { WorldSession } from '../packages/renderer/src/dreamweave/worldSession.js';
import { HANDOFF_COPY, SELECT_COPY } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import type { LookPreviewLike } from '../packages/renderer/src/dreamweave/frontdoor/select/selectView.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import type { CharacterSlot, Session } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { dreamweaveBootGate } from '../packages/renderer/src/dreamweave/files/bootEntry.js';
import { emptyState, type DatFileStateV1, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { DAT_FILE_NAMES, DAT_PINS, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { isFrontDoorActive, resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';

afterEach(() => { resetReturnWiring(); resetEdition(); vi.restoreAllMocks(); });

const AERIN = 1342177281;
const TALMOR = 1342177282;
const GONE = 1342177291;
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };

/** A manual clock: `advance` moves time and runs every timer that falls due, in order. */
function fakeClock() {
  let t = 0;
  let next = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const c = {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => { const id = next++; timers.set(id, { fn, at: t + ms }); return id; },
    clearTimer: (id: unknown) => { timers.delete(id as number); },
    sleep: (ms: number) => new Promise<void>((r) => { c.setTimer(r, ms); }),
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        await ticks(4);
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].fn();
      }
      t = end;
      await ticks(4);
    },
    pending: () => timers.size,
  };
  return c;
}

class FakeDoor implements HandoffDoor {
  calls: string[] = [];
  resumes: Array<string | null> = [];
  idleGate: Promise<void> = Promise.resolve();
  suspend() { this.calls.push('suspend'); }
  causes: Array<string | undefined> = [];
  resume(o: { notice: string | null; cause?: string }) { this.calls.push('resume'); this.resumes.push(o.notice); this.causes.push(o.cause); }
  async refresh() { this.calls.push('refresh'); }
  idle() { return this.idleGate; }
  dispose() { this.calls.push('dispose'); }
}

const session = (over: Partial<Session> = {}): Session => ({ username: 'lanternrunner', password: 'hunter2hunter2', accountName: 'lanternrunner', characters: [], slotCount: 11, likelyCreated: false, notice: null, ...over });
const slotOf = (guid: number, name: string): CharacterSlot => ({ guid, name, deleted: false });
const ENGINE_LIST: EngineSlot[] = [{ id: String(AERIN), name: 'Aerin Vale', deleteTime: 0 }, { id: String(TALMOR), name: "Tal'mor", deleteTime: 0 }, { id: String(GONE), name: 'Old Hero', deleteTime: 1800000000 }];

function rig(o: { timeout?: number } = {}) {
  const clock = fakeClock();
  const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, enterTimeoutMs: o.timeout ?? 100_000 });
  const door = new FakeDoor();
  const aborts: string[] = [];
  h.onAbort((m) => aborts.push(m));
  return { h, door, clock, aborts };
}
/** takeLogin, recording the login when (and if) it resolves. */
function ask(h: FrontDoorHandoff): { got: HandoffLogin | null } {
  const r = { got: null as HandoffLogin | null };
  void h.takeLogin()!.then((l) => { r.got = l; });
  return r;
}
/** Play -> login -> list -> world, then the leave main.ts makes on a logout. */
async function inWorld(o: { timeout?: number } = {}) {
  const r = rig(o);
  r.h.attach(r.door);
  r.h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
  const a = ask(r.h);
  await r.clock.advance(0);
  expect(a.got).not.toBeNull();
  r.h.characterList(ENGINE_LIST, { resuming: false });
  r.h.worldEntered();
  r.door.calls.length = 0;
  return r;
}

// -------------------------------------------------------------------------
describe('the hand-off controller: Play to the world', () => {
  it('Play before the engine asks: takeLogin resolves with the session credentials and the chosen guid (first boot: no wait)', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    expect(h.state()).toBe('pending');
    const a = ask(h);
    await clock.advance(0);
    expect(a.got).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: TALMOR, name: "Tal'mor" });
    expect(h.state()).toBe('connecting');
    expect(h.preWorld()).toBe(true);
    expect(door.calls).toEqual([]); // first boot: the door is already up, nothing to resume
  });

  it('the engine asks first: takeLogin waits for Play', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    const a = ask(h);
    await clock.advance(5000);
    expect(a.got).toBeNull();
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await clock.advance(0);
    expect(a.got).toMatchObject({ guid: AERIN, username: 'lanternrunner' });
  });

  it('the CharacterList enters the chosen character by guid; a list again before the world (a resume of a drop) enters it again', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'enter', slot: ENGINE_LIST[1] });
    expect(h.state()).toBe('entering');
    expect(h.characterList(ENGINE_LIST, { resuming: true })).toEqual({ kind: 'enter', slot: ENGINE_LIST[1] });
    h.worldEntered();
    expect(door.calls).toEqual(['suspend']);
    expect(h.preWorld()).toBe(false);
  });

  it('while entering, a list that is not the engine\'s resume is dropped (no second enter)', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    h.characterList(ENGINE_LIST, { resuming: false });
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'ignore' });
    expect(h.state()).toBe('entering');
  });

  it('a late game start with no enter of ours under way never hides the door (door up, pending, or after an abort)', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.worldEntered(); // door phase
    expect(door.calls).toEqual([]);
    expect(h.state()).toBe('door');
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    h.worldEntered(); // pending
    expect(door.calls).toEqual([]);
    ask(h);
    await clock.advance(0);
    h.characterList(ENGINE_LIST, { resuming: false });
    h.leaving('refused'); // aborted while entering
    ask(h);
    h.worldEntered(); // the engine's startGame arriving late
    expect(door.calls).toEqual(['resume']);
    expect(h.state()).toBe('door');
    expect(h.holdsScreen()).toBe(true);
  });

  it('no double hand-off: a second Play while one is pending or under way is ignored', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session({ username: 'other' }));
    const a = ask(h);
    await clock.advance(0);
    expect(a.got).toMatchObject({ guid: TALMOR, username: 'lanternrunner' });
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    expect(h.state()).toBe('connecting');
  });

  it('one ACE session at a time: the login is handed over only once the door is idle', async () => {
    const { h, door, clock } = rig();
    let release!: () => void;
    door.idleGate = new Promise<void>((r) => { release = r; });
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    const a = ask(h);
    await clock.advance(10_000);
    expect(a.got).toBeNull();
    expect(h.state()).toBe('pending');
    release();
    await clock.advance(0);
    expect(a.got).toMatchObject({ guid: TALMOR });
  });
});

describe('the hand-off controller: ACE\'s termination window', () => {
  it('after the engine left, Play is handed over only ACE_RELEASE_MS after the leave', async () => {
    const { h, door, clock } = await inWorld();
    expect(h.leaving()).toBe('door');
    const a = ask(h);
    await clock.advance(100);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await clock.advance(ACE_RELEASE_MS - 200);
    expect(a.got).toBeNull();
    await clock.advance(100);
    expect(a.got).toMatchObject({ guid: AERIN });
    expect(door.calls).not.toContain('refresh'); // Play inside the delay: the re-list never ran
  });

  it('the re-list after a return runs ACE_RELEASE_MS after the leave, only while the door is up (red-first for the uncancelled timer)', async () => {
    const { h, door, clock } = await inWorld();
    h.leaving();
    ask(h);
    expect(door.calls).toEqual(['resume']);
    await clock.advance(ACE_RELEASE_MS - 1);
    expect(door.calls).toEqual(['resume']);
    await clock.advance(1);
    expect(door.calls).toEqual(['resume', 'refresh']);
  });

  it('Play inside the re-list delay cancels the re-list: no headless login beside the engine\'s', async () => {
    const { h, door, clock } = await inWorld();
    h.leaving();
    ask(h);
    await clock.advance(500);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await clock.advance(60_000);
    expect(door.calls).toEqual(['resume']);
    expect(clock.pending()).toBe(1); // only the enter timeout is left
  });

  it('abandon cancels a pending re-list too', async () => {
    const { h, door, clock } = await inWorld();
    h.leaving();
    ask(h);
    h.abandon();
    await clock.advance(60_000);
    expect(door.calls).toEqual(['resume', 'dispose']);
  });
});

describe('the hand-off controller: failures come back to the door', () => {
  it('the chosen character is gone (absent, or pending deletion): missing, with the banner text', async () => {
    for (const guid of [999, GONE]) {
      const { h, door, clock } = rig();
      h.attach(door);
      h.onPlay(slotOf(guid, 'x'), session());
      ask(h);
      await clock.advance(0);
      expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'missing', message: HANDOFF_COPY.characterMissing });
    }
  });

  it('a refusal is the banner the door comes back with; a second leave while the door is up is "already" and changes nothing', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    expect(h.leaving('The server refused the login.')).toBe('door');
    ask(h);
    expect(door.resumes).toEqual(['The server refused the login.']);
    expect(h.state()).toBe('door');
    expect(h.leaving('A late second refusal')).toBe('already');
    ask(h);
    expect(door.resumes).toEqual(['The server refused the login.']);
    expect(door.calls.filter((c) => c === 'resume')).toHaveLength(1);
  });

  it('the enter timeout is a no-progress timeout: each step of progress restarts it; silence aborts once', async () => {
    const { h, door, clock, aborts } = rig({ timeout: 1000 });
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    await clock.advance(900);
    h.characterList(ENGINE_LIST, { resuming: false }); // progress
    await clock.advance(900);
    h.progress(); // PlayerCreate, say
    await clock.advance(900);
    expect(aborts).toEqual([]);
    await clock.advance(100);
    expect(aborts).toEqual([HANDOFF_COPY.enterTimedOut]);
  });

  it('no abort once the world is up', async () => {
    const { clock, aborts } = await inWorld({ timeout: 1000 });
    await clock.advance(10_000);
    expect(aborts).toEqual([]);
  });

  it('the timeout covers the pending phase too: the door comes back with the banner by itself (no engine session to end)', async () => {
    const { h, door, clock, aborts } = rig({ timeout: 1000 });
    door.idleGate = new Promise<void>(() => undefined); // a headless session that never ends
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    const a = ask(h);
    await clock.advance(1000);
    expect(aborts).toEqual([]);
    expect(door.resumes).toEqual([HANDOFF_COPY.enterTimedOut]);
    expect(h.state()).toBe('door');
    expect(a.got).toBeNull();
  });
});

describe('the hand-off controller: back from the world', () => {
  it('logout and Exit Game: the door resumes on select with no banner, and Play enters again', async () => {
    const { h, door, clock } = await inWorld();
    expect(h.leaving()).toBe('door');
    const a = ask(h);
    expect(door.resumes).toEqual([null]);
    await clock.advance(ACE_RELEASE_MS);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await clock.advance(0);
    expect(a.got).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: AERIN, name: 'Aerin Vale' });
  });

  it('a list in the world: the engine\'s resume of a listed character is the engine\'s; a gone character or any other list goes to the door', async () => {
    const { h } = await inWorld();
    expect(h.characterList(ENGINE_LIST, { resuming: true })).toBeNull();
    expect(h.characterList(ENGINE_LIST.filter((s) => s.id !== String(TALMOR)), { resuming: true })).toEqual({ kind: 'door' });
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'door' });
  });

  it('while the door is up a late list is ignored and the door holds the screen', async () => {
    const { h } = await inWorld();
    expect(h.holdsScreen()).toBe(false);
    h.leaving();
    ask(h);
    expect(h.holdsScreen()).toBe(true);
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'ignore' });
  });
});

describe('a lost connection or an ended account session in the world goes back to the door', () => {
  const RETAIL = 'The server has disconnected. Please try again in a few minutes.\n\nTry again in a minute, or pick another world.';
  const REAL = { endCause: 'socket_closed' } as const;

  /**
   * main.ts's wiring, through the real makeDoorLossSteps: a real WorldSession over a real WorldReporter, recording
   * fakes for the rest. `leave` is leaveForLauncher's door half (frontDoorHandoff.leaving, then its own `local` left).
   */
  function wiring(h: FrontDoorHandoff, o: { enteredWorld?: boolean } = {}) {
    const events: WorldEvent[] = [];
    const reporter = new WorldReporter({
      endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'feedc0de12345678', era: () => 'eor', server: () => 'dreamweave',
      now: () => 0, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
    });
    const worldSession = new WorldSession(() => reporter);
    if (o.enteredWorld !== false) worldSession.enteredWorld();
    const calls: string[] = [];
    const decisions: string[] = [];
    const steps = makeDoorLossSteps({
      clearResumePending: () => calls.push('clearResumePending'),
      worldSession,
      drop: REAL,
      pingLatencyTracker: { reset: () => calls.push('pingReset') },
      connectionIndicatorOff: () => calls.push('indicatorOff'),
      leaveForLauncher: (why, banner, opts) => {
        calls.push(`leave:${why}`);
        decisions.push(h.leaving(banner, opts));
        if (decisions[decisions.length - 1] === 'door') worldSession.left('disconnected', { endCause: 'local' }); // leaveForLauncher's own, after the real one
      },
    });
    return { calls, decisions, steps, worldSession, events };
  }
  const worldLefts = (events: WorldEvent[]) => events.filter((e) => e.outcome === 'first_minute' || e.outcome === 'world_left');

  it('door off: nothing is routed and nothing is recorded (main.ts shows the Disconnected screen)', () => {
    const { h } = rig();
    const w = wiring(h);
    expect(routeLossToDoor(h, { text: RETAIL, account: false }, w.steps)).toBe(false);
    expect(w.calls).toEqual([]);
    expect(worldLefts(w.events)).toEqual([]);
  });

  it('in the world: raiseServerDied\'s bookkeeping runs before the leave, and the real end cause survives leaveForLauncher\'s local one', async () => {
    const { h, door } = await inWorld();
    const w = wiring(h);
    expect(routeLossToDoor(h, { text: RETAIL, account: false }, w.steps)).toBe(true);
    expect(w.calls).toEqual(['clearResumePending', 'pingReset', 'indicatorOff', 'leave:connection_lost']);
    expect(w.decisions).toEqual(['door']);
    const lefts = worldLefts(w.events);
    expect(lefts).toHaveLength(1); // the 'local' left after it reported nothing
    expect(lefts[0]).toMatchObject({ exit: 'disconnected', endCause: 'socket_closed' });
    expect(w.worldSession.inWorld).toBe(false);
    // The door comes back on select with the loss as its banner, and nothing logs in by itself.
    const a = ask(h);
    expect(door.resumes).toEqual(['The server has disconnected. Please try again in a few minutes. Try again in a minute.']);
    expect(a.got).toBeNull();
    expect(h.state()).toBe('door');
  });

  it('an account-level end names account_ended; a second loss event for the same end records nothing and the leave answers "already"', async () => {
    const { h, door } = await inWorld();
    const w = wiring(h);
    expect(routeLossToDoor(h, { text: 'This account is signed in somewhere else.', account: true }, w.steps)).toBe(true);
    ask(h);
    expect(w.calls).toEqual(['clearResumePending', 'pingReset', 'indicatorOff', 'leave:account_ended']);
    // The door is up now: a late second loss is routed to the door too (never the Disconnected screen), as a no-op.
    expect(routeLossToDoor(h, { text: 'late', account: false }, w.steps)).toBe(true);
    expect(w.calls).toEqual(['clearResumePending', 'pingReset', 'indicatorOff', 'leave:account_ended', 'leave:connection_lost']);
    expect(w.decisions).toEqual(['door', 'already']);
    expect(worldLefts(w.events)).toHaveLength(1);
    expect(door.resumes).toEqual(['This account is signed in somewhere else.']);
  });

  it('before the world it keeps its reason (refused) and its re-list', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    expect(h.preWorld()).toBe(true);
    const w = wiring(h, { enteredWorld: false });
    expect(routeLossToDoor(h, { text: 'It broke.', account: false }, w.steps)).toBe(true);
    expect(w.calls).toEqual(['clearResumePending', 'pingReset', 'indicatorOff', 'leave:refused']);
    ask(h);
    await clock.advance(REFRESH_DELAY_MS + 1);
    expect(door.calls.filter((c) => c === 'refresh')).toHaveLength(1);
  });

  describe('an in-world loss never logs the account in again by itself', () => {
    const refreshes = (door: FakeDoor) => door.calls.filter((c) => c === 'refresh').length;

    it('leaving with noRelist: no re-list after the delay, the banner stays, and Play then logs in fresh', async () => {
      const { h, door, clock } = await inWorld();
      expect(h.leaving('The connection was lost.', { noRelist: true })).toBe('door');
      const a = ask(h);
      await clock.advance(REFRESH_DELAY_MS + 1);
      await clock.advance(ACE_RELEASE_MS);
      expect(refreshes(door)).toBe(0);
      expect(door.resumes).toEqual(['The connection was lost.']);
      expect(clock.pending()).toBe(0);
      h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
      await clock.advance(0);
      expect(a.got).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: AERIN, name: 'Aerin Vale' });
    });

    it('control: the same leave without the flag still re-lists (so the check above can fail)', async () => {
      const { h, door, clock } = await inWorld();
      expect(h.leaving('The connection was lost.')).toBe('door');
      ask(h);
      await clock.advance(REFRESH_DELAY_MS + 1);
      expect(refreshes(door)).toBe(1);
    });

    it('the flag is for that one leave: a later logout re-lists as before', async () => {
      const { h, door, clock } = await inWorld();
      h.leaving('lost', { noRelist: true });
      ask(h);
      await clock.advance(REFRESH_DELAY_MS + 1);
      h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
      await clock.advance(ACE_RELEASE_MS);
      h.characterList(ENGINE_LIST, { resuming: false });
      h.worldEntered();
      door.calls.length = 0;
      h.leaving();
      ask(h);
      await clock.advance(REFRESH_DELAY_MS + 1);
      expect(refreshes(door)).toBe(1);
    });

    it('routeLossToDoor sets it for every in-world loss, account-level or not, and not before the world', async () => {
      const seen: Array<[string, boolean | undefined, string | undefined]> = [];
      const steps = { recordEnd: () => undefined, leave: (why: string, _b: string, opts?: { noRelist?: boolean; cause?: string }) => { seen.push([why, opts?.noRelist, opts?.cause]); } };
      const inW = await inWorld();
      routeLossToDoor(inW.h, { text: 'x', account: false }, steps);
      routeLossToDoor(inW.h, { text: 'x', account: true }, steps);
      const pre = rig();
      pre.h.attach(pre.door);
      pre.h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
      ask(pre.h);
      await pre.clock.advance(0);
      routeLossToDoor(pre.h, { text: 'x', account: false }, steps);
      // Only a connection loss carries the banner cause: an account-level end is not "the server went away".
      expect(seen).toEqual([['connection_lost', true, 'connection_lost'], ['account_ended', true, undefined], ['refused', undefined, undefined]]);
    });

    it('no silent reload on that route: a pending update waits for the next break', () => {
      expect(hookLeaveMayReload(true, { noRelist: true })).toBe(false);
      expect(hookLeaveMayReload(true)).toBe(true);
      expect(hookLeaveMayReload(false, { noRelist: true })).toBe(true); // no door: the old path
    });
  });

  it('doorBannerText cuts the other-world advice, keeps every explanation, and joins the paragraphs with a space', () => {
    expect(doorBannerText(RETAIL)).toBe('The server has disconnected. Please try again in a few minutes. Try again in a minute.');
    expect(doorBannerText('Server Full\n\nWait a few minutes and try again, or pick another world.')).toBe('Server Full Wait a few minutes and try again.');
    expect(doorBannerText('The server is full. Please try again later.\n\nIf it keeps happening, pick another world.')).toBe('The server is full. Please try again later.');
    expect(doorBannerText('The connection to the server has been lost!')).toBe('The connection to the server has been lost!');
    expect(doorBannerText('Try again in a minute, or pick another world.')).toBe('Try again in a minute.');
    expect(doorBannerText('Pick another world')).toBe('Pick another world'); // nothing left: unchanged
    // The explanation sentences of the advice-bearing hints survive (session/AccountBoot.ts).
    expect(doorBannerText(PROXY_REFUSED_HINT)).toBe("This world doesn't accept connections that come through a proxy, and webAC connects through one.");
    expect(doorBannerText(`Banned.\n\n${PROXY_REFUSED_HINT}`)).toBe("Banned. This world doesn't accept connections that come through a proxy, and webAC connects through one.");
    expect(doorBannerText(DAT_MISMATCH_HINT)).toBe("This world uses game files webAC doesn't have.");
    expect(doorBannerText(ACCOUNT_ONLINE_ELSEWHERE_HINT)).toBe(
      'This account may still be logged in somewhere else (another browser or device). Log out there, or wait for it to time out, then try again. If it isn\'t, the server may be down: try again in a minute.',
    );
    expect(doorBannerText(ACCOUNT_ONLINE_ELSEWHERE_HINT)).not.toMatch(/pick another world/i);
  });
});

describe('main.ts hook decisions (pure)', () => {
  it('door off: every hook leaves main.ts on its old path', () => {
    const { h, aborts } = rig();
    expect(h.inCharge()).toBe(false);
    expect(h.takeLogin()).toBeNull();
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toBeNull();
    expect(h.leaving('refused')).toBe('old');
    expect(hookDropSessionEvent(false, h)).toBe(false);
    expect(hookDropSessionEvent(true, h)).toBe(true); // the launcher's own guard is unchanged
    expect(hookLogOffLeaves(false, h)).toBe(false);
    expect(hookLogOffLeaves(true, h)).toBe(true);
    expect(hookPreWorldFailureToDoor(h)).toBe(false);
    expect(hookSkipsDoor(true, true, h)).toBe(false);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    h.progress();
    h.worldEntered();
    expect(h.state()).toBe('door');
    expect(aborts).toEqual([]);
  });

  it('door on: session events are dropped only while the door holds the screen; logoff always leaves; pre-world failures go to the door', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    const at = () => [hookDropSessionEvent(false, h), hookLogOffLeaves(false, h), hookPreWorldFailureToDoor(h)];
    expect(at()).toEqual([true, true, false]); // door
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    expect(at()).toEqual([true, true, false]); // pending
    ask(h);
    await clock.advance(0);
    expect(at()).toEqual([false, true, true]); // connecting
    h.characterList(ENGINE_LIST, { resuming: false });
    expect(at()).toEqual([false, true, true]); // entering
    h.worldEntered();
    expect(at()).toEqual([false, true, false]); // world
    expect(hookSkipsDoor(false, false, h)).toBe(false);
    expect(hookSkipsDoor(false, true, h)).toBe(true);
    expect(hookSkipsDoor(true, false, h)).toBe(true);
  });

  it('abandon (URL login, era reload): the door is disposed and the controller goes inert', () => {
    const { h, door } = rig();
    h.attach(door);
    h.abandon();
    expect(door.calls).toEqual(['dispose']);
    expect(h.takeLogin()).toBeNull();
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toBeNull();
    expect(h.leaving()).toBe('old');
  });
});

// -------------------------------------------------------------------------
// The real door driven by the real controller, on the same manual clock.

class FakeLookPreview implements LookPreviewLike {
  disposed = 0;
  setLook = async (): Promise<void> => undefined;
  rotate = (): void => undefined;
  onStatus = (): (() => void) => () => undefined;
  dispose = (): void => { this.disposed++; };
}
const listed = (): ListOutcome => ({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [slotOf(AERIN, 'Aerin Vale'), slotOf(TALMOR, "Tal'mor")], summaries: null });

async function doorRig(o: { gateList?: boolean; hangFrom?: number; status?: boolean } = {}) {
  /** The relay's answer to the door's status poller (o.status); change `server` between polls. */
  const status = { server: 'online', polls: 0 };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
  const doc = win.document as Document;
  const lists: HeadlessListOptions[] = [];
  const listEnds: number[] = [];
  const listStarts: number[] = [];
  const previews: FakeLookPreview[] = [];
  const clock = fakeClock();
  let releaseList: () => void = () => undefined;
  const listGate = (): Promise<void> => (o.hangFrom !== undefined && lists.length > o.hangFrom ? new Promise<void>(() => undefined)
    : o.gateList && lists.length > 1 ? new Promise<void>((res) => { releaseList = res; }) : Promise.resolve());
  const watchdogs: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, enterTimeoutMs: 100_000 });
  const door: FrontDoor = createFrontDoor({
    doc,
    clock: { now: clock.now, sleep: clock.sleep },
    watchdog: { set: (fn, ms) => { const w = { fn, ms, cleared: false }; watchdogs.push(w); return w; }, clear: (w) => { (w as { cleared: boolean }).cleared = true; } },
    account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async (opts) => { lists.push(opts); listStarts.push(clock.now()); await listGate(); listEnds.push(clock.now()); return listed(); }, save: async () => undefined, getStored: async () => null },
    files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    creator: { loadCatalog: () => new Promise(() => undefined), create: async () => ({ kind: 'error' as const, message: 'unused' }) },
    selectPreview: () => { const p = new FakeLookPreview(); previews.push(p); return p; },
    onPlay: h.onPlay,
    serverStatus: o.status ? {
      url: 'https://relay.test/relay/status',
      fetch: async () => { status.polls++; return { status: 200, ok: true, json: async () => ({ server: status.server }) }; },
      setTimeout: clock.setTimer, clearTimeout: clock.clearTimer, now: clock.now,
      visibility: { hidden: () => false, onChange: () => () => undefined },
    } : null,
  });
  h.attach(door);
  door.markFilesReady();
  await ticks(2);
  const set = (id: string, v: string): void => { const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
  const signIn = async (): Promise<void> => {
    set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
    doc.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    await ticks(12);
  };
  await signIn();
  const q = <E extends Element = HTMLElement>(sel: string): E => { const e = doc.querySelector<E>(sel); if (!e) throw new Error(`no ${sel}`); return e; };
  const card = (name: string): HTMLButtonElement => [...doc.querySelectorAll<HTMLButtonElement>('.dwfs-card')].find((b) => b.querySelector('.dwfs-card-name')!.textContent === name)!;
  return { win, doc, door, h, clock, lists, listEnds, listStarts, previews, q, card, signIn, watchdogs, status, releaseList: () => releaseList() };
}

describe('the door\'s ACE session gate (no two sessions of one account ever overlap)', () => {
  it('a re-list right after the sign-in starts only ACE_RELEASE_MS after the sign-in\'s session ended', async () => {
    const r = await doorRig();
    expect(r.listStarts).toEqual([0]);
    await r.clock.advance(500);
    void r.door.refresh();
    await r.clock.advance(ACE_RELEASE_MS - 500 - 1);
    expect(r.listStarts).toEqual([0]);
    await r.clock.advance(1);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS]);
  });

  it('sessions run one after another, each ACE_RELEASE_MS after the last ended', async () => {
    const r = await doorRig();
    await r.clock.advance(10_000);
    void r.door.refresh();
    await r.clock.advance(0); // started: a second refresh() is a new session, not the same one (see coalescing below)
    void r.door.refresh();
    await r.clock.advance(0);
    expect(r.listStarts).toEqual([0, 10_000]); // the first waited for nothing (the sign-in ended 10 s ago)
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, 10_000, 10_000 + ACE_RELEASE_MS]);
  });

  it('after the engine\'s session ends (the door resumes), the next door session waits ACE_RELEASE_MS too', async () => {
    const r = await doorRig();
    await r.clock.advance(20_000);
    r.door.resume({ notice: null, engineEnded: true }); // what takeLogin does on the way back from the world
    void r.door.refresh();
    await r.clock.advance(ACE_RELEASE_MS - 1);
    expect(r.listStarts).toEqual([0]);
    await r.clock.advance(1);
    expect(r.listStarts).toEqual([0, 20_000 + ACE_RELEASE_MS]);
  });
});

describe('the door\'s ACE session gate: sign-out, dispose, coalescing, watchdog', () => {
  it('a re-list still queued when the player signs out never runs (it would log in with the credentials that left)', async () => {
    const r = await doorRig();
    await r.clock.advance(500);
    const p = r.door.refresh(); // queued until 3000
    await r.clock.advance(500);
    r.door.signOut();
    await r.clock.advance(20_000);
    expect(r.listStarts).toEqual([0]);
    await expect(p).resolves.toBeUndefined();
  });

  it('the same for dispose', async () => {
    const r = await doorRig();
    await r.clock.advance(500);
    void r.door.refresh();
    r.door.dispose();
    await r.clock.advance(20_000);
    expect(r.listStarts).toEqual([0]);
  });

  it('a skipped session delays nothing: a sign-in right after the sign-out is not skipped and starts when ACE has released the last real session', async () => {
    const r = await doorRig();
    await r.clock.advance(500);
    void r.door.refresh(); // will be skipped
    await r.clock.advance(500);
    r.door.signOut();
    await r.clock.advance(500);
    await r.signIn(); // at 1500: the sign-in session ended at 0, so it may start at ACE_RELEASE_MS
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS]);
    expect(r.door.state().session?.username).toBe('lanternrunner');
    expect(r.door.state().view).toBe('character');
  });

  it('two refresh() calls while one is waiting share it: one list starts', async () => {
    const r = await doorRig();
    await r.clock.advance(500);
    const a = r.door.refresh();
    const b = r.door.refresh();
    expect(b).toBe(a);
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS]);
    const c = r.door.refresh(); // the earlier one has started (and ended): a new one is queued
    expect(c).not.toBe(a);
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS, 2 * ACE_RELEASE_MS]);
  });

  it('a session that never ends is given up by the watchdog: the caller gets an answer and the queue moves on', async () => {
    const r = await doorRig({ hangFrom: 1 }); // the sign-in answers, every later list hangs
    await r.clock.advance(ACE_RELEASE_MS);
    let settled = false;
    void r.door.refresh().then(() => { settled = true; });
    await r.clock.advance(0);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS]);
    const w = r.watchdogs.at(-1)!;
    expect(w.ms).toBe(SESSION_WATCHDOG_MS);
    expect(w.cleared).toBe(false);
    await r.clock.advance(60_000);
    expect(settled).toBe(false);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    w.fn(); // 180 s have passed
    await ticks(6);
    expect(settled).toBe(true);
    void r.door.refresh();
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS, ACE_RELEASE_MS + 60_000 + ACE_RELEASE_MS]);
    expect(r.watchdogs[0].cleared).toBe(true); // the sign-in's watchdog was disarmed when it ended
  });

  it('the release wait re-checks after waking: an early wake-up never starts a session inside ACE\'s window', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    let t = 0;
    const starts: number[] = [];
    // A sleep that wakes after only half of what was asked.
    const halfClock = { now: () => t, sleep: async (ms: number) => { t += ms / 2; } };
    const door = createFrontDoor({
      doc: win.document, clock: halfClock,
      account: { server: 'dreamweave', bridgeUrl: 'wss://x', welcomeDelayMs: 0, list: async () => { starts.push(t); return listed(); }, save: async () => undefined, getStored: async () => null },
      files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    });
    const set = (id: string, v: string): void => { const i = win.document.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
    set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
    win.document.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    await ticks(12);
    await door.refresh();
    expect(starts[0]).toBe(0);
    expect(starts[1]).toBeGreaterThanOrEqual(ACE_RELEASE_MS);
    door.dispose();
  });

  /** A door on a hand-driven clock (`t`), with a list the test controls; signed in at the current `t`. */
  async function bareDoor(list: (n: number) => Promise<ListOutcome>, watchdogs: Array<{ cleared: boolean }> = []) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    const c = { t: 0, starts: [] as number[] };
    let n = 0;
    const door = createFrontDoor({
      doc: win.document, clock: { now: () => c.t, sleep: async (ms: number) => { c.t += ms; } },
      watchdog: { set: () => { const w = { cleared: false }; watchdogs.push(w); return w; }, clear: (w) => { (w as { cleared: boolean }).cleared = true; } },
      // Not async: a throw here is synchronous, as a broken service's would be.
      account: { server: 'dreamweave', bridgeUrl: 'wss://x', welcomeDelayMs: 0, list: (() => { c.starts.push(c.t); return list(n++); }) as never, save: async () => undefined, getStored: async () => null },
      files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    });
    const signIn = async (): Promise<void> => {
      const set = (id: string, v: string): void => { const i = win.document.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
      set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
      win.document.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
      await ticks(12);
    };
    return { door, c, signIn };
  }

  it('a session whose start throws synchronously leaves no watchdog armed', async () => {
    const watchdogs: Array<{ cleared: boolean }> = [];
    const b = await bareDoor((n) => { if (n > 0) throw new Error('broken service'); return Promise.resolve(listed()); }, watchdogs);
    await b.signIn();
    await b.door.refresh(); // the re-list's start throws; refresh still settles
    await ticks(4);
    expect(b.c.starts).toHaveLength(2);
    expect(watchdogs).toHaveLength(2);
    expect(watchdogs.map((w) => w.cleared)).toEqual([true, true]);
    b.door.dispose();
  });

  it('a wall clock that steps backwards never holds a session longer than one ACE_RELEASE_MS', async () => {
    const b = await bareDoor(() => Promise.resolve(listed()));
    b.c.t = 100_000;
    await b.signIn(); // its session ends at 100 000
    b.c.t = 0; // the clock jumps back
    await b.door.refresh();
    expect(b.c.starts[0]).toBe(100_000);
    expect(b.c.starts[1]).toBe(ACE_RELEASE_MS); // one window from the jump, not 103 000
    b.door.dispose();
  });

  it('a resume with no engine session behind it (the pending timeout) adds no wait', async () => {
    const r = await doorRig();
    await r.clock.advance(20_000);
    r.door.resume({ notice: 'x', engineEnded: false });
    void r.door.refresh();
    await r.clock.advance(0);
    expect(r.listStarts).toEqual([0, 20_000]);
  });
});

describe('the real door with the controller', () => {
  it('Play right after sign-in waits ACE_RELEASE_MS after the sign-in list ended (its session is still terminating on ACE)', async () => {
    const r = await doorRig();
    expect(r.lists).toHaveLength(1);
    await r.clock.advance(1000);
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    const a = ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS - 1000 - 1);
    expect(a.got).toBeNull();
    await r.clock.advance(1);
    expect(a.got).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: TALMOR, name: "Tal'mor" });
  });

  it('Play -> login; the door stays on "Entering Dereth..." (no Sign out) until the world, then hides and disposes its preview', async () => {
    const r = await doorRig();
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    const a = ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS);
    expect(a.got).toMatchObject({ guid: TALMOR });
    expect(r.q('.dwfs-play').textContent).toBe(SELECT_COPY.entering);
    expect(r.door.root.style.display).toBe('');
    expect(r.doc.body.textContent).not.toContain('lanternrunner'); // the header's signed-in account (and its Sign out) is gone while handed
    expect(isFrontDoorActive()).toBe(true);
    r.h.characterList([{ id: String(TALMOR), name: "Tal'mor", deleteTime: 0 }], { resuming: false });
    r.h.worldEntered();
    expect(r.door.root.style.display).toBe('none');
    expect(r.previews.at(-1)!.disposed).toBe(1);
    expect(r.doc.querySelector('.dwfs-card')).toBeNull();
    expect(isFrontDoorActive()).toBe(false); // README: the hand-off clears the old auto-login suppression
  });

  it('logout / Exit Game: back on select for the SAME account, Play unlocked, re-listed with summaries after the window; Play again hands over again', async () => {
    const r = await doorRig();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS);
    r.h.characterList([{ id: String(AERIN), name: 'Aerin Vale', deleteTime: 0 }], { resuming: false });
    r.h.worldEntered();
    expect(r.h.leaving()).toBe('door');
    const second = ask(r.h);
    await ticks(2);
    expect(r.door.root.style.display).toBe('');
    expect(r.door.state().view).toBe('character');
    expect(r.door.state().session!.username).toBe('lanternrunner');
    expect(r.door.state().play).toBeNull();
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(false);
    expect(r.q('.dwfs-notice').hidden).toBe(true);
    expect(isFrontDoorActive()).toBe(true);
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.lists).toHaveLength(2);
    expect(r.lists[1]).toMatchObject({ username: 'lanternrunner', password: 'hunter2hunter2', withSummaries: true });
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    await r.clock.advance(ACE_RELEASE_MS);
    expect(second.got).toMatchObject({ guid: TALMOR, username: 'lanternrunner' });
  });

  it('a failed enter: back on select with the refusal as an error banner, never a dead screen', async () => {
    const r = await doorRig();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS);
    r.h.characterList([], { resuming: false }); // the character is gone
    r.h.leaving(HANDOFF_COPY.characterMissing);
    ask(r.h);
    await ticks(2);
    const n = r.q('.dwfs-notice');
    expect(n.hidden).toBe(false);
    expect(n.textContent).toBe(HANDOFF_COPY.characterMissing);
    expect(n.dataset.kind).toBe('error');
    expect(n.getAttribute('role')).toBe('alert');
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(false);
    expect(r.door.state().play).toBeNull();
  });

  it('a re-list still running holds the hand-off until it ends plus ACE_RELEASE_MS', async () => {
    const r = await doorRig({ gateList: true });
    r.q<HTMLButtonElement>('.dwfs-play').click();
    ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS);
    r.h.characterList([{ id: String(AERIN), name: 'Aerin Vale', deleteTime: 0 }], { resuming: false });
    r.h.worldEntered();
    r.h.leaving();
    ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS); // the re-list starts and hangs
    expect(r.lists).toHaveLength(2);
    r.q<HTMLButtonElement>('.dwfs-play').click();
    const a = ask(r.h);
    await r.clock.advance(20_000);
    expect(a.got).toBeNull();
    expect(r.h.state()).toBe('pending');
    r.releaseList();
    await r.clock.advance(ACE_RELEASE_MS - 1);
    expect(a.got).toBeNull();
    await r.clock.advance(1);
    expect(a.got).toMatchObject({ guid: AERIN });
  });
});

// -------------------------------------------------------------------------
describe('bootEntry attaches the mounted door to the hand-off', () => {
  const pinnedFile = (role: DatRole): DatFileStateV1 => {
    const pin = DAT_PINS[role];
    return { name: DAT_FILE_NAMES[role], size: pin?.size ?? 1000, sha256: pin?.sha256 ?? 'a'.repeat(64), pinned: !!pin, source: 'local', complete: true, resume: null, error: null };
  };
  const READY = (): DatStateV1 => ({ ...emptyState(), files: { portal: pinnedFile('portal'), cell: pinnedFile('cell'), local: pinnedFile('local') } });
  const gateClient = () => ({ sweep: async () => ({ ok: true }), readState: async () => READY(), dispose: () => undefined });
  const fakeDoor = () => ({ markFilesReady: vi.fn(), needFiles: vi.fn(), whenFilesReady: vi.fn(async () => undefined) }) as unknown as FrontDoor;

  it('door on: the door gets the hand-off\'s onPlay and is attached to it', async () => {
    const door = fakeDoor();
    const handoff = { attach: vi.fn(), onPlay: vi.fn() };
    let opts: { onPlay?: unknown } | null = null;
    await dreamweaveBootGate({ makeClient: () => gateClient() as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' }, frontDoor: (o) => { opts = o; return door; }, handoff });
    expect(handoff.attach).toHaveBeenCalledWith(door);
    expect(opts!.onPlay).toBe(handoff.onPlay);
  });

  it('door off (frontDoor null), or a door that throws: nothing is attached', async () => {
    const handoff = { attach: vi.fn(), onPlay: vi.fn() };
    await dreamweaveBootGate({ makeClient: () => gateClient() as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' }, frontDoor: null, handoff });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await dreamweaveBootGate({ makeClient: () => gateClient() as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' }, frontDoor: () => { throw new Error('boom'); }, handoff, onboarding: null });
    expect(handoff.attach).not.toHaveBeenCalled();
  });
});

describe('the lost-connection banner turns into "The server is back" when the server answers again', () => {
  const LOST = 'The server has disconnected. Please try again in a few minutes. Try again in a minute.';

  /** Door up, Play, into the world; then the loss routed as main.ts does, and back to the door's select screen. */
  async function lostInWorld(o: { account?: boolean; text?: string; down?: 'offline' | 'unknown' } = {}) {
    const r = await doorRig({ status: true });
    await r.clock.advance(0); // the mount's first status answer: online
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    const first = ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS);
    expect(first.got).not.toBeNull();
    r.h.characterList([{ id: String(TALMOR), name: "Tal'mor", deleteTime: 0 }], { resuming: false });
    r.h.worldEntered();
    expect(r.door.root.style.display).toBe('none');
    if (o.down) r.status.server = o.down; // what the door's first answer on its way back will be
    const steps = { recordEnd: () => undefined, leave: (_why: string, banner: string, opts?: LeaveOptions) => { r.h.leaving(banner, opts); } };
    expect(routeLossToDoor(r.h, { text: o.text ?? RETAIL_LOSS, account: o.account === true }, steps)).toBe(true);
    const second = ask(r.h);
    await ticks(4);
    return { ...r, second, notice: () => ({ text: r.door.state().session?.notice ?? null, kind: r.door.state().session?.noticeKind }), lists0: r.lists.length };
  }
  const RETAIL_LOSS = 'The server has disconnected. Please try again in a few minutes.\n\nTry again in a minute, or pick another world.';

  it('offline answer first, then online: the banner is replaced by the info line; nothing logs in meanwhile', async () => {
    const r = await lostInWorld({ down: 'offline' });
    expect(r.notice()).toEqual({ text: LOST, kind: 'error' });
    await r.clock.advance(STATUS_RETRY_MS);
    expect(r.notice()).toEqual({ text: LOST, kind: 'error' }); // still offline
    r.status.server = 'online';
    await r.clock.advance(STATUS_RETRY_MS);
    expect(r.notice()).toEqual({ text: SELECT_COPY.serverBack, kind: 'info' });
    expect(r.q('.dwfs-notice').textContent).toBe('The server is back. Press Play to return.');
    expect(r.q('.dwfs-notice').dataset.kind).toBe('info');
    // The invariant of the loss route holds: the door never listed the account again by itself, however long it waits.
    await r.clock.advance(5 * 60_000);
    expect(r.lists).toHaveLength(1);
    // And Play still logs in fresh.
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.second.got).toMatchObject({ guid: TALMOR, username: 'lanternrunner' });
  });

  it('unknown counts as down too', async () => {
    const r = await lostInWorld({ down: 'unknown' });
    r.status.server = 'online';
    await r.clock.advance(STATUS_RETRY_MS);
    expect(r.notice().text).toBe(SELECT_COPY.serverBack);
  });

  it('a blip: online all along (also the value left from before the world) never swaps, however many online answers come', async () => {
    const r = await lostInWorld();
    for (let i = 0; i < 4; i++) await r.clock.advance(STATUS_ONLINE_MS);
    expect(r.status.polls).toBeGreaterThan(3);
    expect(r.notice()).toEqual({ text: LOST, kind: 'error' });
  });

  it('an account-level end never swaps, whatever the server does', async () => {
    const r = await lostInWorld({ account: true, text: 'This account is signed in somewhere else.', down: 'offline' });
    r.status.server = 'online';
    await r.clock.advance(STATUS_RETRY_MS);
    expect(r.notice()).toEqual({ text: 'This account is signed in somewhere else.', kind: 'error' });
  });

  it('a pre-world refusal or any other notice never swaps, and a new notice over the loss banner ends the marker', async () => {
    // A leave with a banner but no cause (a refused enter, a character gone): stays.
    const a = await lostInWorld({ down: 'offline' });
    a.door.resume({ notice: HANDOFF_COPY.enterTimedOut, engineEnded: false }); // a new notice replaces the loss banner
    a.status.server = 'online';
    await a.clock.advance(STATUS_RETRY_MS);
    expect(a.notice()).toEqual({ text: HANDOFF_COPY.enterTimedOut, kind: 'error' });
    // Even the loss banner's own text, set again with no cause, carries no marker.
    const b = await lostInWorld({ down: 'offline' });
    b.door.resume({ notice: LOST, engineEnded: false });
    b.status.server = 'online';
    await b.clock.advance(STATUS_RETRY_MS);
    expect(b.notice()).toEqual({ text: LOST, kind: 'error' });
  });

  it('the marker is cleared on Play: a server that answers later does not rewrite the banner of an enter under way', async () => {
    const r = await lostInWorld({ down: 'offline' });
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    r.status.server = 'online';
    await r.clock.advance(STATUS_RETRY_MS);
    expect(r.notice()).toEqual({ text: LOST, kind: 'error' });
    expect(r.door.state().play).not.toBeNull();
  });

  it('signing out drops the session and its banner with the marker: a later online answer changes nothing', async () => {
    const r = await lostInWorld({ down: 'offline' });
    r.door.signOut();
    r.status.server = 'online';
    await r.clock.advance(STATUS_RETRY_MS);
    expect(r.door.state().session).toBeNull();
  });
});


// -------------------------------------------------------------------------
// S4: the engine adopts the door's live session.

/** The wrapped connection under a DoorConnection: records what it is asked, emits what a test makes it. */
class MiniInner {
  datIterations = { portal: 0, cell: 0, language: 0 };
  loginProfile = EOR_LOGIN_PROFILE;
  isConnected = false;
  bridgeUrl = 'wss://relay.test/relay';
  listeners: ConnectionListener[] = [];
  connects = 0;
  disconnects = 0;
  setUrl(u: string): void { this.bridgeUrl = u; }
  connect(): void { this.connects++; }
  disconnect(): void { this.disconnects++; }
  sendMessage(): void { /* not under test */ }
  sendCharacterLogOff(): void { /* not under test */ }
  requestRoutinesGrant(): void { /* not under test */ }
  sendBridgeText(): void { /* not under test */ }
  handover(): void { /* not under test */ }
  async checkHealth(): Promise<never> { throw new Error('not under test'); }
  getLinkStatus(): never { throw new Error('not under test'); }
  getPacketLossPercentage(): number { return 0; }
  getDiagnostics(): never { throw new Error('not under test'); }
  on(l: ConnectionListener): void { this.listeners.push(l); }
  off(l: ConnectionListener): void { this.listeners = this.listeners.filter((x) => x !== l); }
  emit(e: ConnectionEvent): void { for (const l of this.listeners.slice()) l(e); }
}
function charList(account: string): Uint8Array {
  const w = new BinaryWriter(128);
  w.writeUInt32(0); w.writeUInt32(1); w.writeUInt32(AERIN); w.writeString16('Aerin Vale'); w.writeUInt32(0);
  w.writeUInt32(0); w.writeUInt32(11); w.writeString16(account); w.writeUInt32(1); w.writeUInt32(1);
  return w.toBuffer();
}
/** The door's DoorConnection, signed in at character select as `lanternrunner` (the session() credentials). */
function signedIn(account = 'lanternrunner', secret = 'hunter2hunter2') { // privacy-scan: allow secret=hunter2hunter2
  const inner = new MiniInner();
  const dc = new DoorConnection(inner as unknown as NetConnection, { doorProfile: EOR_LOGIN_PROFILE });
  dc.door().connect(account, secret);
  inner.emit({ type: 'connected' }); inner.emit({ type: 'serverReached' }); inner.emit({ type: 'handshakeComplete' });
  inner.emit({ type: 'characterList', data: charList(account) });
  return { inner, dc };
}
/** A door that has a connection and counts idle() calls (the headless-session wait the live path must skip). */
class ConnDoor extends FakeDoor {
  idles = 0;
  ended: Array<boolean | undefined> = [];
  constructor(public dc: DoorConnection | null) { super(); }
  connection() { return this.dc; }
  override idle() { this.idles++; return this.idleGate; }
  override resume(o: { notice: string | null; cause?: string; engineEnded?: boolean }) { super.resume(o); this.ended.push(o.engineEnded); }
}

describe('S4: hookAdoptConnection and hookLeaveSession with no door are the old path', () => {
  it('no door: no connection to adopt, and a leave disconnects', () => {
    const h = new FrontDoorHandoff();
    expect(hookAdoptConnection(h)).toBeNull();
    expect(h.takeConnection()).toBeNull();
    for (const why of ['world_box', 'exit_logoff', 'refused', 'connection_lost', 'account_ended']) expect(hookLeaveSession(why, h)).toBe('disconnect');
    let old = 0;
    hookLeaveEnd(h, () => { old++; });
    expect(old).toBe(1); // the engine's own aceConnection.disconnect()
  });

  it('a door that has no connection (not signed in yet, or one without the seam) hands out none', () => {
    const h = new FrontDoorHandoff();
    h.attach(new FakeDoor());
    expect(hookAdoptConnection(h)).toBeNull();
    h.attach(new ConnDoor(null));
    expect(hookAdoptConnection(h)).toBeNull();
    let old = 0;
    hookLeaveEnd(h, () => { old++; });
    expect(old).toBe(1);
  });

  it('with a door and its connection while the DOOR still owns the session: every leave disconnects (nothing of the engine to keep)', () => {
    const { dc } = signedIn();
    const h = new FrontDoorHandoff();
    h.attach(new ConnDoor(dc));
    for (const why of ['world_box', 'exit_logoff', 'refused', 'connection_lost', 'account_ended']) expect(hookLeaveSession(why, h)).toBe('disconnect');
  });

  it('S5: only the logoff leave keeps the session, and only while the engine\'s session is up and past login; refused, drop, error and the rest still disconnect', () => {
    const { dc, inner } = signedIn();
    dc.connect('lanternrunner', 'hunter2hunter2'); // the engine adopted it
    const h = new FrontDoorHandoff();
    h.attach(new ConnDoor(dc));
    expect(h.engineSessionLive()).toBe(true);
    expect(hookLeaveSession('exit_logoff', h)).toBe('keep');
    for (const why of ['world_box', 'exit_game', 'refused', 'connection_lost', 'account_ended', 'server_died', '']) expect(hookLeaveSession(why, h), why).toBe('disconnect');
    // the session died under the engine: nothing to keep
    inner.emit({ type: 'disconnected', everOpened: true, deliberate: false });
    expect(h.engineSessionLive()).toBe(false);
    expect(hookLeaveSession('exit_logoff', h)).toBe('disconnect');
  });

  it('S5: a refused leave on the same live engine session really disconnects, a logoff leave really keeps (real hookLeaveSession, through leaving + hookLeaveEnd)', async () => {
    for (const [why, keep] of [['refused', false], ['exit_logoff', true]] as const) {
      const { dc, inner } = signedIn();
      dc.connect('lanternrunner', 'hunter2hunter2');
      const h = new FrontDoorHandoff();
      h.attach(new ConnDoor(dc));
      h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
      ask(h);
      await ticks(4);
      h.characterList(ENGINE_LIST, { resuming: false });
      h.worldEntered();
      expect(h.leaving(why === 'refused' ? 'nope' : undefined, undefined, why)).not.toBe('old');
      expect(h.leaveKeepsSession()).toBe(keep);
      hookLeaveEnd(h, () => { throw new Error('old path'); });
      expect(inner.disconnects, why).toBe(keep ? 0 : 1);
      expect(dc.session.live).toBe(keep);
    }
  });

  it('S5: a kept session that has already ended when the door resumes takes the normal re-list path: re-list after ACE_RELEASE_MS, and the door is told an engine session ended', async () => {
    const { dc, inner } = signedIn();
    dc.connect('lanternrunner', 'hunter2hunter2'); // the engine adopted it (the door's own session had ended earlier: the engine's is what the logoff keeps)
    const clock = fakeClock();
    const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, enterTimeoutMs: 100_000 });
    const door = new ConnDoor(dc);
    h.attach(door);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    ask(h);
    await ticks(4);
    h.characterList(ENGINE_LIST, { resuming: false });
    h.worldEntered();
    h.leaving(undefined, undefined, 'exit_logoff');
    expect(h.leaveKeepsSession()).toBe(true);
    hookLeaveEnd(h, () => { throw new Error('old path'); });
    // the door's session object closed the unrecorded session at the release (DoorSession.engineReleased): it is gone before takeLogin
    inner.emit({ type: 'disconnected', everOpened: true, deliberate: true });
    expect(dc.session.live).toBe(false);
    void h.takeLogin();
    await clock.advance(ACE_RELEASE_MS - 200);
    expect(door.calls.filter((c) => c === 'refresh').length).toBe(0);
    await clock.advance(400);
    expect(door.calls.filter((c) => c === 'refresh').length).toBe(1);
    expect(door.ended).toEqual([true]);
  });

  it('S5: a kept leave\'s return to the door asks for NO re-list and stamps no release wait; a disconnecting leave still re-lists after the wait', async () => {
    for (const keep of [true, false]) {
      const { dc } = signedIn();
      dc.connect('lanternrunner', 'hunter2hunter2');
      const clock = fakeClock();
      const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, enterTimeoutMs: 100_000 });
      const door = new ConnDoor(dc);
      h.attach(door);
      h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
      ask(h);
      await ticks(4);
      h.characterList(ENGINE_LIST, { resuming: false });
      h.worldEntered();
      h.leaving(undefined, undefined, keep ? 'exit_logoff' : 'refused');
      hookLeaveEnd(h, () => { throw new Error('old path'); });
      void h.takeLogin();
      await clock.advance(ACE_RELEASE_MS * 3);
      expect(door.calls.filter((c) => c === 'refresh').length, keep ? 'kept' : 'disconnected').toBe(keep ? 0 : 1);
      expect(door.ended).toEqual([!keep]);
    }
  });

  it('hookConnectAdopts / hookConnectDelay: 0 ms only for a connect that adopts; the old delay for a fresh login, and with no door connection', () => {
    const { dc } = signedIn();
    expect(hookConnectAdopts(dc, 'lanternrunner', 'hunter2hunter2')).toBe(true);
    expect(hookConnectDelay(dc, 'lanternrunner', 'hunter2hunter2', 750)).toBe(0);
    expect(hookConnectAdopts(dc, 'lanternrunner', 'another-password')).toBe(false);
    expect(hookConnectDelay(dc, 'lanternrunner', 'another-password', 750)).toBe(750);
    expect(hookConnectAdopts(null, 'lanternrunner', 'hunter2hunter2')).toBe(false);
    expect(hookConnectDelay(null, 'lanternrunner', 'hunter2hunter2', 750)).toBe(750);
  });
});

describe('S4: the hand-off on a live session', () => {
  it('Play on a live session: takeLogin resolves with no wait, the door\'s idle() is not asked, and the connection is the door\'s one object every time', async () => {
    const { dc } = signedIn();
    const { h, clock } = rig();
    const door = new ConnDoor(dc);
    h.attach(door);
    expect(hookAdoptConnection(h)).toBe(dc);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    const a = ask(h);
    await ticks(4); // no clock.advance: the manual clock never moved
    expect(a.got).toMatchObject({ guid: AERIN, username: 'lanternrunner' });
    expect(door.idles).toBe(0);
    expect(clock.pending()).toBe(1); // the no-progress timer only: no release wait was set
    expect(hookAdoptConnection(h)).toBe(dc);
    expect(h.state()).toBe('connecting');
  });

  it('the same Play after a leave that ENDED the session waits: idle() is asked, and the login goes only ACE_RELEASE_MS after the leave', async () => {
    const { dc, inner } = signedIn();
    const { h, clock } = rig();
    const door = new ConnDoor(dc);
    h.attach(door);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    const first = ask(h);
    await ticks(4);
    expect(first.got).not.toBeNull();
    h.characterList(ENGINE_LIST, { resuming: false });
    h.worldEntered();
    expect(h.leaving(undefined, undefined, 'exit_logoff')).toBe('door');
    hookLeaveEnd(h, () => { throw new Error('old path'); }); // released: the session ended
    expect(inner.disconnects).toBe(1);
    const again = ask(h);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await clock.advance(ACE_RELEASE_MS - 10);
    expect(again.got).toBeNull(); // not adoptable: the release wait applies
    expect(door.idles).toBeGreaterThan(0);
    await clock.advance(10);
    expect(again.got).toMatchObject({ guid: AERIN });
  });

  it('leave -> release -> the door signs the account in again -> the next Play is adopted with no wait (the release wait never applies to a live session)', async () => {
    const { dc, inner } = signedIn();
    const { h, clock } = rig();
    const door = new ConnDoor(dc);
    h.attach(door);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    ask(h);
    await ticks(4);
    h.characterList(ENGINE_LIST, { resuming: false });
    h.worldEntered();
    h.leaving(undefined, { noRelist: true }, 'exit_logoff');
    hookLeaveEnd(h, () => { throw new Error('old path'); });
    expect(inner.disconnects).toBe(1);
    expect(dc.owner).toBe('door');
    ask(h); // runLauncher again
    await clock.advance(50);
    // the door's fresh sign-in (its own refresh, after the release wait) is live again
    inner.emit({ type: 'disconnected', everOpened: true, deliberate: true }); // the old socket's close
    dc.door().connect('lanternrunner', 'hunter2hunter2');
    inner.emit({ type: 'connected' }); inner.emit({ type: 'serverReached' }); inner.emit({ type: 'handshakeComplete' });
    inner.emit({ type: 'characterList', data: charList('lanternrunner') });
    const before = door.idles;
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await ticks(4); // still 50 ms after the leave: a wait would still be pending
    expect(door.idles).toBe(before);
    expect(h.state()).toBe('connecting');
  });

  it('a session held for ANOTHER account is not adopted: the Play takes the idle() path', async () => {
    const { dc } = signedIn('someone-else', 'pw');
    const { h } = rig();
    const door = new ConnDoor(dc);
    h.attach(door);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    ask(h);
    await ticks(4);
    expect(door.idles).toBe(1);
  });

  it('a session the engine already owns is not adoptable (mid-world), whatever the flags say', async () => {
    const { dc } = signedIn();
    dc.connect('lanternrunner', 'hunter2hunter2'); // the engine took it
    const { h } = rig();
    h.attach(new ConnDoor(dc));
    expect(h.sessionAdoptable()).toBe(false);
  });

  it('leaving() stamps the release window only when the leave disconnects: a leave that keeps the session (S5\'s seam) waits for nothing and tells the door nothing ended', async () => {
    for (const keep of [false, true]) {
      const { dc } = signedIn();
      const clock = fakeClock();
      const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, enterTimeoutMs: 100_000, leaveSession: () => (keep ? 'keep' : 'disconnect') });
      const door = new ConnDoor(dc);
      h.attach(door);
      h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
      ask(h);
      await ticks(4);
      h.characterList(ENGINE_LIST, { resuming: false });
      h.worldEntered();
      h.leaving(undefined, { noRelist: true }, 'exit_logoff');
      expect(h.leaveKeepsSession()).toBe(keep);
      hookLeaveEnd(h, () => { throw new Error('old path'); });
      expect(dc.session.live).toBe(keep); // keep: the session is still up for the door
      const again = ask(h);
      expect(door.ended).toEqual([!keep]); // resume({ engineEnded }): a kept session did not end
      h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
      await ticks(4); // no clock.advance
      // Kept: no release window was stamped and the live session is adopted at once. Disconnected: Play waits out the window.
      expect(again.got !== null).toBe(keep);
    }
  });

  it('abandon() (a URL login, an era reload) ends the door\'s session and drops the connection: the page logs in fresh as before', () => {
    const { dc, inner } = signedIn();
    const h = new FrontDoorHandoff();
    const door = new ConnDoor(dc);
    h.attach(door);
    expect(hookAdoptConnection(h)).toBe(dc);
    h.abandon();
    expect(inner.disconnects).toBe(1);
    expect(dc.session.live).toBe(false);
    expect(hookAdoptConnection(h)).toBeNull();
    expect(door.calls).toContain('dispose');
  });
});

describe('the door stays up after Play until the arrival has a picture (frontdoor/doorLinks.ts)', () => {
  async function arriving(queued = true) {
    const clock = fakeClock();
    const links = new DoorLinks({ set: clock.setTimer, clear: clock.clearTimer });
    const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, enterTimeoutMs: 100_000, links });
    const q = { inFlight: false, busy: true, whenQuiet: () => undefined, hold: null, shortestFirst: null, topTier: null as (() => number) | null, covered: null as (() => boolean) | null };
    if (queued) links.open(q, () => h.state() === 'door');
    const door = new FakeDoor();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    const restricted = (): boolean => q.topTier?.() === 0 && q.covered?.() === true;
    const enter = (): void => { h.characterList(ENGINE_LIST, { resuming: false }); door.calls.length = 0; h.worldEntered(); };
    return { clock, links, h, door, restricted, enter };
  }

  it('from Play only the tunnel\'s program may go out, and entering the world leaves the door up until the picture', async () => {
    const r = await arriving();
    expect(r.restricted()).toBe(true);
    r.enter();
    expect([r.door.calls, r.h.state(), r.restricted()]).toEqual([[], 'world', true]);
    r.links.arrived();
    r.links.arrived();
    expect([r.door.calls, r.restricted()]).toEqual([['suspend'], false]);
    await r.clock.advance(TUNNEL_WAIT_MS * 2);
    expect(r.door.calls).toEqual(['suspend']);
  });

  it('no picture at all: it ends by itself TUNNEL_WAIT_MS after the world is entered', async () => {
    const r = await arriving();
    r.enter();
    await r.clock.advance(TUNNEL_WAIT_MS - 1);
    expect(r.door.calls).toEqual([]);
    await r.clock.advance(1);
    expect([r.door.calls, r.restricted()]).toEqual([['suspend'], false]);
  });

  it('a picture before the world is entered: the door leaves at once, as without the early links', async () => {
    for (const queued of [true, false]) {
      const r = await arriving(queued);
      if (queued) r.links.arrived();
      r.enter();
      expect([queued, r.door.calls, r.restricted()]).toEqual([queued, ['suspend'], false]);
    }
  });

  it('the context lost while the door waits', async () => {
    const r = await arriving();
    r.enter();
    r.links.lost();
    expect([r.door.calls, r.restricted()]).toEqual([['suspend'], false]);
  });

  it('a refused login, and a leave while the door still waits, bring the door back as always with nothing kept back', async () => {
    const refused = await arriving();
    refused.door.calls.length = 0;
    refused.h.leaving('The server refused the login.');
    ask(refused.h);
    expect([refused.door.calls, refused.restricted()]).toEqual([['resume'], false]);
    const left = await arriving();
    left.enter();
    left.h.leaving();
    ask(left.h);
    expect([left.door.calls, left.restricted()]).toEqual([['suspend', 'resume'], false]);
    await left.clock.advance(TUNNEL_WAIT_MS * 2);
    expect(left.door.calls.filter((c) => c === 'suspend')).toHaveLength(1);
  });

  it('a login that steps the door aside keeps nothing back', async () => {
    const r = await arriving();
    r.h.abandon();
    expect(r.restricted()).toBe(false);
  });
});
