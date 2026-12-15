/**
 * Contact (blob) shadows (Enhanced V3): the switch, the footprint, the ground, the fades, the acgl2 pass and the real frame path.
 *
 * The expected numbers are worked by hand in the comments (this feature is new: there is no earlier code to take goldens from). The off-path pins compare the GL call log of a frame
 * that carries no list with frames that carry an empty one.
 */
import { describe, expect, it } from 'vitest';
import { ItemType } from '@ac/shared';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import {
  ContactShadowHost, contactShadowsOn, installContactShadows, fadeFactor, footprintOf, wantsContactShadow, FOOTPRINT_PAD, GROUND_LIFT, QUERY_EPS, type ContactShadowEnv,
} from '../packages/renderer/src/dreamweave/acgl2/contactShadowHost.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import {
  CONTACT_FADE_HEIGHT_FULL, CONTACT_FADE_HEIGHT_GONE, CONTACT_SHADOW_FLOATS as REC_FLOATS, CONTACT_SHADOW_MAX as REC_MAX, CONTACT_SHADOW_OPACITY, CONTACT_SHRINK_AT_GONE,
  ContactShadowRecord, contactHeightFade, contactShadowRecord,
} from '../packages/world-geom/src/records/contactShadow.ts';
import { ObjectRecord } from '../packages/world-geom/src/records/objectRecord.ts';
import { CONTACT_DEFAULT_CAP_M, CONTACT_SHADOW_FLOATS, CONTACT_SHADOW_MAX, ContactShadowPass } from '../packages/acgl2/src/world/ContactShadows.ts';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const eff = (patch: Partial<GfxEffects>): GfxEffects => ({ ...NO_EFFECTS, ...patch });

describe('the switch: Enhanced active and no real shadows', () => {
  it('Classic (NO_EFFECTS) is off, Low and Medium are on, High (shadows) is off', () => {
    expect(contactShadowsOn(presetEffects('classic'))).toBe(false);
    expect(contactShadowsOn(presetEffects('low'))).toBe(true);
    expect(contactShadowsOn(presetEffects('medium'))).toBe(true);
    expect(contactShadowsOn(presetEffects('high'))).toBe(false);
  });
  it('any one effect key makes Enhanced active; the shadows key alone, or with others, turns the blobs off', () => {
    expect(contactShadowsOn(eff({}))).toBe(false);
    expect(contactShadowsOn(eff({ hemi: true }))).toBe(true);
    expect(contactShadowsOn(eff({ water: true }))).toBe(true);
    expect(contactShadowsOn(eff({ shadows: true }))).toBe(false);
    expect(contactShadowsOn(eff({ shadows: true, hemi: true }))).toBe(false);
  });
  it('the constants the record and acgl2 share are equal', () => {
    expect(CONTACT_SHADOW_MAX).toBe(REC_MAX);
    expect(CONTACT_SHADOW_FLOATS).toBe(REC_FLOATS);
  });
});

describe('the fades', () => {
  it('height: full up to 0.35 m, gone at 2.5 m, a smoothstep between (the middle, 1.425 m, is 0.5)', () => {
    expect(contactHeightFade(0)).toBe(1);
    expect(contactHeightFade(-3)).toBe(1);
    expect(contactHeightFade(NaN)).toBe(1);
    expect(contactHeightFade(CONTACT_FADE_HEIGHT_FULL)).toBe(1);
    expect(contactHeightFade((CONTACT_FADE_HEIGHT_FULL + CONTACT_FADE_HEIGHT_GONE) / 2)).toBeCloseTo(0.5, 12);
    expect(contactHeightFade(CONTACT_FADE_HEIGHT_GONE)).toBe(0);
    expect(contactHeightFade(40)).toBe(0);
  });
  it('the object own fade: translucency (NaN = none) and the viewer fade in millionths multiply', () => {
    expect(fadeFactor({ liveTranslucency: NaN, viewerFadeQ: 0 })).toBe(1);
    expect(fadeFactor({ liveTranslucency: 0.25, viewerFadeQ: 0 })).toBeCloseTo(0.75, 12);
    expect(fadeFactor({ liveTranslucency: NaN, viewerFadeQ: 500000 })).toBeCloseTo(0.5, 12);
    expect(fadeFactor({ liveTranslucency: 0.5, viewerFadeQ: 500000 })).toBeCloseTo(0.25, 12);
    expect(fadeFactor({ liveTranslucency: NaN, viewerFadeQ: 1000000 })).toBe(0);
    expect(fadeFactor({ liveTranslucency: 1, viewerFadeQ: 0 })).toBe(0);
  });
});

