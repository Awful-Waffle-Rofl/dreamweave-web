/**
 * Distance rule P7, contact shadows: the nearest-64 ranking and the distance fade are keyed to the CHARACTER (not the camera), and the ranking has membership hysteresis.
 *
 * The trigger was the owner's rule: turning in place must not change what is drawn, and the chase camera sits on a boom up to 10 m behind the character. The host (`ContactShadowHost`) ranks
 * from the distance anchor's character position (the camera when the anchor is absent or suspended: Map View); acgl2's `ContactShadowPass.stage` fades from the character (`FrameInput.anchorChar`).
 *
 *   1. a yaw sweep at a fixed character position, camera on a 2.9 m and a 10 m boom: the listed set is the same at every yaw and the staged opacity is the same at every yaw (anchored); without the
 *      anchor both move (positive controls);
 *   2. the ranking: an incumbent keeps its place against a challenger less than 5 m closer, loses it to one more than 5 m closer; jitter around the 64th place changes nothing, the plain ranking churns;
 *   3. no anchor / a suspended one (Map View) is today's camera ranking and camera fade.
 */
import { describe, expect, it } from 'vitest';
import { ItemType } from '@ac/shared';
import { ContactShadowHost, type ContactShadowEnv } from '../packages/renderer/src/dreamweave/acgl2/contactShadowHost.ts';
import { ContactShadowRecord, CONTACT_SHADOW_FLOATS as REC_FLOATS, CONTACT_SHADOW_MAX as REC_MAX } from '../packages/world-geom/src/records/contactShadow.ts';
import { ObjectRecord } from '../packages/world-geom/src/records/objectRecord.ts';
import { BlockAnchor } from '../packages/world-geom/src/distanceAnchor.js';
import { FX_GAP_M } from '../packages/world-geom/src/fxDistance.js';
import { ContactShadowPass } from '../packages/acgl2/src/world/ContactShadows.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const CH = [1000, 3, 1000] as const;

/** A flat world of creatures with a movable camera and character anchor. */
function scene() {
  const records: Array<{ record: ObjectRecord; setupId: number; itemType: number; wielderId: number }> = [];
  const cam = cameraRecordOf({ position: [0, 5, 0] });
  const env: ContactShadowEnv = {
    serverObjects: () => records as never,
    loadSetupModel: () => ({ radius: 1, cylSpheres: [] }) as never,
    cameraRecord: () => cam,
    selfShadowSubject: () => null,
    groundHeight: () => 0,
  };
  let guid = 100;
  const add = (x: number, z: number): ObjectRecord => {
    const r = new ObjectRecord();
    r.guid = ++guid; r.pos[0] = x; r.pos[1] = 0; r.pos[2] = z; r.drawn = true; r.geometry = true; r.cellId = 0;
    r.quat[3] = 1; r.objScale = 1;
    records.push({ record: r, setupId: 1, itemType: ItemType.Creature, wielderId: 0 });
    return r;
  };
  const anchor = new BlockAnchor();
  const rec = new ContactShadowRecord();
  const host = new ContactShadowHost({ record: rec, anchor });
  const placeChar = (x: number, z: number): void => { anchor.update(x, z, CH[1]); };
  const setCam = (x: number, y: number, z: number): void => { cam.pos[0] = x; cam.pos[1] = y; cam.pos[2] = z; };
  /** The listed set as sorted "x,z" keys (the host lists in no particular order). */
  const run = (): string[] => {
    host.write(true, env);
    return Array.from({ length: rec.count }, (_, i) => `${rec.data[i * REC_FLOATS]},${rec.data[i * REC_FLOATS + 2]}`).sort();
  };
  return { add, host, rec, anchor, placeChar, setCam, run, records };
}
const boomCam = (yawDeg: number, boom: number): [number, number, number] => { const y = (yawDeg * Math.PI) / 180; return [CH[0] - Math.sin(y) * boom, CH[1] + 1.5, CH[2] - Math.cos(y) * boom]; };

