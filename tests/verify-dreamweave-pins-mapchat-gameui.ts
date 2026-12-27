/** DreamWeave world pins: the GameUI wiring of the retail map's left-click popover, chat Pin button and map icons (real GameUI, real map panel). */
import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDat, DAT_PATHS } from './_harness/dat.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { wirePins } from '../packages/renderer/src/dreamweave/pins/wirePins.js';
import { type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { mapPixelToPinCoords } from '../packages/renderer/src/dreamweave/pins/pinMapChat.js';
import * as pinPopover from '../packages/renderer/src/dreamweave/pins/PinPopover.js';
import { PIN_CURSOR } from '../packages/renderer/src/dreamweave/pins/pinCursor.js';

// The add-pin popover host is a spy: the retail map only ever calls openPinPopover(anchor, place).
vi.mock('../packages/renderer/src/dreamweave/pins/PinPopover.js', async (orig) => ({ ...(await orig<typeof import('../packages/renderer/src/dreamweave/pins/PinPopover.js')>()), openPinPopover: vi.fn() }));
const open = vi.mocked(pinPopover.openPinPopover);

const hasDats = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);
const DW = { edition: 'dreamweave', features: { automation: false, telemetry: false } } as never;
const WEBAC = { edition: 'webac', features: { automation: true, telemetry: true } } as never;

function pin(over: Partial<PinEntry> = {}): PinEntry {
  return { slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '', ...over };
}

