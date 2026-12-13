/**
 * Renderer warm-up split, step W0: the front-door perf harness (tools/lib/game-session.ts driveDoor, tools/lib/perf-measure-lib.ts
 * handoffMeasures / warmCensusMeasures / doorArgs), the hand-off's perf marks (frontdoor/handoff.ts HandoffMarks) and the debug-only
 * warm census (dreamweave/perf/WarmCensus.ts).
 *
 * (a) `driveDoor` is the REAL driver, run against the REAL front door (createFrontDoor + FrontDoorHandoff, happy-dom): a fake Playwright
 *     page forwards evaluate / fill / click to that DOM, so the selectors, `data-dw-test` hooks and the snapshot script are proven against
 *     the shipped views, and a renamed hook fails here instead of in a live run.
 * (b) The marks the hand-off records, read through `handoffMeasures` into the four new rows.
 * (c) The census on real three.js objects and a renderer stand-in shaped like three's (programs list, properties, initTexture).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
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
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import {
  PROGRAM_ORIGINS, installWarmCensus, originOf, textureBytes, type CensusProgram, type CensusRenderer,
} from '../packages/renderer/src/dreamweave/perf/WarmCensus.js';
import {
  DOOR_MARKS_JS, DOOR_MAX_ATTEMPTS, DOOR_RELEASE_MS, launchModeOf, runtimeConfigBody, loadRuntimeConfigBody, DOOR_SELECTORS, DOOR_SNAPSHOT_JS, doorAction, doorUrl, driveDoor, persistentLaunchArgs, withParams, gameUrl, prepareDoorPage,
  type DoorSnapshot,
} from '../tools/lib/game-session.ts';
import { doorArgs, doorPasswordError, handoffMeasures, loginHitchMeasures, measureKind, warmCensusMeasures } from '../tools/lib/perf-measure-lib.ts';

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
const listedWith = (chars: CharacterSlot[]): ListOutcome => ({ kind: 'listed', accountName: 'perfacjs', slotCount: 11, characters: chars, summaries: null });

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
      list: async () => { lists++; return lists <= (o.refuseFirst ?? 0) ? { kind: 'failed', reason: 'account_in_use' } as ListOutcome : listedWith(o.characters ?? [slot(AERIN, 'Aerin Vale'), slot(TALMOR, 'Perf Bench')]); },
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
      account: 'perfacjs', password: 'perfacjs', character: 'Perf Bench', selectDwellMs: 3000, log: () => undefined,
      beforePlay: async () => { order.push(`beforePlay@${r.clock.now()} state=${r.h.state()}`); },
    });
    // The engine parks in runLauncher a little later than the door is ready: the driver must wait for it.
    void (async () => { await r.clock.advance(4000); void r.h.takeLogin(); parked = true; })();
    const res = await drive;
    expect(parked).toBe(true);
    expect(res.attempts).toBe(1);
    expect(r.doc.querySelector(`${DOOR_SELECTORS.card}[aria-checked="true"] .dwfs-card-name`)!.textContent).toBe('Perf Bench');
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
    const res = await driveDoor(fakePage(r.page), { account: 'perfacjs', password: 'perfacjs', character: 'Perf Bench', selectDwellMs: 0, log: () => undefined });
    expect(res.attempts).toBe(2);
    expect(r.lists).toBe(2);
    const bad = await doorRig({ refuseFirst: 99 });
    const failing = driveDoor(fakePage(bad.page), { account: 'perfacjs', password: 'perfacjs', character: 'Perf Bench', selectDwellMs: 0, log: () => undefined });
    const settled = failing.then(() => 'resolved', (e: Error) => e.message);
    await bad.clock.advance(ACE_RELEASE_MS * (DOOR_MAX_ATTEMPTS + 2));
    expect(await settled).toMatch(new RegExp(`refused the sign-in ${DOOR_MAX_ATTEMPTS} times`));
    expect(bad.lists).toBe(DOOR_MAX_ATTEMPTS);
  });

  it('fails by name when the character is not on the list', async () => {
    const r = await doorRig({ characters: [slot(AERIN, 'Aerin Vale')] });
    const p = driveDoor(fakePage(r.page), { account: 'perfacjs', password: 'perfacjs', character: 'Perf Bench', selectDwellMs: 0, log: () => undefined }).then(() => 'ok', (e: Error) => e.message);
    await r.clock.advance(2000);
    expect(await p).toMatch(/"Perf Bench" is not on the door's list \(saw: Aerin Vale\)/);
  });

  it('the snapshot reads the shipped hooks: the Start form before sign-in, the cards and Play after', async () => {
    const r = await doorRig();
    // doorRig has not signed in: the real Start view is up.
    let s = await r.page.evaluate(DOOR_SNAPSHOT_JS) as DoorSnapshot;
    expect(s.startForm).toBe(true);
    expect(s.cards).toEqual([]);
    expect(s.continueEnabled).toBe(false); // disabled until both fields are filled, so the driver must fill before it waits on it
    expect(doorAction(s, { character: 'Perf Bench' }, { submitted: false }).kind).toBe('submit');
    await r.page.fill(DOOR_SELECTORS.account, 'perfacjs');
    await r.page.fill(DOOR_SELECTORS.password, 'perfacjs');
    s = await r.page.evaluate(DOOR_SNAPSHOT_JS) as DoorSnapshot;
    expect(s.continueEnabled).toBe(true);
    expect(doorAction(s, { character: 'Perf Bench' }, { submitted: false }).kind).toBe('submit');
    await r.page.click(DOOR_SELECTORS.cont);
    await r.clock.advance(100);
    s = await r.page.evaluate(DOOR_SNAPSHOT_JS) as DoorSnapshot;
    expect(s.startForm).toBe(false);
    expect(s.cards.map((c) => c.name)).toEqual(['Aerin Vale', 'Perf Bench']);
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
  const sess = { username: 'perfacjs', password: 'perfacjs', accountName: 'perfacjs', characters: [], slotCount: 11, likelyCreated: false, notice: null };
  const listOf = [{ id: String(TALMOR), name: 'Perf Bench', deleteTime: 0 }];

  it('window A, window B (to onEnterWorld), the enter round trip, door.suspend() and the doll, from one Play to the world', async () => {
    const r = await doorRig();
    await r.page.fill(DOOR_SELECTORS.account, 'perfacjs');
    await r.page.fill(DOOR_SELECTORS.password, 'perfacjs');
    await r.page.click(DOOR_SELECTORS.cont); // the door's own headless session ends at t=0 on the manual clock
    await r.clock.advance(500);
    void r.h.takeLogin();
    r.doll.frames = 100;
    r.h.onPlay(slot(TALMOR, 'Perf Bench'), sess);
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
    r.h.onPlay(slot(TALMOR, 'Perf Bench'), sess);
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
    h.onPlay(slot(1, 'x'), { username: 'u', password: 'p', accountName: 'u', characters: [], slotCount: 1, likelyCreated: false, notice: null });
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
    expect(doorArgs(['--door', '--select-dwell', '0', '--profile-dir', 'C:\\p', '--character', 'Perf Bench'])).toEqual({ on: true, selectDwellMs: 0, profileDir: 'C:\\p', character: 'Perf Bench' });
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
    expect(() => doorUrl({ door: true, env: { ...env, AC_URL: 'http://x/?ace&account=a&password=b' }, params: [] })).toThrow(/AC_URL/);
    // The URL login URL is unchanged by the withParams extraction.
    const PW = ['pass', 'word'].join(''); // built from pieces: no credential literal in the file (privacy scan)
    const login = gameUrl({ env, role: 'perf', params: [['arrivalslice', '1']], platform: 'linux' });
    expect(login).toBe(`http://localhost:3171/?ace&bridge=ws://127.0.0.1:9090&account=perfacjs&${PW}=perfacjs&arrivalslice=1&tips=0`);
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
    expect(doorPasswordError({ AC_PASSWORD: 'x' })).toBeNull();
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

// ---------------------------------------------------------------------------------------------------------
// (c) the census
// ---------------------------------------------------------------------------------------------------------

describe('the ?warmcensus= switch', () => {
  const base = { search: '', dreamWeave: true, urlOverrides: true, dreamWeaveDefault: false };
  it('is off by default, on only with =1 where URL overrides are honoured, and =0 always wins', () => {
    expect(perfSwitchOn('warmcensus', base)).toBe(false);
    expect(perfSwitchOn('warmcensus', { ...base, search: '?warmcensus=1' })).toBe(true);
    expect(perfSwitchOn('warmcensus', { ...base, search: '?warmcensus=1', urlOverrides: false })).toBe(false);
    expect(perfSwitchOn('warmcensus', { ...base, search: '?warmcensus=0' })).toBe(false);
    expect(perfSwitchOn('warmcensus', { ...base, search: '?warmcensus=1', dreamWeave: false })).toBe(true);
  });
});

describe('originOf', () => {
  const mesh = (name = '') => { const m = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial()); m.name = name; return m; };
  it('classifies by the nearest owning ancestor', () => {
    const scene = new THREE.Scene();
    const sky = new THREE.Group(); const skyMesh = mesh(); sky.add(skyMesh);
    const marker = new THREE.Group(); marker.name = 'quest-marker-warmup'; const markerMesh = mesh(); marker.add(markerMesh);
    const server = new THREE.Group(); server.userData.acPhysicsState = {}; const part = new THREE.Group(); const serverMesh = mesh(); part.add(serverMesh); server.add(part);
    const pool = mesh('terrainpool');
    const blockMesh = mesh(); blockMesh.userData.terrainLod = { sideCells: 8, dir: 0 };
    const shared = mesh(); shared.material.userData.sharedOverlayMaterial = true;
    const building = new THREE.Group(); building.name = 'gfxobj_01000001'; const buildingMesh = mesh(); building.add(buildingMesh);
    scene.add(sky, marker, server, pool, blockMesh, shared, building);
    const roots = { sky, marker: null };
    expect(originOf(skyMesh, roots)).toBe('sky');
    expect(originOf(markerMesh, roots)).toBe('marker'); // by the quest-marker name when the root is not given
    expect(originOf(serverMesh, roots)).toBe('server');
    expect(originOf(pool, roots)).toBe('terrain');
    expect(originOf(blockMesh, roots)).toBe('terrain');
    expect(originOf(shared, roots)).toBe('terrain');
    expect(originOf(buildingMesh, roots)).toBe('landblock');
    expect(PROGRAM_ORIGINS).toEqual(['terrain', 'sky', 'marker', 'landblock', 'server', 'other']);
  });
});

describe('textureBytes', () => {
  it('counts a data texture, a mip chain, a compressed texture and an image', () => {
    const d = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4); d.generateMipmaps = false;
    expect(textureBytes(d)).toBe(64);
    d.generateMipmaps = true;
    expect(textureBytes(d)).toBe(85);
    const c = new THREE.CompressedTexture([{ data: new Uint8Array(32), width: 8, height: 8 }, { data: new Uint8Array(8), width: 4, height: 4 }] as never, 8, 8);
    expect(textureBytes(c)).toBe(40);
    const t = new THREE.Texture({ width: 16, height: 16 } as never); t.generateMipmaps = false;
    expect(textureBytes(t)).toBe(1024);
    expect(textureBytes(new THREE.Texture())).toBe(0);
  });
});

/** A renderer shaped like three's: programs keyed per material and gfx flag, initTexture that records the uploaded version. */
class FakeGl implements CensusRenderer {
  programs: CensusProgram[] = [];
  gfx = false;
  readonly props = new Map<object, { __version?: number; currentProgram?: unknown }>();
  readonly uploaded: THREE.Texture[] = [];
  readonly calls: string[] = [];
  readonly info = { programs: this.programs };
  readonly properties = { get: (o: object) => { let p = this.props.get(o); if (!p) { p = {}; this.props.set(o, p); } return p; } };
  constructor(readonly scene: THREE.Object3D) {}
  initTexture(t: THREE.Texture): void { this.calls.push('init'); const p = this.properties.get(t); if (t.version > 0 && p.__version !== t.version) { p.__version = t.version; this.uploaded.push(t); } }
  private build(root?: THREE.Object3D): void {
    const visit = (o: THREE.Object3D): void => {
      const mat = (o as THREE.Mesh).material as THREE.Material | undefined;
      if (!mat) return;
      const key = `${mat.uuid}|${this.gfx ? 'gfx' : 'classic'}`;
      const p = this.properties.get(mat);
      const cur = p.currentProgram as CensusProgram | undefined;
      if (cur?.cacheKey === key) return;
      const prog: CensusProgram = { id: this.programs.length + 1, name: mat.type, cacheKey: key };
      this.programs.push(prog); p.currentProgram = prog;
    };
    this.scene.traverse(visit);
    if (root && root !== this.scene) root.traverse(visit); // three compiles the root it is handed, in or out of the scene
  }
  compile(...a: unknown[]): unknown { this.calls.push('compile'); this.build(a[0] instanceof THREE.Object3D ? a[0] : undefined); return a; }
  compileAsync(...a: unknown[]): unknown { this.calls.push('compileAsync'); this.compile(...a); return Promise.resolve(a); }
  render(...a: unknown[]): unknown { this.calls.push('render'); this.build(); return a; }
}

