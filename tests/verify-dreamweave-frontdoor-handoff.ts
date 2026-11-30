/**
 * DreamWeave front door, step 5: the hand-off to the game engine (frontdoor/handoff.ts) and the door API it drives
 * (suspend / resume / refresh / idle in frontDoor.ts), plus bootEntry.ts attaching the mounted door.
 *
 * main.ts is not importable in a test, so the engine side is a fake that makes the calls main.ts makes, in its order:
 * runLauncher -> takeLogin -> (connect) -> characterList -> autoEnter -> worldEntered; logout / Exit Game / a refusal
 * -> leaving -> runLauncher -> takeLogin again.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { HeadlessListOptions, ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { createFrontDoor, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { FrontDoorHandoff, type HandoffDoor, type HandoffLogin, type EngineSlot } from '../packages/renderer/src/dreamweave/frontdoor/handoff.js';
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

/** A manual clock: timers run only when the test says so. */
function fakeClock() {
  let next = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => { const id = next++; timers.set(id, { fn, ms }); return id; },
    clearTimer: (t: unknown) => { timers.delete(t as number); },
    /** Run every timer of exactly `ms`. */
    fire(ms: number) { for (const [id, t] of [...timers]) if (t.ms === ms) { timers.delete(id); t.fn(); } },
    pending: (ms: number) => [...timers.values()].filter((t) => t.ms === ms).length,
  };
}

class FakeDoor implements HandoffDoor {
  calls: string[] = [];
  resumes: Array<string | null> = [];
  idleGate: Promise<void> = Promise.resolve();
  suspend() { this.calls.push('suspend'); }
  resume(o: { notice: string | null }) { this.calls.push('resume'); this.resumes.push(o.notice); }
  async refresh() { this.calls.push('refresh'); }
  idle() { return this.idleGate; }
  dispose() { this.calls.push('dispose'); }
}

const session = (over: Partial<Session> = {}): Session => ({ username: 'lanternrunner', password: 'hunter2hunter2', accountName: 'lanternrunner', characters: [], slotCount: 11, likelyCreated: false, notice: null, ...over });
const slotOf = (guid: number, name: string): CharacterSlot => ({ guid, name, deleted: false });
const ENGINE_LIST: EngineSlot[] = [{ id: String(AERIN), name: 'Aerin Vale', deleteTime: 0 }, { id: String(TALMOR), name: "Tal'mor", deleteTime: 0 }, { id: String(GONE), name: 'Old Hero', deleteTime: 1800000000 }];

function rig(o: { timeout?: number; delay?: number } = {}) {
  const clock = fakeClock();
  const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, enterTimeoutMs: o.timeout ?? 1000, refreshDelayMs: o.delay ?? 50 });
  const door = new FakeDoor();
  const aborts: string[] = [];
  h.onAbort((m) => aborts.push(m));
  return { h, door, clock, aborts };
}
/** What main.ts's runLauncher does with the door: await its login. */
async function runLauncher(h: FrontDoorHandoff): Promise<HandoffLogin | 'none'> {
  const p = h.takeLogin();
  return p ? await p : 'none';
}

