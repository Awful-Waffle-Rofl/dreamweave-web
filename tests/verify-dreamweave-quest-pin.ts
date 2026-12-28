/**
 * DreamWeave quest tracker C3: the Quest Pin's render decisions (questPin.ts), its pooled beam entry (PinBeamOverlay.updateQuest),
 * the gold radar dot, the map markers, the Pin show/hide toggle (the Quests window's quest indicator row) and the NPC hint (QuestMarkerOverlay).
 */
import { describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { TrackerPin, TrackerQuest, TrackerStep } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import type { TrackerState } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import {
  KILL_TASK_PIN_COLOR, QUEST_PIN_COLOR, QUEST_PIN_UNREACHABLE_TEXT, QuestPinWatch, currentStepNpcWcid, effectiveQuestPin, npcHintGuids, parsePinHidden, questPinDecision, questPinLine,
} from '../packages/renderer/src/dreamweave/quests/questPin.js';
import {
  PIN_SLOT_COUNT, PinBeamOverlay, QUEST_BEAM_FAR_M, QUEST_BEAM_NEAR_INTENSITY, QUEST_BEAM_NEAR_M, PIN_POOL_RADIUS, PLAYER_POOL_INTENSITY, QUEST_POOL_INTENSITY, questBeamIntensity,
} from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { PIN_COLORS, pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import type { PinEntry } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { appendPinRadarDots, appendQuestPinRadarDot, feedPinRadar } from '../packages/renderer/src/dreamweave/pins/pinRadar.js';
import { MAP_MARKER_AREA } from '../packages/renderer/src/ui/MapMarkers.js';
import { pinMapMarkers, renderPinMapIcons } from '../packages/renderer/src/dreamweave/pins/pinMapChat.js';
import { combineMapPins, pinsToMapPins, questMapPin } from '../packages/renderer/src/dreamweave/pins/pinMapView.js';
import type { RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';
import { pinWorldGate, type PinWorldGateInput } from '../packages/renderer/src/dreamweave/pins/pinViewer.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { PINS_WINDOW_ROOT_ID, PinsWindow } from '../packages/renderer/src/dreamweave/pins/PinsWindow.js';
import { DEFAULT_QP_UI } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { qpDeps } from './_harness/questsPins.js';
import { QuestMarkerOverlay } from '../packages/renderer/src/dreamweave/quests/QuestMarkerOverlay.js';
import { MarkerRecord } from '@ac/world-geom/records/markers.js';
import { BLEND_ADDITIVE } from '@ac/world-geom/records/markers.js';
import { pinBeamGeometry } from '../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { linearOfHex } from '../packages/renderer/src/dreamweave/markerGeometry.js';
import { QUEST_MARKER_HINT_SCALE, addHintMarkers, hintCandidates, questMarkersActive, type QuestMarkerObject } from '../packages/renderer/src/dreamweave/quests/questMarkers.js';
import { QuestStatus } from '../packages/renderer/src/dreamweave/quests/questStatus.js';
import { RANDOM_QUEST_TEXT } from '../packages/renderer/src/dreamweave/quests/randomQuestButton.js';

const OUTDOOR = 0xa9b40021;
const INDOOR = 0xa9b40105;
const DUNGEON_LB = 0xa9b4ffff;

const qpin = (over: Partial<TrackerPin> = {}): TrackerPin => ({
  mode: 'beam', gated: false, routeWaypoint: false, otherRealm: false, cellId: 0xa9b40001, x: 100, y: 100, z: 30, realmId: 0, label: 'Academy Greeter', place: '', ...over,
});
const quest = (over: Partial<TrackerQuest> = {}): TrackerQuest => ({
  hasQuest: true, exclusive: false, complete: false, cooldown: false, attributed: false, guideMissing: false, manualFinish: false, tier: 1, currentStep: 0,
  availableAtUnix: 0, questId: 'q', title: 'Q', wikiUrl: '', attribution: '', levelMin: 0, levelMax: 0, kind: 'unknown', reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] }, ...over,
});
const step = (over: Partial<TrackerStep> = {}): TrackerStep => ({ state: 'todo', optional: false, manual: false, markable: false, marked: false, earnsStamp: false, guided: false, counter: null, npcWcid: null, text: 's', ...over });
const tstate = (pin: TrackerPin | null, q: Partial<TrackerQuest> = {}, steps: TrackerStep[] = [step({ state: 'current' })]): TrackerState =>
  ({ quest: quest(q), steps, pin, serverNowUnix: 1000, skewSec: 0 });

describe('questPinDecision: pin mode to render decisions', () => {
  it('beam: beam outdoors only, dot on the map, radar except from an indoor viewer in another landblock', () => {
    const p = qpin();
    expect(questPinDecision(p, false, OUTDOOR)).toEqual({ beam: true, indoorMarker: false, radar: true, map: 'dot' });
    expect(questPinDecision(p, true, INDOOR)).toEqual({ beam: false, indoorMarker: false, radar: true, map: 'dot' }); // same landblock, indoors
    expect(questPinDecision(p, true, 0x12340105)).toEqual({ beam: false, indoorMarker: false, radar: false, map: 'dot' }); // indoors elsewhere
  });
  it('a beam pin inside a building: the beam and radar dot from outside, the ground pool from inside', () => {
    const p = qpin({ cellId: INDOOR });
    expect(questPinDecision(p, false, OUTDOOR)).toEqual({ beam: true, indoorMarker: false, radar: true, map: 'dot' });
    expect(questPinDecision(p, false, 0x12340001)).toEqual({ beam: true, indoorMarker: false, radar: true, map: 'dot' });
    expect(questPinDecision(p, true, INDOOR)).toEqual({ beam: false, indoorMarker: true, radar: true, map: 'dot' });
    expect(questPinDecision(p, true, 0x12340105)).toEqual({ beam: false, indoorMarker: false, radar: false, map: 'dot' });
  });
  it('indoor marker: only while the viewer is indoors in the same landblock', () => {
    const p = qpin({ mode: 'indoor', cellId: INDOOR });
    expect(questPinDecision(p, true, INDOOR)).toMatchObject({ beam: false, indoorMarker: true, radar: true });
    expect(questPinDecision(p, true, DUNGEON_LB)).toMatchObject({ indoorMarker: true, radar: true });
    expect(questPinDecision(p, true, 0x12340105)).toMatchObject({ indoorMarker: false, radar: false });
    expect(questPinDecision(p, false, OUTDOOR)).toMatchObject({ indoorMarker: false, radar: false });
  });
  it('unreachable: no world mesh, no radar dot, an X on the map when a position was sent', () => {
    const p = qpin({ mode: 'unreachable' });
    expect(questPinDecision(p, false, OUTDOOR)).toEqual({ beam: false, indoorMarker: false, radar: false, map: 'x' });
    expect(questPinDecision(qpin({ mode: 'unreachable', cellId: 0 }), false, OUTDOOR).map).toBeNull();
  });
  it('no pin decides nothing', () => {
    expect(questPinDecision(null, false, OUTDOOR)).toEqual({ beam: false, indoorMarker: false, radar: false, map: null });
  });
});

describe('effectiveQuestPin and the pin line', () => {
  it('is null when disabled, hidden, untracked, absent or in another realm', () => {
    const p = qpin();
    expect(effectiveQuestPin(tstate(p), false, false)).toBe(p);
    expect(effectiveQuestPin(tstate(p), true, false)).toBeNull();
    expect(effectiveQuestPin(tstate(p), false, true)).toBeNull();
    expect(effectiveQuestPin(tstate(p, { hasQuest: false }), false, false)).toBeNull();
    expect(effectiveQuestPin(tstate(null), false, false)).toBeNull();
    expect(effectiveQuestPin(null, false, false)).toBeNull();
    expect(effectiveQuestPin(tstate(qpin({ otherRealm: true })), false, false)).toBeNull();
  });
  it('the line says unreachable or names the pin, and does not follow the hide choice', () => {
    expect(questPinLine(tstate(qpin({ mode: 'unreachable', label: '' })), false)).toEqual({ text: QUEST_PIN_UNREACHABLE_TEXT, unreachable: true });
    // The server's reason is shown when it sent one.
    expect(questPinLine(tstate(qpin({ mode: 'unreachable', label: 'Use a portal gem or recall' })), false)).toEqual({ text: 'Use a portal gem or recall', unreachable: true });
    expect(questPinLine(tstate(qpin({ mode: 'unreachable', label: 'In another realm' })), false)?.text).toBe('In another realm');
    expect(questPinLine(tstate(qpin()), false)).toEqual({ text: 'Pin: Academy Greeter', unreachable: false });
    expect(questPinLine(tstate(null), false)).toBeNull();
    expect(questPinLine(tstate(qpin()), true)).toBeNull();
    expect(buildTrackerView(tstate(qpin({ mode: 'unreachable', label: '' })), false, 0).pinLine?.text).toBe('Not reachable from here');
  });
  it('the saved choice reads only "1" as hidden', () => {
    expect([parsePinHidden('1'), parsePinHidden('0'), parsePinHidden(null), parsePinHidden('true')]).toEqual([true, false, false, false]);
  });
});

describe('the quest pin beam pool entry', () => {
  function setup() {
    const record = new MarkerRecord();
    const overlay = new PinBeamOverlay(record, () => ({ width: 100, height: 50 }));
    const camera = { far: 4000, pos: [0, 0, 0] };
    const items = () => { record.begin(); overlay.emit(); return record.items.slice(0, record.itemCount); };
    return { record, overlay, camera, items };
  }
  const player = (slot: number): PinEntry => ({ slot, flags: 0, cellId: 0xa9b40001, x: 10 * slot, y: 20, z: 30, realmId: 0, label: 'P', place: '' });
  const far = (pin: TrackerPin) => { const w = pinWorld(pin); return { x: w.x - 500, y: w.y, z: w.z }; };

  it('uses its own pool entry (index 5, gold) and leaves player slots 0-4 alone', () => {
    const { overlay, camera, items } = setup();
    const p = qpin();
    const entries = [1, 2, 3, 4, 5].map(player);
    overlay.update(entries, far(p), false, camera);
    expect(overlay.visibleCount).toBe(5);
    overlay.updateQuest(p, far(p), false, OUTDOOR, camera);
    expect(overlay.visibleCount).toBe(6);
    expect(PIN_SLOT_COUNT).toBe(5);
    expect(overlay.questSlotIndex).toBe(5);
    const q = overlay.slotOf(6)!;
    expect(q.beamOn).toBe(true);
    expect([...q.rgb]).toEqual(linearOfHex(QUEST_PIN_COLOR));
    for (let slot = 1; slot <= 5; slot++) {
      expect([...overlay.slotOf(slot)!.rgb]).toEqual(linearOfHex(PIN_COLORS[slot - 1]));
      expect(overlay.slotOf(slot)!.beamOn).toBe(true);
    }
    expect(items().filter((i) => i.blend === 1 && i.sy === 1 && i.mesh === items()[0].mesh)).toHaveLength(6);
    // A player-pin update never touches the quest entry, and the quest update never touches the players.
    overlay.update([], far(p), false, camera);
    expect(overlay.slotOf(6)!.beamOn).toBe(true);
    expect(overlay.visibleCount).toBe(1);
    overlay.update(entries, far(p), false, camera);
    overlay.updateQuest(null, far(p), false, OUTDOOR, camera);
    expect(overlay.slotOf(6)!.beamOn).toBe(false);
    expect(overlay.visibleCount).toBe(5);
  });
  it('a kill task route\'s pin has an entry of its own (cyan) beside the quest pin, with no world label', () => {
    const { overlay, camera, items } = setup();
    const quest = qpin(), kill = qpin({ x: 40, y: 50, label: 'Hunter' });
    const w = pinWorld(kill), near = { x: w.x - 10, y: w.y, z: w.z };
    overlay.updateQuest(quest, near, false, OUTDOOR, camera);
    overlay.updateKillTask(kill, near, false, OUTDOOR, camera);
    const q = overlay.slotOf(overlay.questSlotIndex + 1)!, k = overlay.slotOf(overlay.killTaskSlotIndex + 1)!;
    expect(k).not.toBe(q);
    expect([...k.rgb]).toEqual(linearOfHex(KILL_TASK_PIN_COLOR));
    expect([q.beamOn, k.beamOn, k.poolOn, k.labelOn]).toEqual([true, true, true, false]);
    expect([k.bx, k.bz]).not.toEqual([q.bx, q.bz]);
    expect(items().filter((i) => i.mesh === items()[0].mesh)).toHaveLength(2); // two beams drawn
    overlay.updateKillTask(null, near, false, OUTDOOR, camera);
    expect([q.beamOn, k.beamOn, k.poolOn]).toEqual([true, false, false]);
    overlay.updateKillTask(kill, near, false, OUTDOOR, camera);
    overlay.updateQuest(null, near, false, OUTDOOR, camera);
    expect([q.beamOn, k.beamOn]).toEqual([false, true]);
    overlay.clear();
    expect(overlay.visibleCount).toBe(0);
  });

  it('questBeamIntensity: 0.35 at or inside 20 m, 1 at or beyond 120 m, smooth and monotonic between', () => {
    expect(questBeamIntensity(0)).toBe(QUEST_BEAM_NEAR_INTENSITY);
    expect(questBeamIntensity(QUEST_BEAM_NEAR_M)).toBe(0.35);
    expect(questBeamIntensity(QUEST_BEAM_FAR_M)).toBe(1);
    expect(questBeamIntensity(5000)).toBe(1);
    expect(questBeamIntensity((QUEST_BEAM_NEAR_M + QUEST_BEAM_FAR_M) / 2)).toBeCloseTo(0.675, 6); // smoothstep midpoint
    let prev = 0;
    for (let d = 0; d <= 200; d += 5) { const k = questBeamIntensity(d); expect(k).toBeGreaterThanOrEqual(prev); prev = k; }
  });

  it('near the pin the quest beam colour is dimmed and the pool is half as bright; far, the beam is as bright as before; player pins are untouched', () => {
    const { overlay, camera, items } = setup();
    const p = qpin();
    const w = pinWorld(p);
    const gold = linearOfHex(QUEST_PIN_COLOR);
    const at = (d: number) => { const v = { x: w.x - d, y: w.y, z: w.z }; camera.pos[0] = v.x; camera.pos[1] = v.y; camera.pos[2] = v.z; return v; };
    overlay.update([player(1)], at(10), false, camera);
    overlay.updateQuest(p, at(10), false, OUTDOOR, camera);
    const got = items();
    // order: slot 1 beam, pool, label; then the quest slot's beam and pool
    const beam = got[got.length - 2], pool = got[got.length - 1];
    expect(overlay.slotOf(6)!.poolOn).toBe(true);
    // The quest pin has no world label even within PIN_LABEL_RANGE.
    expect(overlay.slotOf(6)!.labelOn).toBe(false);
    expect(beam.r).toBeCloseTo(gold[0] * 0.35, 5);
    expect(beam.g).toBeCloseTo(gold[1] * 0.35, 5);
    expect(pool.g).toBeCloseTo(gold[1] * QUEST_POOL_INTENSITY, 5);
    expect(pool.sx).toBe(PIN_POOL_RADIUS);
    expect(beam.mesh).not.toBe(pool.mesh);
    overlay.updateQuest(p, at(300), false, OUTDOOR, camera);
    const farBeam = items().find((i) => i.sy === 1 && i.g === gold[1]);
    expect(farBeam).toBeDefined();
    const pw = pinWorld(player(1));
    overlay.update([player(1)], { x: pw.x - 10, y: pw.y, z: pw.z }, false, camera);
    const pp = items()[1];
    expect(pp.sx).toBe(PIN_POOL_RADIUS);
    expect(pp.g).toBeCloseTo(linearOfHex(PIN_COLORS[0])[1] * PLAYER_POOL_INTENSITY, 5);
  });

  it('the indoor marker hides the beam (no column) and draws the pool at PIN_POOL_RADIUS, half intensity', () => {
    const { overlay, camera, items } = setup();
    const p = qpin({ mode: 'indoor', cellId: INDOOR });
    const w = pinWorld(p);
    const gold = linearOfHex(QUEST_PIN_COLOR);
    // First draw the beam outdoors (near), so the indoor pass has to hide it.
    const outdoor = qpin();
    const wo = pinWorld(outdoor);
    camera.pos[0] = wo.x - 10; camera.pos[1] = wo.y; camera.pos[2] = wo.z;
    overlay.updateQuest(outdoor, { x: wo.x - 10, y: wo.y, z: wo.z }, false, OUTDOOR, camera);
    expect(overlay.slotOf(6)!.beamOn).toBe(true);
    camera.pos[0] = w.x - 3; camera.pos[1] = w.y; camera.pos[2] = w.z;
    overlay.updateQuest(p, { x: w.x - 3, y: w.y, z: w.z }, true, INDOOR, camera);
    expect(overlay.slotOf(6)!.beamOn).toBe(false);
    const got = items();
    expect(got).toHaveLength(1);
    expect(got[0].g).toBeCloseTo(gold[1] * QUEST_POOL_INTENSITY, 5);
    expect(got[0].sx).toBe(PIN_POOL_RADIUS);
  });

  it('indoors the tall beam never draws; an IndoorMarker is a pool with no beam and no label', () => {
    const { overlay, camera } = setup();
    const beam = qpin();
    overlay.updateQuest(beam, far(beam), true, INDOOR, camera);
    expect(overlay.visibleCount).toBe(0);
    const ind = qpin({ mode: 'indoor', cellId: INDOOR });
    overlay.updateQuest(ind, far(ind), true, INDOOR, camera);
    expect(overlay.slotOf(6)!.beamOn).toBe(false);
    expect(overlay.visibleCount).toBe(0);
    expect(overlay.slotOf(6)!.poolOn).toBe(true);
    // No world label: the direction marker carries the distance and the tracker the step text.
    expect(overlay.slotOf(6)!.labelOn).toBe(false);
    // Another landblock, or outdoors: nothing.
    overlay.updateQuest(ind, far(ind), true, 0x12340105, camera);
    expect(overlay.slotOf(6)!.beamOn).toBe(false);
    overlay.updateQuest(ind, far(ind), false, OUTDOOR, camera);
    expect(overlay.slotOf(6)!.beamOn).toBe(false);
  });

  it('the quest slot shows the lifted 400 m beam again when the pin goes from an indoor marker to an outdoor beam', () => {
    const { overlay, camera, items } = setup();
    const ind = qpin({ mode: 'indoor', cellId: INDOOR });
    overlay.updateQuest(ind, far(ind), true, INDOOR, camera);
    const bm = overlay.slotOf(6)!;
    expect(bm.beamOn).toBe(false);
    const beam = qpin();
    overlay.updateQuest(beam, far(beam), false, OUTDOOR, camera);
    expect(bm.beamOn).toBe(true);
    const g = pinBeamGeometry();
    let lo = Infinity, hi = -Infinity;
    for (let i = 1; i < g.positions.length; i += 3) { lo = Math.min(lo, g.positions[i]); hi = Math.max(hi, g.positions[i]); }
    expect(lo).toBeCloseTo(2);
    expect(hi).toBeCloseTo(400);
    expect(items().find((i) => i.mesh > 0 && i.sy === 1)!.sy).toBe(1);
  });

  it('beam items are additive with vertex colours (the RGB ramp only fades under additive blending)', () => {
    const { overlay, camera, items } = setup();
    const p = qpin();
    overlay.update([player(1)], far(p), false, camera);
    overlay.updateQuest(p, far(p), false, OUTDOOR, camera);
    const got = items();
    for (const it of got.filter((i) => i.shade === 0)) expect(it.blend).toBe(BLEND_ADDITIVE);
    expect(got.length).toBeGreaterThanOrEqual(2);
  });

  it('unreachable draws nothing in the world, and clear() hides the entry', () => {
    const { overlay, camera } = setup();
    const un = qpin({ mode: 'unreachable' });
    overlay.updateQuest(un, far(un), false, OUTDOOR, camera);
    expect(overlay.visibleCount).toBe(0);
    const p = qpin();
    overlay.updateQuest(p, far(p), false, OUTDOOR, camera);
    expect(overlay.visibleCount).toBe(1);
    overlay.clear();
    expect(overlay.visibleCount).toBe(0);
  });
});

describe('quest pin radar dot', () => {
  const at = (p: TrackerPin) => { const w = pinWorld(p); return { x: w.x - 30, y: p.z, z: w.z - 40 }; };
  it('is one gold edge dot with a distance label, same-landblock indoor rule', () => {
    const p = qpin();
    const out: RadarDot[] = [];
    expect(appendQuestPinRadarDot(out, p, at(p), OUTDOOR)).toBe(true);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ color: QUEST_PIN_COLOR, edge: true, guid: 0, label: '50 m', name: 'Academy Greeter' });
    expect(out[0]!.dx).toBeCloseTo(30);
    expect(out[0]!.dz).toBeCloseTo(-40);
    const o2: RadarDot[] = [];
    expect(appendQuestPinRadarDot(o2, p, at(p), 0x12340105)).toBe(false); // indoors in another landblock
    const ind = qpin({ mode: 'indoor', cellId: INDOOR });
    expect(appendQuestPinRadarDot(o2, ind, at(ind), OUTDOOR)).toBe(false); // an indoor pin from outdoors
    expect(appendQuestPinRadarDot(o2, ind, at(ind), INDOOR)).toBe(true);
    expect(appendQuestPinRadarDot(o2, qpin({ mode: 'unreachable' }), at(p), OUTDOOR)).toBe(false);
    expect(appendQuestPinRadarDot(o2, null, at(p), OUTDOOR)).toBe(false);
  });
  it('feedPinRadar adds it with the pins feature off and never appends a player-pin colour for it', () => {
    const p = qpin();
    const out: RadarDot[] = [];
    const base = { isDreamWeave: true, store: null, viewer: at(p), playerInDungeon: false, dungeonLandblockId: 0, currentSurfaceCellId: OUTDOOR, questPin: p };
    expect(feedPinRadar(out, base)).toBe(true);
    expect(out.map((d) => d.color)).toEqual([QUEST_PIN_COLOR]);
    expect(PIN_COLORS).not.toContain(QUEST_PIN_COLOR);
    expect(feedPinRadar([], { ...base, isDreamWeave: false })).toBe(false);
    expect(feedPinRadar([], { ...base, questPin: null })).toBe(false);
    // Player pins still come first and unchanged.
    const out2: RadarDot[] = [];
    const e: PinEntry = { slot: 2, flags: 0, cellId: 0xa9b40001, x: 10, y: 20, z: 30, realmId: 0, label: 'Camp', place: '' };
    const store = { enabled: true, entries: () => [e] };
    feedPinRadar(out2, { ...base, store });
    expect(out2).toHaveLength(2);
    const ref: RadarDot[] = [];
    appendPinRadarDots(ref, [e], base.viewer, OUTDOOR);
    expect(out2[0]!.color).toBe(ref[0]!.color);
  });
  it('feedPinRadar draws the kill task pin beside the quest pin, each with its own place and distance', () => {
    const quest = qpin(), kill = qpin({ x: quest.x + 60, label: 'Hunter' });
    const base = { isDreamWeave: true, store: null, viewer: at(quest), playerInDungeon: false, dungeonLandblockId: 0, currentSurfaceCellId: OUTDOOR, questPin: quest, killTaskPin: kill };
    const out: RadarDot[] = [];
    feedPinRadar(out, base);
    expect(out.map((d) => [d.color, d.name, d.edge])).toEqual([[QUEST_PIN_COLOR, 'Academy Greeter', true], [KILL_TASK_PIN_COLOR, 'Hunter', true]]);
    expect(out[1]!.dx - out[0]!.dx).toBeCloseTo(60);
    expect(out[0]!.label).toBe('50 m');
    expect(out[1]!.label).not.toBe('50 m');
    const alone: RadarDot[] = [];
    expect(feedPinRadar(alone, { ...base, questPin: null })).toBe(true);
    expect(alone.map((d) => d.color)).toEqual([KILL_TASK_PIN_COLOR]);
    expect([...PIN_COLORS, QUEST_PIN_COLOR]).not.toContain(KILL_TASK_PIN_COLOR);
  });
});

