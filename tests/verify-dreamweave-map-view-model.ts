/**
 * DreamWeave world map view model (dreamweave/map/mapViewModel.ts): the pure math shared by the Map panel (1-24x)
 * and the pop-out World Map. Pins: cell <-> screen round-trips, the zoomAt fixed point, lock and drag rules, the
 * panel's z = 1 re-centre, both band tables (owner-approved mockup values), a click resolving to the cell
 * retail's math gives, search limits, nearest town, marker hit-test and collision-free labels.
 */
import { describe, expect, it } from 'vitest';
import {
  PANEL_BANDS, POPOUT_BANDS, centerOn, cellToGid, cellToScreen, coordsToCell, follow, hitTestMarker, iconSize, imageLevel,
  initialView, isPixelated, labelVisible, layoutMarkers, lockMinScale, markerVisible, nearestTown, panBy, panelScale, panelZ,
  scaleLimits, screenToCell, screenToGid, searchTowns, setScale, toggleLock, zoomAt, type MapMarker, type MapView, type ViewContext,
} from '../packages/renderer/src/dreamweave/map/mapViewModel.ts';
import { coordsToPixel, pixelToCoords } from '../packages/renderer/src/ui/maps/landscapeMapModel.ts';
import { getOutsideCellId, getOutsideLcoord, lcoordToGid, mapCoordsOfCell, gidToLcoord } from '../packages/renderer/src/ui/MapMarkers.ts';

const MAP_W = 284;
const panel: ViewContext = { mode: 'panel', vp: { w: 284, h: 352 }, mapW: MAP_W };
const popout: ViewContext = { mode: 'popout', vp: { w: 900, h: 600 } };
const close = (a: number, b: number, eps = 1e-9) => expect(Math.abs(a - b)).toBeLessThan(eps);

const town = (name: string, ns: number, ew: number): MapMarker => ({ kind: 'Town', name, ns, ew, cell: coordsToCell(ew, ns) });
const TOWNS = [town('Holtburg', 42.0, 33.6), town('Shoushi', 15.2, 60.0), town('Yaraq', -1.3, 53.0), town('Hebian-To', 58.0, 40.0), town('Holt Annex', 41.0, 34.0),
  town('Arwic', 54.8, 62.4), town('Arwic North', 56.0, 62.0), town('Arwic South', 53.0, 62.0)];

describe('cell <-> screen', () => {
  for (const [name, ctx, z] of [['1x', panel, 1], ['4x', panel, 4], ['24x', panel, 24]] as const) {
    it(`round-trips at panel ${name}`, () => {
      const v: MapView = { cx: 1100.25, cy: 800.5, s: panelScale(z, MAP_W), locked: false };
      for (const [sx, sy] of [[0, 0], [142, 176], [283, 351], [17.5, 300.25]]) {
        const c = screenToCell(ctx, v, sx, sy);
        const p = cellToScreen(ctx, v, c.x, c.y);
        close(p.x, sx); close(p.y, sy);
      }
      const centre = cellToScreen(ctx, v, v.cx, v.cy);
      expect([centre.x, centre.y]).toEqual([142, 176]);
    });
  }
  it('the player cell matches coordsToPixel (reused, not reimplemented)', () => {
    const c = coordsToCell(33.6, 42.0);
    expect(c).toEqual(coordsToPixel(33.6, 42.0));
    const back = pixelToCoords(c.x, c.y);
    close(back.ew, 33.6); close(back.ns, 42.0);
  });
});

describe('zoomAt', () => {
  it('keeps the cell under the cursor fixed (pop-out)', () => {
    const v: MapView = { cx: 900, cy: 700, s: 1, locked: false };
    for (const f of [1.2, 1 / 1.2, 3]) {
      const before = screenToCell(popout, v, 700, 150);
      const z = zoomAt(popout, v, f, 700, 150);
      expect(z.s).not.toBe(v.s);
      const after = screenToCell(popout, z, 700, 150);
      close(after.x, before.x, 1e-6); close(after.y, before.y, 1e-6);
    }
  });
  it('zooms about the centre with no point, and when locked even with one', () => {
    const v: MapView = { cx: 900, cy: 700, s: 1, locked: false };
    const a = zoomAt(popout, v, 2);
    expect([a.cx, a.cy]).toEqual([900, 700]);
    const b = zoomAt(popout, { ...v, locked: true }, 2, 800, 100);
    expect([b.cx, b.cy, b.locked]).toEqual([900, 700, true]);
  });
  it('clamps to the limits', () => {
    const v = initialView(popout);
    expect(zoomAt(popout, v, 1000).s).toBe(POPOUT_BANDS.sMax);
    expect(zoomAt(popout, v, 1e-6).s).toBe(POPOUT_BANDS.sMin);
    const p = { ...initialView(panel), s: panelScale(4, MAP_W) };
    close(panelZ(zoomAt(panel, p, 1e6).s, MAP_W), 24);
  });
});