// -------------------------------------------------------------------------
describe('the hand-off controller: Play to the world', () => {
  it('Play before the engine asks: takeLogin resolves at once with the session credentials and the chosen guid', async () => {
    const { h, door } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    expect(h.state()).toBe('pending');
    expect(await runLauncher(h)).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: TALMOR, name: "Tal'mor" });
    expect(h.state()).toBe('connecting');
    expect(h.preWorld()).toBe(true);
    expect(door.calls).toEqual([]); // first boot: the door is already up, nothing to resume
  });

  it('the engine asks first: takeLogin waits for Play', async () => {
    const { h, door } = rig();
    h.attach(door);
    let got: HandoffLogin | null = null;
    void h.takeLogin()!.then((l) => { got = l; });
    await ticks(3);
    expect(got).toBeNull();
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await ticks(3);
    expect(got).toMatchObject({ guid: AERIN, username: 'lanternrunner' });
  });

  it('the CharacterList after the login enters the chosen character, by guid', async () => {
    const { h, door } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    await runLauncher(h);
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'enter', slot: ENGINE_LIST[1] });
    expect(h.state()).toBe('entering');
    // A second list while the enter runs is dropped, never a second enter.
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'ignore' });
    h.worldEntered();
    expect(door.calls).toEqual(['suspend']);
    expect(h.preWorld()).toBe(false);
  });

  it('no double hand-off: a second Play while one is pending or under way is ignored', async () => {
    const { h, door } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session({ username: 'other' }));
    const l = await runLauncher(h);
    expect(l).toMatchObject({ guid: TALMOR, username: 'lanternrunner' });
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    expect(h.state()).toBe('connecting');
    // The engine asking again (it never does mid-login) gets nothing until a real Play.
    let second: HandoffLogin | null = null;
    h.characterList(ENGINE_LIST, { resuming: false });
    h.worldEntered();
    void h.takeLogin()!.then((x) => { second = x; });
    await ticks(3);
    expect(second).toBeNull();
  });

  it('one ACE session at a time: the login is handed over only once the door\'s own headless sessions are done', async () => {
    const { h, door } = rig();
    let release!: () => void;
    door.idleGate = new Promise<void>((r) => { release = r; });
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    let got: HandoffLogin | null = null;
    void h.takeLogin()!.then((l) => { got = l; });
    await ticks(4);
    expect(got).toBeNull();
    expect(h.state()).toBe('pending');
    release();
    await ticks(4);
    expect(got).toMatchObject({ guid: TALMOR });
  });
});

describe('the hand-off controller: failures come back to the door', () => {
  it('the chosen character is gone (absent, or pending deletion): missing, with the banner text', async () => {
    for (const guid of [999, GONE]) {
      const { h, door } = rig();
      h.attach(door);
      h.onPlay(slotOf(guid, 'x'), session());
      await runLauncher(h);
      expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'missing', message: HANDOFF_COPY.characterMissing });
    }
  });

  it('a refusal (main.ts leaveForLauncher) is the banner the door comes back with, on the same account', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    await runLauncher(h);
    expect(h.leaving('The server refused the login.')).toBe(true);
    const again = h.takeLogin();
    expect(again).not.toBeNull();
    expect(door.calls).toEqual(['resume']);
    expect(door.resumes).toEqual(['The server refused the login.']);
    expect(h.state()).toBe('door');
    expect(h.preWorld()).toBe(false);
    clock.fire(50);
    expect(door.calls).toEqual(['resume', 'refresh']);
  });

  it('an enter that never reaches the world times out to the door; one that does is never aborted', async () => {
    const a = rig({ timeout: 1000 });
    a.h.attach(a.door);
    a.h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    await runLauncher(a.h);
    a.h.characterList(ENGINE_LIST, { resuming: false });
    a.clock.fire(1000);
    expect(a.aborts).toEqual([HANDOFF_COPY.enterTimedOut]);

    const b = rig({ timeout: 1000 });
    b.h.attach(b.door);
    b.h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    await runLauncher(b.h);
    b.h.characterList(ENGINE_LIST, { resuming: false });
    b.h.worldEntered();
    expect(b.clock.pending(1000)).toBe(0);
    b.clock.fire(1000);
    expect(b.aborts).toEqual([]);
  });
});

