/**
 * C14z: the sky Setup anchors are records, and SkyboxRenderer owns their lifecycle. These tests pin the wiring between SkyboxRenderer and effects/SkyAnchors (the sky-weather tests
 * build their anchors with the harness `skyAnchor()`, so they cannot see a wrong `createSkyAnchor` call here):
 *  - initSkyObjects makes one anchor per Setup slot, carrying that slot's props, weather flag and draw pass;
 *  - updateSkyObjectPositions writes the anchor's place (camera + the sky set's small offset) and its GameSky::UpdatePosition frame;
 *  - a rebuild or a dispose stops the playing script BEFORE the anchor is released, and the released anchor has no sky data and is dead;
 *  - makeSkyEmitterFrameSource follows the live anchor's frame and says "gone" (false) once the anchor is released;
 *  - a SkyboxRenderer with no DAT sky clears to sky blue until a publish writes the backdrop.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { skyAnchorInfo } from '../packages/renderer/src/effects/SkyAnchors.js';
import { makeSkyEmitterFrameSource } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { createSkyDiscRecord } from '../packages/world-geom/src/records/skyDisc.js';
import { createSkyLayersRecord } from '../packages/world-geom/src/records/skyLayers.js';
import { Quat, Vec3 } from '../packages/world-geom/src/math/vec3obj.js';
import type { ObjectRecord } from '../packages/world-geom/src/records/objectRecord.js';

afterEach(() => { resetEdition(); });

const obj = (gfx: number, over: Record<string, number> = {}) => ({
  beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties: 0, ...over,
});
const STORM = 0x02000ba6, DRIFTERS = 0x02000714;
const row = (begin: number) => ({
  begin, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc, ambBright: 0.4, ambColor: 0xffc864ff,
  minWorldFog: 0, maxWorldFog: 400, worldFogColor: 0xff171728, worldFog: 1, skyObjReplace: [],
});
/** A day group of two Setup sky objects: a weather one (props 0x4) open for 0.03 < t < 0.19, and an after-sky one (props 0x1) that is always on. */
function desc() {
  return {
    tickSize: 30, lightTickSize: 30,
    dayGroups: [{ chanceOfOccur: 5, dayName: 'Test', skyObjects: [obj(STORM, { properties: 0x4, beginTime: 0.03, endTime: 0.19 }), obj(DRIFTERS, { properties: 0x1 })], skyTime: [row(0.2), row(0.4), row(0.6)] }],
  } as never;
}
const stubModels = () => ({ skyLayer: () => null, createMesh: () => null, getSurface: () => null }) as never;

/** An engine that records what it was told and the state of each anchor at the moment it was told. */
function engine() {
  const log: string[] = [];
  const started: ObjectRecord[] = [];
  const stopped: Array<{ anchor: ObjectRecord; infoAtStop: boolean; aliveAtStop: boolean | null }> = [];
  return {
    log, started, stopped,
    start(anchor: ObjectRecord, setupId: number) { log.push(`start ${setupId.toString(16)}`); started.push(anchor); },
    stop(anchor: ObjectRecord) {
      const i = skyAnchorInfo(anchor);
      log.push('stop');
      stopped.push({ anchor, infoAtStop: i !== undefined, aliveAtStop: i === undefined ? null : i.alive });
    },
  };
}

function built() {
  setEdition({ edition: 'webac', features: { automation: false } });
  const sky = new SkyboxRenderer(desc(), null, undefined, createSkyDiscRecord(), createSkyLayersRecord());
  const eng = engine();
  sky.initSkyObjects(stubModels());
  sky.updateTimeOfDay(0.1);
  sky.setSetupScriptEngine(eng);
  return { sky, eng };
}

