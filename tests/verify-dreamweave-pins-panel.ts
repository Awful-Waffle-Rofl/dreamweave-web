/** DreamWeave world pins: the panel model (rows, actions), the Pin selected target action, and the panel DOM (happy-dom). */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { PinFlag, PinOp, type PinEntry, type PinRequestArgs } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { pinWorld, PIN_COLORS } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import {
  PINS_OFF_TEXT, PINS_SELECT_TARGET_TEXT, pinSelectedTarget, pinsPanelActions, pinsPanelRows,
} from '../packages/renderer/src/dreamweave/pins/pinsPanelModel.js';
import { pinsHiddenKeybindActions } from '../packages/renderer/src/input/KeybindClientActions.js';
import { PINS_PANEL_ROOT_ID, PinsPanel } from '../packages/renderer/src/dreamweave/pins/PinsPanel.js';
import { CLIENT_ACTION_INPUT_MAP, CLIENT_KEYBIND_ACTIONS, PIN_TARGET_ACTION, PINS_PANEL_ACTION } from '../packages/renderer/src/input/KeybindClientActions.js';
import { dispatchGameAction, type ActionHost } from '../packages/renderer/src/input/ActionDispatch.js';
import { DEFAULT_KEYBINDS } from '../packages/renderer/src/input/KeybindDefaults.js';
import { ZLayer, zLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';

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

  it('rows_where_viewerIndoors_outdoorPinReadsOutside', () => {
    const o = pin({ slot: 1 });
    const i = pin({ slot: 2, flags: PinFlag.Indoor, place: 'Mosswart Hold' });
    const r = pin({ slot: 3, flags: PinFlag.OtherRealm });
    const rows = pinsPanelRows([o, i, r], true, viewerFor(o, 312, 0), true);
    expect(rows[0].where).toBe('outside');
    expect(rows[1].where).toBe('inside Mosswart Hold');
    expect(rows[2].where).toBe('another realm');
    expect(rows[3].where).toBe('');
  });

  it('rows_disabled_showsOff', () => {
    const rows = pinsPanelRows([pin()], false, { x: 0, y: 0, z: 0 }, false);
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.empty)).toBe(true);
    expect(PINS_OFF_TEXT).toBe('Pins are turned off.');
  });
});