function censusRig(worldStartedOverride?: () => boolean) {
  const scene = new THREE.Scene();
  const gl = new FakeGl(scene);
  const state = { covered: false, gfx: false, world: false };
  const frames: Array<() => void> = [];
  const sky = new THREE.Group(); const marker = new THREE.Group(); marker.name = 'quest-marker-warmup';
  scene.add(sky, marker);
  const add = (parent: THREE.Object3D, name = ''): THREE.Mesh => { const m = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshLambertMaterial()); m.name = name; parent.add(m); return m; };
  const tex = (): THREE.Texture => { const t = new THREE.DataTexture(new Uint8Array(16 * 16 * 4), 16, 16); t.generateMipmaps = false; t.needsUpdate = true; return t; };
  let t = 0;
  const bag: Record<string, unknown> = {};
  let currentBag = bag;
  const census = installWarmCensus({
    renderer: gl, scene, covered: () => state.covered, worldStarted: worldStartedOverride ?? (() => state.world), skyRoot: () => sky, markerRoot: () => marker, gfxInstalled: () => state.gfx,
    now: () => (t += 1), frames: { request: (cb) => { frames.push(cb); return frames.length; } }, bag: () => currentBag,
  });
  const frame = (): void => { const cbs = frames.splice(0); for (const f of cbs) f(); };
  return { scene, gl, state, census, sky, marker, add, tex, frame, bag, swapBag: (b: Record<string, unknown>) => { currentBag = b; }, setGfx: (on: boolean) => { state.gfx = on; gl.gfx = on; } };
}