describe.skipIf(!hasDats)('pins on the map panel and chat (GameUI wiring)', () => {
  let fx: GameUIFixture;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  beforeAll(async () => {
    fx = await mountGameUI();
    const dat = await import('@ac/dat-parser');
    const portal = openDat(DAT_PATHS.portal);
    const local = openDat(DAT_PATHS.local);
    dat.setMasterPropertyTypes(dat.parseMasterProperty(portal.getReader(0x39000001)));
    dat.registerStringTable(dat.parseStringTable(local.getReader(0x23000001)));
    const { LayoutRenderer } = await import('../packages/renderer/src/ui/LayoutRenderer.js');
    const tex = { getTextureDataURL: () => null, getTextureDataURLWithAlpha: () => null };
    ui = fx.ui;
    ui.layoutRenderer = new LayoutRenderer(local, tex as never, null);
  });
  afterAll(() => { resetEdition(); fx?.teardown(); });
  beforeEach(() => { open.mockClear(); });
  afterEach(() => { resetEdition(); if (ui.mapPanelVisible) ui.toggleMapPanel(); });

  function setup(edition: never) {
    setEdition(edition);
    const session = wirePins({ send: () => {}, log: () => {} });
    session.feed.subscribeOnce();
    ui.pinsMap = {
      active: () => session.store.enabled,
      entries: () => session.store.entries(),
      version: () => session.store.version * 2 + (session.store.enabled ? 1 : 0),
    };
    if (!ui.chatMessages) { ui.chatMessages = document.createElement('div'); document.body.appendChild(ui.chatMessages); }
    ui.setPlayerMapCell(1000, 1000, true);
    if (!ui.mapPanelVisible) ui.toggleMapPanel();
    const canvas = document.querySelector('canvas[width="257"][height="267"]') as HTMLCanvasElement;
    expect(canvas).toBeTruthy();
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 257, height: 267, right: 257, bottom: 267, x: 0, y: 0, toJSON() { return {}; } }) as DOMRect;
    return { session, canvas };
  }
  const press = (canvas: HTMLCanvasElement, button: number, type = 'pointerdown') =>
    canvas.dispatchEvent(new (window as any).MouseEvent(type, { button, clientX: 128, clientY: 134, bubbles: true }));

  it('retailMap_leftClick_player_opensPopover', () => {
    const { canvas } = setup(DW);
    press(canvas, 0, 'click');
    expect(open).toHaveBeenCalledTimes(1);
    const [anchor, place] = open.mock.calls[0]!;
    expect(anchor).toEqual({ left: 124, top: 130, width: 8, height: 8 });
    const map = ui.clientRules.mapPanel;
    const want = mapPixelToPinCoords(map.markerArea, 128, 134, map.placement)!;
    expect(place.northSouth).toBe(want.ns);
    expect(place.eastWest).toBe(want.ew);
    expect(place.label).toMatch(/^\d+\.\d[NS]?, \d+\.\d[EW]?$/);
  });

  it('a right-click is no longer a pin: it neither pins nor opens the popover', () => {
    const { canvas } = setup(DW);
    press(canvas, 2);
    press(canvas, 2, 'contextmenu');
    expect(open).not.toHaveBeenCalled();
  });

  it('retailMap_leftClick_admin_teleports', () => {
    const { canvas } = setup(DW);
    const cells: number[] = [];
    ui.mapTeleportAllowed = () => true;
    ui.onMapTeleport = (c: number) => cells.push(c);
    press(canvas, 0, 'click');
    expect(cells).toHaveLength(1);
    expect(open).not.toHaveBeenCalled();
    ui.mapTeleportAllowed = null; ui.onMapTeleport = null;
  });

  it('a left-click with pins off opens nothing, and a non-DreamWeave edition never does', () => {
    const a = setup(DW);
    ui.pinsMap = { ...ui.pinsMap, active: () => false };
    press(a.canvas, 0, 'click');
    resetEdition();
    const b = setup(WEBAC);
    press(b.canvas, 0, 'click');
    expect(open).not.toHaveBeenCalled();
  });

  it('cursor_pin_onlyWhenTeleportNotAllowed (retail map)', () => {
    const { canvas } = setup(DW);
    press(canvas, 0, 'pointerenter');
    expect(canvas.style.cursor).toBe(PIN_CURSOR);
    ui.mapTeleportAllowed = () => true;
    press(canvas, 0, 'pointerenter');
    expect(canvas.style.cursor).not.toBe(PIN_CURSOR);
    ui.mapTeleportAllowed = null;
  });

  it('a non-DreamWeave edition gets neither the map pin hooks', () => {
    const { canvas } = setup(WEBAC);
    press(canvas, 2);
    press(canvas, 0, 'click');
    expect(open).not.toHaveBeenCalled();
    ui.addSystemMessage('Meet at 42.1N, 33.6E');
    expect(ui.chatMessages.querySelector('[data-pin-chat]')).toBeNull();
  });

  it('a DreamWeave chat line with coordinates gets no hover Pin button (the round-1 button is gone)', () => {
    setup(DW);
    ui.addSystemMessage('Meet at 42.1N, 33.6E');
    expect(ui.chatMessages.textContent).toContain('42.1N');
    expect(ui.chatMessages.querySelector('[data-pin-chat]')).toBeNull();
  });

  it('the retail left-click still teleports a PSR, and a pin icon does not intercept it', () => {
    const { canvas, session } = setup(DW);
    const cells: number[] = [];
    ui.mapTeleportAllowed = () => true;
    ui.onMapTeleport = (c: number) => cells.push(c);
    session.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [pin()] });
    ui.refreshPinMapIcons();
    press(canvas, 0, 'click');
    expect(cells).toHaveLength(1);
    expect(cells[0]).toBeGreaterThan(0);
    const icon = document.querySelector('[data-pin-map]') as HTMLElement;
    expect(icon.style.pointerEvents).toBe('none');
    ui.mapTeleportAllowed = null; ui.onMapTeleport = null;
  });

  it('map icons follow the store: appear on update, vanish on an empty snapshot, with no cell change between', () => {
    const { session } = setup(DW);
    expect(document.querySelectorAll('[data-pin-map]')).toHaveLength(0);
    session.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [pin(), pin({ slot: 2, x: 20, y: 30 })] });
    ui.refreshPinMapIcons();
    expect(document.querySelectorAll('[data-pin-map]')).toHaveLength(2);
    session.store.apply({ kind: 'snapshot', serverNowUnix: 1, entries: [] });
    ui.refreshPinMapIcons();
    expect(document.querySelectorAll('[data-pin-map]')).toHaveLength(0);
    session.store.apply({ kind: 'snapshot', serverNowUnix: 2, entries: [pin()] });
    ui.refreshPinMapIcons();
    expect(document.querySelectorAll('[data-pin-map]')).toHaveLength(1);
    session.store.apply({ kind: 'disabled', serverNowUnix: 3, entries: [] });
    ui.refreshPinMapIcons();
    expect(document.querySelectorAll('[data-pin-map]')).toHaveLength(0);
  });

  it('refreshPinMapIcons with no store change keeps the same icon nodes (no per-frame rebuild)', () => {
    const { session } = setup(DW);
    session.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [pin()] });
    ui.refreshPinMapIcons();
    const icon = document.querySelector('[data-pin-map]');
    expect(icon).not.toBeNull();
    ui.refreshPinMapIcons();
    ui.refreshPinMapIcons();
    expect(document.querySelector('[data-pin-map]')).toBe(icon);
    expect(icon!.isConnected).toBe(true);
  });

  it('opening the map draws the pins already in the store', () => {
    setEdition(DW);
    const session = wirePins({ send: () => {}, log: () => {} });
    session.feed.subscribeOnce();
    session.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [pin()] });
    ui.pinsMap = { active: () => true, entries: () => session.store.entries(), version: () => session.store.version };
    ui.setPlayerMapCell(1000, 1000, true);
    ui.toggleMapPanel();
    expect(document.querySelectorAll('[data-pin-map]')).toHaveLength(1);
  });

  describe('quest pin on the map panel', () => {
    const qpin = { mode: 'beam' as const, gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Greeter', place: '' };
    function host(state: { pin: typeof qpin | null; version: number }) {
      setEdition(DW);
      ui.pinsMap = { active: () => false, entries: () => [], version: () => 0, questPin: () => state.pin, questPinVersion: () => state.version };
      ui.setPlayerMapCell(1000, 1000, true);
      if (!ui.mapPanelVisible) ui.toggleMapPanel();
    }
    const icons = () => document.querySelectorAll('[data-pin-map="quest"]').length;
    const state0 = () => { expect(icons()).toBe(1); };

    it('draws with the player pins off, clears when the pin is hidden, and redraws on a version bump', () => {
      const state = { pin: qpin as typeof qpin | null, version: 1 };
      host(state);
      ui.refreshPinMapIcons();
      expect(icons()).toBe(1);
      expect(document.querySelectorAll('[data-pin-map]:not([data-pin-map="quest"])')).toHaveLength(0);
      const node = document.querySelector('[data-pin-map="quest"]');
      ui.refreshPinMapIcons();
      expect(document.querySelector('[data-pin-map="quest"]')).toBe(node); // unchanged version: no rebuild
      state.pin = null; state.version = 2; // Hide pin
      ui.refreshPinMapIcons();
      expect(icons()).toBe(0);
      state.pin = { ...qpin, mode: 'unreachable' } as never; state.version = 3;
      ui.refreshPinMapIcons();
      expect(document.querySelectorAll('[data-pin-map="quest-x"]')).toHaveLength(1);
    });
    it('a kill task route\'s pin draws on its own, and beside the quest pin', () => {
      const state = { pin: null as typeof qpin | null, version: 1 };
      host(state);
      ui.pinsMap.killTaskPin = () => ({ ...qpin, label: 'Hunter' });
      const titles = () => Array.from(document.querySelectorAll('[data-pin-map="quest"]'), (n) => (n as HTMLElement).title);
      ui.refreshPinMapIcons(true);
      expect(titles()).toEqual(['Hunter']);
      state.pin = qpin; state.version = 2;
      ui.refreshPinMapIcons();
      expect(titles()).toEqual(['Greeter', 'Hunter']);
    });
    it('a non-DreamWeave edition draws nothing', () => {
      host({ pin: qpin, version: 1 });
      ui.refreshPinMapIcons(true);
      state0();
      setEdition(WEBAC);
      ui.toggleMapPanel(); ui.toggleMapPanel();
      ui.refreshPinMapIcons(true);
      expect(icons()).toBe(0);
    });
  });
});
