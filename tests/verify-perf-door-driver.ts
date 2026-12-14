/**
 * The front-door perf harness (re-homed from verify-perf-warm-w0 when the three warm census was deleted in C0w; the subject here is not the warm):
 * tools/lib/game-session.ts `driveDoor` / `doorAction`, tools/lib/perf-measure-lib.ts `handoffMeasures` / `doorArgs`, and the hand-off's perf marks
 * (frontdoor/handoff.ts HandoffMarks).
 *
 * (a) `driveDoor` is the REAL driver, run against the REAL front door (createFrontDoor + FrontDoorHandoff, happy-dom): a fake Playwright
 *     page forwards evaluate / fill / click to that DOM, so the selectors, `data-dw-test` hooks and the snapshot script are proven against
 *     the shipped views, and a renamed hook fails here instead of in a live run.
 * (b) The marks the hand-off records, read through `handoffMeasures` into the rows.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { createFrontDoor, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { mountFrontDoor, withDollProbe } from '../packages/renderer/src/dreamweave/frontdoor/index.js';
import { setDebugGlobalsEnabledForTest } from '../packages/renderer/src/utils/debugGlobals.js';
import { ACE_RELEASE_MS, FrontDoorHandoff, frontDoorHandoff } from '../packages/renderer/src/dreamweave/frontdoor/handoff.js';
import type { LookPreviewLike } from '../packages/renderer/src/dreamweave/frontdoor/select/selectView.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import type { CharacterSlot } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import type { ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';
import {
  DOOR_MARKS_JS, DOOR_MAX_ATTEMPTS, DOOR_RELEASE_MS, launchModeOf, runtimeConfigBody, loadRuntimeConfigBody, DOOR_SELECTORS, DOOR_SNAPSHOT_JS, doorAction, doorUrl, driveDoor, persistentLaunchArgs, withParams, gameUrl, prepareDoorPage,
  type DoorSnapshot,
} from '../tools/lib/game-session.ts';
import { doorArgs, doorPasswordError, handoffMeasures, loginHitchMeasures, measureKind, warmCensusMeasures } from '../tools/lib/perf-measure-lib.ts';

// Obvious dummies, built from pieces so no credential literal sits in the file (privacy scan).
const PW = ['pass', 'word'].join('');
const FIXTURE_SECRET = ['fixture', PW].join('-');

afterEach(() => { resetReturnWiring(); resetEdition(); vi.restoreAllMocks(); });

const AERIN = 1342177281;
const TALMOR = 1342177282;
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
  };
  return c;
}

// ---------------------------------------------------------------------------------------------------------
// (a) + (b): the real driver against the real door
// ---------------------------------------------------------------------------------------------------------

class FakeDoll implements LookPreviewLike {
  frames = 0;
  setLook = async (): Promise<void> => undefined;
  rotate = (): void => undefined;
  onStatus = (): (() => void) => () => undefined;
  dispose = (): void => undefined;
}
const slot = (guid: number, name: string): CharacterSlot => ({ guid, name, deleted: false });
const listedWith = (chars: CharacterSlot[]): ListOutcome => ({ kind: 'listed', accountName: 'fixture-account', slotCount: 11, characters: chars, summaries: null });

interface DoorRigOptions { characters?: CharacterSlot[]; refuseFirst?: number }
async function doorRig(o: DoorRigOptions = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
  const doc = win.document as Document;
  const clock = fakeClock();
  const doll = new FakeDoll();
  let lists = 0;
  const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, perfNow: clock.now, enterTimeoutMs: 100_000 });
  h.setDollProbe(() => doll.frames);
  const door: FrontDoor = createFrontDoor({
    doc,
    clock: { now: clock.now, sleep: clock.sleep },
    watchdog: { set: () => null, clear: () => undefined },
    account: {
      server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, save: async () => undefined, getStored: async () => null,
      list: async () => { lists++; return lists <= (o.refuseFirst ?? 0) ? { kind: 'failed', reason: 'account_in_use' } as ListOutcome : listedWith(o.characters ?? [slot(AERIN, 'Aerin Vale'), slot(TALMOR, 'Fixture Char')]); },
    },
    files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    creator: { loadCatalog: () => new Promise(() => undefined), create: async () => ({ kind: 'error' as const, message: 'unused' }) },
    selectPreview: () => doll,
    onPlay: h.onPlay,
  });
  h.attach(door);
  door.markFilesReady();
  await ticks(2);
  // The marks the page exposes (frontdoor/index.ts mountFrontDoor), read the way DOOR_MARKS_JS reads them.
  const g = { __dwFrontDoor: { get marks() { return h.marks; } } };
  /** A Playwright Page stand-in: evaluate runs the real page-side scripts against the real door DOM. */
  const page = {
    async evaluate(script: string) { return new Function('document', 'window', `return ${script}`)(doc, Object.assign(win, g)); },
    async fill(sel: string, v: string) { const i = doc.querySelector<HTMLInputElement>(sel); if (!i) throw new Error(`no ${sel}`); i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); },
    async click(sel: string) {
      const e = doc.querySelector<HTMLElement>(sel);
      if (!e) throw new Error(`no ${sel}`);
      e.click();
      if ((e as HTMLButtonElement).type === 'submit') e.closest('form')?.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    },
    async waitForTimeout(ms: number) { await clock.advance(ms); },
    async waitForFunction(script: string, _arg: unknown, opts: { timeout?: number; polling?: number } = {}) {
      const stop = clock.now() + (opts.timeout ?? 30_000);
      while (clock.now() <= stop) { if (await this.evaluate(script)) return true; await clock.advance(opts.polling ?? 100); }
      throw new Error('waitForFunction timed out');
    },
  };
  return { win, doc, door, h, clock, doll, page, get lists() { return lists; } };
}