describe('the footprint of a Setup', () => {
  it('one cylinder: a circle of its radius times the pad (a human: 0.48 -> 0.552)', () => {
    const f = footprintOf({ radius: 2, cylSpheres: [{ origin: { x: 0, y: 0 }, radius: 0.48 }] });
    expect(f.hx).toBeCloseTo(0.48 * FOOTPRINT_PAD, 12);
    expect(f.hz).toBeCloseTo(0.48 * FOOTPRINT_PAD, 12);
    expect(f.cx).toBe(0); expect(f.cz).toBe(0);
  });
  it('two cylinders along AC y (a quadruped): x extent 2 * 0.5 = 1 -> half 0.5; y spans -0.4 - 0.5 .. 1.2 + 0.5 = 2.6 -> half 1.3, centre 0.4 -> maps to the renderer z', () => {
    const f = footprintOf({ radius: 3, cylSpheres: [{ origin: { x: 0, y: -0.4 }, radius: 0.5 }, { origin: { x: 0, y: 1.2 }, radius: 0.5 }] });
    expect(f.hx).toBeCloseTo(0.5 * FOOTPRINT_PAD, 12);
    expect(f.hz).toBeCloseTo(1.3 * FOOTPRINT_PAD, 12);
    expect(f.cx).toBeCloseTo(0, 12);
    expect(f.cz).toBeCloseTo(0.4, 12);
  });
  it('no cylinders: the Setup radius as a circle; none of that either: 0.4; limits 0.2 .. 4', () => {
    expect(footprintOf({ radius: 1 }).hx).toBeCloseTo(1 * FOOTPRINT_PAD, 12);
    expect(footprintOf({ radius: 0 }).hz).toBeCloseTo(0.4 * FOOTPRINT_PAD, 12);
    expect(footprintOf({ radius: 0.01 }).hx).toBe(0.2);
    expect(footprintOf({ radius: 50, cylSpheres: [] }).hx).toBe(4);
  });
});

/** A hand-built world for the host: records, a setup table, a flat or sloped terrain, a floor. */
function world(opts: { terrain?: (x: number, z: number) => number | null; floor?: (x: number, z: number, fromY: number) => number | null } = {}) {
  const records: Array<{ record: ObjectRecord; setupId: number; itemType: number; wielderId: number }> = [];
  const cam = cameraRecordOf({ position: [0, 5, 0] });
  const calls = { ground: 0 };
  let selfSubject: { record: ObjectRecord; setupId: number } | null = null;
  const env: ContactShadowEnv = {
    serverObjects: () => records as never,
    loadSetupModel: (id) => (id === 1 ? { radius: 2, cylSpheres: [{ origin: { x: 0, y: 0, z: 0 }, radius: 0.5, height: 1.5 }] } : id === 2 ? null : { radius: 1, cylSpheres: [] }) as never,
    cameraRecord: () => cam,
    selfShadowSubject: () => selfSubject,
    groundHeight: (x, z, fromY, indoor) => { calls.ground++; return indoor ? (opts.floor ? opts.floor(x, z, fromY) : null) : (opts.terrain ? opts.terrain(x, z) : 0); },
  };
  let guid = 100;
  const add = (x: number, y: number, z: number, o: { setupId?: number; itemType?: number; cellId?: number; drawn?: boolean; geometry?: boolean; yaw?: number; scale?: number } = {}): ObjectRecord => {
    const r = new ObjectRecord();
    r.guid = ++guid; r.pos[0] = x; r.pos[1] = y; r.pos[2] = z; r.drawn = o.drawn ?? true; r.geometry = o.geometry ?? true; r.cellId = o.cellId ?? 0;
    const yaw = o.yaw ?? 0;
    r.quat[0] = 0; r.quat[1] = Math.sin(yaw / 2); r.quat[2] = 0; r.quat[3] = Math.cos(yaw / 2);
    r.objScale = o.scale ?? 1;
    records.push({ record: r, setupId: o.setupId ?? 1, itemType: o.itemType ?? ItemType.Creature, wielderId: 0 });
    return r;
  };
  return { env, add, calls, setSelf: (s: typeof selfSubject) => { selfSubject = s; }, records };
}
const inst = (rec: ContactShadowRecord, i: number): number[] => Array.from(rec.data.subarray(i * REC_FLOATS, (i + 1) * REC_FLOATS));