describe('quest pin on the map', () => {
  const A = MAP_MARKER_AREA;
  it('a beam or indoor pin is a gold dot; an unreachable pin is an X; nothing without a pin', () => {
    expect(pinMapMarkers([], A, 'eor', null)).toEqual([]);
    const dot = pinMapMarkers([], A, 'eor', qpin());
    expect(dot).toHaveLength(1);
    expect(dot[0]).toMatchObject({ slot: 0, colour: QUEST_PIN_COLOR, kind: 'quest', label: 'Academy Greeter' });
    const ind = pinMapMarkers([], A, 'eor', qpin({ mode: 'indoor', cellId: INDOOR }), INDOOR);
    expect(ind[0]!.kind).toBe('quest');
    expect(ind[0]!.x).toBe(dot[0]!.x); // an indoor pin sits at its landblock's outdoor cell, as player pins do
    const x = pinMapMarkers([], A, 'eor', qpin({ mode: 'unreachable' }));
    expect(x).toHaveLength(1);
    expect(x[0]!.kind).toBe('quest-x');
    expect(pinMapMarkers([], A, 'eor', qpin({ mode: 'unreachable', cellId: 0 }))).toEqual([]);
  });
  it('a kill task route\'s pin is a cyan diamond after the quest pin, or on its own', () => {
    const kill = qpin({ label: 'Hunter' });
    const both = pinMapMarkers([], A, 'eor', qpin(), OUTDOOR, kill);
    expect(both.map((m) => [m.colour, m.kind, m.label])).toEqual([[QUEST_PIN_COLOR, 'quest', 'Academy Greeter'], [KILL_TASK_PIN_COLOR, 'quest', 'Hunter']]);
    expect(pinMapMarkers([], A, 'eor', null, OUTDOOR, kill).map((m) => m.colour)).toEqual([KILL_TASK_PIN_COLOR]);
    expect(pinMapMarkers([], A, 'eor', null, OUTDOOR, qpin({ mode: 'indoor', cellId: 0x12340105 }))).toEqual([]);
  });
  it('rides after the player pins without changing them, and renders a diamond and an X', async () => {
    const e: PinEntry = { slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '' };
    const without = pinMapMarkers([e], A, 'eor');
    const withQ = pinMapMarkers([e], A, 'eor', qpin());
    expect(withQ[0]).toEqual(without[0]);
    expect(withQ).toHaveLength(2);
    const win = await loadDomWindow();
    const box = win.document.createElement('div');
    win.document.body.appendChild(box);
    renderPinMapIcons(box, { left: 0, top: 0 }, withQ);
    expect(box.querySelector('[data-pin-map="1"]')).not.toBeNull();
    const d = box.querySelector('[data-pin-map="quest"]') as HTMLElement;
    expect(d.style.transform).toBe('rotate(45deg)');
    renderPinMapIcons(box, { left: 0, top: 0 }, pinMapMarkers([], A, 'eor', qpin({ mode: 'unreachable' })));
    expect((box.querySelector('[data-pin-map="quest-x"]') as HTMLElement).textContent).toBe('X');
    expect(box.querySelectorAll('[data-pin-map]')).toHaveLength(1);
  });
});