describe('pinsPanelActions', () => {
  it('actions_questRow_noClearNoRename', () => {
    const rows = pinsPanelRows([pin({ slot: 1, flags: PinFlag.Quest }), pin({ slot: 2, flags: PinFlag.Quest | PinFlag.Hidden }), pin({ slot: 3 }), pin({ slot: 4, flags: PinFlag.Hidden })], true, { x: 0, y: 0, z: 0 }, false);
    expect(pinsPanelActions(rows[0])).toEqual(['hide']);
    expect(pinsPanelActions(rows[1])).toEqual(['show']);
    expect(pinsPanelActions(rows[2])).toEqual(['hide', 'clear', 'rename']);
    expect(pinsPanelActions(rows[3])).toEqual(['show', 'clear', 'rename']);
    expect(pinsPanelActions(rows[4])).toEqual([]);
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
    expect(CLIENT_KEYBIND_ACTIONS.find((a) => a.id === PINS_PANEL_ACTION)?.name).toBe('Toggle pins panel');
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

describe('PinsPanel DOM', () => {
  async function make(over: { requests?: PinRequestArgs[] } = {}) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const requests = over.requests ?? [];
    const saved: Array<{ x: number; y: number }> = [];
    const panel = new PinsPanel(doc, doc.body, {
      request: (r) => requests.push(r),
      selectedGuid: () => 0,
      say: () => {},
      loadPosition: () => null,
      savePosition: (p) => saved.push(p),
    });
    return { doc, panel, requests, saved };
  }
  const e1 = pin({ slot: 1, label: '<img src=x onerror=alert(1)>' });
  const e2 = pin({ slot: 2, flags: PinFlag.Quest, label: 'Quest' });

  it('title, five rows, labels as text, z-index from the registry', async () => {
    const { doc, panel } = await make();
    panel.open();
    panel.render(pinsPanelRows([e1, e2], true, viewerFor(e1, 312, 0), false), true);
    const root = doc.getElementById(PINS_PANEL_ROOT_ID)!;
    expect(root.style.zIndex).toBe(zLayer(ZLayer.PANEL_BASE));
    expect(root.querySelector('.dwpn-title-text')!.textContent).toBe('Pins  2/5');
    expect(root.querySelectorAll('.dwpn-row')).toHaveLength(5);
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('.dwpn-row .dwpn-label')!.textContent).toBe('<img src=x onerror=alert(1)>');
    const quest = root.querySelectorAll('.dwpn-row')[1];
    expect(quest.querySelector('.dwpn-clear')).toBeNull();
    expect(quest.querySelector('.dwpn-lock')).not.toBeNull();
    expect([...root.querySelectorAll('button.dwpn-btn')].map((b: Element) => b.textContent)).toEqual(['Pin here', 'Pin target', 'Clear all']);
  });

  it('disabled shows the off text and no rows', async () => {
    const { doc, panel } = await make();
    panel.open();
    panel.render(pinsPanelRows([], false, { x: 0, y: 0, z: 0 }, false), false);
    const root = doc.getElementById(PINS_PANEL_ROOT_ID)!;
    expect(root.textContent).toContain('Pins are turned off.');
    expect(root.querySelectorAll('.dwpn-row')).toHaveLength(0);
  });

  it('buttons and row actions send the right requests; rename is inline (Enter sends, Escape cancels)', async () => {
    const { doc, panel, requests } = await make();
    panel.open();
    panel.render(pinsPanelRows([e1, e2], true, viewerFor(e1, 312, 0), false), true);
    const root = doc.getElementById(PINS_PANEL_ROOT_ID)!;
    const btn = (t: string) => [...root.querySelectorAll('button.dwpn-btn')].find((b: Element) => b.textContent === t) as HTMLElement;
    btn('Pin here').click();
    btn('Clear all').click();
    const row1 = root.querySelectorAll('.dwpn-row')[0];
    (row1.querySelector('.dwpn-eye') as HTMLElement).click();
    (row1.querySelector('.dwpn-clear') as HTMLElement).click();
    (root.querySelectorAll('.dwpn-row')[1].querySelector('.dwpn-eye') as HTMLElement).click();
    expect(requests).toEqual([
      { op: PinOp.SetHere },
      { op: PinOp.ClearAllPlayer },
      { op: PinOp.Hide, slot: 1 },
      { op: PinOp.Clear, slot: 1 },
      { op: PinOp.Hide, slot: 2 },
    ]);
    requests.length = 0;
    (row1.querySelector('.dwpn-label') as HTMLElement).click();
    let input = root.querySelector('input.dwpn-rename') as HTMLInputElement;
    input.value = 'Home';
    input.dispatchEvent(new (doc.defaultView as any).KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(requests).toEqual([{ op: PinOp.Rename, slot: 1, label: 'Home' }]);
    (row1.querySelector('.dwpn-label') as HTMLElement | null)?.click();
    requests.length = 0;
    const label2 = root.querySelectorAll('.dwpn-row')[0].querySelector('.dwpn-label') as HTMLElement;
    label2.click();
    input = root.querySelector('input.dwpn-rename') as HTMLInputElement;
    input.value = 'Nope';
    input.dispatchEvent(new (doc.defaultView as any).KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(requests).toEqual([]);
    expect(root.querySelector('input.dwpn-rename')).toBeNull();
  });

  it('a quest row label is not renamable', async () => {
    const { doc, panel } = await make();
    panel.open();
    panel.render(pinsPanelRows([e1, e2], true, viewerFor(e1, 312, 0), false), true);
    const root = doc.getElementById(PINS_PANEL_ROOT_ID)!;
    (root.querySelectorAll('.dwpn-row')[1].querySelector('.dwpn-label') as HTMLElement).click();
    expect(root.querySelector('input.dwpn-rename')).toBeNull();
  });

  it('update_throttle: builds on a new version or after 1000 ms, never while renaming', async () => {
    const { doc, panel } = await make();
    let builds = 0;
    const build = () => { builds++; return { rows: pinsPanelRows([e1], true, viewerFor(e1, 312, 0), false), enabled: true }; };
    panel.update(0, 1, build); // closed: nothing
    expect(builds).toBe(0);
    panel.open();
    panel.update(5000, 1, build);
    expect(builds).toBe(1);
    panel.update(5000, 1, build);
    panel.update(5999, 1, build);
    expect(builds).toBe(1);
    panel.update(5999, 2, build);
    expect(builds).toBe(2);
    panel.update(6998, 2, build);
    expect(builds).toBe(2);
    panel.update(6999, 2, build);
    expect(builds).toBe(3);
    // an active rename never builds, even for a new version or a due refresh
    (doc.getElementById(PINS_PANEL_ROOT_ID)!.querySelector('.dwpn-label') as HTMLElement).click();
    panel.update(9000, 3, build);
    expect(builds).toBe(3);
  });

  it('a press on a panel button during a rename keeps focus in the field, and the click lands on the same node', async () => {
    const { doc, panel, requests } = await make();
    panel.open();
    panel.render(pinsPanelRows([e1], true, viewerFor(e1, 312, 0), false), true);
    const root = doc.getElementById(PINS_PANEL_ROOT_ID)!;
    const W = doc.defaultView as any;
    for (const pick of [
      () => root.querySelector('button.dwpn-btn') as HTMLElement,
      () => root.querySelector('.dwpn-eye') as HTMLElement,
      () => root.querySelector('.dwpn-clear') as HTMLElement,
    ]) {
      requests.length = 0;
      (root.querySelector('.dwpn-label') as HTMLElement).click();
      const input = root.querySelector('input.dwpn-rename') as HTMLInputElement;
      const node = pick();
      const down = new W.MouseEvent('mousedown', { bubbles: true, cancelable: true });
      node.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true); // a real browser then never blurs the field
      expect(doc.activeElement).toBe(input); // the press never took focus off the rename field
      node.dispatchEvent(new W.MouseEvent('click', { bubbles: true, cancelable: true }));
      expect(requests).toHaveLength(1);
      expect(node.isConnected).toBe(true);
      expect(root.querySelector('input.dwpn-rename')).toBeNull(); // the rename was cancelled
      panel.render(pinsPanelRows([e1], true, viewerFor(e1, 312, 0), false), true);
    }
  });

  it('the title x close control also presses without blurring a rename, then cancels it and closes', async () => {
    const { doc, panel } = await make();
    panel.open();
    panel.render(pinsPanelRows([e1], true, viewerFor(e1, 312, 0), false), true);
    const root = doc.getElementById(PINS_PANEL_ROOT_ID)!;
    const W = doc.defaultView as any;
    (root.querySelector('.dwpn-label') as HTMLElement).click();
    const input = root.querySelector('input.dwpn-rename') as HTMLInputElement;
    const x = root.querySelector('.dwpn-x') as HTMLElement;
    const down = new W.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    x.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(input);
    x.dispatchEvent(new W.MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(doc.getElementById(PINS_PANEL_ROOT_ID)).toBeNull();
  });

  it('open/close/toggle', async () => {
    const { doc, panel } = await make();
    expect(panel.isOpen).toBe(false);
    panel.toggle();
    expect(doc.getElementById(PINS_PANEL_ROOT_ID)).not.toBeNull();
    panel.toggle();
    expect(doc.getElementById(PINS_PANEL_ROOT_ID)).toBeNull();
    panel.open();
    panel.close();
    expect(panel.isOpen).toBe(false);
  });
});