describe('lock and drag', () => {
  const pose = { x: 1053.6, y: 1000.5 };
  it('a drag releases the lock and moves the map with the pointer', () => {
    const locked = toggleLock(popout, initialView(popout), pose);
    expect(locked.locked).toBe(true);
    const dragged = panBy(popout, locked, 30, -10);
    expect(dragged.locked).toBe(false);
    close(dragged.cx, locked.cx - 30 / locked.s); close(dragged.cy, locked.cy + 10 / locked.s);
  });
  it('locking raises the zoom to its minimum and centres on the pose, in both windows', () => {
    const p = toggleLock(popout, initialView(popout), pose);
    expect([p.s, p.cx, p.cy]).toEqual([POPOUT_BANDS.lockMinS, pose.x, pose.y]);
    const keep = toggleLock(popout, { ...initialView(popout), s: 3 }, pose);
    expect(keep.s).toBe(3);
    const q = toggleLock(panel, initialView(panel), pose);
    close(panelZ(q.s, MAP_W), PANEL_BANDS.lockMinZ);
    expect(lockMinScale(panel)).toBeCloseTo(panelScale(4, MAP_W));
  });
  it('a locked view tracks the pose; an unlocked one does not', () => {
    const locked = toggleLock(popout, initialView(popout), pose);
    const moved = follow(popout, locked, { x: 1060, y: 990 });
    expect([moved.cx, moved.cy]).toEqual([1060, 990]);
    const free = panBy(popout, locked, 5, 5);
    expect(follow(popout, free, { x: 1, y: 1 })).toEqual(free);
  });
  it('unlocking keeps the view', () => {
    const l = toggleLock(popout, initialView(popout), pose);
    expect(toggleLock(popout, l, pose)).toEqual({ ...l, locked: false });
  });
});

describe('panel z = 1', () => {
  it('re-centres on (1020, 1020) and unlocks when zoom reaches 1', () => {
    const v: MapView = { cx: 1500, cy: 400, s: panelScale(1.2, MAP_W), locked: true };
    const out = zoomAt(panel, v, 0.5);
    expect(out).toEqual({ cx: 1020, cy: 1020, s: panelScale(1, MAP_W), locked: false });
    const viaSlider = setScale(panel, { ...v, locked: false }, 0);
    expect([viaSlider.cx, viaSlider.cy]).toEqual([1020, 1020]);
  });
  it('does not pan at z = 1, and does not re-centre above it', () => {
    const home = initialView(panel);
    expect(panBy(panel, home, 40, 40)).toEqual(home);
    const z2 = { cx: 1500, cy: 400, s: panelScale(2, MAP_W), locked: false };
    expect(zoomAt(panel, z2, 1.25).cx).toBe(1500);
  });
});