describe('Pin show/hide toggle (the quest row of the Pins window; the choice lives with the Quests window)', () => {
  async function make(initialHidden = false) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    let hidden = initialHidden;
    const saved: boolean[] = [];
    const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({ loadPinHidden: () => hidden, savePinHidden: (h) => { hidden = h; saved.push(h); } }));
    const pins = new PinsWindow(doc, doc.body, {
      pinRequest: () => {}, selectedGuid: () => 0, say: () => {},
      questPinHidden: () => panel.pinHidden, setQuestPinHidden: (h) => panel.setPinHidden(h),
      loadOpen: () => true, saveOpen: () => {}, loadPosition: () => null, savePosition: () => {},
    });
    const input = (state: TrackerState | null) => ({ tracker: buildTrackerView(state, false, 0), pins: { rows: [], enabled: true } });
    return { doc, panel, pins, saved, input };
  }
  const root = (doc: Document) => doc.getElementById(PINS_WINDOW_ROOT_ID)!;
  const questRow = (doc: Document) => root(doc).querySelector('.dwqp-questrow') as HTMLElement | null;
  const toggle = (doc: Document) => questRow(doc)?.querySelector('.dwqp-eye') as HTMLElement | null;

  it('toggles, persists and bumps the revision; the choice is read per session', async () => {
    const { doc, panel, pins, saved, input } = await make();
    pins.update(0, 1, 0, () => input(tstate(qpin())));
    expect(toggle(doc)!.title).toBe('Hide the quest pin in the world, radar and map');
    expect(panel.pinHidden).toBe(false);
    toggle(doc)!.click();
    expect(panel.pinHidden).toBe(true);
    expect(saved).toEqual([true]);
    expect(toggle(doc)!.title).toBe('Show the quest pin in the world, radar and map');
    // The hidden choice makes the effective pin null, which every drawer reads.
    expect(effectiveQuestPin(tstate(qpin()), false, panel.pinHidden)).toBeNull();
    toggle(doc)!.click();
    expect(saved).toEqual([true, false]);
    expect(effectiveQuestPin(tstate(qpin()), false, panel.pinHidden)).not.toBeNull();
  });
  it('starts from the saved choice and shows the unreachable line; no pin means "No marker for this step" and no eye', async () => {
    const { doc, panel, pins, input } = await make(true);
    pins.update(0, 1, 0, () => input(tstate(qpin({ mode: 'unreachable', label: '' }))));
    expect(panel.pinHidden).toBe(true);
    expect(questRow(doc)!.querySelector('.dwqp-where')!.textContent).toBe('Not reachable from here');
    pins.update(0, 3, 0, () => input(tstate(qpin({ mode: 'unreachable', label: 'Use a portal gem or recall' }))));
    const t = questRow(doc)!.querySelector('.dwqp-where') as HTMLElement;
    expect(t.textContent).toBe('Use a portal gem or recall');
    expect(t.title).toBe('Use a portal gem or recall');
    expect(t.classList.contains('dwqp-unreachable')).toBe(true);
    expect(toggle(doc)!.title).toBe('Show the quest pin in the world, radar and map');
    pins.update(0, 2, 0, () => input(tstate(null)));
    expect(toggle(doc)).toBeNull();
    expect(questRow(doc)!.querySelector('.dwqp-where')!.textContent).toBe('No marker for this step');
  });
  it('the main button row keeps its own row and never carries the pin toggle', async () => {
    const { doc, panel, input } = await make();
    panel.update(0, 1, 0, () => input(tstate(qpin(), { wikiUrl: 'https://w.example/x' })));
    const rows = doc.getElementById(QUESTS_PINS_ROOT_ID)!.querySelectorAll('.dwqp-buttons');
    expect(rows).toHaveLength(1);
    expect([...rows[0]!.querySelectorAll('button')].map((b) => b.textContent || b.title)).toEqual(['Source wiki', 'Untrack', 'List', RANDOM_QUEST_TEXT]);
    expect(rows[0]!.querySelector('.dwqp-eye')).toBeNull();
  });
});