describe('contact shadows: a yaw sweep at a fixed character position', () => {
  for (const boom of [2.9, 10]) {
    it(`the listed set (ranking) on a ${boom} m boom: the same at every yaw with the anchor; it moves without (positive control)`, () => {
      const anchored = scene(), ctl = scene();
      // 90 creatures on rings around the character: only 64 get a shadow, and which 64 depends on where the ranking measures from
      for (const s of [anchored, ctl]) for (let k = 0; k < 90; k++) { const a = k * 2.399, r = 8 + (k % 45) * 1.3 + (k % 7) * 0.2; s.add(CH[0] + Math.cos(a) * r, CH[2] + Math.sin(a) * r); }
      anchored.placeChar(CH[0], CH[2]);
      const sets = new Set<string>(), csets = new Set<string>();
      for (let yaw = 0; yaw < 360; yaw += 5) {
        const c = boomCam(yaw, boom);
        anchored.setCam(c[0], c[1], c[2]); ctl.setCam(c[0], c[1], c[2]);
        sets.add(anchored.run().join(';')); csets.add(ctl.run().join(';'));
      }
      expect(anchored.rec.count).toBe(REC_MAX);
      expect(sets.size, 'anchored').toBe(1);
      expect(csets.size, 'control: the camera ranks').toBeGreaterThan(1);
    });
  }
  it('the fade: the staged opacity of a shadow in the fade zone is the same at every yaw with the anchor, and moves without it (positive control)', () => {
    const pass = new ContactShadowPass({ gl: createFakeGl().gl, cache: {} as never, executor: {} as never, program: () => null, bindFrame: () => {} });
    const staged = (pass as unknown as { staged: Float32Array }).staged;
    const input = { count: 1, data: Float64Array.from([CH[0] + 51, CH[1], CH[2], 1, 0, 0, 0, 0, 1, 0.4]) }; // 51 m from the character, cap 60 (near 42): in the fade zone
    const ch = Float64Array.from(CH);
    const a = new Set<number>(), c = new Set<number>();
    for (let yaw = 0; yaw < 360; yaw += 5) {
      const cam = boomCam(yaw, 10);
      pass.stage(input, cam, 60, ch); a.add(staged[9]);
      pass.stage(input, cam, 60); c.add(staged[9]);
    }
    expect(a.size).toBe(1);
    expect(c.size).toBeGreaterThan(1);
    expect([...a][0]).toBeCloseTo(0.2, 5); // 51 m of 60 with the fade starting at 42: t = 0.5 -> the smoothstep middle
  });
  it('the fade is continuous in the character distance: full to 0.7 of the cap, gone at the cap, strictly falling between', () => {
    const pass = new ContactShadowPass({ gl: createFakeGl().gl, cache: {} as never, executor: {} as never, program: () => null, bindFrame: () => {} });
    const staged = (pass as unknown as { staged: Float32Array }).staged;
    const ch = Float64Array.from(CH);
    let prev = Infinity;
    for (let d = 40; d < 60; d += 0.5) {
      const n = pass.stage({ count: 1, data: Float64Array.from([CH[0] + d, CH[1], CH[2], 1, 0, 0, 0, 0, 1, 0.4]) }, [CH[0] - 10, 4, CH[2]], 60, ch);
      const a = n === 1 ? staged[9] : 0;
      expect(a).toBeLessThanOrEqual(prev + 1e-6);
      if (d <= 42) expect(a).toBeCloseTo(0.4, 5);
      prev = a;
    }
    expect(prev).toBeLessThan(0.01);
  });
});

