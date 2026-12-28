/** DreamWeave world pins: the pin rows model, the Pin selected target action and the keybind actions. The window itself is covered by verify-dreamweave-quests-pins-window.ts. */
import { describe, expect, it } from 'vitest';
import { PinFlag, PinOp, type PinEntry, type PinRequestArgs } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { pinWorld, PIN_COLORS } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import {
  PINS_OFF_TEXT, PINS_SELECT_TARGET_TEXT, pinSelectedTarget, pinsPanelRows,
} from '../packages/renderer/src/dreamweave/pins/pinsPanelModel.js';
import { pinRowsViewerInDungeon, type PinRadarFeed } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { pinsHiddenKeybindActions } from '../packages/renderer/src/input/KeybindClientActions.js';
import { CLIENT_ACTION_INPUT_MAP, CLIENT_KEYBIND_ACTIONS, PIN_TARGET_ACTION, PINS_PANEL_ACTION } from '../packages/renderer/src/input/KeybindClientActions.js';
import { dispatchGameAction, type ActionHost } from '../packages/renderer/src/input/ActionDispatch.js';
import { DEFAULT_KEYBINDS } from '../packages/renderer/src/input/KeybindDefaults.js';

function pin(over: Partial<PinEntry> = {}): PinEntry {
  return { slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '', ...over };
}
/** A viewer `east` metres west of the pin's east edge, i.e. the pin lies `east` m east and `north` m north of the viewer. */
function viewerFor(e: PinEntry, east: number, north: number, up = 0) {
  const w = pinWorld(e);
  return { x: w.x - east, y: w.y - up, z: w.z - north };
}

describe('pinsPanelRows', () => {
  it('rows_alwaysFive_emptyMarked', () => {
    const e = pin({ slot: 3, label: 'Mine' });
    const rows = pinsPanelRows([e], true, viewerFor(e, 312, 0), false);
    expect(rows.map((r) => r.slot)).toEqual([1, 2, 3, 4, 5]);
    expect(rows.map((r) => r.empty)).toEqual([true, true, false, true, true]);
    expect(rows[2]).toMatchObject({ label: 'Mine', colour: PIN_COLORS[2], isQuest: false, hidden: false });
    expect(rows[0]).toMatchObject({ label: '', where: '', colour: PIN_COLORS[0], isQuest: false, hidden: false });
  });

  it('rows_where_outdoorIndoorOtherRealm', () => {
    const o = pin({ slot: 1 });
    const i = pin({ slot: 2, flags: PinFlag.Indoor, place: 'Mosswart Hold' });
    const i2 = pin({ slot: 3, flags: PinFlag.Indoor, place: '' });
    const r = pin({ slot: 4, flags: PinFlag.OtherRealm });
    const q = pin({ slot: 5, flags: PinFlag.Quest | PinFlag.Hidden });
    const v = viewerFor(o, 312, 0);
    const rows = pinsPanelRows([o, i, i2, r, q], true, v, false);
    expect(rows[0].where).toBe('312 m E');
    expect(rows[1].where).toBe('inside Mosswart Hold');
    expect(rows[2].where).toBe('inside a dungeon');
    expect(rows[3].where).toBe('another realm');
    expect(rows[4]).toMatchObject({ isQuest: true, hidden: true });
    // the true 3D distance: 1400 m north and 300 m up is 1431.9 m
    const far = pinsPanelRows([o], true, viewerFor(o, 0, 1400, -300), false);
    expect(far[0].where).toBe('1.4 km N');
    // south-west of the viewer
    const sw = pinsPanelRows([o], true, viewerFor(o, -200, -200), false);
    expect(sw[0].where).toBe('283 m SW');
  });

  it('rows_where_viewerInDungeon_outdoorPinReadsOutside', () => {
    const o = pin({ slot: 1 });
    const i = pin({ slot: 2, flags: PinFlag.Indoor, place: 'Mosswart Hold' });
    const r = pin({ slot: 3, flags: PinFlag.OtherRealm });
    const rows = pinsPanelRows([o, i, r], true, viewerFor(o, 312, 0), true);
    expect(rows[0].where).toBe('outside');
    expect(rows[1].where).toBe('inside Mosswart Hold');
    expect(rows[2].where).toBe('another realm');
    expect(rows[3].where).toBe('');
  });

  it('rows_where_viewerInBuilding_keepsTheDistance', () => {
    const o = pin({ slot: 1 });
    const feed = (over: Partial<PinRadarFeed>): PinRadarFeed => ({
      isDreamWeave: true, store: null, viewer: viewerFor(o, 312, 0), playerInDungeon: false, dungeonLandblockId: 0, currentSurfaceCellId: 0, ...over,
    });
    const where = (f: PinRadarFeed) => pinsPanelRows([o], true, f.viewer, pinRowsViewerInDungeon(f))[0]!.where;
    expect(where(feed({ currentSurfaceCellId: 0xa9b40105 }))).toMatch(/^312 m /); // a building's interior cell
    expect(where(feed({ playerInDungeon: true, dungeonLandblockId: 0x0007ffff }))).toBe('outside');
  });

  it('rows_disabled_showsOff', () => {
    const rows = pinsPanelRows([pin()], false, { x: 0, y: 0, z: 0 }, false);
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.empty)).toBe(true);
    expect(PINS_OFF_TEXT).toBe('Pins are turned off.');
  });
});