describe('the hand-off controller: back from the world', () => {
  async function inWorld() {
    const r = rig();
    r.h.attach(r.door);
    r.h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    await runLauncher(r.h);
    r.h.characterList(ENGINE_LIST, { resuming: false });
    r.h.worldEntered();
    r.door.calls.length = 0;
    return r;
  }

  it('logout and Exit Game (both leaveForLauncher, no refusal): the door resumes on select with no banner, re-lists after the delay, and Play enters again', async () => {
    const { h, door, clock } = await inWorld();
    expect(h.leaving()).toBe(true);
    let got: HandoffLogin | null = null;
    void h.takeLogin()!.then((l) => { got = l; });
    expect(door.calls).toEqual(['resume']);
    expect(door.resumes).toEqual([null]);
    expect(door.calls).not.toContain('refresh'); // not before the server released the account
    clock.fire(50);
    expect(door.calls).toEqual(['resume', 'refresh']);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await ticks(3);
    expect(got).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: AERIN, name: 'Aerin Vale' });
  });

  it('a CharacterList in the world that is not the drop resume (Quit Game\'s relaunch) goes back to the door; the resume is the engine\'s', async () => {
    const { h } = await inWorld();
    expect(h.characterList(ENGINE_LIST, { resuming: true })).toBeNull();
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'door' });
  });

  it('a late list from the session just closed, while the door is up, is ignored', async () => {
    const { h } = await inWorld();
    h.leaving();
    void h.takeLogin();
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'ignore' });
  });
});

describe('the hand-off controller: door off', () => {
  it('nothing attached: every engine call is inert (main.ts runs its old paths)', () => {
    const { h, aborts } = rig();
    expect(h.inCharge()).toBe(false);
    expect(h.takeLogin()).toBeNull();
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toBeNull();
    expect(h.leaving('refused')).toBe(false);
    expect(h.preWorld()).toBe(false);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    h.worldEntered();
    expect(h.state()).toBe('door');
    expect(aborts).toEqual([]);
  });

  it('abandon (URL login, era reload): the door is disposed and the controller goes inert', () => {
    const { h, door } = rig();
    h.attach(door);
    h.abandon();
    expect(door.calls).toEqual(['dispose']);
    expect(h.takeLogin()).toBeNull();
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toBeNull();
  });
});

// -------------------------------------------------------------------------
// The real door driven by the real controller.

class FakeLookPreview implements LookPreviewLike {
  disposed = 0;
  setLook = async (): Promise<void> => undefined;
  rotate = (): void => undefined;
  onStatus = (): (() => void) => () => undefined;
  dispose = (): void => { this.disposed++; };
}
const listed = (): ListOutcome => ({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [slotOf(AERIN, 'Aerin Vale'), slotOf(TALMOR, "Tal'mor")], summaries: null });

async function doorRig(o: { gateList?: boolean } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
  const doc = win.document as Document;
  const lists: HeadlessListOptions[] = [];
  const previews: FakeLookPreview[] = [];
  const clock = fakeClock();
  let releaseList: () => void = () => undefined;
  const listGate = (): Promise<void> => (o.gateList && lists.length > 1 ? new Promise<void>((res) => { releaseList = res; }) : Promise.resolve());
  const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, enterTimeoutMs: 1000, refreshDelayMs: 50 });
  const door: FrontDoor = createFrontDoor({
    doc,
    account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async (opts) => { lists.push(opts); await listGate(); return listed(); }, save: async () => undefined, getStored: async () => null },
    files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    creator: { loadCatalog: () => new Promise(() => undefined), create: async () => ({ kind: 'error' as const, message: 'unused' }) },
    selectPreview: () => { const p = new FakeLookPreview(); previews.push(p); return p; },
    onPlay: h.onPlay,
  });
  h.attach(door);
  door.markFilesReady();
  await ticks(2);
  const set = (id: string, v: string): void => { const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
  set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
  doc.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
  await ticks(12);
  const q = <E extends Element = HTMLElement>(sel: string): E => { const e = doc.querySelector<E>(sel); if (!e) throw new Error(`no ${sel}`); return e; };
  const card = (name: string): HTMLButtonElement => [...doc.querySelectorAll<HTMLButtonElement>('.dwfs-card')].find((b) => b.querySelector('.dwfs-card-name')!.textContent === name)!;
  return { win, doc, door, h, clock, lists, previews, q, card, releaseList: () => releaseList() };
}