describe('the host writes the list', () => {
  it('off writes nothing and asks the world nothing', () => {
    const w = world(); w.add(3, 0, 3);
    const rec = new ContactShadowRecord(); const h = new ContactShadowHost({ record: rec });
    h.write(false, w.env);
    expect(rec.active).toBe(false); expect(rec.count).toBe(0); expect(w.calls.ground).toBe(0);
  });
  it('terrain that loads after the first frame: a creature that has not moved gets its blob on the next frame (an unresolved lookup is not remembered)', () => {
    let loaded = false;
    const w = world({ terrain: () => (loaded ? 2 : null) }); w.add(3, 2, 4);
    const rec = new ContactShadowRecord(); const h = new ContactShadowHost({ record: rec });
    h.write(true, w.env);
    expect(rec.count).toBe(0);
    loaded = true;
    h.write(true, w.env);
    expect(rec.count).toBe(1);
    expect(inst(rec, 0)[1]).toBeCloseTo(2 + GROUND_LIFT, 5);
  });
  it('a neighbour block that loads late: the quad is flat the first frame and picks up the slope on the next, with no movement', () => {
    let nbr = false;
    const w = world({ terrain: (x) => (x > 3.2 && !nbr ? null : 0.5 * x) }); w.add(3, 1.5, 4);
    const rec = new ContactShadowRecord(); const h = new ContactShadowHost({ record: rec });
    h.write(true, w.env);
    expect(rec.count).toBe(1);
    expect(inst(rec, 0)[4]).toBeCloseTo(0, 6); // ay: flat
    nbr = true;
    h.write(true, w.env);
    expect(inst(rec, 0)[4]).not.toBeCloseTo(0, 3); // ay: tilted by the x slope
  });
  it('a creature standing on flat ground, facing +z: centre at its feet + the lift, axes (hx, 0, 0) and (0, 0, hz), the full opacity', () => {
    const w = world(); w.add(3, 0, 4);
    const rec = new ContactShadowRecord(); new ContactShadowHost({ record: rec }).write(true, w.env);
    expect(rec.active).toBe(true); expect(rec.count).toBe(1);
    const hr = 0.5 * FOOTPRINT_PAD; // one 0.5 m cylinder: 0.575
    const [cx, cy, cz, ax, ay, az, bx, by, bz, op] = inst(rec, 0);
    expect([cx, cy, cz]).toEqual([3, GROUND_LIFT, 4]);
    expect(ax).toBeCloseTo(hr, 12); expect(ay).toBe(0); expect(az).toBeCloseTo(0, 12); // yaw 0: the local x axis is (fz, -fx) = (1, 0)
    expect(bx).toBeCloseTo(0, 12); expect(by).toBe(0); expect(bz).toBeCloseTo(hr, 12);
    expect(op).toBeCloseTo(CONTACT_SHADOW_OPACITY, 12);
  });
  it('a quarter turn (yaw 90 degrees): forward (0, 0, 1) becomes (1, 0, 0); the elongated footprint follows it', () => {
    const w = world(); const r = w.add(0, 0, 0, { yaw: Math.PI / 2 });
    r.quat.fill(0); r.quat[1] = Math.SQRT1_2; r.quat[3] = Math.SQRT1_2;
    const rec = new ContactShadowRecord(); new ContactShadowHost({ record: rec }).write(true, w.env);
    const d = inst(rec, 0);
    expect(d[3]).toBeCloseTo(0, 12); expect(d[5]).toBeCloseTo(-0.575, 12); // local x axis (fz, -fx) = (0, -1)
    expect(d[6]).toBeCloseTo(0.575, 12); expect(d[8]).toBeCloseTo(0, 12); // local z axis (fx, fz) = (1, 0)
  });
  it('the slope: terrain h = 0.5 * x (gx = 0.5): the centre sits on it, the x axis climbs 0.5 per metre, the z axis stays level', () => {
    const w = world({ terrain: (x) => 0.5 * x }); w.add(4, 2, 0);
    const rec = new ContactShadowRecord(); new ContactShadowHost({ record: rec }).write(true, w.env);
    const d = inst(rec, 0);
    expect(d[1]).toBeCloseTo(2 + GROUND_LIFT, 9);
    expect(d[4]).toBeCloseTo(0.5 * d[3], 9);
    expect(d[7]).toBeCloseTo(0, 9);
  });
  it('height above the ground fades and shrinks it; at the gone height nothing is listed', () => {
    const w = world(); w.add(0, 1.425, 0); w.add(5, 2.6, 0);
    const rec = new ContactShadowRecord(); new ContactShadowHost({ record: rec }).write(true, w.env);
    expect(rec.count).toBe(1); // the second is 2.6 m up: gone
    const d = inst(rec, 0);
    expect(d[9]).toBeCloseTo(CONTACT_SHADOW_OPACITY * 0.5, 12);
    expect(d[3]).toBeCloseTo(0.575 * (1 - CONTACT_SHRINK_AT_GONE * 0.5), 12); // half faded: 15 percent smaller
  });
  it('outdoors with no terrain under the object (null): no shadow; indoors with no floor known: the feet stand in', () => {
    const w = world({ terrain: () => null }); w.add(0, 3, 0); w.add(9, 3, 0, { cellId: -1 });
    const rec = new ContactShadowRecord(); new ContactShadowHost({ record: rec }).write(true, w.env);
    expect(rec.count).toBe(1);
    expect(inst(rec, 0)[1]).toBeCloseTo(3 + GROUND_LIFT, 12);
  });
  it('indoors: the floor the host finds, flat (no slope reads); a floor reported above the search height is ignored', () => {
    const w = world({ floor: (_x, _z, fromY) => (fromY < 10 ? 1 : 99) });
    w.add(0, 1.2, 0, { cellId: 0x01d90105 | 0 });
    const rec = new ContactShadowRecord(); new ContactShadowHost({ record: rec }).write(true, w.env);
    expect(inst(rec, 0)[1]).toBeCloseTo(1 + GROUND_LIFT, 12);
    expect(w.calls.ground).toBe(1); // one lookup: no slope samples indoors
    expect(inst(rec, 0)[9]).toBeCloseTo(CONTACT_SHADOW_OPACITY * contactHeightFade(0.2), 12);
  });
  it('who gets one: drawn creatures with a model; not items, hidden, undrawn, geometry-less, or one whose Setup is not loaded yet', () => {
    const w = world();
    w.add(1, 0, 1); // yes
    w.add(2, 0, 2, { itemType: 0 }); // an item
    w.add(3, 0, 3, { drawn: false });
    w.add(4, 0, 4, { geometry: false });
    w.add(5, 0, 5).hidden = true;
    w.add(6, 0, 6, { setupId: 2 }); // setup 2 does not load
    const rec = new ContactShadowRecord(); new ContactShadowHost({ record: rec }).write(true, w.env);
    expect(rec.count).toBe(1);
    expect(inst(rec, 0)[0]).toBe(1);
    expect(wantsContactShadow(ItemType.Creature, { drawn: true, geometry: true, hidden: false })).toBe(true);
  });
  it('the local player is listed through the env subject, and is not listed twice', () => {
    const w = world(); const me = new ObjectRecord(); me.pos[0] = 7; me.drawn = true; me.partCount = 4; // the real self record: parts filed, no geometry flag
    w.setSelf({ record: me, setupId: 1 });
    const rec = new ContactShadowRecord(); new ContactShadowHost({ record: rec }).write(true, w.env);
    expect(rec.count).toBe(1); expect(inst(rec, 0)[0]).toBe(7);
    w.setSelf(null);
    new ContactShadowHost({ record: rec }).write(true, w.env);
    expect(rec.count).toBe(0); expect(rec.active).toBe(false);
  });
  it('a crowd past the cap lists the nearest MAX, and the list is a set of the nearest distances', () => {
    const w = world();
    for (let i = 0; i < REC_MAX + 20; i++) w.add(10 + i, 0, 0); // the camera is at x 0: i = 0 is nearest
    const rec = new ContactShadowRecord(); new ContactShadowHost({ record: rec }).write(true, w.env);
    expect(rec.count).toBe(REC_MAX);
    const xs = Array.from({ length: rec.count }, (_, i) => inst(rec, i)[0]).sort((a, b) => a - b);
    expect(xs[0]).toBe(10); expect(xs[REC_MAX - 1]).toBe(10 + REC_MAX - 1);
  });
  it('a standing object costs one ground lookup, then none; moving past the epsilon asks again', () => {
    const w = world(); const r = w.add(0, 0, 0);
    const rec = new ContactShadowRecord(); const h = new ContactShadowHost({ record: rec });
    h.write(true, w.env); expect(w.calls.ground).toBe(3); // centre + two slope samples
    h.write(true, w.env); expect(w.calls.ground).toBe(3); expect(h.reused).toBe(1);
    r.pos[0] = QUERY_EPS * 0.9; h.write(true, w.env); expect(w.calls.ground).toBe(3);
    r.pos[0] = QUERY_EPS * 1.1; h.write(true, w.env); expect(w.calls.ground).toBe(6);
  });
});

