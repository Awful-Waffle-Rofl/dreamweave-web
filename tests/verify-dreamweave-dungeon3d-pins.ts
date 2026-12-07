/**
 * Dungeon 3D view: shared pin decisions (dreamweave/pins/pinRadar). collectDungeonPins must make the same decisions as
 * feedPinRadar for the same feed (names, colours, order), with z kept and landblock-local positions.
 */
import { describe, expect, it } from 'vitest';
import { PinFlag, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import {
  collectDungeonPins, feedPinRadar, navShowsOnRadar, pinShowsOnRadar, type DungeonPin, type PinRadarFeed,
} from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { NAV_COLOR } from '../packages/renderer/src/dreamweave/nav/navWaypoint.js';
import { QUEST_PIN_COLOR } from '../packages/renderer/src/dreamweave/quests/questPin.js';
import type { RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';

const DUNGEON = 0xa9b4ffff;
const pin = (over: Partial<PinEntry> = {}): PinEntry => ({
  slot: 1, flags: 0, cellId: 0xa9b40105, x: 10, y: 20, z: -6, realmId: 0, label: 'P', place: '', ...over,
});
const qpin = (over: Record<string, unknown> = {}) => ({
  mode: 'indoor', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40105, x: 5, y: 6, z: -12, realmId: 0, label: 'Quest', place: '', ...over,
}) as never;
const route = (over: Record<string, unknown> = {}) => ({
  kind: 'route', indicator: 1, current: 0,
  steps: [{ kind: 0, flags: 2, cell: 0xa9b40107, x: 7, y: 8, z: -3, realm: 0, distance: 0, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Go', ...over }],
}) as never;

const feed = (over: Partial<PinRadarFeed> = {}): PinRadarFeed => ({
  isDreamWeave: true,
  store: { enabled: true, entries: () => [] },
  viewer: { x: 192 * 0xa9 + 10, y: -6, z: 192 * 0xb4 + 20 },
  playerInDungeon: true, dungeonLandblockId: DUNGEON, currentSurfaceCellId: 0xa9b40021,
  ...over,
});
const withPins = (...e: PinEntry[]) => ({ enabled: true, entries: () => e });

const FEEDS: Array<[string, PinRadarFeed]> = [
  ['indoor same landblock, mixed pins', feed({ store: withPins(pin({ slot: 1, label: 'A' }), pin({ slot: 2, label: 'B', z: -9 }), pin({ slot: 3, flags: PinFlag.Hidden, label: 'H' })) })],
  ['indoor viewer, outdoor pin same landblock', feed({ store: withPins(pin({ flags: 0, cellId: 0xa9b40022, label: 'Out' })) })],
  ['indoor viewer, other landblock', feed({ store: withPins(pin({ cellId: 0xaab40105, label: 'Far' })) })],
  ['other realm', feed({ store: withPins(pin({ flags: PinFlag.OtherRealm, label: 'R' })) })],
  ['outdoor viewer', feed({ playerInDungeon: false, store: withPins(pin({ flags: PinFlag.Indoor, label: 'In' }), pin({ cellId: 0xa9b40022, slot: 4, label: 'Out' })) })],
  ['store disabled', feed({ store: { enabled: false, entries: () => [pin()] } })],
  ['not dreamweave', feed({ isDreamWeave: false, store: withPins(pin()) })],
  ['quest in', feed({ store: withPins(pin()), questPin: qpin() })],
  ['quest out (other landblock)', feed({ store: withPins(pin()), questPin: qpin({ cellId: 0xaab40105 }) })],
  ['quest unreachable', feed({ questPin: qpin({ mode: 'unreachable' }) })],
  ['nav in', feed({ store: withPins(pin()), questPin: qpin(), nav: { state: route(), playerRealm: 0 } })],
  ['nav other realm', feed({ nav: { state: route({ realm: 3 }), playerRealm: 0 } })],
  ['nav other landblock', feed({ nav: { state: route({ cell: 0xaab40107 }), playerRealm: null } })],
  ['nav none', feed({ nav: { state: { kind: 'idle' } as never, playerRealm: 0 } })],
];

describe('dungeon 3D pin decisions', () => {
  for (const [name, f] of FEEDS) {
    it(`collectDungeonPins_${name}_matchesFeedPinRadar`, () => {
      const dots: RadarDot[] = [];
      feedPinRadar(dots, f);
      const out: DungeonPin[] = [];
      const r = collectDungeonPins(out, f);
      expect(out.slice(0, r.count).map(p => [p.name, p.color])).toEqual(dots.map(d => [d.name, d.color]));
    });
  }

  it('collectDungeonPins_keepsOwnZAndLocalXY_andKinds', () => {
    const f = feed({ store: withPins(pin({ slot: 2, z: -9 })), questPin: qpin(), nav: { state: route(), playerRealm: 0 } });
    const out: DungeonPin[] = [];
    const r = collectDungeonPins(out, f);
    expect(r.count).toBe(3);
    expect(out.slice(0, 3).map(p => [p.kind, p.x, p.y, p.z])).toEqual([['pin', 10, 20, -9], ['quest', 5, 6, -12], ['nav', 7, 8, -3]]);
    expect(out[1]!.color).toBe(QUEST_PIN_COLOR);
    expect(out[2]!.color).toBe(NAV_COLOR);
  });

  it('collectDungeonPins_questOutside_onlyWhenQuestPinExistsButRadarExcludes', () => {
    const run = (f: PinRadarFeed) => collectDungeonPins([], f).questOutside;
    expect(run(feed({ questPin: qpin() }))).toBe(false);
    expect(run(feed({ questPin: qpin({ cellId: 0xaab40105 }) }))).toBe(true);
    expect(run(feed())).toBe(false);
    expect(run(feed({ questPin: null }))).toBe(false);
  });

  it('collectDungeonPins_reusesRecords_andShrinksCount', () => {
    const out: DungeonPin[] = [];
    collectDungeonPins(out, feed({ store: withPins(pin({ label: 'A' }), pin({ slot: 2, label: 'B' })) }));
    const first = out[0];
    const r = collectDungeonPins(out, feed({ store: withPins(pin({ label: 'C' })) }));
    expect(r.count).toBe(1);
    expect(out[0]).toBe(first);
    expect(out[0]!.name).toBe('C');
  });

  it('predicates_matchTheRadarRules', () => {
    expect(pinShowsOnRadar(pin(), DUNGEON)).toBe(true);
    expect(pinShowsOnRadar(pin({ flags: PinFlag.Hidden }), DUNGEON)).toBe(false);
    expect(pinShowsOnRadar(pin({ flags: PinFlag.Indoor }), 0xa9b40021)).toBe(false);
    expect(navShowsOnRadar(route(), DUNGEON, 0)).toBe(true);
    expect(navShowsOnRadar(route(), 0xa9b40021, 0)).toBe(false);
    expect(navShowsOnRadar(route({ realm: 2 }), DUNGEON, 0)).toBe(false);
  });
});
