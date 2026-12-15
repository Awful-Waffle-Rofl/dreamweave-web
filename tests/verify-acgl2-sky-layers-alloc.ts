/**
 * C4-sk layers 2-3 review F6: the per-frame readers and the writer of the sky layer record allocate nothing once warm (the probe's ceiling, tests/_harness/allocProbe.ts):
 * `readCloudLayers`, `readDome`, `skyDetailTargets` (the shared scratch results) and SkyboxRenderer's layer writer (`updateLayers`, the frame the layers' shown / opacity come from).
 * Each is asserted in the same test as the probe's positive control, so a blind probe fails instead of passing.
 */
import { describe, expect, it } from 'vitest';
import { SkyboxRenderer } from '../packages/renderer/src/effects/SkyboxRenderer.js';
import { setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { readCloudLayers } from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { readDome } from '../packages/renderer/src/dreamweave/gfx/sky/dome.js';
import { skyDetailTargets } from '../packages/renderer/src/dreamweave/gfx/skydetail/targets.js';
import { createSkyDiscRecord } from '../packages/world-geom/src/records/skyDisc.js';
import { createSkyLayersRecord } from '../packages/world-geom/src/records/skyLayers.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

const obj = (gfx: number, over: Record<string, number> = {}) => ({
  beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties: 0, ...over,
});
const row = (begin: number, transparent: number) => ({
  begin, dirBright: 0.25, dirHeading: 90, dirPitch: 0.9, dirColor: 0xffdcdcdc, ambBright: 0.4, ambColor: 0xffc864ff, minWorldFog: 0, maxWorldFog: 400, worldFogColor: 0xff171728, worldFog: 1,
  skyObjReplace: [{ objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: 11, maxBright: 11 }, { objectIndex: 1, gfxObjId: 0, rotate: 0, transparent, luminosity: 15, maxBright: 15 }],
});
const PARTS = [{ surfaceId: 0x08000aa1, mapped: true, additive: false }, { surfaceId: 0x08000aa2, mapped: true, additive: true }];

function built() {
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  const rec = createSkyLayersRecord();
  const desc = { tickSize: 30, lightTickSize: 30, dayGroups: [{ chanceOfOccur: 5, dayName: 'T', skyObjects: [obj(0x010015ee), obj(0x010015ef), obj(0x01004c35, { texVelocityX: 0.01, texVelocityY: 0.02 })], skyTime: [row(0.2, 0), row(0.4, 100), row(0.6, 100)] }] } as never;
  const sky = new SkyboxRenderer(desc, { dayLength: 1000 } as never, undefined, createSkyDiscRecord(), rec);
  const log = console.log; console.log = () => {};
  try { sky.initSkyObjects({ skyLayer: () => PARTS, createMesh: () => null, getSurface: () => null } as never); } finally { console.log = log; }
  sky.updateTimeOfDay(0.3);
  return { sky, rec };
}

describe('the sky layer record: readers and writer allocate nothing per frame', () => {
  const probe = (name: string, make: (rec: ReturnType<typeof built>['rec'], sink: Float64Array) => () => void): void => {
    it(`${name} over a built record`, () => {
      const { rec } = built();
      const sink = new Float64Array(1); // a typed-array cell: a closure `let` accumulator, or a double returned out of the step, boxes a HeapNumber per frame and reads as 16 B
      const step = make(rec, sink);
      for (let i = 0; i < 8; i++) step();
      expect(sink[0]).toBeGreaterThan(0); // the control: the reader found layers, so the step read something
      const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
      console.log(`${name}: ${describeAlloc(got)}`);
      expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
      expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
      const ctl = positiveControl();
      expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    });
  };
  probe('readCloudLayers', (rec, sink) => () => { sink[0] += readCloudLayers(rec).materials; });
  probe('readDome', (rec, sink) => () => { const d = readDome(rec); if (d) sink[0] += d.opacity; });
  probe('skyDetailTargets', (rec, sink) => () => { sink[0] += skyDetailTargets(rec).domes; });

  it('SkyboxRenderer\'s disc writer (updateDiscs: the frame that writes shown, turn and place of the sun and moons, with the live and the timeline phase, both through the evaluator\'s typed array) over a built sky', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = createSkyDiscRecord();
    const desc = { tickSize: 30, lightTickSize: 30, dayGroups: [{ chanceOfOccur: 5, dayName: 'T', skyObjects: [obj(0x01001348, { beginTime: 0.16, endTime: 0.94, beginAngle: -23, endAngle: 203 })], skyTime: [row(0.2, 0), row(0.6, 0)] }] } as never;
    const sky = new SkyboxRenderer(desc, { dayLength: 1000 } as never, undefined, rec);
    const log = console.log; console.log = () => {};
    try { sky.initSkyObjects({ skyDisc: () => ({ centre: [1, 2, 3], surfaceId: 0, image: null }), createMesh: () => null, getSurface: () => null } as never); } finally { console.log = log; }
    sky.updateTimeOfDay(0.5);
    const w = sky as unknown as { updateDiscs(): void };
    w.updateDiscs();
    expect(rec.discs.length).toBe(1);
    expect(rec.discs[0].shown).toBe(true); // the control: the writer ran and the sun is inside its window
    const step = (): void => { w.updateDiscs(); };
    for (let i = 0; i < 8; i++) step();
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`SkyboxRenderer.updateDiscs: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });

  it('SkyboxRenderer\'s layer writer (the frame that writes shown and opacity) over a built sky', () => {
    const { sky, rec } = built();
    const w = sky as unknown as { updateLayers(): void };
    const dome = rec.layers.find((l) => l.dome)!;
    w.updateLayers();
    expect(dome.opacity).toBeGreaterThan(0); // the control: the writer ran and wrote a live value
    const step = (): void => { w.updateLayers(); };
    for (let i = 0; i < 8; i++) step();
    const got = allocPerFrame(step, { frames: 2000, warmup: 20000 });
    console.log(`SkyboxRenderer.updateLayers: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  });
});