describe('the real door with the controller', () => {
  it('Play -> login; the door stays on "Entering Dereth..." (no Sign out) until the world, then hides and disposes its preview', async () => {
    const r = await doorRig();
    expect(r.door.state().view).toBe('character');
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    const login = await r.h.takeLogin()!;
    expect(login).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: TALMOR, name: "Tal'mor" });
    expect(r.q('.dwfs-play').textContent).toBe(SELECT_COPY.entering);
    expect(r.door.root.style.display).toBe('');
    expect(r.doc.querySelector('.dwfd-signout, [data-action="signout"]')).toBeNull();
    expect(r.doc.body.textContent).not.toContain('lanternrunner'); // the header's signed-in account (and its Sign out) is gone while handed
    expect(isFrontDoorActive()).toBe(true);
    r.h.characterList([{ id: String(TALMOR), name: "Tal'mor", deleteTime: 0 }], { resuming: false });
    r.h.worldEntered();
    expect(r.door.root.style.display).toBe('none');
    expect(r.previews.at(-1)!.disposed).toBe(1);
    expect(r.doc.querySelector('.dwfs-card')).toBeNull();
    expect(isFrontDoorActive()).toBe(false); // README: the hand-off clears the old auto-login suppression
  });

  it('logout / Exit Game: the door is back on select for the SAME account, Play unlocked, re-listed with summaries; Play again hands over again', async () => {
    const r = await doorRig();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    await r.h.takeLogin()!;
    r.h.characterList([{ id: String(AERIN), name: 'Aerin Vale', deleteTime: 0 }], { resuming: false });
    r.h.worldEntered();
    expect(r.lists).toHaveLength(1);
    r.h.leaving();
    let second: HandoffLogin | null = null;
    void r.h.takeLogin()!.then((l) => { second = l; });
    await ticks(2);
    expect(r.door.root.style.display).toBe('');
    expect(r.door.state().view).toBe('character');
    expect(r.door.state().session!.username).toBe('lanternrunner');
    expect(r.door.state().play).toBeNull();
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(false);
    expect(r.q('.dwfs-notice').hidden).toBe(true);
    expect(isFrontDoorActive()).toBe(true);
    r.clock.fire(50);
    await ticks(4);
    expect(r.lists).toHaveLength(2);
    expect(r.lists[1]).toMatchObject({ username: 'lanternrunner', password: 'hunter2hunter2', withSummaries: true });
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    await ticks(4);
    expect(second).toMatchObject({ guid: TALMOR, username: 'lanternrunner' });
  });

  it('a failed enter: back on select with the refusal as an error banner, never a dead screen', async () => {
    const r = await doorRig();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    await r.h.takeLogin()!;
    r.h.characterList([], { resuming: false }); // the character is gone
    r.h.leaving(HANDOFF_COPY.characterMissing);
    void r.h.takeLogin();
    await ticks(2);
    const n = r.q('.dwfs-notice');
    expect(n.hidden).toBe(false);
    expect(n.textContent).toBe(HANDOFF_COPY.characterMissing);
    expect(n.dataset.kind).toBe('error');
    expect(n.getAttribute('role')).toBe('alert');
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(false);
    expect(r.door.state().play).toBeNull();
  });

  it('a re-list still running holds the hand-off until it finishes (one ACE session at a time)', async () => {
    const r = await doorRig({ gateList: true });
    r.q<HTMLButtonElement>('.dwfs-play').click(); // Play while nothing runs: handed straight over
    await r.h.takeLogin()!;
    r.h.leaving();
    void r.h.takeLogin(); // back on select; the re-list starts after the delay
    r.clock.fire(50);
    await ticks(2);
    expect(r.lists).toHaveLength(2);
    r.q<HTMLButtonElement>('.dwfs-play').click();
    let got: HandoffLogin | null = null;
    // The controller already holds a waiter from the takeLogin above; ask through it as main.ts would (one waiter).
    void r.h.takeLogin()!.then((l) => { got = l; });
    await ticks(6);
    expect(got).toBeNull();
    expect(r.h.state()).toBe('pending');
    r.releaseList();
    await ticks(6);
    expect(got).toMatchObject({ guid: AERIN });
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