describe('pinSelectedTarget', () => {
  it('pinSelectedTarget_noSelection_sendsNothing', () => {
    const sent: PinRequestArgs[] = [];
    const said: string[] = [];
    pinSelectedTarget({ selectedGuid: () => 0, request: (r) => sent.push(r), say: (t) => said.push(t) });
    expect(sent).toEqual([]);
    expect(said).toEqual(['Select a target first.']);
    expect(PINS_SELECT_TARGET_TEXT).toBe('Select a target first.');
  });
  it('pinSelectedTarget_pinsOff_saysOffTextAndSendsNothing', () => {
    const sent: PinRequestArgs[] = [];
    const said: string[] = [];
    pinSelectedTarget({ enabled: () => false, selectedGuid: () => 0x80001234, request: (r) => sent.push(r), say: (t) => said.push(t) });
    expect(sent).toEqual([]);
    expect(said).toEqual([PINS_OFF_TEXT]);
  });
  it('pinSelectedTarget_sendsSetTargetWithGuid', () => {
    const sent: PinRequestArgs[] = [];
    const said: string[] = [];
    pinSelectedTarget({ selectedGuid: () => 0x80001234, request: (r) => sent.push(r), say: (t) => said.push(t) });
    expect(sent).toEqual([{ op: PinOp.SetTarget, targetGuid: 0x80001234 }]);
    expect(said).toEqual([]);
  });
});

describe('keybind actions', () => {
  it('are client actions outside the ActionMap range, unbound by default, and dispatch to the host', () => {
    expect(CLIENT_KEYBIND_ACTIONS.map((a) => a.id)).toContain(PINS_PANEL_ACTION);
    expect(CLIENT_KEYBIND_ACTIONS.map((a) => a.id)).toContain(PIN_TARGET_ACTION);
    expect(CLIENT_KEYBIND_ACTIONS.find((a) => a.id === PINS_PANEL_ACTION)?.name).toBe('Show/Hide Pins');
    expect(CLIENT_KEYBIND_ACTIONS.find((a) => a.id === PIN_TARGET_ACTION)?.name).toBe('Pin selected target');
    expect(new Set([PINS_PANEL_ACTION, PIN_TARGET_ACTION, 0x1000f001]).size).toBe(3);
    expect(CLIENT_ACTION_INPUT_MAP[PINS_PANEL_ACTION]).toBeDefined();
    expect(Object.values(DEFAULT_KEYBINDS).flat().includes(PINS_PANEL_ACTION as never)).toBe(false);
    const calls: string[] = [];
    const host = { ui: {}, camera: {}, emoteMotion: () => undefined, togglePinsPanel: () => calls.push('toggle'), pinSelectedTarget: () => calls.push('pin') } as unknown as ActionHost;
    expect(dispatchGameAction(PINS_PANEL_ACTION, host)).toBe(true);
    expect(dispatchGameAction(PIN_TARGET_ACTION, host)).toBe(true);
    expect(calls).toEqual(['toggle', 'pin']);
  });
});

describe('pinsHiddenKeybindActions', () => {
  it('hides both pins commands outside DreamWeave, none inside', () => {
    expect(pinsHiddenKeybindActions(false).sort()).toEqual([PINS_PANEL_ACTION, PIN_TARGET_ACTION].sort());
    expect(pinsHiddenKeybindActions(true)).toEqual([]);
  });
});
