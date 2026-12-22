/**
 * Distance rule P7, contact shadows, allocation: the host's ranking (incumbent memory included) and acgl2's staging with the character anchor allocate nothing per frame once warm, with the
 * camera swinging on its boom over a crowd past the cap. Measured with tests/_harness/allocProbe.ts, positive control in the same test. Its own file on purpose.
 */
import { describe, expect, it } from 'vitest';
import { ItemType } from '@ac/shared';
import { ContactShadowHost, type ContactShadowEnv } from '../packages/renderer/src/dreamweave/acgl2/contactShadowHost.ts';
import { ContactShadowRecord } from '../packages/world-geom/src/records/contactShadow.ts';
import { ObjectRecord } from '../packages/world-geom/src/records/objectRecord.ts';
import { BlockAnchor } from '../packages/world-geom/src/distanceAnchor.js';
import { ContactShadowPass } from '../packages/acgl2/src/world/ContactShadows.ts';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

describe('the anchored contact shadow ranking and fade allocate nothing per frame at steady state', () => {
  it('200 creatures (more than the cap), the character jittering, the camera on a 10 m boom turning: under the probe ceiling, with a positive control', () => {
    const records: Array<{ record: ObjectRecord; setupId: number; itemType: number; wielderId: number }> = [];
    for (let k = 0; k < 200; k++) {
      const r = new ObjectRecord(); const a = k * 2.399, d = 6 + (k % 80) * 1.1;
      r.guid = 500 + k; r.pos[0] = 1000 + Math.cos(a) * d; r.pos[1] = 0; r.pos[2] = 1000 + Math.sin(a) * d; r.drawn = true; r.geometry = true; r.quat[3] = 1; r.objScale = 1;
      records.push({ record: r, setupId: 1, itemType: ItemType.Creature, wielderId: 0 });
    }
    const cam = cameraRecordOf({ position: [0, 5, 0] });
    const env: ContactShadowEnv = { serverObjects: () => records as never, loadSetupModel: () => ({ radius: 1, cylSpheres: [] }) as never, cameraRecord: () => cam, selfShadowSubject: () => null, groundHeight: () => 0 };
    const anchor = new BlockAnchor(), rec = new ContactShadowRecord();
    const host = new ContactShadowHost({ record: rec, anchor });
    const pass = new ContactShadowPass({ gl: createFakeGl().gl, cache: {} as never, executor: {} as never, program: () => null, bindFrame: () => {} });
    const ch = new Float64Array(3);
    let n = 0;
    const once = (): void => {
      n++;
      const yaw = (n % 72) * 5 * (Math.PI / 180), j = (n % 7) * 0.4;
      anchor.update(1000 + j, 1000 - j, 3);
      ch[0] = 1000 + j; ch[1] = 3; ch[2] = 1000 - j;
      cam.pos[0] = ch[0] - Math.sin(yaw) * 10; cam.pos[1] = 4.5; cam.pos[2] = ch[2] - Math.cos(yaw) * 10;
      host.write(true, env);
      pass.stage(rec, cam.pos, 60, ch);
    };
    for (let i = 0; i < 20; i++) once();
    expect(rec.count).toBe(64);
    const got = allocPerFrame(once, { frames: 1000, warmup: 10000 });
    console.log(`anchored contact shadows: ${describeAlloc(got)}`);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeGreaterThan(-1);
    expect(got.bytesPerFrame, describeAlloc(got)).toBeLessThan(8);
    const ctl = positiveControl();
    expect(ctl.bytesPerFrame, describeAlloc(ctl)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  }, 300_000);
});