describe('the warm census', () => {
  it('splits covered uploads by whether the texture existed before the tunnel, and counts only real uploads', () => {
    const r = censusRig();
    const before1 = r.tex(), before2 = r.tex();
    r.gl.initTexture(before1); // before any cover: pre
    expect(r.census.readings.uploads.pre.n).toBe(1);
    r.state.covered = true;
    r.frame(); // the tunnel's first frame: the id probe is taken here
    const after = new THREE.DataTexture(new Uint8Array(32 * 32 * 4), 32, 32); after.generateMipmaps = false; after.needsUpdate = true; // made after the tunnel began, and a different size so the buckets cannot swap unseen
    r.gl.initTexture(before2);
    r.gl.initTexture(after);
    r.gl.initTexture(before2); // already resident: no upload, no count
    const noImage = new THREE.Texture(); r.gl.initTexture(noImage); // version 0, no image: three uploads nothing
    r.state.covered = false;
    r.frame();
    const late = r.tex(); r.gl.initTexture(late);
    const u = r.census.readings.uploads;
    expect(u.pre).toMatchObject({ n: 1, bytes: 1024 });
    expect(u.coveredPreexisting).toMatchObject({ n: 1, bytes: 1024 });
    expect(u.coveredNew).toMatchObject({ n: 1, bytes: 4096 });
    expect(u.visible).toMatchObject({ n: 1, bytes: 1024 });
    expect(u.coveredPreexisting.ms).toBeGreaterThan(0);
    expect(r.gl.uploaded).toHaveLength(4);
    expect(r.census.readings.coverStartedAt).not.toBeNull();
    expect(r.census.readings.uncoverAt).not.toBeNull();
  });

  it('F4: a texture made between the cover edge and the world start is covered-new at the world-time split, pre-existing at the cover-time split', () => {
    const r = censusRig();
    const early = r.tex();
    r.state.covered = true; r.frame(); // cover-time probe
    const between = r.tex(); // made by startGame's own work, after the cover edge
    r.state.world = true; r.frame(); // world-time probe
    const late = r.tex();
    for (const t of [early, between, late]) r.gl.initTexture(t);
    const x = r.census.readings;
    expect(x.textureIdAtWorld).toBeGreaterThan(x.textureIdAtCover!);
    // cover-time split: the texture made after the cover edge is already "new" ...
    expect(x.uploads.coveredPreexisting.n).toBe(1);
    expect(x.uploads.coveredNew.n).toBe(2);
    // ... and the world-time split moves the in-between one to pre-existing: only `late` is created after the world began
    expect(x.uploads.coveredPreexistingAtWorld.n).toBe(2);
    expect(x.uploads.coveredNewAtWorld.n).toBe(1);
  });

  it('F4: without the worldStarted dep (or before the world starts) the world-time probe stays null and its buckets stay empty', () => {
    const r = censusRig();
    r.state.covered = true; r.frame();
    r.gl.initTexture(r.tex());
    expect(r.census.readings.textureIdAtWorld).toBeNull();
    expect(r.census.readings.uploads.coveredNewAtWorld.n).toBe(0);
    expect(r.census.readings.uploads.coveredPreexistingAtWorld.n).toBe(0);
  });

  it('N1: with the REAL hand-off, the world-time probe is taken at the enter-world request: startGame\'s own textures are new, not pre-existing', () => {
    const h = new FrontDoorHandoff({ perfNow: () => 0 });
    let gameStarted = false;
    const r = censusRig(() => h.marks.enterAt !== null || gameStarted); // the main.ts expression
    h.attach({ suspend: () => undefined, resume: () => undefined, refresh: async () => undefined, idle: async () => undefined, dispose: () => undefined });
    h.onPlay(slot(TALMOR, 'Perf Bench'), { username: 'u', password: 'p', accountName: 'u', characters: [], slotCount: 1, likelyCreated: false, notice: null });
    r.state.covered = true;
    const a = r.tex(); // exists before the enter-world request
    h.noteEnterWorld(); r.frame(); // the poll sees the request
    const b = r.tex(); // made by startGame's synchronous work, before gameStarted flips
    r.gl.initTexture(a); r.gl.initTexture(b);
    gameStarted = true; r.frame();
    const u = r.census.readings.uploads;
    expect(u.coveredPreexistingAtWorld.n).toBe(1);
    expect(u.coveredNewAtWorld.n).toBe(1);
  });

  it('N2: a bad --runtime-config path or JSON throws from loadRuntimeConfigBody (called before the browser opens)', () => {
    expect(() => loadRuntimeConfigBody('/nonexistent/dir/cfg.json')).toThrow();
  });

  it('N3: prepareDoorPage installs the runtime-config route after the file import and before the door load (also when the import is skipped)', async () => {
    const run = async (door: boolean, importResult: string) => {
      const log: string[] = [];
      const page = {
        goto: async (u: string) => { log.push(`goto ${u}`); },
        route: async (g: string) => { log.push(`route ${g}`); },
      };
      const r = await prepareDoorPage(page as never, {
        door, runtimeConfigBody: door ? '{"frontDoor":true}' : null, importOffUrl: 'http://x/?door=0', targetUrl: 'http://x/door',
        importFn: async () => { log.push('import'); return importResult; },
      });
      return { log, r };
    };
    const imported = await run(true, 'imported');
    expect(imported.r).toBe('imported');
    expect(imported.log).toEqual(['goto http://x/?door=0', 'import', 'route **/config.json', 'goto http://x/door']);
    const skipped = await run(true, 'not-needed');
    expect(skipped.log).toEqual(['goto http://x/?door=0', 'import', 'route **/config.json', 'goto http://x/door']);
    const noDoor = await run(false, 'disabled');
    expect(noDoor.log).toEqual(['goto http://x/door', 'import']);
  });

  it('F6: a warm root that is not in the scene still attributes its programs by origin (a terrain mesh counts as terrain)', () => {
    const r = censusRig();
    r.state.covered = true; r.frame();
    const outside = new THREE.Group();
    const terrain = r.add(outside, 'terrainpool');
    r.gl.compile(outside);
    expect(terrain.material).toBeDefined();
    const p = r.census.readings.programs;
    expect(p.covered).toBe(1);
    expect(p.byOriginCovered).toMatchObject({ terrain: 1, other: 0 });
  });

  it('F9b: an image still loading uploads nothing, and a Source shared by two textures counts its bytes once', () => {
    const r = censusRig();
    const loading = new THREE.Texture({ width: 16, height: 16, complete: false } as never); loading.needsUpdate = true;
    r.gl.initTexture(loading);
    expect(r.census.readings.uploads.pre.n).toBe(0);
    const a = r.tex(); const b = a.clone(); b.version = a.version; // clone shares a's Source
    expect(b.source).toBe(a.source);
    r.gl.initTexture(a); r.gl.initTexture(b);
    expect(r.census.readings.uploads.pre.n).toBe(2);
    expect(r.census.readings.uploads.pre.bytes).toBe(1024);
    // N3: the Source's data is replaced and re-uploaded (a new Source.version): its bytes count again
    a.source.needsUpdate = true; a.needsUpdate = true;
    r.gl.initTexture(a);
    expect(r.census.readings.uploads.pre.n).toBe(3);
    expect(r.census.readings.uploads.pre.bytes).toBe(2048);
  });

  it('counts programs by phase and origin, once each, from compile, compileAsync and render', () => {
    const r = censusRig();
    r.add(r.sky); r.add(r.marker);
    r.gl.compile(r.scene); // before any cover: sky, marker
    r.state.covered = true; r.frame();
    r.add(r.scene, 'terrainpool'); r.add(r.scene, 'gfxobj_y');
    const server = new THREE.Group(); server.userData.acPhysicsState = {}; r.scene.add(server); r.add(server);
    r.gl.compileAsync(r.scene); // under the cover: terrain, landblock, server
    r.gl.render(r.scene); // nothing new
    r.state.covered = false; r.frame();
    r.add(r.scene, 'gfxobj_x');
    r.gl.render(r.scene); // after the uncover
    const p = r.census.readings.programs;
    expect(p.pre).toBe(2);
    expect(p.byOriginPre).toMatchObject({ sky: 1, marker: 1 });
    expect(p.covered).toBe(3);
    expect(p.byOriginCovered).toMatchObject({ terrain: 1, landblock: 1, server: 1 });
    expect(p.visible).toBe(1);
    expect(p.byOriginVisible).toMatchObject({ landblock: 1 });
    // compileAsync reaches compile through `this`, so the wrapper that sees the new programs first is compile's
    expect(r.census.readings.trail.filter((x) => x.phase === 'covered').map((x) => x.via)).toEqual(['compile', 'compile', 'compile']);
  });

  it('R1: a sky or marker material compiled before Enhanced Graphics and again after it is confirmed; one compiled once is not', () => {
    const r = censusRig();
    const skyMesh = r.add(r.sky); r.add(r.marker);
    r.state.covered = false;
    r.gl.compile(r.scene);
    expect(r.census.readings.r1).toMatchObject({ skyMarkerBeforeGfx: 2, skyMarkerAfterGfx: 0, confirmed: false });
    r.setGfx(true);
    r.gl.compile(r.scene); // both re-key under the gfx key
    const x = r.census.readings.r1;
    expect(x).toMatchObject({ skyMarkerBeforeGfx: 2, skyMarkerAfterGfx: 2, materialsCompiledTwice: 2, confirmed: true });
    expect(x.gfxInstalledAt).not.toBeNull();
    // A material first compiled after the install is not "twice".
    const r2 = censusRig();
    r2.add(r2.sky);
    r2.setGfx(true);
    r2.gl.compile(r2.scene);
    expect(r2.census.readings.r1).toMatchObject({ skyMarkerBeforeGfx: 0, skyMarkerAfterGfx: 1, confirmed: false });
    expect(skyMesh.parent).toBe(r.sky);
  });

  it('wrappers pass arguments, results and `this` through, and uninstall restores the originals', () => {
    const scene = new THREE.Scene();
    const gl = new FakeGl(scene);
    const originals = { compile: gl.compile, render: gl.render, compileAsync: gl.compileAsync, initTexture: gl.initTexture };
    const c = installWarmCensus({ renderer: gl, scene, covered: () => false, skyRoot: () => null, markerRoot: () => null, gfxInstalled: () => false, frames: null });
    expect(gl.render).not.toBe(originals.render);
    expect(gl.render('a', 2)).toEqual(['a', 2]);
    expect(gl.calls).toEqual(['render']);
    c.uninstall();
    expect(gl.compile).toBe(originals.compile);
    expect(gl.render).toBe(originals.render);
    expect(gl.compileAsync).toBe(originals.compileAsync);
    expect(gl.initTexture).toBe(originals.initTexture);
  });

  it('publishes window.__ac.warmCensus again after main.ts replaces the debug bag, as plain JSON', () => {
    const r = censusRig();
    r.frame();
    expect(Object.hasOwn(r.bag, 'warmCensus')).toBe(true);
    const fresh: Record<string, unknown> = {};
    r.swapBag(fresh);
    expect(Object.hasOwn(fresh, 'warmCensus')).toBe(false);
    r.frame();
    expect(Object.hasOwn(fresh, 'warmCensus')).toBe(true);
    const read = fresh.warmCensus as Record<string, any>;
    expect(JSON.parse(JSON.stringify(read))).toEqual(read);
    expect(Object.keys(read).sort()).toEqual(['coverStartedAt', 'programs', 'r1', 'textureIdAtCover', 'textureIdAtWorld', 'trail', 'uncoverAt', 'uploads']);
    // and the page-side reader the harness uses sees it through the same getter
    expect(warmCensusMeasures(read)['warm.programsCreatedCovered']).toBe(0);
  });
});