describe('NPC hint', () => {
  it('names the current step npc, and only while that step is live', () => {
    const steps = [step({ state: 'done', npcWcid: 5 }), step({ state: 'current', npcWcid: 30991 }), step({ state: 'todo', npcWcid: 7 })];
    expect(currentStepNpcWcid(tstate(null, { currentStep: 1 }, steps), false)).toBe(30991);
    expect(currentStepNpcWcid(tstate(null, { currentStep: 1 }, steps), true)).toBeNull();
    expect(currentStepNpcWcid(tstate(null, { currentStep: 1, complete: true }, steps), false)).toBeNull();
    expect(currentStepNpcWcid(tstate(null, { currentStep: 0 }, [step({ state: 'current' })]), false)).toBeNull(); // no Npc flag
    expect(currentStepNpcWcid(tstate(null, { currentStep: 0 }, [step({ state: 'hidden', npcWcid: 9 })]), false)).toBeNull();
    // Fallback: the quest block's index marks the step when the server left it Todo.
    expect(currentStepNpcWcid(tstate(null, { currentStep: 2 }, [step(), step(), step({ state: 'todo', npcWcid: 7 })]), false)).toBe(7);
    expect(currentStepNpcWcid(tstate(null, { hasQuest: false }, steps), false)).toBeNull();
  });
  it('matches visible objects by wcid and nothing without a hint', () => {
    const objs: Array<[number, number]> = [[1, 30991], [2, 5], [3, 30991]];
    expect([...npcHintGuids(30991, objs)].sort()).toEqual([1, 3]);
    expect(npcHintGuids(null, objs).size).toBe(0);
    expect(npcHintGuids(99, objs).size).toBe(0);
  });
  it('enlarges only the hinted marker, and resets it when the hint goes', () => {
    const rec = new MarkerRecord();
    const overlay = new QuestMarkerOverlay(rec, () => null);
    const choices = [1, 2].map((guid) => ({ guid, status: QuestStatus.Available, lift: 2, dist: guid }));
    overlay.setMarkers(choices, new Set([1]));
    overlay.follow(() => ({ x: 0, y: 0, z: 0 }), 0, 5);
    const sx = (g: number) => overlay.placeOf(g)!.scale;
    expect(overlay.isHinted(1)).toBe(true);
    expect(overlay.isHinted(2)).toBe(false);
    expect(sx(1) / sx(2)).toBeCloseTo(QUEST_MARKER_HINT_SCALE);
    overlay.setMarkers(choices);
    expect(overlay.isHinted(1)).toBe(false);
    expect(sx(1)).toBeCloseTo(sx(2));
  });
});