describe('band tables', () => {
  it('panel equals the mockup', () => {
    expect(PANEL_BANDS).toEqual({
      zMin: 1, zMax: 24, buttonFactor: 1.5, wheelFactor: 1.25, wheelAboutCursor: false, lockMinZ: 4, homeCell: 1020,
      markerMinZ: { Town: 1, Outpost: 2, Lifestone: 4 }, townLabelMinZ: 3, iconPx: { town: 14, townZoomed: 17, other: 9 },
    });
    const at = (z: number) => panelScale(z, MAP_W);
    expect(markerVisible(panel, at(1), 'Town')).toBe(true);
    expect(markerVisible(panel, at(1.99), 'Outpost')).toBe(false);
    expect(markerVisible(panel, at(2), 'Outpost')).toBe(true);
    expect(markerVisible(panel, at(3.99), 'Lifestone')).toBe(false);
    expect(markerVisible(panel, at(4), 'Lifestone')).toBe(true);
    expect(markerVisible(panel, at(24), 'Portal')).toBe(false);
    expect(labelVisible(panel, at(2.99), 'Town')).toBe(false);
    expect(labelVisible(panel, at(3), 'Town')).toBe(true);
    expect(labelVisible(panel, at(24), 'Outpost')).toBe(false);
    expect([iconSize(panel, at(2.99), 'Town'), iconSize(panel, at(3), 'Town'), iconSize(panel, at(24), 'Lifestone')]).toEqual([14, 17, 9]);
    expect(scaleLimits(panel)).toEqual({ min: panelScale(1, MAP_W), max: panelScale(24, MAP_W) });
  });
  it('pop-out equals the mockup', () => {
    expect(POPOUT_BANDS).toEqual({
      sMin: 0.34, sMax: 8, sDefault: 0.42, buttonFactor: 1.5, wheelFactor: 1.2, wheelAboutCursor: true, lockMinS: 1.6,
      markerMinS: { Town: 0, Outpost: 0.6, Lifestone: 1.4, Portal: 2.2 }, labelMinS: { Town: 0.75, Outpost: 1.6, Lifestone: 4, Portal: 5 },
      pixelatedAboveS: 6, searchMinS: 2.5,
    });
    expect(initialView(popout).s).toBe(0.42);
    expect(markerVisible(popout, 0.59, 'Outpost')).toBe(false);
    expect(markerVisible(popout, 0.6, 'Outpost')).toBe(true);
    expect(markerVisible(popout, 2.19, 'Portal')).toBe(false);
    expect(labelVisible(popout, 0.74, 'Town')).toBe(false);
    expect(labelVisible(popout, 0.75, 'Town')).toBe(true);
    expect(labelVisible(popout, 4.99, 'Portal')).toBe(false);
    expect(isPixelated(6)).toBe(false);
    expect(isPixelated(6.01)).toBe(true);
  });
  it('image level switches at 0.5 px per device pixel', () => {
    expect(imageLevel(0.5)).toBe('overview');
    expect(imageLevel(0.51)).toBe('full');
    expect(imageLevel(0.3, 2)).toBe('full');
    expect(imageLevel(0.25, 2)).toBe('overview');
  });
  it('a search hit centres at s of at least 2.5 and releases the lock', () => {
    const l = toggleLock(popout, initialView(popout), { x: 1000, y: 1000 });
    const lowS = centerOn(popout, { ...l, s: 1 }, { x: 1200, y: 900 });
    expect([lowS.cx, lowS.cy, lowS.s, lowS.locked]).toEqual([1200, 900, 2.5, false]);
    expect(centerOn(popout, { ...l, s: 5 }, { x: 1200, y: 900 }).s).toBe(5);
  });
});

describe('click to landscape cell', () => {
  it('a click at the player\'s screen position gives the cell retail\'s math gives for that position', () => {
    const positions = [
      { cell: 0xa9b40001, x: 30, y: 100 }, { cell: 0xa9b4001a, x: 0.5, y: 191.9 }, { cell: 0x7d640021, x: 100, y: 50 },
      { cell: 0x00010001, x: 5, y: 5 }, { cell: 0xfdfe0001, x: 191, y: 20 },
    ];
    for (const pos of positions) {
      const l = getOutsideLcoord(pos)!;
      expect(l).not.toBeNull();
      // The player's point in cell space: column + fraction, row counted from the north.
      const pose = { x: l.x + (((pos.x % 24) + 24) % 24) / 24, y: 2040 - (l.y + (((pos.y % 24) + 24) % 24) / 24) };
      for (const ctx of [panel, popout]) {
        for (const s of ctx === panel ? [panelScale(4, MAP_W), panelScale(24, MAP_W)] : [0.42, 3, 8]) {
          const v: MapView = { cx: pose.x + 3.3, cy: pose.y - 2.1, s, locked: false };
          const sp = cellToScreen(ctx, v, pose.x, pose.y);
          expect(screenToGid(ctx, v, sp.x, sp.y)).toBe(getOutsideCellId(pos));
        }
      }
    }
  });
  it('the map coordinate of a landscape cell (retail InqPlayerCoords) lands inside that cell', () => {
    for (const [lx, ly] of [[1019, 1019], [1100, 700], [3, 2035], [2039, 0]] as const) {
      const mc = mapCoordsOfCell(lx, ly);
      const c = coordsToCell(mc.ew, mc.ns);
      const gid = cellToGid(c.x, c.y)!;
      expect(gid).toBe(lcoordToGid(lx, ly));
      expect(gidToLcoord(gid)).toEqual({ x: lx, y: ly });
    }
  });
  it('off the map gives null', () => {
    expect(cellToGid(-0.1, 10)).toBeNull();
    expect(cellToGid(10, 2040)).toBeNull();
  });
});