describe('acgl2: the pass', () => {
  const pass = () => new ContactShadowPass({ gl: createFakeGl().gl, cache: {} as never, executor: {} as never, program: () => null, bindFrame: () => {} });
  const input = (rows: number[][]) => ({ count: rows.length, data: Float64Array.from(rows.flat()) });
  // centre, a, b, opacity
  const row = (x: number, a: number): number[] => [x, 0, 0, 1, 0, 0, 0, 0, 1, a];
  it('stage copies camera-relative and fades with distance: full to 0.7 of the cap, 0.5 at the smoothstep middle (0.85 of the cap), gone at the cap', () => {
    const p = pass();
    // cap 60, near 42: x = 30 full, x = 51 (t = 0.5) -> 0.5, x = 60 gone
    expect(p.stage(input([row(130, 0.4), row(151, 0.4), row(160, 0.4)]), [100, 0, 0], 60)).toBe(2);
    const s = (p as unknown as { staged: Float32Array }).staged;
    expect(s[0]).toBe(30); expect(s[9]).toBeCloseTo(0.4, 6);
    expect(s[10]).toBe(51); expect(s[19]).toBeCloseTo(0.2, 6);
    expect(p.stats).toEqual({ listed: 3, drawn: 2, draws: 0 });
  });
  it('the cap defaults when the frame names none; an empty or absent list stages nothing; more than MAX is cut', () => {
    const p = pass();
    expect(p.stage(input([row(CONTACT_DEFAULT_CAP_M * 0.5, 0.4)]), [0, 0, 0], undefined)).toBe(1);
    expect(p.stage(input([row(CONTACT_DEFAULT_CAP_M * 1.5, 0.4)]), [0, 0, 0], undefined)).toBe(0);
    expect(p.stage(null, [0, 0, 0], 60)).toBe(0);
    expect(p.stage(undefined, [0, 0, 0], 60)).toBe(0);
    expect(p.stage({ count: 0, data: new Float64Array(0) }, [0, 0, 0], 60)).toBe(0);
    expect(p.stage(input(Array.from({ length: CONTACT_SHADOW_MAX + 9 }, () => row(1, 0.4))), [0, 0, 0], 60)).toBe(CONTACT_SHADOW_MAX);
  });
  it('the program: one more in the family, vertex-built quad from gl_VertexID, black with a computed alpha', () => {
    const c = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((s) => s.name === 'contact')!;
    expect(c.vertex).toContain('gl_VertexID');
    expect(c.vertex).toContain('i_centre + i_a * q.x + i_b * q.y');
    expect(c.fragment).toContain('o_color = vec4(0.0, 0.0, 0.0, v_alpha * f)');
  });
});

