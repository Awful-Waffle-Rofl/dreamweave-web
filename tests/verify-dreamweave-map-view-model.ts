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
  clampView, imageRect, imageSourceRect, labelFont, rescalePanel, scaleLimits, screenToCell, screenToGid, searchTowns, setScale, toggleLock, zoomAt, type MapMarker, type MapView, type ViewContext,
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
  it('golden: Holtburg 42.0N 33.6E is cell (1355.5, 600.5), and coordsToPixel agrees', () => {
    const c = coordsToCell(33.6, 42.0);
    expect(c.x).toBeCloseTo(1355.5, 9);
    expect(c.y).toBeCloseTo(600.5, 9);
    expect(coordsToPixel(33.6, 42.0)).toEqual(c);
    const back = pixelToCoords(c.x, c.y);
    close(back.ew, 33.6); close(back.ns, 42.0);
  });
});

describe('screenToCell goldens', () => {
  it('the viewport centre is the view centre, and offsets are in cells (screen px / s, y south)', () => {
    const v: MapView = { cx: 900, cy: 700, s: 2, locked: false };
    expect(screenToCell(popout, v, 450, 300)).toEqual({ x: 900, y: 700 });
    expect(screenToCell(popout, v, 0, 0)).toEqual({ x: 900 - 225, y: 700 - 150 });
    expect(screenToCell(popout, v, 900, 600)).toEqual({ x: 900 + 225, y: 700 + 150 });
    expect(cellToScreen(popout, v, 910, 690)).toEqual({ x: 470, y: 280 });
  });
  it('imageRect: the image top-left and its drawn width', () => {
    const v: MapView = { cx: 900, cy: 700, s: 2, locked: false };
    expect(imageRect(popout, v)).toEqual({ x: 450 - 1800, y: 300 - 1400, w: 4080 });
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

describe('NaN and zero-size guards (F1)', () => {
  it('cellToGid rejects non-finite input', () => {
    expect(cellToGid(NaN, 1)).toBeNull();
    expect(cellToGid(1, Infinity)).toBeNull();
    expect(cellToGid(-Infinity, 1)).toBeNull();
    expect(cellToGid(1, NaN)).toBeNull();
    expect(cellToGid(1.5, 1.5)).not.toBeNull();
  });
  it('zoomAt on a mapW 0 panel and a 0 x 0 pop-out returns the finite view unchanged', () => {
    const v: MapView = { cx: 1100, cy: 900, s: 0.5, locked: false };
    const z0: ViewContext = { mode: 'panel', vp: { w: 284, h: 352 }, mapW: 0 };
    const zz: ViewContext = { mode: 'popout', vp: { w: 0, h: 0 } };
    expect(zoomAt(z0, v, 2)).toBe(v);
    expect(zoomAt(zz, v, 2, 10, 10)).toBe(v);
    expect(panBy(zz, v, 5, 5)).toBe(v);
    expect(panBy(z0, v, 5, 5)).toBe(v);
    for (const o of [zoomAt(z0, v, 2), zoomAt(zz, v, 2, 1, 1)]) expect([o.cx, o.cy, o.s].every(Number.isFinite)).toBe(true);
  });
  it('a bad scale or factor returns the view unchanged; screenToCell answers the centre', () => {
    const bad: MapView = { cx: 1100, cy: 900, s: NaN, locked: false };
    expect(zoomAt(popout, bad, 2)).toBe(bad);
    expect(zoomAt(popout, { ...bad, s: 1 }, NaN)).toEqual({ ...bad, s: 1 });
    expect(screenToCell({ mode: 'popout', vp: { w: 0, h: 0 } }, { cx: 7, cy: 8, s: 1 }, 5, 5)).toEqual({ x: 7, y: 8 });
  });
  it('scaleLimits floors mapW at 1 and panelBase never divides by zero', () => {
    const lim = scaleLimits({ mode: 'panel', vp: { w: 10, h: 10 }, mapW: 0 });
    expect(Number.isFinite(lim.min) && lim.min > 0 && lim.max === lim.min * 24).toBe(true);
    expect(Number.isFinite(panelZ(1, 0))).toBe(true);
    expect(Number.isFinite(panelScale(2, NaN))).toBe(true);
  });
  it('clampView replaces non-finite s, cx, cy by the previous value, else the default', () => {
    const prev: MapView = { cx: 1500, cy: 700, s: 3, locked: false };
    expect(clampView(popout, { cx: NaN, cy: NaN, s: NaN, locked: false }, prev)).toEqual(prev);
    expect(clampView(popout, { cx: NaN, cy: Infinity, s: -Infinity, locked: true })).toEqual({ cx: 1020, cy: 1020, s: 0.42, locked: true });
  });
  it('clampView clamps at the edges', () => {
    expect(clampView(popout, { cx: -5, cy: 9999, s: 100, locked: false })).toEqual({ cx: 0, cy: 2040, s: 8, locked: false });
    expect(clampView(popout, { cx: 5, cy: 5, s: 0.01, locked: false }).s).toBe(0.34);
  });
  it('imageLevel treats a bad dpr as 1', () => {
    for (const d of [NaN, 0, -2, Infinity]) { expect(imageLevel(0.4, d)).toBe('overview'); expect(imageLevel(0.6, d)).toBe('full'); }
  });
});

describe('screenToGid and pose guards (N1, N2)', () => {
  it('screenToGid is null on a collapsed panel, a 0x0 viewport, a bad scale or a non-finite point', () => {
    const v: MapView = { cx: 1100.5, cy: 900.5, s: 2, locked: false };
    expect(screenToGid(popout, v, 450, 300)).not.toBeNull();
    expect(screenToGid({ mode: 'panel', vp: { w: 284, h: 352 }, mapW: 0 }, v, 142, 176)).toBeNull();
    expect(screenToGid({ mode: 'popout', vp: { w: 0, h: 0 } }, v, 0, 0)).toBeNull();
    for (const s of [NaN, 0, -1]) expect(screenToGid(popout, { ...v, s }, 450, 300)).toBeNull();
    expect(screenToGid(popout, v, NaN, 300)).toBeNull();
    expect(screenToGid(popout, v, 450, Infinity)).toBeNull();
  });
  it('a non-finite pose or target leaves the view unchanged', () => {
    const v: MapView = { cx: 1500, cy: 700, s: 3, locked: false };
    const l: MapView = { ...v, locked: true };
    for (const bad of [{ x: NaN, y: 5 }, { x: 5, y: Infinity }]) {
      expect(toggleLock(popout, v, bad)).toBe(v);
      expect(follow(popout, l, bad)).toBe(l);
      expect(centerOn(popout, v, bad)).toBe(v);
    }
    expect(toggleLock(popout, l, { x: NaN, y: NaN })).toEqual({ ...l, locked: false });
  });
});

describe('panel resize (F2)', () => {
  it('keeps z across a mapW change', () => {
    const v: MapView = { cx: 1400, cy: 800, s: panelScale(2, 284), locked: false };
    const ctx2: ViewContext = { mode: 'panel', vp: { w: 400, h: 480 }, mapW: 400 };
    const r = rescalePanel(284, ctx2, v);
    close(panelZ(r.s, 400), 2);
    expect([r.cx, r.cy]).toEqual([1400, 800]);
  });
  it('re-homes a view at z = 1', () => {
    const ctx2: ViewContext = { mode: 'panel', vp: { w: 400, h: 480 }, mapW: 400 };
    const r = rescalePanel(284, ctx2, { cx: 1020, cy: 1020, s: panelScale(1, 284), locked: true });
    expect(r).toEqual({ cx: 1020, cy: 1020, s: panelScale(1, 400), locked: false });
  });
});

describe('thresholds survive float rounding (F3)', () => {
  it('z = 2, 3 and 4 hold at every drawn width from 100 to 800', () => {
    for (let mapW = 100; mapW <= 800; mapW++) {
      const ctx: ViewContext = { mode: 'panel', vp: { w: mapW, h: mapW }, mapW };
      const at = (z: number) => panelScale(z, mapW);
      expect(markerVisible(ctx, at(2), 'Outpost'), `outpost z2 w${mapW}`).toBe(true);
      expect(labelVisible(ctx, at(3), 'Town'), `label z3 w${mapW}`).toBe(true);
      expect(iconSize(ctx, at(3), 'Town'), `icon z3 w${mapW}`).toBe(17);
      expect(markerVisible(ctx, at(4), 'Lifestone'), `lifestone z4 w${mapW}`).toBe(true);
      expect(labelVisible(ctx, at(2.99), 'Town')).toBe(false);
    }
  });
});

describe('panel ignores the cursor point (F6)', () => {
  it('zoomAt in the panel zooms about the centre whatever (sx, sy) is', () => {
    const v: MapView = { cx: 1400, cy: 800, s: panelScale(3, MAP_W), locked: false };
    const a = zoomAt(panel, v, 1.25, 10, 20);
    const b = zoomAt(panel, v, 1.25);
    expect(a).toEqual(b);
    expect([a.cx, a.cy]).toEqual([1400, 800]);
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
      labelFont: 10, labelCharW: 6.2, labelH: 12,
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
      pixelatedAboveS: 6, searchMinS: 2.5, iconPx: { Town: 20, Outpost: 11, Lifestone: 10, Portal: 10 },
    });
    expect(['Town', 'Outpost', 'Lifestone', 'Portal'].map((k) => iconSize(popout, 1, k as 'Town'))).toEqual([20, 11, 10, 10]);
    expect([labelFont(popout, 1, 'Town'), labelFont(popout, 9, 'Town'), labelFont(popout, 1, 'Outpost'), labelFont(panel, 1, 'Town')]).toEqual([14, 17, 11, 10]);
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

describe('label geometry and culling (F4)', () => {
  it('pop-out: label centred below the icon, 12 px down, width 0.58*font*len, height font+4', () => {
    const t = town('Holtburg', 42.0, 33.6);
    const v: MapView = { cx: t.cell.x, cy: t.cell.y, s: 2, locked: false };
    const [m] = layoutMarkers(popout, v, [t]);
    const font = 15;
    const w = 0.58 * font * 8;
    expect(m!.size).toBe(20);
    expect(m!.label!.size).toBe(font);
    expect(m!.label!.x).toBeCloseTo(450 - w / 2, 9);
    expect(m!.label!.y).toBeCloseTo(300 + 12, 9);
    expect(m!.label!.w).toBeCloseTo(w, 9);
    expect(m!.label!.h).toBe(font + 4);
  });
  it('panel: font 10, width 6.2*len, height 12, 9 px below the icon, towns only, from z 3', () => {
    const t = town('Holtburg', 42.0, 33.6);
    const v: MapView = { cx: t.cell.x, cy: t.cell.y, s: panelScale(3, MAP_W), locked: false };
    const [m] = layoutMarkers(panel, v, [t]);
    expect(m!.size).toBe(17);
    expect(m!.label!.size).toBe(10);
    expect(m!.label!.w).toBeCloseTo(6.2 * 8, 9);
    expect(m!.label!.h).toBe(12);
    expect(m!.label!.x).toBeCloseTo(142 - (6.2 * 8) / 2, 9);
    expect(m!.label!.y).toBeCloseTo(176 + 9, 9);
    const low = layoutMarkers(panel, { ...v, s: panelScale(2.9, MAP_W) }, [t]);
    expect(low[0]!.label).toBeNull();
    expect(low[0]!.size).toBe(14);
  });
  it('culls at 0 px in the panel and 20 px in the pop-out', () => {
    const t = town('Edge', 42.0, 33.6);
    const mk = (ctx: ViewContext, px: number, py: number, s: number): MapView => ({ cx: t.cell.x - (px - ctx.vp.w / 2) / s, cy: t.cell.y - (py - ctx.vp.h / 2) / s, s, locked: false });
    const sp = panelScale(2, MAP_W);
    expect(layoutMarkers(panel, mk(panel, -1, 100, sp), [t])).toEqual([]);
    expect(layoutMarkers(panel, mk(panel, 0, 100, sp), [t]).length).toBe(1);
    expect(layoutMarkers(popout, mk(popout, -19, 100, 1), [t]).length).toBe(1);
    expect(layoutMarkers(popout, mk(popout, -21, 100, 1), [t])).toEqual([]);
    expect(layoutMarkers(popout, mk(popout, 921, 100, 1), [t])).toEqual([]);
  });
  it('Town label wins a clash over a lifestone label (priority Town first)', () => {
    const t = town('Holtburg', 42.0, 33.6);
    const stone: MapMarker = { kind: 'Lifestone', name: 'Holtburg Stone', ns: 42.0, ew: 33.6, cell: t.cell };
    const v: MapView = { cx: t.cell.x, cy: t.cell.y, s: 5, locked: false };
    const shown = layoutMarkers(popout, v, [stone, t]);
    const tl = shown.find((m) => m.marker.kind === 'Town')!.label!;
    expect(tl.y).toBeCloseTo(300 + 12, 9);
    const sl = shown.find((m) => m.marker.kind === 'Lifestone')!.label;
    expect(sl === null || sl.y !== tl.y || sl.x !== tl.x).toBe(true);
  });
});

describe('imageSourceRect (the visible source rect for drawImage)', () => {
  it('the whole image when the map fits the viewport', () => {
    const big: ViewContext = { mode: 'popout', vp: { w: 1000, h: 800 } };
    const q = imageSourceRect(big, { cx: 1020, cy: 1020, s: 0.34 }, 4080)!;
    expect(q.sx).toBe(0); expect(q.sy).toBe(0);
    expect(q.sw).toBeCloseTo(4080, 6); expect(q.sh).toBeCloseTo(4080, 6);
    expect(q.dw).toBeCloseTo(2040 * 0.34, 6);
    expect(q.dx).toBeCloseTo(500 - 1020 * 0.34, 6);
  });
  it('at s = 8 the destination stays inside the viewport and the source is the visible window', () => {
    for (const c of [{ cx: 1020, cy: 1020 }, { cx: 3, cy: 2030 }, { cx: 2039, cy: 5 }]) {
      const q = imageSourceRect(popout, { ...c, s: 8 }, 4080)!;
      expect(q.dx).toBeGreaterThanOrEqual(0); expect(q.dy).toBeGreaterThanOrEqual(0);
      expect(q.dx + q.dw).toBeLessThanOrEqual(900 + 1); expect(q.dy + q.dh).toBeLessThanOrEqual(600 + 1);
      expect(q.sx).toBeGreaterThanOrEqual(0); expect(q.sx + q.sw).toBeLessThanOrEqual(4080 + 1e-9);
      // source and destination agree on the scale: image px per screen px = 4080 / (2040 * 8)
      expect(q.sw / q.dw).toBeCloseTo(4080 / (2040 * 8), 9);
    }
    const mid = imageSourceRect(popout, { cx: 1020, cy: 1020, s: 8 }, 4080)!;
    expect([mid.dx, mid.dy, mid.dw, mid.dh]).toEqual([0, 0, 900, 600]);
    expect(mid.sw).toBeCloseTo(225, 9); expect(mid.sh).toBeCloseTo(150, 9);
    expect(mid.sx).toBeCloseTo(2040 - 112.5, 9);
  });
  it('scales the source to the bitmap, and is null off the map or on bad input', () => {
    const a = imageSourceRect(popout, { cx: 1020, cy: 1020, s: 8 }, 1020)!;
    expect(a.sw).toBeCloseTo(225 / 4, 9);
    expect(imageSourceRect(popout, { cx: -5000, cy: 0, s: 1 }, 4080)).toBeNull();
    expect(imageSourceRect(popout, { cx: 1020, cy: 1020, s: 0 }, 4080)).toBeNull();
    expect(imageSourceRect(popout, { cx: Number.NaN, cy: 1020, s: 1 }, 4080)).toBeNull();
    expect(imageSourceRect(popout, { cx: 1020, cy: 1020, s: 1 }, 0)).toBeNull();
  });
});