const fakePage = (p: unknown) => p as Parameters<typeof driveDoor>[0];

describe('driveDoor against the real front door', () => {
  it('signs in, picks the character by name, waits for the engine to park, dwells, runs beforePlay, then presses Play', async () => {
    const r = await doorRig();
    const order: string[] = [];
    let parked = false;
    const drive = driveDoor(fakePage(r.page), {
      account: 'fixture-account', password: FIXTURE_SECRET, character: 'Fixture Char', selectDwellMs: 3000, log: () => undefined,
      beforePlay: async () => { order.push(`beforePlay@${r.clock.now()} state=${r.h.state()}`); },
    });
    // The engine parks in runLauncher a little later than the door is ready: the driver must wait for it.
    void (async () => { await r.clock.advance(4000); void r.h.takeLogin(); parked = true; })();
    const res = await drive;
    expect(parked).toBe(true);
    expect(res.attempts).toBe(1);
    expect(r.doc.querySelector(`${DOOR_SELECTORS.card}[aria-checked="true"] .dwfs-card-name`)!.textContent).toBe('Fixture Char');
    expect(order).toHaveLength(1);
    expect(order[0]).toMatch(/state=door$/); // before Play: the hand-off has not taken it yet
    expect(r.h.state()).not.toBe('door'); // the Play click reached the real button and the hand-off
    const m = r.h.marks;
    expect(m.takeLoginAt).not.toBeNull();
    expect(m.playAt! - m.takeLoginAt!).toBeGreaterThanOrEqual(3000); // the dwell is counted from the park
  });

  it('retries a refused sign-in once ACE_RELEASE_MS has passed, and gives up after DOOR_MAX_ATTEMPTS', async () => {
    const r = await doorRig({ refuseFirst: 1 });
    void r.h.takeLogin();
    const res = await driveDoor(fakePage(r.page), { account: 'fixture-account', password: FIXTURE_SECRET, character: 'Fixture Char', selectDwellMs: 0, log: () => undefined });
    expect(res.attempts).toBe(2);
    expect(r.lists).toBe(2);
    const bad = await doorRig({ refuseFirst: 99 });
    const failing = driveDoor(fakePage(bad.page), { account: 'fixture-account', password: FIXTURE_SECRET, character: 'Fixture Char', selectDwellMs: 0, log: () => undefined });
    const settled = failing.then(() => 'resolved', (e: Error) => e.message);
    await bad.clock.advance(ACE_RELEASE_MS * (DOOR_MAX_ATTEMPTS + 2));
    expect(await settled).toMatch(new RegExp(`refused the sign-in ${DOOR_MAX_ATTEMPTS} times`));
    expect(bad.lists).toBe(DOOR_MAX_ATTEMPTS);
  });

  it('fails by name when the character is not on the list', async () => {
    const r = await doorRig({ characters: [slot(AERIN, 'Aerin Vale')] });
    const p = driveDoor(fakePage(r.page), { account: 'fixture-account', password: FIXTURE_SECRET, character: 'Fixture Char', selectDwellMs: 0, log: () => undefined }).then(() => 'ok', (e: Error) => e.message);
    await r.clock.advance(2000);
    expect(await p).toMatch(/"Fixture Char" is not on the door's list \(saw: Aerin Vale\)/);
  });

  it('the snapshot reads the shipped hooks: the Start form before sign-in, the cards and Play after', async () => {
    const r = await doorRig();
    // doorRig has not signed in: the real Start view is up.
    let s = await r.page.evaluate(DOOR_SNAPSHOT_JS) as DoorSnapshot;
    expect(s.startForm).toBe(true);
    expect(s.cards).toEqual([]);
    expect(s.continueEnabled).toBe(false); // disabled until both fields are filled, so the driver must fill before it waits on it
    expect(doorAction(s, { character: 'Fixture Char' }, { submitted: false }).kind).toBe('submit');
    await r.page.fill(DOOR_SELECTORS.account, 'fixture-account');
    await r.page.fill(DOOR_SELECTORS.password, FIXTURE_SECRET);
    s = await r.page.evaluate(DOOR_SNAPSHOT_JS) as DoorSnapshot;
    expect(s.continueEnabled).toBe(true);
    expect(doorAction(s, { character: 'Fixture Char' }, { submitted: false }).kind).toBe('submit');
    await r.page.click(DOOR_SELECTORS.cont);
    await r.clock.advance(100);
    s = await r.page.evaluate(DOOR_SNAPSHOT_JS) as DoorSnapshot;
    expect(s.startForm).toBe(false);
    expect(s.cards.map((c) => c.name)).toEqual(['Aerin Vale', 'Fixture Char']);
    expect(s.cards.filter((c) => c.selected)).toHaveLength(1);
  });
});

describe('doorAction (pure)', () => {
  const card = (name: string, over: Partial<DoorSnapshot['cards'][number]> = {}) => ({ guid: name, name, selected: false, deleted: false, ...over });
  const snap = (over: Partial<DoorSnapshot> = {}): DoorSnapshot => ({ startForm: false, continueEnabled: false, errorMsg: null, cards: [], playEnabled: false, ...over });
  const want = { character: 'B' };
  it('walks Start -> submit -> retry on an error banner -> pick -> ready', () => {
    expect(doorAction(snap({ startForm: true }), want, { submitted: false })).toEqual({ kind: 'submit' });
    expect(doorAction(snap({ startForm: true, continueEnabled: true }), want, { submitted: true })).toEqual({ kind: 'wait' });
    expect(doorAction(snap({ startForm: true, errorMsg: 'in use' }), want, { submitted: true })).toEqual({ kind: 'retry', why: 'in use' });
    expect(doorAction(snap({ startForm: true, errorMsg: 'in use' }), want, { submitted: false })).toEqual({ kind: 'submit' }); // a stale banner before any press is not a refusal
    expect(doorAction(snap({ cards: [card('A', { selected: true }), card('B')], playEnabled: true }), want, { submitted: true })).toEqual({ kind: 'pick', guid: 'B' });
    expect(doorAction(snap({ cards: [card('A'), card('B', { selected: true })], playEnabled: false }), want, { submitted: true })).toEqual({ kind: 'wait' });
    expect(doorAction(snap({ cards: [card('A'), card('B', { selected: true })], playEnabled: true }), want, { submitted: true })).toEqual({ kind: 'ready' });
  });
  it('a deleted or absent character fails, and the list wins over a leftover error banner', () => {
    expect(doorAction(snap({ cards: [card('B', { deleted: true })] }), want, { submitted: true }).kind).toBe('fail');
    expect(doorAction(snap({ cards: [card('A')] }), want, { submitted: true }).kind).toBe('fail');
    expect(doorAction(snap({ cards: [card('+B', { selected: true })], playEnabled: true }), want, { submitted: true })).toEqual({ kind: 'ready' }); // an admin character is listed as "+B"
    expect(doorAction(snap({ errorMsg: 'x', cards: [card('B', { selected: true })], playEnabled: true }), want, { submitted: true })).toEqual({ kind: 'ready' });
  });
});

describe('the hand-off marks and the rows they give', () => {
  const sess = { username: 'fixture-account', password: FIXTURE_SECRET, accountName: 'fixture-account', characters: [], slotCount: 11, likelyCreated: false, notice: null };
  const listOf = [{ id: String(TALMOR), name: 'Fixture Char', deleteTime: 0 }];

  it('window A, window B (to onEnterWorld), the enter round trip, door.suspend() and the doll, from one Play to the world', async () => {
    const r = await doorRig();
    await r.page.fill(DOOR_SELECTORS.account, 'fixture-account');
    await r.page.fill(DOOR_SELECTORS.password, FIXTURE_SECRET);
    await r.page.click(DOOR_SELECTORS.cont); // the door's own headless session ends at t=0 on the manual clock
    await r.clock.advance(500);
    void r.h.takeLogin();
    r.doll.frames = 100;
    r.h.onPlay(slot(TALMOR, 'Fixture Char'), sess);
    await r.clock.advance(ACE_RELEASE_MS + 5); // window A: the hand-off waits for the door's idle(), ACE_RELEASE_MS after its sign-in session
    expect(r.h.marks.releasedAt).not.toBeNull();
    expect(r.h.marks.enterAt).toBeNull();
    r.doll.frames = 100;
    await r.clock.advance(1800); // window B: connect, login, list, the 500 ms auto-enter timer
    r.h.characterList(listOf, { resuming: false });
    r.h.noteEnterWorld();
    r.h.noteEnterWorld(); // a second call (a re-enter) never moves the mark
    await r.clock.advance(700); // the enter-world round trip and the world pack wait
    r.h.worldEntered();
    const m = r.h.marks;
    const rows = handoffMeasures(m);
    expect(rows['handoff.waitMs']).toBe(m.releasedAt! - m.playAt!);
    expect(rows['handoff.waitMs']).toBeGreaterThan(0);
    expect(rows['handoff.waitMs']).toBeLessThanOrEqual(ACE_RELEASE_MS);
    expect(rows['handoff.connectWindowMs']).toBe(m.enterAt! - m.releasedAt!);
    expect(rows['handoff.connectWindowMs']).toBeGreaterThanOrEqual(1800); // the release landed at or before the clock reached the advance
    expect(rows['handoff.enterMs']).toBe(700);
    expect(rows['handoff.releaseToWorldMs']).toBe(m.worldAt! - m.releasedAt!);
    expect(rows['handoff.connectWindowMs']! + rows['handoff.enterMs']!).toBe(rows['handoff.releaseToWorldMs']);
    expect(rows['handoff.waitMs']! + rows['handoff.releaseToWorldMs']!).toBe(m.worldAt! - m.playAt!);
    expect(rows['door.suspendMs']).toBe(0); // the manual clock does not move inside suspend()
    expect(rows['door.dollFramesPlay2Release']).toBe(0);
    expect(rows['door.dollFramesRelease2World']).toBe(0);
  });

  it('the doll rows count frames drawn between Play and the release, and between the release and the startGame frame', async () => {
    const r = await doorRig();
    void r.h.takeLogin();
    r.doll.frames = 10;
    r.h.onPlay(slot(TALMOR, 'Fixture Char'), sess);
    r.doll.frames += 7; // drawn while the hand-off waits (window A)
    await r.clock.advance(ACE_RELEASE_MS + 5);
    r.doll.frames += 40; // drawn after the release
    r.h.characterList(listOf, { resuming: false });
    r.h.noteEnterWorld();
    r.h.worldEntered();
    const rows = handoffMeasures(r.h.marks);
    expect(rows['door.dollFramesPlay2Release']).toBe(7);
    expect(rows['door.dollFramesRelease2World']).toBe(40);
  });

  it('noteEnterWorld before any Play stamps nothing (the door off, or an engine-side enter with no Play)', () => {
    const h = new FrontDoorHandoff({ perfNow: () => 5 });
    h.noteEnterWorld();
    expect(h.marks.enterAt).toBeNull();
  });

  it('suspendMs is the time door.suspend() itself takes', () => {
    let t = 0;
    const h = new FrontDoorHandoff({ perfNow: () => t });
    h.attach({ suspend: () => { t += 37; }, resume: () => undefined, refresh: async () => undefined, idle: async () => undefined, dispose: () => undefined });
    h.onPlay(slot(1, 'x'), { username: 'u', password: FIXTURE_SECRET, accountName: 'u', characters: [], slotCount: 1, likelyCreated: false, notice: null });
    void h.takeLogin();
    return tick().then(() => tick()).then(() => {
      h.characterList([{ id: '1', name: 'x', deleteTime: 0 }], { resuming: false });
      h.worldEntered();
      expect(h.marks.suspendMs).toBe(37);
    });
  });

  it('rows are null without a door (a URL login) and without marks', () => {
    for (const v of [null, undefined, 3, [], {}]) {
      const rows = handoffMeasures(v);
      expect(Object.values(rows).every((x) => x === null)).toBe(true);
      expect(Object.keys(rows).sort()).toEqual(['door.dollFramesPlay2Release', 'door.dollFramesRelease2World', 'door.suspendMs', 'handoff.connectWindowMs', 'handoff.enterMs', 'handoff.releaseToWorldMs', 'handoff.waitMs']);
    }
    expect(handoffMeasures({ playAt: 10, releasedAt: 3010, enterAt: 4510.25, worldAt: 5210.5, suspendMs: 12.34, dollFramesAtPlay: null, dollFramesAtRelease: null, dollFramesAtWorld: null }))
      .toEqual({ 'handoff.waitMs': 3000, 'handoff.connectWindowMs': 1500.3, 'handoff.enterMs': 700.3, 'handoff.releaseToWorldMs': 2200.5, 'door.suspendMs': 12.3, 'door.dollFramesPlay2Release': null, 'door.dollFramesRelease2World': null });
    // an older result file with no enterAt gives null for the split rows, never the old span under the new name
    expect(handoffMeasures({ playAt: 0, releasedAt: 3000, worldAt: 5000 })).toMatchObject({ 'handoff.connectWindowMs': null, 'handoff.enterMs': null, 'handoff.releaseToWorldMs': 2000 });
  });

  it('loginHitchMeasures carries the new rows, and the state-like ones are outcomes (never read as a time)', () => {
    const b = { n: 0, ms: 0, bytes: 0 };
    const m = loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', stateSequence: [], handoff: { playAt: 0, releasedAt: 3000, enterAt: 4600, worldAt: 5000, suspendMs: 4, dollFramesAtPlay: 1, dollFramesAtRelease: 10, dollFramesAtWorld: 90 }, warmCensus: { uploads: { coveredPreexisting: { n: 3, ms: 80, bytes: 1000 }, coveredNew: { n: 1, ms: 5, bytes: 10 }, coveredPreexistingAtWorld: { n: 2, ms: 60, bytes: 700 }, coveredNewAtWorld: { n: 2, ms: 25, bytes: 310 }, pre: b, visible: b }, programs: { pre: 1, covered: 7, visible: 2, byOriginCovered: { terrain: 4, sky: 1, marker: 0, landblock: 1, server: 0, other: 1 }, byOriginVisible: { terrain: 0, sky: 0, marker: 0, landblock: 2, server: 0, other: 0 } }, r1: { skyMarkerBeforeGfx: 2, skyMarkerAfterGfx: 2, materialsCompiledTwice: 2, confirmed: true } } });
    expect(m['handoff.waitMs']).toBe(3000);
    expect(m['handoff.connectWindowMs']).toBe(1600);
    expect(m['handoff.enterMs']).toBe(400);
    expect(m['door.dollFramesPlay2Release']).toBe(9);
    expect(m['door.dollFramesRelease2World']).toBe(80);
    expect(m['warm.coverUploadPreexistingMs']).toBe(80);
    expect(m['warm.coverUploadPreexistingAtWorldMs']).toBe(60);
    expect(m['warm.coverUploadNewAtWorldBytes']).toBe(310);
    expect(m['warm.coverUploadNewN']).toBe(1);
    expect(m['warm.programsCreatedCovered.terrain']).toBe(4);
    expect(m['warm.programsCreatedVisible']).toBe(2);
    expect(m['warm.r1.confirmed']).toBe(1);
    expect(measureKind('warm.r1.confirmed')).toBe('outcome');
    expect(measureKind('handoff.waitMs')).toBe('cost');
    const none = loginHitchMeasures({ tool: 'tools/perf-login-hitch.ts', stateSequence: [] });
    expect(none['handoff.waitMs']).toBeNull();
    expect(none['warm.programsCreatedCovered']).toBeNull();
    expect(none['warm.r1.confirmed']).toBeNull();
    expect(warmCensusMeasures(null)['warm.coverUploadPreexistingMs']).toBeNull();
  });

  it('F7: the real mountFrontDoor publishes window.__dwFrontDoor.marks, which the harness reader (DOOR_MARKS_JS) can read', async () => {
    const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    const g = globalThis as Record<string, unknown>;
    const had = Object.prototype.hasOwnProperty.call(g, 'window'), prior = g.window;
    g.window = win;
    setDebugGlobalsEnabledForTest(true);
    try {
      mountFrontDoor({ bridgeUrl: 'wss://relay.test/relay', doc: win.document as Document, onPlay: () => undefined, overrides: { prefill: async () => null, serverStatus: null } });
      const published = win.__dwFrontDoor as { marks: Record<string, unknown> } | undefined;
      expect(published).toBeDefined();
      expect(published!.marks).toMatchObject({ playAt: null, releasedAt: null, enterAt: null, worldAt: null });
      // the page script the harness runs reads the same object through window
      const read = new Function('window', `return ${DOOR_MARKS_JS}`)(win);
      expect(read).toMatchObject({ playAt: null });
    } finally {
      setDebugGlobalsEnabledForTest(null);
      if (had) g.window = prior; else delete g.window;
    }
  });

  it('F7: withDollProbe hands the hand-off a reader of the doll\'s draw count and returns the doll unchanged', () => {
    let probe: (() => number) | null = null;
    const doll = { debug: { frames: () => 42 } };
    const made = withDollProbe(() => doll, { setDollProbe: (fn: () => number) => { probe = fn; } })(null as never);
    expect(made).toBe(doll);
    expect(probe).not.toBeNull();
    expect(probe!()).toBe(42);
    doll.debug.frames = () => 43;
    expect(probe!()).toBe(43);
  });

  it('the harness release spacing is the hand-off\'s ACE_RELEASE_MS', () => {
    expect(DOOR_RELEASE_MS).toBe(ACE_RELEASE_MS);
  });

  it('DOOR_MARKS_JS reads the marks the page exposes, and null when there is no door', async () => {
    const r = await doorRig();
    expect(await r.page.evaluate(DOOR_MARKS_JS)).toMatchObject({ playAt: null, takeLoginAt: null });
    expect(new Function('window', `return ${DOOR_MARKS_JS}`)({})).toBeNull();
  });
});

describe('tool arguments and URLs', () => {
  it('doorArgs: defaults, values, and flags that only make sense with --door', () => {
    expect(doorArgs([])).toEqual({ on: false, selectDwellMs: 3000 });
    expect(doorArgs(['--door'])).toEqual({ on: true, selectDwellMs: 3000 });
    expect(doorArgs(['--door', '--select-dwell', '0', '--profile-dir', 'C:\\p', '--character', 'Fixture Char'])).toEqual({ on: true, selectDwellMs: 0, profileDir: 'C:\\p', character: 'Fixture Char' });
    expect(doorArgs(['--select-dwell', '500']).error).toMatch(/only applies with --door/);
    expect(doorArgs(['--runtime-config', 'c.json']).error).toMatch(/only applies with --door/);
    expect(doorArgs(['--door', '--runtime-config', 'c.json'])).toMatchObject({ on: true, runtimeConfig: 'c.json' });
    // --profile-dir works without --door: a URL-path run on the door runs' warm profile is the like-for-like comparison
    expect(doorArgs(['--profile-dir', 'C:\\p'])).toEqual({ on: false, selectDwellMs: 3000, profileDir: 'C:\\p' });
    expect(doorArgs(['--profile-dir']).error).toMatch(/needs a value/);
    expect(doorArgs(['--door', '--select-dwell', 'soon']).error).toMatch(/whole milliseconds/);
    expect(doorArgs(['--door', '--select-dwell', '-5']).error).toMatch(/whole milliseconds/);
    expect(doorArgs(['--door', '--select-dwell']).error).toMatch(/needs a value/);
    expect(doorArgs(['--door', '--profile-dir', '--gpu']).error).toMatch(/needs a value/);
  });

  it('doorUrl: the door page has no account or password; the door-off page is the same without frontDoor; AC_URL is refused', () => {
    const env = { AC_BASE: 'http://localhost:3171/', AC_BRIDGE: 'ws://127.0.0.1:9090' };
    const params: Array<[string, string]> = [['warmcensus', '1'], ['collisionfirst', '1']];
    const u = doorUrl({ door: true, cb: 'loginhitch', env, params });
    expect(u).toBe('http://localhost:3171/?frontDoor=1&bridge=ws://127.0.0.1:9090&cb=loginhitch&warmcensus=1&collisionfirst=1&tips=0');
    expect(/account|password|ace/.test(new URL(u).search.replace('frontDoor', ''))).toBe(false);
    expect(doorUrl({ door: false, env, params: [] })).toBe('http://localhost:3171/?bridge=ws://127.0.0.1:9090&tips=0');
    expect(() => doorUrl({ door: true, env: { ...env, AC_URL: `http://x/?ace&account=fixture-account&${PW}=${FIXTURE_SECRET}` }, params: [] })).toThrow(/AC_URL/);
    // The URL login URL is unchanged by the withParams extraction.
    const login = gameUrl({ env: { ...env, AC_ACCOUNT: 'fixture-account', AC_PASSWORD: FIXTURE_SECRET }, role: 'perf', params: [['arrivalslice', '1']], platform: 'linux' });
    expect(login).toBe(`http://localhost:3171/?ace&bridge=ws://127.0.0.1:9090&account=fixture-account&${PW}=${FIXTURE_SECRET}&arrivalslice=1&tips=0`);
    expect(withParams('http://h/?a=1&b=2', [['a', '9']])).toBe('http://h/?b=2&a=9');
  });

  it('openSession takes the persistent path whenever userDataDir is set (door or URL path), attach wins, else fresh', () => {
    expect(launchModeOf({ userDataDir: 'C:\\p' })).toBe('persistent');
    expect(launchModeOf({})).toBe('fresh');
    expect(launchModeOf({ attach: 'http://localhost:9222' })).toBe('attach');
    expect(launchModeOf({ attach: 'http://localhost:9222', userDataDir: 'C:\\p' })).toBe('attach');
  });

  it('--door needs AC_PASSWORD; the runtime config body must be a JSON object', () => {
    expect(doorPasswordError({})).toMatch(/AC_PASSWORD/);
    expect(doorPasswordError({ AC_PASSWORD: '' })).toMatch(/AC_PASSWORD/);
    expect(doorPasswordError({ AC_PASSWORD: FIXTURE_SECRET })).toBeNull();
    expect(JSON.parse(runtimeConfigBody('{ "frontDoor": true, "chargenSetUrl": "/chargen/v1/" }'))).toEqual({ frontDoor: true, chargenSetUrl: '/chargen/v1/' });
    expect(() => runtimeConfigBody('[1]')).toThrow(/JSON object/);
    expect(() => runtimeConfigBody('nope')).toThrow();
  });

  it('persistentLaunchArgs: muted always, the real GPU flags only with gpu', () => {
    expect(persistentLaunchArgs({ gpu: true })).toEqual(expect.arrayContaining(['--mute-audio', '--ignore-gpu-blocklist']));
    expect(persistentLaunchArgs({ gpu: false })).toEqual(expect.arrayContaining(['--mute-audio', '--use-angle=swiftshader']));
    expect(persistentLaunchArgs({ gpu: true })).not.toContain('--use-angle=swiftshader');
  });
});