describe('the real frame path', () => {
  const TARGET = { framebuffer: null, width: 640, height: 480 };
  const shadows = (rows: number[][]) => ({ count: rows.length, data: Float64Array.from(rows.flat()) });
  const run = (extra: Record<string, unknown>) => {
    const r = rig();
    const from = r.fake.log.length;
    r.a.beginFrame({ ...frame([0, 0, 0]), ...extra });
    r.a.drawOpaque(TARGET);
    r.a.drawAlpha(TARGET);
    return { r, calls: r.fake.since(from) };
  };
  it('a frame with a list issues exactly one instanced draw of N instances and uploads the camera-relative data', () => {
    const { calls } = run({ contactShadows: shadows([[3, 0.04, 4, 0.5, 0, 0, 0, 0, 0.5, 0.4], [-6, 0.04, 2, 0.5, 0, 0, 0, 0, 0.5, 0.4]]) });
    const draws = calls.filter((c) => c.name === 'drawElementsInstanced');
    expect(draws).toHaveLength(1);
    expect(draws[0].args.slice(-1)[0]).toBe(2);
    const up = calls.filter((c) => c.name === 'bufferSubData' && (c.args[2] as Float32Array).length === CONTACT_SHADOW_MAX * CONTACT_SHADOW_FLOATS);
    expect(up).toHaveLength(1);
    const data = Array.from(up[0].args[2] as Float32Array);
    data.slice(0, 3).forEach((v, i) => expect(v).toBeCloseTo([3, 0.04, 4][i], 6)); // staged as f32
    data.slice(10, 13).forEach((v, i) => expect(v).toBeCloseTo([-6, 0.04, 2][i], 6));
  });
  it('off = today: a frame with no list, a null list and an empty list leave exactly the GL call log of a build with no contact-shadow pass at all, and none draws instanced', () => {
    // The baseline is the pre-V3 path: the same rig with the pass removed, so "the pass does something unconditional when empty" cannot hide inside all three logs at once.
    const full = (calls: ReturnType<typeof run>['calls']) => calls.map((c) => ({ name: c.name, args: c.args }));
    const baseline = (() => {
      const r = rig(); (r.a as { contactShadows: unknown }).contactShadows = null;
      const from = r.fake.log.length;
      r.a.beginFrame(frame([0, 0, 0])); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
      return full(r.fake.since(from));
    })();
    expect(baseline.length).toBeGreaterThan(0);
    const none = full(run({}).calls);
    const nul = full(run({ contactShadows: null }).calls);
    const empty = full(run({ contactShadows: { count: 0, data: new Float64Array(0) } }).calls);
    expect(none).toEqual(baseline);
    expect(nul).toEqual(baseline);
    expect(empty).toEqual(baseline);
    expect(none.map((c) => c.name)).not.toContain('drawElementsInstanced');
  });
  it('the frame input carries the record only while the host marked it active (the host clears it after the frame)', () => {
    const record = new ContactShadowRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), contactShadows: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    expect(b.build(true).contactShadows).toBeNull();
    record.push(0, 0, 0, 1, 0, 0, 0, 0, 1, 0.4); record.active = true;
    expect(b.build(true).contactShadows).toBe(record);
    new ContactShadowHost({ record }).endFrame();
    expect(b.build(true).contactShadows).toBeNull();
    expect(record.count).toBe(0);
  });
  it('the whole chain: the host hook on a real effects set, into the frame input, into acgl2 (Medium draws, High and Classic do not)', () => {
    const w = world(); w.add(2, 0, 3);
    const record = new ContactShadowRecord(); const host = new ContactShadowHost({ record });
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), contactShadows: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    const drawn = (effects: Readonly<GfxEffects>): number => {
      host.frame({ effects, env: w.env } as never);
      const f = { ...frame([0, 0, 0]), contactShadows: b.build(true).contactShadows, degradeDistance: 50 };
      const r = rig(); const from = r.fake.log.length;
      r.a.beginFrame(f); r.a.drawOpaque(TARGET);
      const n = r.fake.since(from).filter((c) => c.name === 'drawElementsInstanced').length;
      host.endFrame();
      return n;
    };
    expect(drawn(presetEffects('medium'))).toBe(1);
    expect(drawn(presetEffects('low'))).toBe(1);
    expect(drawn(presetEffects('high'))).toBe(0);
    expect(drawn(presetEffects('classic'))).toBe(0);
  });
});

describe('the installer and the feature list', () => {
  const hookOf = () => {
    const hooks: Array<{ id: string; before: (ctx: unknown) => void; after: () => void }> = [];
    installContactShadows({ pipeline: { addFrameHook: (h: never) => { hooks.push(h); } }, debugInfo: () => {} } as never);
    return hooks;
  };
  it('GFX_FEATURES carries the contact-shadow installer', () => {
    expect(GFX_FEATURES).toContain(installContactShadows);
  });
  it('the installed hook writes the shared record on Medium and Low, clears it after the frame, and writes nothing on High or Classic', () => {
    const hooks = hookOf();
    expect(hooks).toHaveLength(1); expect(hooks[0].id).toBe('contactShadows');
    const w = world(); w.add(3, 0, 4);
    for (const [preset, on] of [['medium', true], ['low', true], ['high', false], ['classic', false]] as const) {
      hooks[0].before({ effects: presetEffects(preset), env: w.env });
      expect(contactShadowRecord.active).toBe(on);
      expect(contactShadowRecord.count).toBe(on ? 1 : 0);
      hooks[0].after();
      expect(contactShadowRecord.active).toBe(false);
      expect(contactShadowRecord.count).toBe(0);
    }
  });
});