describe('sky Setup anchors: SkyboxRenderer makes, places and releases them', () => {
  it('one anchor per Setup slot, with the slot\'s props, weather flag and pass; the engine starts the open windows on those anchors', () => {
    const { eng } = built();
    expect(eng.log).toEqual(['start 2000ba6', 'start 2000714']);
    const [storm, drifters] = eng.started;
    expect(storm).not.toBe(drifters);
    const s = skyAnchorInfo(storm)!, d = skyAnchorInfo(drifters)!;
    expect([s.props, s.weather, s.pass.afterWorld, s.alive]).toEqual([0x4, true, false, true]);
    expect([d.props, d.weather, d.pass.afterWorld, d.alive]).toEqual([0x1, false, true, true]);
    expect(s.pass.renderOrder).toBe(-50 + 0); // before the world, in index order
    expect(d.pass.renderOrder).toBe(1000); // after it
  });

  it('a window that closes stops its anchor (still alive and still the sky\'s) and a later open starts it again', () => {
    const { sky, eng } = built();
    sky.updateTimeOfDay(0.25); // the weather window (0.03..0.19) is shut
    expect(eng.stopped.length).toBe(1);
    expect(eng.stopped[0].anchor).toBe(eng.started[0]);
    expect(eng.stopped[0]).toMatchObject({ infoAtStop: true, aliveAtStop: true });
    sky.updateTimeOfDay(0.1);
    expect(eng.started.length).toBe(3);
    expect(eng.started[2]).toBe(eng.started[0]); // the same anchor: a window opening again does not make a new one
  });

  it('updateSkyObjectPositions: the anchor sits at the camera + (1.13, 0, 0.61) and carries GameSky::UpdatePosition\'s frame (weather: the viewer\'s place at z -120; otherwise the cell origin)', () => {
    const { sky, eng } = built();
    sky.updateSkyObjectPositions({ x: 10, y: 20, z: 30 });
    const s = skyAnchorInfo(eng.started[0])!, d = skyAnchorInfo(eng.started[1])!;
    for (const i of [s, d]) { expect(i.position.x).toBeCloseTo(11.13, 9); expect(i.position.y).toBe(20); expect(i.position.z).toBeCloseTo(30.61, 9); }
    expect([s.frame.cell.x, s.frame.cell.y, s.frame.cell.z, s.frame.local.x, s.frame.local.y, s.frame.local.z]).toEqual([0, 0, 0, 10, -120, 30]);
    expect([d.frame.local.x, d.frame.local.y, d.frame.local.z]).toEqual([0, 0, 0]);
    sky.updateSkyObjectPositions({ x: 200, y: 20, z: 400 }); // the next landblock: the cell origin moves with the viewer
    expect([s.frame.cell.x, s.frame.cell.z, s.frame.local.x, s.frame.local.z]).toEqual([192, 384, 8, 16]);
  });

  it('a rebuild stops the playing script BEFORE it releases the anchor, then makes new anchors with new sky data; the old sky data is not alive', () => {
    const { sky, eng } = built();
    const old = [...eng.started];
    const infos = old.map((a) => skyAnchorInfo(a)!);
    sky.rebuildSkyObjects(stubModels());
    expect(eng.stopped.map((x) => x.anchor)).toEqual(old);
    expect(eng.stopped.every((x) => x.infoAtStop && x.aliveAtStop === true)).toBe(true); // stopped while still the sky's
    expect(infos.map((i) => i.alive)).toEqual([false, false]); // the old sky data is dead (the pooled records themselves may be reused by the new anchors)
    const fresh = eng.started.slice(2);
    expect(fresh.length).toBe(2); // the rebuild's own time-of-day pass started the new anchors
    fresh.forEach((a, k) => { const i = skyAnchorInfo(a)!; expect(i.alive).toBe(true); expect(i).not.toBe(infos[k]); });
  });

  it('dispose does the same: stop first, then release', () => {
    const { sky, eng } = built();
    const old = [...eng.started];
    sky.dispose();
    expect(eng.stopped.map((x) => x.anchor)).toEqual(old);
    expect(eng.stopped.every((x) => x.infoAtStop && x.aliveAtStop === true)).toBe(true);
    for (const a of old) expect(skyAnchorInfo(a)).toBeUndefined();
  });
});

describe('makeSkyEmitterFrameSource follows a live sky anchor and ends with it', () => {
  it('reads the anchor\'s frame while it is in the sky, answers false once it is released, and the cell origin is the frame\'s', () => {
    const { sky, eng } = built();
    sky.updateSkyObjectPositions({ x: 10, y: 20, z: 30 });
    const anchor = eng.started[0];
    const info = skyAnchorInfo(anchor)!;
    const src = makeSkyEmitterFrameSource(anchor, info.frame, { x: 1, y: 2, z: 3 });
    const p = new Vec3(), q = new Quat();
    expect(src.getFrame(p, q)).toBe(true);
    expect([p.x, p.y, p.z]).toEqual([10, -120, 30]);
    expect(src.offset).toEqual({ x: 1, y: 2, z: 3 });
    const cell = new Vec3(9, 9, 9);
    src.cellOrigin!(cell);
    expect([cell.x, cell.y, cell.z]).toEqual([0, 0, 0]);
    expect([src.inCell!(), src.inLandCell!()]).toEqual([false, false]);
    sky.rebuildSkyObjects(stubModels());
    expect(src.getFrame(p, q)).toBe(false); // the group was rebuilt: the emitter's frame ends
  });
});

describe('the backdrop of a sky with no DAT sky', () => {
  it('starts as sky blue (what the scene cleared to before C14z), not black, and stays so while there is no fog record to publish', () => {
    const sky = new SkyboxRenderer(null, null);
    const b = sky.backdrop;
    expect([b.r, b.g, b.b].map((v) => Math.round(v * 255))).toEqual([0x87, 0xce, 0xeb]);
    sky.updateTimeOfDay(0.5);
    expect([b.r, b.g, b.b].map((v) => Math.round(v * 255))).toEqual([0x87, 0xce, 0xeb]);
  });
});