describe('search and nearest town', () => {
  it('needs 2 characters, ignores case and padding, matches substrings', () => {
    expect(searchTowns(TOWNS, 'h')).toEqual([]);
    expect(searchTowns(TOWNS, ' h ')).toEqual([]);
    expect(searchTowns(TOWNS, 'HOLT').map((m) => m.name)).toEqual(['Holtburg', 'Holt Annex']);
    expect(searchTowns(TOWNS, 'ouSh').map((m) => m.name)).toEqual(['Shoushi']);
    expect(searchTowns(TOWNS, 'zzzz')).toEqual([]);
  });
  it('returns at most 5 hits, in table order', () => {
    const many = Array.from({ length: 9 }, (_, i) => town(`Alpha ${i}`, i, i));
    const hits = searchTowns(many, 'alpha');
    expect(hits.map((m) => m.name)).toEqual(['Alpha 0', 'Alpha 1', 'Alpha 2', 'Alpha 3', 'Alpha 4']);
  });
  it('only towns are searched', () => {
    const lifestone: MapMarker = { kind: 'Lifestone', name: 'Holt Stone', ns: 1, ew: 1, cell: coordsToCell(1, 1) };
    expect(searchTowns([lifestone], 'holt')).toEqual([]);
  });
  it('nearest town to a cell', () => {
    const near = (ew: number, ns: number) => { const c = coordsToCell(ew, ns); return nearestTown(TOWNS, c.x, c.y)?.name; };
    expect(near(33.6, 42.0)).toBe('Holtburg');
    expect(near(60, 14)).toBe('Shoushi');
    expect(near(53.5, -2)).toBe('Yaraq');
    expect(near(40.5, 57)).toBe('Hebian-To');
    expect(nearestTown([], 1, 1)).toBeNull();
  });
});

describe('markers: layout and hit-test', () => {
  it('hit-test picks the nearest marker within the radius, and nothing outside it', () => {
    const v: MapView = { ...initialView(popout), cx: TOWNS[0]!.cell.x, cy: TOWNS[0]!.cell.y, s: 2 };
    const shown = layoutMarkers(popout, v, TOWNS);
    const holt = shown.find((m) => m.marker.name === 'Holtburg')!;
    expect(hitTestMarker(shown, holt.x + 3, holt.y - 2, 8)?.marker.name).toBe('Holtburg');
    expect(hitTestMarker(shown, holt.x + 30, holt.y + 30, 8)).toBeNull();
    // Holt Annex is ~9 cells away at s 2: a 12 px radius clicked on the annex picks the annex.
    const annex = shown.find((m) => m.marker.name === 'Holt Annex')!;
    expect(hitTestMarker(shown, annex.x, annex.y, 12)?.marker.name).toBe('Holt Annex');
  });
  it('labels never overlap, and kinds below their band draw no marker', () => {
    const v: MapView = { ...initialView(popout), cx: TOWNS[5]!.cell.x, cy: TOWNS[5]!.cell.y, s: 1.2 };
    const shown = layoutMarkers(popout, v, TOWNS);
    const boxes = shown.flatMap((m) => (m.label ? [m.label] : []));
    expect(boxes.length).toBeGreaterThan(1);
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]!; const b = boxes[j]!;
      expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false);
    }
    const stone: MapMarker = { kind: 'Lifestone', name: 'Stone', ns: 54.8, ew: 62.4, cell: TOWNS[5]!.cell };
    expect(layoutMarkers(popout, v, [stone])).toEqual([]);
  });
  it('layers and the viewport filter markers', () => {
    const v: MapView = { ...initialView(popout), cx: TOWNS[0]!.cell.x, cy: TOWNS[0]!.cell.y, s: 2 };
    expect(layoutMarkers(popout, v, TOWNS, new Set(['Outpost']))).toEqual([]);
    const far = layoutMarkers(popout, v, TOWNS);
    expect(far.every((m) => m.x >= -20 && m.x <= 920 && m.y >= -20 && m.y <= 620)).toBe(true);
    expect(far.some((m) => m.marker.name === 'Yaraq')).toBe(false);
  });
});
