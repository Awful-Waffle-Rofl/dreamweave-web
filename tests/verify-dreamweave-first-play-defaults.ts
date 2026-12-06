/**
 * New-character HUD defaults (first play only): the hand-off decides "never played" from the door's summary and hands
 * it out once (handoff.ts takeFirstPlay); GameUI.applyFirstPlayDefaults turns side-by-side vitals on through the
 * Options row's path and sizes the radar like the toolbar. An existing character must get neither change.
 * The GameUI tests assert on what the runtime receives: the onCharacterOptionToggle callback and the saved radar geometry.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { FrontDoorHandoff, isFirstPlay, type EngineSlot, type HandoffDoor } from '../packages/renderer/src/dreamweave/frontdoor/handoff.js';
import type { CharacterSlot, Session } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import type { CharacterSummary } from '../packages/renderer/src/dreamweave/select/summaries.js';
import { TOOLBAR_WIDTH, RADAR_WINDOW_ID } from '../packages/renderer/src/ui/FloatyWindowModel.js';

const NEW = 1342177281;
const OLD = 1342177282;
const sum = (guid: number, last: number | null): CharacterSummary => ({
  guid, name: 'x', level: 1, heritage: 1, gender: 1, template: null, town: null, indoors: false, last_played_unix: last,
  offline_bonus: { enabled: false, multiplier: 1, seconds: 0, disabled: false }, look: null,
} as CharacterSummary);
const session = (summaries: Session['summaries']): Session => ({
  username: 'u', password: 'p', accountName: 'u', characters: [], slotCount: 11, likelyCreated: false, notice: null, summaries,
});
const slotOf = (guid: number): CharacterSlot => ({ guid, name: 'n', deleted: false });
const LIST: EngineSlot[] = [{ id: String(NEW), name: 'n', deleteTime: 0 }, { id: String(OLD), name: 'o', deleteTime: 0 }];
const SUMMARIES = { enabled: true, characters: [sum(NEW, null), sum(OLD, 1_700_000_000)] };

const door = (): HandoffDoor => ({ suspend() {}, resume() {}, async refresh() {}, idle: () => Promise.resolve(), dispose() {} });
async function enter(h: FrontDoorHandoff, guid: number, s: Session): Promise<void> {
  h.onPlay(slotOf(guid), s);
  await h.takeLogin()!;
  h.characterList(LIST, { resuming: false });
}
const mk = () => { const h = new FrontDoorHandoff({ setTimer: () => 0, clearTimer: () => undefined, releaseMs: 0, refreshDelayMs: 0 }); h.attach(door()); return h; };

describe('first play flag', () => {
  it('isFirstPlay is true only for a summary with last_played_unix === null', () => {
    expect(isFirstPlay(session(SUMMARIES), NEW)).toBe(true);
    expect(isFirstPlay(session(SUMMARIES), OLD)).toBe(false);
    expect(isFirstPlay(session(null), NEW)).toBe(false);
    expect(isFirstPlay(session(undefined), NEW)).toBe(false);
    expect(isFirstPlay(session({ enabled: true, characters: [sum(OLD, 5)] }), NEW)).toBe(false); // no summary for the guid
  });

  it('a never-played character is handed the flag exactly once', async () => {
    const h = mk();
    await enter(h, NEW, session(SUMMARIES));
    expect(h.takeFirstPlay()).toBe(true);
    expect(h.takeFirstPlay()).toBe(false);
  });

  it('an existing character, a character with no summary and a door-less page get no flag', async () => {
    const a = mk();
    await enter(a, OLD, session(SUMMARIES));
    expect(a.takeFirstPlay()).toBe(false);
    const b = mk();
    await enter(b, NEW, session(null));
    expect(b.takeFirstPlay()).toBe(false);
    expect(new FrontDoorHandoff().takeFirstPlay()).toBe(false);
  });

  it('a stale summary cannot hand the defaults out a second time for the same character', async () => {
    const h = mk();
    const s = session(SUMMARIES);
    await enter(h, NEW, s);
    expect(h.takeFirstPlay()).toBe(true);
    h.worldEntered();
    h.leaving();
    const again = h.takeLogin()!;
    h.onPlay(slotOf(NEW), s); // the re-list failed: the summary still says never played
    await again;
    h.characterList(LIST, { resuming: false });
    expect(h.takeFirstPlay()).toBe(false);
  });
});

describe('applyFirstPlayDefaults (real GameUI)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let domWindow: any;
  const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUICtor: any;
  const realGetContext: unknown[] = [];
  beforeAll(async () => {
    domWindow = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const noop = (): void => undefined;
    realGetContext[0] = domWindow.HTMLCanvasElement.prototype.getContext;
    domWindow.HTMLCanvasElement.prototype.getContext = function () {
      if (!this.__ctx) this.__ctx = new Proxy({} as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : noop), set: (t, k, v) => { t[k as string] = v; return true; } });
      return this.__ctx;
    };
    GameUICtor = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
  });
  afterAll(() => {
    domWindow.HTMLCanvasElement.prototype.getContext = realGetContext[0];
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  function makeUI() {
    domWindow.localStorage.clear();
    const toggles: Array<[number, boolean]> = [];
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUICtor(container, { onCharacterOptionToggle: (c: number, on: boolean) => { toggles.push([c, on]); } });
    ui.showGame();
    return { ui, toggles };
  }

  it('turns side-by-side vitals on through the option callback and sizes the radar like the toolbar', () => {
    const { ui, toggles } = makeUI();
    expect(ui.optionsSettings.sideBySideVitals).toBeFalsy();
    ui.applyFirstPlayDefaults();
    expect(toggles).toEqual([[0x13, true]]);
    expect(ui.optionsSettings.sideBySideVitals).toBe(true);
    expect(ui.getFloatyWindowGeometry(RADAR_WINDOW_ID).w).toBe(TOOLBAR_WIDTH);
    expect(domWindow.document.querySelector('#radar-resize-grip')!.parentElement.style.width).toBe(`${TOOLBAR_WIDTH}px`);
  });

  it('leaves vitals alone when the player already has side-by-side on (no toggle sent)', () => {
    const { ui, toggles } = makeUI();
    ui.optionsSettings.sideBySideVitals = true;
    ui.applyFirstPlayDefaults();
    expect(toggles).toEqual([]);
    expect(ui.getFloatyWindowGeometry(RADAR_WINDOW_ID).w).toBe(TOOLBAR_WIDTH);
  });

  it('control: without the call (an existing character) nothing is toggled and the radar keeps its geometry', () => {
    const { ui, toggles } = makeUI();
    expect(toggles).toEqual([]);
    expect(ui.getFloatyWindowGeometry(RADAR_WINDOW_ID).w).toBeUndefined();
  });
});