describe('quest pin on the MapPin hosts (enhanced map, World Map window)', () => {
  it('is a gold diamond or X at the pin cell, after the player pins, and gone when the pin is not effective', () => {
    const d = questMapPin(qpin())!;
    expect(d).toMatchObject({ color: QUEST_PIN_COLOR, kind: 'quest', label: 'Academy Greeter' });
    expect(questMapPin(qpin({ mode: 'unreachable' }))!.kind).toBe('quest-x');
    expect(questMapPin(qpin({ mode: 'unreachable', cellId: 0 }))).toBeNull();
    expect(questMapPin(null)).toBeNull();
    expect(questMapPin(effectiveQuestPin(tstate(qpin()), false, true))).toBeNull(); // Hide pin
    expect(questMapPin(effectiveQuestPin(tstate(qpin()), true, false))).toBeNull(); // Disabled
    expect(questMapPin(effectiveQuestPin(tstate(qpin(), { hasQuest: false }), false, false))).toBeNull(); // untracked
    const ind = questMapPin(qpin({ mode: 'indoor', cellId: INDOOR }), INDOOR)!;
    expect(ind.kind).toBe('quest'); // an indoor pin shows from inside its landblock, at the landblock's outdoor cell (the player pins' rule)
  });
  it('combineMapPins appends it after the player pins and leaves them untouched', () => {
    const e: PinEntry = { slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '' };
    const players = pinsToMapPins([e]);
    const q = questMapPin(qpin())!;
    const all = combineMapPins(players, q);
    expect(all).toHaveLength(2);
    expect(all[0]).toBe(players[0]);
    expect(all[1]).toBe(q);
    expect(combineMapPins(players, null)).toBe(players);
    const kill = questMapPin(qpin({ label: 'Hunter' }), OUTDOOR, KILL_TASK_PIN_COLOR)!;
    expect(kill).toMatchObject({ kind: 'quest', color: KILL_TASK_PIN_COLOR, label: 'Hunter' });
    expect(combineMapPins(players, q, [], kill)).toEqual([players[0], q, kill]);
    expect(combineMapPins(players, null, [], kill)).toEqual([players[0], kill]);
  });
});

