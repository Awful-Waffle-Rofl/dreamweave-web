/**
 * DreamWeave world pins: radar dots (dreamweave/pins/pinRadar) and the square radar's edge arrows.
 */
import { describe, expect, it } from 'vitest';
import { PinFlag, type PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { PIN_COLORS, pinWorld, formatPinDistance, beamPlacement } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { appendPinRadarDots, feedPinRadar } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { edgeArrowInto, shouldDrawBlip } from '../packages/renderer/src/ui/radar/SquareRadar.js';
import { projectBlipRotatedInto } from '../packages/renderer/src/ui/radar/RadarView.js';
import type { RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';

const pin = (over: Partial<PinEntry> = {}): PinEntry => ({
  slot: 2, flags: 0, cellId: 0xa9b4ffff, x: 10, y: 20, z: 30, realmId: 0, label: 'Camp', place: '', ...over,
});
const OUTDOOR_CELL = 0xa9b40021;

describe('pin radar dots', () => {
  it('pinDots_outdoorPin_isEdgeDot_withSlotColour', () => {
    const p = pin();
    const w = pinWorld(p);
    const out: RadarDot[] = [];
    appendPinRadarDots(out, [p], { x: w.x - 30, y: p.z, z: w.z - 40 }, OUTDOOR_CELL);
    expect(out).toHaveLength(1);
    const d = out[0]!;
    expect(d.edge).toBe(true);
    expect(d.color).toBe(PIN_COLORS[1]);
    expect(d.guid).toBe(0);
    expect(d.dx).toBeCloseTo(30);
    expect(d.dz).toBeCloseTo(-40); // pin is 40 m north of the viewer: dz is metres SOUTH, so negative
    expect(d.label).toBe('50 m');
  });

  it('pinDots_indoorPin_onlyInSameLandblockIndoors', () => {
    const p = pin({ flags: PinFlag.Indoor, cellId: 0xa9b40105 });
    const w = pinWorld(p);
    const v = { x: w.x, y: p.z, z: w.z };
    const run = (cell: number) => { const o: RadarDot[] = []; appendPinRadarDots(o, [p], v, cell); return o.length; };
    expect(run(0xa9b40107)).toBe(1); // same landblock, indoors
    expect(run(0xa9b4ffff)).toBe(1); // dungeon landblock id form
    expect(run(OUTDOOR_CELL)).toBe(0); // outdoors
    expect(run(0xaab40107)).toBe(0); // indoors, other landblock
  });

  it('pinDots_outdoorPin_viewerInOtherLandblockDungeon_none', () => {
    const p = pin({ cellId: 0xa9b40022 });
    const w = pinWorld(p);
    const o: RadarDot[] = [];
    appendPinRadarDots(o, [p], { x: w.x, y: p.z, z: w.z }, 0x01ab0105);
    expect(o).toHaveLength(0);
  });

  it('pinDots_outdoorPin_viewerInBuildingSameLandblock_stillShows', () => {
    const p = pin({ cellId: 0xa9b40022 });
    const w = pinWorld(p);
    const o: RadarDot[] = [];
    appendPinRadarDots(o, [p], { x: w.x, y: p.z, z: w.z }, 0xa9b40105);
    expect(o).toHaveLength(1);
  });

  it('pinDots_hiddenOrOtherRealm_none', () => {
    const o: RadarDot[] = [];
    appendPinRadarDots(o, [pin({ flags: PinFlag.Hidden }), pin({ flags: PinFlag.OtherRealm })], { x: 0, y: 0, z: 0 }, OUTDOOR_CELL);
    expect(o).toHaveLength(0);
  });

  it('pinDots_label_isTrue3dDistance_sameAsBeamLabel', () => {
    const p = pin({ z: 30 });
    const w = pinWorld(p);
    const out: RadarDot[] = [];
    // 30 m east, 40 m north, 120 m below the pin's height: 3D distance is sqrt(900 + 1600 + 14400) = 130.
    appendPinRadarDots(out, [p], { x: w.x - 30, y: p.z - 120, z: w.z - 40 }, OUTDOOR_CELL);
    expect(out[0]!.label).toBe('130 m');
    expect(out[0]!.label).toBe(formatPinDistance(beamPlacement({ x: w.x - 30, y: p.z - 120, z: w.z - 40 }, w, 4000).distance));
  });

  it('pinDots_label_rebuiltOnlyWhenRoundedDistanceChanges', () => {
    const p = pin();
    const w = pinWorld(p);
    const out: RadarDot[] = [];
    appendPinRadarDots(out, [p], { x: w.x - 100, y: p.z, z: w.z }, OUTDOOR_CELL);
    const a = out[0]!.label;
    out.length = 0;
    appendPinRadarDots(out, [p], { x: w.x - 100.2, y: p.z, z: w.z }, OUTDOOR_CELL);
    expect(out[0]!.label).toBe(a);
    out.length = 0;
    appendPinRadarDots(out, [p], { x: w.x - 150, y: p.z, z: w.z }, OUTDOOR_CELL);
    expect(out[0]!.label).toBe('150 m');
  });

  it('feedPinRadar_guardsAndPicksViewerCell', () => {
    const p = pin({ flags: PinFlag.Indoor, cellId: 0xa9b40105 });
    const w = pinWorld(p);
    const store = { enabled: true, entries: () => [p] };
    const base = {
      isDreamWeave: true, store, viewer: { x: w.x, y: p.z, z: w.z },
      playerInDungeon: false, dungeonLandblockId: 0, currentSurfaceCellId: OUTDOOR_CELL,
    };
    const run = (over: object) => { const o: RadarDot[] = []; const r = feedPinRadar(o, { ...base, ...over }); return [r, o.length]; };
    expect(run({})).toEqual([true, 0]); // outdoors: the indoor pin is skipped
    expect(run({ playerInDungeon: true, dungeonLandblockId: 0xa9b4ffff })).toEqual([true, 1]);
    expect(run({ currentSurfaceCellId: 0xa9b40107 })).toEqual([true, 1]);
    expect(run({ isDreamWeave: false })).toEqual([false, 0]);
    expect(run({ store: null })).toEqual([false, 0]);
    expect(run({ store: { enabled: false, entries: () => [p] } })).toEqual([false, 0]);
  });

  it('pinDots_reusesRecords_acrossFrames', () => {
    const out: RadarDot[] = [];
    appendPinRadarDots(out, [pin()], { x: 0, y: 0, z: 0 }, OUTDOOR_CELL);
    const first = out[0];
    out.length = 0;
    appendPinRadarDots(out, [pin()], { x: 1, y: 0, z: 1 }, OUTDOOR_CELL);
    expect(out[0]).toBe(first);
  });
});

describe('square radar edge arrows', () => {
  it('edgeArrow_offRadarDot_clampedToEdge_pointsAlongBearing', () => {
    const o = { x: 0, y: 0, angle: 0 };
    // 200 m east, heading 0, half 100, inset 10: right edge, pointing right.
    expect(edgeArrowInto(o, 200, 0, 0, 100, 10)).toBe(true);
    expect(o.x).toBeCloseTo(190);
    expect(o.y).toBeCloseTo(100);
    expect(o.angle).toBeCloseTo(0);
    // 400 m south: bottom edge, pointing down the screen.
    edgeArrowInto(o, 0, 400, 0, 100, 10);
    expect(o.x).toBeCloseTo(100);
    expect(o.y).toBeCloseTo(190);
    expect(o.angle).toBeCloseTo(Math.PI / 2);
    // A diagonal stays on the bearing and on the inset square.
    edgeArrowInto(o, 300, -300, 0, 100, 10);
    expect(o.x).toBeCloseTo(190);
    expect(o.y).toBeCloseTo(10);
    expect(o.angle).toBeCloseTo(-Math.PI / 4);
    // A dot exactly on the player has no bearing.
    expect(edgeArrowInto(o, 0, 0, 0, 100, 10)).toBe(false);
  });

  it('nonEdgeDots_stillCulled', () => {
    const proj = { x: 0, y: 0 };
    // Off the square: projection fails; a plain dot is not drawn, an edge dot is.
    expect(projectBlipRotatedInto(proj, 500, 0, 1, 0, 1, 100)).toBe(false);
    expect(shouldDrawBlip(false, false)).toBe('cull');
    expect(shouldDrawBlip(false, true)).toBe('blip');
    expect(shouldDrawBlip(true, false)).toBe('arrow');
    expect(shouldDrawBlip(true, true)).toBe('blip');
    // Inside the frame band: a non-edge dot is culled by the caller, an edge dot becomes an arrow.
  });
});