describe('contact shadows: the ranking has membership hysteresis', () => {
  /** 63 creatures at 1..63 m on +x of the character, plus the one in question. */
  const crowd = () => { const s = scene(); for (let i = 1; i <= 63; i++) s.add(CH[0] + i, CH[2]); s.placeChar(CH[0], CH[2]); s.setCam(CH[0] - 10, 4.5, CH[2]); return s; };
  const key = (x: number, z: number): string => `${x},${z}`;

  it('an incumbent (the 64th, 70 m) keeps its place against a challenger 4 m closer, and loses it to one 6 m closer', () => {
    const s = crowd();
    s.add(CH[0] + 70, CH[2]);
    expect(s.run()).toContain(key(CH[0] + 70, CH[2]));
    const b = s.add(CH[0], CH[2] - 66); // 4 m closer than the incumbent
    const got = s.run();
    expect(got).toContain(key(CH[0] + 70, CH[2])); expect(got).not.toContain(key(CH[0], CH[2] - 66));
    b.pos[2] = CH[2] - 64; // 6 m closer
    const got2 = s.run();
    expect(got2).toContain(key(CH[0], CH[2] - 64)); expect(got2).not.toContain(key(CH[0] + 70, CH[2]));
  });
  it('the plain ranking (no anchor) takes the 4 m closer challenger at once', () => {
    const s = crowd(); s.anchor.reset();
    s.add(CH[0] + 70, CH[2]); s.run();
    s.add(CH[0], CH[2] - 66);
    const got = s.run();
    expect(got).toContain(key(CH[0], CH[2] - 66)); expect(got).not.toContain(key(CH[0] + 70, CH[2]));
  });
  it('jitter of the character around the 64th place changes nothing; the plain ranking swaps every frame (control)', () => {
    const mk = (anchored: boolean) => { const s = crowd(); s.add(CH[0] + 70, CH[2]); s.add(CH[0] - 70.5, CH[2]); if (!anchored) s.anchor.reset(); return s; };
    const a = mk(true), c = mk(false);
    const sets = new Set<string>(), csets = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const x = CH[0] + (i % 2 ? 0.8 : -0.8);
      a.placeChar(x, CH[2]); a.setCam(x - 10, 4.5, CH[2]); c.setCam(x, 4.5, CH[2]);
      sets.add(a.run().join(';')); csets.add(c.run().join(';'));
    }
    expect(sets.size).toBe(1);
    expect(csets.size).toBeGreaterThan(1);
    expect(FX_GAP_M).toBe(5);
  });
  it('a feature that is switched off for a frame forgets its incumbents (no stale memory across the gap)', () => {
    const s = crowd();
    s.add(CH[0] + 70, CH[2]); s.run();
    s.host.write(false, { serverObjects: () => [], cameraRecord: () => null } as never);
    s.add(CH[0], CH[2] - 66);
    const got = s.run();
    expect(got).toContain(key(CH[0], CH[2] - 66)); expect(got).not.toContain(key(CH[0] + 70, CH[2]));
  });
});

describe('contact shadows: no anchor is today', () => {
  it('a suspended anchor (Map View) ranks from the camera, exactly as an unplaced one', () => {
    const a = scene(), b = scene();
    for (const s of [a, b]) for (let k = 0; k < 90; k++) { const t = k * 2.399, r = 8 + (k % 45) * 1.3; s.add(CH[0] + Math.cos(t) * r, CH[2] + Math.sin(t) * r); }
    a.placeChar(CH[0], CH[2]); a.anchor.suspended = true;
    for (const [x, z] of [[CH[0] - 10, CH[2]], [CH[0] + 9, CH[2] - 4], [CH[0], CH[2] + 12]]) {
      a.setCam(x, 4.5, z); b.setCam(x, 4.5, z);
      expect(a.run()).toEqual(b.run());
    }
  });
  it('the fade without an anchor argument is the camera fade (tests/verify-acgl2-contact-shadows.ts pins the numbers): same opacity as an anchor equal to the camera', () => {
    const pass = new ContactShadowPass({ gl: createFakeGl().gl, cache: {} as never, executor: {} as never, program: () => null, bindFrame: () => {} });
    const staged = (pass as unknown as { staged: Float32Array }).staged;
    const input = { count: 1, data: Float64Array.from([151, 0, 0, 1, 0, 0, 0, 0, 1, 0.4]) };
    pass.stage(input, [100, 0, 0], 60); const plain = staged[9];
    pass.stage(input, [100, 0, 0], 60, Float64Array.from([100, 0, 0])); expect(staged[9]).toBe(plain);
    expect(plain).toBeCloseTo(0.2, 6);
  });
});