describe('NPC hint marker for an NPC with no quest status', () => {
  const me = { x: 0, y: 0, z: 0 };
  const obj = (x: number): QuestMarkerObject => ({ x, y: 0, z: 0, height: 2 });
  const own = { guid: 1, status: QuestStatus.InProgress, lift: 2, dist: 5 };
  it('adds an Available-style choice for a hinted object without one, in range only, and keeps the ones it has', () => {
    const out = addHintMarkers([own], new Map([[1, obj(5)], [2, obj(10)], [3, obj(90)]]), me);
    expect(out.map((c) => [c.guid, c.status])).toEqual([[1, QuestStatus.InProgress], [2, QuestStatus.Available]]);
    expect(out[1]!.dist).toBeCloseTo(10);
    expect(out[1]!.lift).toBeGreaterThan(2);
  });
  it('no hinted object (the step changed) adds nothing, and the overlay drops the marker', () => {
    const choices = addHintMarkers([], new Map([[2, obj(10)]]), me);
    expect(choices).toHaveLength(1);
    const overlay = new QuestMarkerOverlay(new MarkerRecord(), () => null);
    overlay.setMarkers(choices, new Set([2]));
    overlay.follow(() => ({ x: 0, y: 0, z: 0 }), 0, 5);
    expect(overlay.placeOf(2)).not.toBeNull();
    expect(overlay.isHinted(2)).toBe(true);
    const next = addHintMarkers([], new Map(), me);
    overlay.setMarkers(next, new Set());
    expect(overlay.placeOf(2)).toBeNull();
  });
  it('keeps hinted markers when the cap cuts the list', () => {
    const many = Array.from({ length: 4 }, (_, i) => ({ guid: 10 + i, status: QuestStatus.Available, lift: 2, dist: i }));
    const out = addHintMarkers(many, new Map([[99, obj(3)]]), me, 4);
    expect(out).toHaveLength(4);
    expect(out.some((c) => c.guid === 99)).toBe(true);
  });
});

describe('QuestPinWatch: the effective pin main.ts draws from', () => {
  async function rig(tracker: TrackerState | null = null) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    const loads = { ui: 0, pin: 0 };
    let scope = 'A';
    const saved: Record<string, boolean> = { A: false, B: true };
    const panel = new QuestsPinsPanel(doc, doc.body, qpDeps({
      loadUi: () => { loads.ui++; return { ...DEFAULT_QP_UI }; },
      loadPinHidden: () => { loads.pin++; return saved[scope]!; },
    }));
    const store = { tracker, disabled: false };
    let dw = true;
    const watch = new QuestPinWatch({ isDreamWeave: () => dw, store, panel });
    return { panel, store, watch, loads, setScope: (s: string) => { scope = s; }, setDw: (v: boolean) => { dw = v; } };
  }

  it('reads no saved state while there is no tracker (the character scope may not exist yet)', async () => {
    const r = await rig(null);
    for (let i = 0; i < 5; i++) expect(r.watch.get()).toBeNull();
    expect(r.loads).toEqual({ ui: 0, pin: 0 });
    r.store.disabled = true;
    expect(r.watch.get()).toBeNull();
    expect(r.loads).toEqual({ ui: 0, pin: 0 });
  });
  it('after endSession() the next read uses the new scope: character B inherits nothing from A', async () => {
    const r = await rig(tstate(qpin()));
    expect(r.watch.get()).not.toBeNull(); // scope A: shown
    expect(r.loads.pin).toBe(1);
    r.panel.endSession();
    r.store.tracker = null; // teardown clears the store
    r.setScope('B');
    expect(r.watch.get()).toBeNull();
    expect(r.loads.pin).toBe(1); // still no read before B's tracker
    r.store.tracker = tstate(qpin());
    expect(r.watch.get()).toBeNull(); // B saved hidden
    expect(r.loads.pin).toBe(2);
  });
  it('is null outside DreamWeave without reading anything, and its version moves only when the pin changes', async () => {
    const t = tstate(qpin());
    const r = await rig(t);
    r.setDw(false);
    expect(r.watch.get()).toBeNull();
    expect(r.loads.pin).toBe(0);
    r.setDw(true);
    r.watch.get();
    const v = r.watch.version;
    r.watch.get(); r.watch.get();
    expect(r.watch.version).toBe(v); // the same pin object: no change
    r.store.tracker = { ...t }; // a Log reply or any other store change keeping the same pin object
    r.watch.get();
    expect(r.watch.version).toBe(v);
    r.store.tracker = tstate(qpin({ x: 5 }));
    r.watch.get();
    expect(r.watch.version).toBe(v + 1);
    r.panel.setPinHidden(true);
    expect(r.watch.get()).toBeNull();
    expect(r.watch.version).toBe(v + 2);
  });
});

describe('pinWorldGate and the marker gate', () => {
  const base: PinWorldGateInput = { isDreamWeave: true, playerPinsOn: false, gameStarted: true, hasObjects: true, worldHiddenByPortalSpace: false, teleportBusy: false };
  it('the quest pin draws with the player pins off; the player pins need their store; the world gate closes both', () => {
    expect(pinWorldGate(base)).toEqual({ playerPins: false, questPin: true });
    expect(pinWorldGate({ ...base, playerPinsOn: true })).toEqual({ playerPins: true, questPin: true });
    for (const off of [{ isDreamWeave: false }, { gameStarted: false }, { hasObjects: false }, { worldHiddenByPortalSpace: true }, { teleportBusy: true }]) {
      expect(pinWorldGate({ ...base, playerPinsOn: true, ...off })).toEqual({ playerPins: false, questPin: false });
    }
    expect(pinWorldGate(base)).toBe(pinWorldGate({ ...base })); // shared objects: no per-frame allocation
  });
  it('questMarkersActive runs with a status or a hint, and not outside the world gate', () => {
    const g = { isDreamWeave: true, gameStarted: true, hasObjects: true, statusCount: 0, hintWcid: null as number | null, worldHiddenByPortalSpace: false, teleportBusy: false };
    expect(questMarkersActive(g)).toBe(false);
    expect(questMarkersActive({ ...g, statusCount: 2 })).toBe(true);
    expect(questMarkersActive({ ...g, hintWcid: 30991 })).toBe(true);
    expect(questMarkersActive({ ...g, hintWcid: 30991, teleportBusy: true })).toBe(false);
    expect(questMarkersActive({ ...g, hintWcid: 30991, isDreamWeave: false })).toBe(false);
  });
  it('hintCandidates keeps only the hinted wcid that is drawn and not wielded', () => {
    const o = (guid: number, weenieClassId: number, visible = true, wielderId = 0) => ({ guid, weenieClassId, wielderId, mesh: {}, record: { drawn: visible } });
    const out = hintCandidates([o(1, 30991), o(2, 5), o(3, 30991, false), o(4, 30991, true, 77), { guid: 5, weenieClassId: 30991, mesh: null }, o(6, 30991)], 30991);
    expect(out.map((x) => x.guid)).toEqual([1, 6]);
  });
});

describe('quest pin per-frame allocations and no world label', () => {
  it('questPinDecision returns shared objects for the same answer', () => {
    const p = qpin();
    expect(questPinDecision(p, false, OUTDOOR)).toBe(questPinDecision(qpin({ x: 3 }), false, OUTDOOR));
    expect(questPinDecision(null, false, 0)).toBe(questPinDecision(null, true, 5));
    expect(Object.isFrozen(questPinDecision(p, false, OUTDOOR))).toBe(true);
  });
  it('the quest pin builds no label texture, indoors or outdoors, near or far', () => {
    const drawn: string[] = [];
    const overlay = new PinBeamOverlay(new MarkerRecord(), (text) => { drawn.push(text); return { width: 100, height: 50 }; });
    const camera = { far: 4000, pos: [0, 0, 0] };
    const ind = qpin({ mode: 'indoor', cellId: INDOOR });
    const w = pinWorld(ind);
    overlay.updateQuest(ind, { x: w.x - 5, y: w.y, z: w.z }, true, INDOOR, camera);
    overlay.updateQuest(ind, { x: w.x - 34, y: w.y, z: w.z }, true, INDOOR, camera);
    const out = qpin();
    const wo = pinWorld(out);
    camera.pos[0] = wo.x - 10; camera.pos[1] = wo.y; camera.pos[2] = wo.z;
    overlay.updateQuest(out, { x: wo.x - 10, y: wo.y, z: wo.z }, false, OUTDOOR, camera);
    expect(overlay.slotOf(6)!.poolOn).toBe(true);
    expect(drawn).toEqual([]);
    expect(overlay.textureDraws).toBe(0);
    expect(overlay.slotOf(6)!.labelOn).toBe(false);
  });
});
