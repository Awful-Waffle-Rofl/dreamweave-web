/**
 * The near sun-shadow cascade's fit, three-free (packages/world-geom/src/shadowFit.ts and records/shadow.ts), pinned against the OLD three code.
 *
 * GOLDEN is what the host's old gfx/shadows/{cascade,pass}.ts produced (fitCascade on a three PerspectiveCamera, three's DirectionalLightShadow.matrix after updateMatrices, the
 * quantized sun key, shadowStrength), computed from origin/acgl2 at af58efe9 BEFORE that code was deleted, for five camera poses and suns. The fit now reads the FrameInput's view and
 * projection instead; this test builds those two matrices by hand from the same pose (yaw then pitch, f64 here: the real projection is f32, which moves the radius by about 1e-7 relative,
 * a constant per lens that the texel snap does not see).
 */
import { describe, it, expect } from 'vitest';
import {
  NearCascadeFit, quantizeSunDir, readProjLens, SH_AIM_Y_FADE, SH_DEPTH_BIAS_M, SH_LEGACY_FIT, SH_NEAR_SPLIT_M, SH_NORMAL_OFFSET_TEXELS, SH_PULLBACK_M, SH_STRENGTH, SH_STRENGTH_FLOOR,
  SH_SUN_KEY_HYSTERESIS_DEG, SH_SUN_STEP_DEG, SH_SUN_Y_FADE, shadowsActive, shadowStrength, sliceSphere,
} from '@ac/world-geom/shadowFit.js';
import { ShadowRecord } from '@ac/world-geom/records/shadow.js';

interface Pose {
  fov: number; aspect: number; near: number; far: number; pos: number[]; yaw: number; pitch: number; sun: number[];
  key: number; sunQ: number[]; centerDepth: number; radius: number; texel: number; depthRange: number; center: number[]; eye: number[]; map: number[];
}

const GOLDEN: Pose[] = [
  { fov: 60, aspect: 1.6, near: 0.1, far: 4000, pos: [43210.5, 12.25, 9876.75], yaw: 0.7, pitch: -0.2, sun: [0.3, 0.8, 0.2],
    key: 2199496163591, sunQ: [0.3415002451478741, 0.9117620435770886, 0.2281831686520132], centerDepth: 18, radius: 19.60816156604183, texel: 0.019148595279337724, depthRange: 189.21632313208366,
    center: [43199.14120433729, 8.66956126484547, 9863.265867402875], eye: [43257.062433091174, 163.3118452616528, 9901.967595138258],
    map: [-0.023879539253004588, -0.0020408874765232847, -0.001804813873851068, 0, 0.008944075448595703, -0.00544890893270078, -0.00481862256112348, 0, -1.5570625055470167e-17, 0.024826861467315265, -0.0012059380759276857, 0, 1031.9980468750014, -156.16210937499875, 90.79904431294061, 1] },
  { fov: 90, aspect: 1.8, near: 0.2, far: 300, pos: [100.3, 20, -40.1], yaw: -2.1, pitch: 0.1, sun: [0.7, 0.3, -0.6],
    key: 2200119017544, sunQ: [0.7231890486136179, 0.3090169943749474, -0.6176617983595909], centerDepth: 18, radius: 37.0642685075532, texel: 0.03619557471440742, depthRange: 224.12853701510642,
    center: [115.77023327590888, 21.796413183559793, -31.046650283851413], eye: [251.05306364748864, 79.60245119271201, -146.58910277904812],
    map: [-0.008761107051092005, -0.003169877289587083, -0.003226670990873753, 0, 0, 0.012829829841392132, -0.0013787489914955338, 0, -0.010257938389436587, 0.0027073309683256093, 0.002755837371650536, 0, 1.1958007812499996, 0.6713867187499999, 1.32379316465908, 1] },
  { fov: 45, aspect: 1, near: 1, far: 50, pos: [-7.7, 3.3, 1.9], yaw: 3, pitch: -0.5, sun: [0, 1, 0],
    key: 2199024304488, sunQ: [0, 1, 6.123233995736766e-17], centerDepth: 12.75988462982239, radius: 11.774465264174015, texel: 0.011498501234544937, depthRange: 173.54893052834802,
    center: [-9.279290496277763, -2.8174145611800903, 12.981807893801234], eye: [-9.279290496277763, 158.9570507029939, 12.981807893801244],
    map: [-0.042464773455261895, 0, 0, 0, 0, -9.429073845104584e-18, -0.0057620637416527145, 0, 0, 0.042464773455261895, -1.2794351670681247e-18, 0, 0.10595703125000006, -0.05126953124999889, 0.9159206583357733, 1] },
  { fov: 75, aspect: 2.2, near: 0.1, far: 4000, pos: [255.123, 80.5, 255.987], yaw: 0, pitch: 0, sun: [-0.5, 0.6, 0.62],
    key: 2198697148564, sunQ: [-0.5025976114892486, 0.6018150231520483, 0.6206563613093817], centerDepth: 18, radius: 33.37793018110666, texel: 0.032595634942486976, depthRange: 216.75586036221333,
    center: [255.1128802951252, 80.50207323554409, 237.97679492648294], eye: [162.9475705862588, 190.8616665330615, 351.7914738171345],
    map: [0.011641614043174984, 0.005673426477536553, 0.002318726749299302, 0, -8.31554726881769e-19, 0.011963526583493103, -0.002776464830738029, 0, 0.009427193172781869, -0.007006098224920564, -0.0028633890694914742, 0, -4.713378906249999, -0.24316406249999978, 1.1594056748816794, 1] },
  { fov: 60, aspect: 1.5, near: 0.1, far: 12, pos: [5, 5, 5], yaw: 1.2, pitch: 0.3, sun: [0.05, 0.99, 0.1],
    key: 2199246602574, sunQ: [0.050511026420242224, 0.9935718556765875, 0.10130944584467928], centerDepth: 12, radius: 12.489995996796797, texel: 0.012197261715621872, depthRange: 174.9799919935936,
    center: [-5.684280446750597, 8.545591684065947, 0.8519749869115167], eye: [2.5232560340686607, 169.99107853548463, 17.313746436651158],
    map: [-0.03998040743062848, -0.0002059131432703211, -0.0002886674404585156, 0, 0.002032516726880662, -0.004050392921441477, -0.005678202658238574, 0, 9.722232364967832e-19, 0.03982607210764662, -0.0005789773144371204, 0, 0.25537109375000006, 0.4995117187500014, 0.9759964422927448, 1] },
  // Low suns (y 0.12 and 0.06: the dusk band where shadowStrength fades), computed from the old cascade.ts the same way as the poses above (a scratch generator on the pre-C7 head; the test imports no three).
  { fov: 60, aspect: 1.6, near: 0.1, far: 4000, pos: [1234.5, 15.5, -678.25], yaw: 0.4, pitch: -0.1, sun: [0.9, 0.12, 0.4],
    key: 2199577952284, sunQ: [0.9067360283325738, 0.12186934340514748, 0.40370488981639546], centerDepth: 18, radius: 19.60816156604183, texel: 0.019148595279337724, depthRange: 189.21632313208366,
    center: [1227.524310268032, 13.709029521219833, -694.7454462009331], eye: [1381.3141410592143, 34.379064807427525, -626.2738020239527],
    map: [0.010371615964757308, -0.0028389501157127803, -0.004792060290166514, 0, -1.7693892108488822e-19, 0.02530951584365389, -0.000644074154850138, 0, -0.023295030861656966, -0.001263982027675318, -0.00213356270291008, 0, -28.415527343750004, 2.759765624999999, 5.305288884917713, 0.9999999999999998] },
  { fov: 75, aspect: 1.8, near: 0.1, far: 4000, pos: [-310.7, 9.2, 4500.1], yaw: -1.3, pitch: 0.05, sun: [-0.6, 0.06, 0.78],
    key: 2198709731342, sunQ: [-0.607625966230627, 0.06104853953485687, 0.7918735763889068], centerDepth: 18, radius: 28.440413515544236, texel: 0.027773841323773668, depthRange: 206.88082703108847,
    center: [-293.3747067849895, 10.090295937083852, 4495.293999455782], eye: [-401.7997354619647, 20.983822576203764, 4636.596247878651],
    map: [0.013947640737671142, 0.0006533659601296353, 0.0029370820628985463, 0, -1.829850478470033e-19, 0.017547824996924394, -0.00029509036874491483, 0, 0.010702401156649832, -0.0008514830969916966, -0.003827679866486179, 0, -43.51855468749996, 4.34228515625, 18.93371702687488, 1] },
];

/** Old shadowStrength(sunY, intensity) outputs: [sunY, intensity, strength]. */
const GOLDEN_STRENGTH: Array<[number, number, number]> = [[-0.3, 1, 0], [0.02, 1, 0], [0.05, 1, 0.09733272644515248], [0.08, 1, 0.31854346836595354], [0.15, 1, 0.72], [0.9, 1, 0.72], [0.9, 0.375, 0.36], [0.9, 0, 0]];

/** The FrameInput's matrices for a camera at `pos` turned `yaw` about +Y and then `pitch` about its own X (three's Euler YXZ): the view carries the mirror (row 0 negated), the projection is plain. */
function matrices(p: Pick<Pose, 'fov' | 'aspect' | 'near' | 'far' | 'pos' | 'yaw' | 'pitch'>): { view: Float64Array; proj: Float64Array } {
  const cy = Math.cos(p.yaw), sy = Math.sin(p.yaw), cp = Math.cos(p.pitch), sp = Math.sin(p.pitch);
  // R = Ry(yaw) * Rx(pitch), row-major R[r][c].
  const R = [[cy, sy * sp, sy * cp], [0, cp, -sp], [-sy, cy * sp, cy * cp]];
  const view = new Float64Array(16);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) view[c * 4 + r] = R[c][r]; // R^T
    view[12 + r] = -(R[0][r] * p.pos[0] + R[1][r] * p.pos[1] + R[2][r] * p.pos[2]);
  }
  view[15] = 1;
  for (const i of [0, 4, 8, 12]) view[i] = -view[i]; // the CORE.18 mirror: row 0
  const t = Math.tan((p.fov * Math.PI) / 360), n = p.near, f = p.far;
  const proj = new Float64Array(16);
  proj[0] = 1 / (p.aspect * t); proj[5] = 1 / t; proj[10] = -(f + n) / (f - n); proj[11] = -1; proj[14] = (-2 * f * n) / (f - n);
  return { view, proj };
}

const near = (a: ArrayLike<number>, b: ArrayLike<number>, tol: number): void => {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - b[i]), `element ${i}: ${a[i]} vs ${b[i]}`).toBeLessThan(tol);
};

describe('near cascade fit: the golden values of the old three code', () => {
  GOLDEN.forEach((g, i) => {
    it(`pose ${i}: sun key, basis-snapped centre, eye, radius, texel and the map matrix equal the old DirectionalLightShadow.matrix`, () => {
      const { view, proj } = matrices(g);
      const fit = new NearCascadeFit(SH_LEGACY_FIT);
      expect(fit.fit(view, proj, g.pos, g.sun)).toBe(true);
      expect(fit.sunKey).toBe(g.key);
      near(fit.sunQ, g.sunQ, 1e-12);
      expect(fit.centerDepth).toBeCloseTo(g.centerDepth, 9);
      expect(fit.radius).toBeCloseTo(g.radius, 9);
      expect(fit.texel).toBeCloseTo(g.texel, 12);
      expect(fit.depthRange).toBeCloseTo(g.depthRange, 9);
      near(fit.center, g.center, 1e-8);
      near(fit.eye, g.eye, 1e-8);
      near(fit.map, g.map, 1e-9);
    });
  });

  it('shadowStrength equals the old values (night, the dusk band, full sun, a weak sun, no sun)', () => {
    for (const [y, intensity, want] of GOLDEN_STRENGTH) expect([y, intensity, shadowStrength(y, intensity)]).toEqual([y, intensity, want]);
  });
});

/** `v` (unit) turned by `deg` about the axis `v x up`, so the angle between the two is exactly `deg`. */
function turned(v: ArrayLike<number>, deg: number): number[] {
  const up = [0, 1, 0];
  let ax = [v[1] * up[2] - v[2] * up[1], v[2] * up[0] - v[0] * up[2], v[0] * up[1] - v[1] * up[0]];
  const al = Math.hypot(ax[0], ax[1], ax[2]); ax = ax.map((c) => c / al);
  const c = Math.cos((deg * Math.PI) / 180), sn = Math.sin((deg * Math.PI) / 180);
  const d = ax[0] * v[0] + ax[1] * v[1] + ax[2] * v[2];
  const cr = [ax[1] * v[2] - ax[2] * v[1], ax[2] * v[0] - ax[0] * v[2], ax[0] * v[1] - ax[1] * v[0]];
  return [0, 1, 2].map((i) => v[i] * c + cr[i] * sn + ax[i] * d * (1 - c));
}

describe('near cascade fit: the sun key holds until the sun leaves the held direction by SH_SUN_KEY_HYSTERESIS_DEG', () => {
  const pose = { fov: 60, aspect: 1.6, near: 0.1, far: 4000, pos: [100, 12, -40], yaw: 0.7, pitch: -0.2 };
  const { view, proj } = matrices(pose);

  it('a sun that moves less than the threshold from the held direction keeps the key, the sun direction and the whole map; one that moves more requantizes', () => {
    expect(SH_SUN_KEY_HYSTERESIS_DEG).toBe(0.4);
    const fit = new NearCascadeFit({ sunStepDeg: -1 }); // the earlier stepped rule (shadowSunStep -1); the shipped one is in verify-acgl2-shadow-soft.ts
    const sun0 = [0.3, 0.8, 0.2]; const n0 = Math.hypot(sun0[0], sun0[1], sun0[2]);
    fit.fit(view, proj, pose.pos, sun0.map((c) => c / n0));
    const key = fit.sunKey, q = Array.from(fit.sunQ), map = Array.from(fit.map);
    expect(fit.sunKeyChanges).toBe(1);
    // Inside the threshold, on either side of the held direction: nothing changes (0.3 deg, then back through 0.39 deg the other way).
    for (const deg of [0.3, -0.3, 0.39, -0.39]) {
      fit.fit(view, proj, pose.pos, turned(q, deg));
      expect(fit.sunKey).toBe(key);
      expect(fit.sunKeyChanges).toBe(1);
      expect(Array.from(fit.sunQ)).toEqual(q);
      expect(Array.from(fit.map)).toEqual(map);
    }
    // Beyond it (0.5 deg): the key moves, the held direction is the new quantization, and the map follows.
    fit.fit(view, proj, pose.pos, turned(q, 0.5));
    expect(fit.sunKey).not.toBe(key);
    expect(fit.sunKeyChanges).toBe(2);
    expect(Math.max(...Array.from(fit.sunQ).map((v, i) => Math.abs(v - q[i])))).toBeGreaterThan(1e-4);
    expect(Math.max(...Array.from(fit.map).map((v, i) => Math.abs(v - map[i])))).toBeGreaterThan(1e-6);
  });
});

describe('near cascade fit: invariants', () => {
  it('the slice sphere holds every corner of the slice, and its radius depends only on the lens', () => {
    for (const [fov, aspect, n, f] of [[90, 2, 0.1, 18], [60, 1.6, 16, 120], [40, 1, 1, 2]] as const) {
      const t = Math.tan((fov * Math.PI) / 360);
      const s = sliceSphere(t * t * (1 + aspect * aspect), n, f, { centerDepth: 0, radius: 0 });
      for (const z of [n, f]) for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
        const d = Math.hypot(sx * z * t * aspect, sy * z * t, z - s.centerDepth);
        expect(d).toBeLessThanOrEqual(s.radius + 1e-9);
      }
    }
  });

  it('the radius does not change as the camera turns or moves', () => {
    const fit = new NearCascadeFit();
    const radii = new Set<number>();
    for (let i = 0; i < 12; i++) {
      const pose = { fov: 90, aspect: 1.8, near: 0.1, far: 4000, pos: [100 + i * 3.7, 20, -40 + i], yaw: i * 0.53, pitch: i * 0.1 - 0.5 };
      const { view, proj } = matrices(pose);
      fit.fit(view, proj, pose.pos, [0.3, 0.8, 0.2]);
      radii.add(fit.radius);
    }
    expect(radii.size).toBe(1);
  });

  it('the snapped centre moves only in whole texels, and a fixed world point keeps its fractional texel position as the camera moves', () => {
    const fit = new NearCascadeFit();
    const world = [43210.123, 12.5, 9876.54];
    const fracs: Array<[number, number]> = [];
    for (let i = 0; i < 8; i++) {
      const pose = { fov: 90, aspect: 1.8, near: 0.1, far: 4000, pos: [43200 + i * 0.137, 10 + i * 0.05, 9870 - i * 0.311], yaw: i * 0.29, pitch: -0.2 };
      const { view, proj } = matrices(pose);
      fit.fit(view, proj, pose.pos, [0.4, 0.7, -0.3]);
      const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      for (const axis of [fit.r, fit.u]) {
        const q = (dot(fit.center, axis) - dot(fit.anchor, axis)) / fit.texel; // whole texels of the grid, which is anchored at a world point near the view
        expect(Math.abs(q - Math.round(q))).toBeLessThan(1e-6);
      }
      const tx = (dot(world, fit.r) - (dot(fit.center, fit.r) - fit.radius)) / fit.texel;
      const ty = (dot(world, fit.u) - (dot(fit.center, fit.u) - fit.radius)) / fit.texel;
      fracs.push([tx - Math.floor(tx), ty - Math.floor(ty)]);
    }
    for (const fr of fracs) {
      expect(Math.abs(fr[0] - fracs[0][0])).toBeLessThan(1e-5);
      expect(Math.abs(fr[1] - fracs[0][1])).toBeLessThan(1e-5);
    }
  });

  it('the light basis is orthonormal with z toward the quantized sun', () => {
    for (const sun of [[0.1, 0.99, 0.05], [0.7, 0.3, -0.6], [0, 1, 0]]) {
      const fit = new NearCascadeFit();
      const pose = { fov: 60, aspect: 1.6, near: 0.1, far: 4000, pos: [0, 2, 0], yaw: 0, pitch: 0 };
      const { view, proj } = matrices(pose);
      fit.fit(view, proj, pose.pos, sun);
      const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      expect(dot(fit.r, fit.u)).toBeCloseTo(0, 12);
      expect(dot(fit.z, fit.u)).toBeCloseTo(0, 12);
      expect(dot(fit.r, fit.z)).toBeCloseTo(0, 12);
      near(fit.z, fit.sunQ, 1e-12);
    }
  });

  it('the map sends a point on the cascade centre to the middle of the map in x and y, and the eye to depth 0', () => {
    const fit = new NearCascadeFit();
    const pose = { fov: 60, aspect: 1.6, near: 0.1, far: 4000, pos: [500, 30, -200], yaw: 1, pitch: -0.3 };
    const { view, proj } = matrices(pose);
    fit.fit(view, proj, pose.pos, [0.3, 0.8, 0.2]);
    const apply = (p: ArrayLike<number>): number[] => [0, 1, 2].map((r) => fit.map[r] * p[0] + fit.map[4 + r] * p[1] + fit.map[8 + r] * p[2] + fit.map[12 + r]);
    near(apply(fit.center).slice(0, 2), [0.5, 0.5], 1e-9);
    expect(apply(fit.eye)[2]).toBeCloseTo(0, 9);
    const far = apply([fit.eye[0] - fit.z[0] * fit.depthRange, fit.eye[1] - fit.z[1] * fit.depthRange, fit.eye[2] - fit.z[2] * fit.depthRange]);
    expect(far[2]).toBeCloseTo(1, 9);
  });

  it('the sun is quantized to SH_SUN_STEP_DEG: a sub-step move keeps the key and the direction; a zero vector is -1 and straight up', () => {
    const a = [0, 0, 0], b = [0, 0, 0];
    const n = (v: number[]): number[] => { const l = Math.hypot(v[0], v[1], v[2]); return v.map((x) => x / l); };
    const d = n([0.3, 0.8, 0.2]);
    const k1 = quantizeSunDir(d[0], d[1], d[2], SH_SUN_STEP_DEG, a);
    const rot = (v: number[], deg: number): number[] => { const t = (deg * Math.PI) / 180; return [v[0] * Math.cos(t) + v[2] * Math.sin(t), v[1], -v[0] * Math.sin(t) + v[2] * Math.cos(t)]; };
    const d2 = rot(d, SH_SUN_STEP_DEG / 10);
    expect(quantizeSunDir(d2[0], d2[1], d2[2], SH_SUN_STEP_DEG, b)).toBe(k1);
    expect(b).toEqual(a);
    const d3 = rot(d, SH_SUN_STEP_DEG * 3);
    expect(quantizeSunDir(d3[0], d3[1], d3[2], SH_SUN_STEP_DEG, b)).not.toBe(k1);
    expect(Math.hypot(a[0], a[1], a[2])).toBeCloseTo(1, 12);
    expect([quantizeSunDir(0, 0, 0, SH_SUN_STEP_DEG, b), b]).toEqual([-1, [0, 1, 0]]);
  });

  it('a lens that is not a perspective projection fits nothing (the sun key still updates); an infinite far plane reads as Infinity', () => {
    const fit = new NearCascadeFit();
    const flat = new Float64Array(16); // all zero
    expect(fit.fit(flat, flat, [0, 0, 0], [0, 1, 0])).toBe(false);
    expect(Number.isNaN(fit.sunKey)).toBe(false);
    const { proj } = matrices({ fov: 60, aspect: 1.6, near: 0.1, far: 4000, pos: [0, 0, 0], yaw: 0, pitch: 0 });
    const inf = Float64Array.from(proj); inf[10] = -1; inf[14] = -0.2; // the infinite-far projection
    const lens = { k2: 0, near: 0, far: 0 };
    expect(readProjLens(inf, lens)).toBe(true);
    expect([lens.near, lens.far]).toEqual([0.1, Infinity]);
  });

  it('a lens whose far plane is inside the near split clamps the sphere to it', () => {
    const fit = new NearCascadeFit();
    const pose = { fov: 60, aspect: 1.5, near: 0.1, far: 12, pos: [5, 5, 5], yaw: 1.2, pitch: 0.3 };
    const { view, proj } = matrices(pose);
    fit.fit(view, proj, pose.pos, [0.05, 0.99, 0.1]);
    expect(fit.centerDepth).toBeLessThanOrEqual(12 + 1e-9);
    expect(SH_NEAR_SPLIT_M).toBe(18);
  });
});

describe('near cascade fit: gating and strength (truth table)', () => {
  it('strength: 0 at night, full by day, faded at dusk and with a weak sun', () => {
    expect(shadowStrength(-0.3, 1)).toBe(0);
    expect(shadowStrength(0.02, 1)).toBe(0);
    expect(shadowStrength(0.9, 1)).toBeCloseTo(SH_STRENGTH, 12);
    expect(shadowStrength(0.9, 0.75)).toBeCloseTo(SH_STRENGTH, 12);
    expect(shadowStrength(0.9, 0.375)).toBeCloseTo(SH_STRENGTH / 2, 12);
    expect(shadowStrength(0.9, 0)).toBe(0);
    expect(SH_SUN_Y_FADE).toEqual([0.02, 0.15]); // retail's band
    expect(shadowStrength(0.15, 1)).toBeCloseTo(SH_STRENGTH, 12);
    const dusk = shadowStrength(0.08, 1);
    expect(dusk).toBeGreaterThan(0);
    expect(dusk).toBeLessThan(SH_STRENGTH);
  });

  it('strength with the aimed band: sin 5 deg .. sin 15 deg of the disc elevation', () => {
    const sin = (d: number): number => Math.sin((d * Math.PI) / 180);
    expect(SH_AIM_Y_FADE).toEqual([sin(5), sin(15)]);
    expect(shadowStrength(sin(5), 1, SH_AIM_Y_FADE)).toBe(0);
    expect(shadowStrength(sin(15), 1, SH_AIM_Y_FADE)).toBeCloseTo(SH_STRENGTH, 12);
    const dusk = shadowStrength(sin(10), 1, SH_AIM_Y_FADE);
    expect(dusk).toBeGreaterThan(0);
    expect(dusk).toBeLessThan(SH_STRENGTH);
    expect([shadowStrength(sin(4), 1) > 0, shadowStrength(sin(4), 1, SH_AIM_Y_FADE)]).toEqual([true, 0]); // at 4 deg retail's band already casts and the aimed band does not
  });

  it('a strength below SH_STRENGTH_FLOOR counts as off', () => {
    const [y0, y1] = SH_SUN_Y_FADE;
    let y = y0;
    while (SH_STRENGTH * ((t) => t * t * (3 - 2 * t))((y - y0) / (y1 - y0)) < SH_STRENGTH_FLOOR * 0.9) y += 0.0005;
    expect(shadowStrength(y, 1)).toBe(0);
    expect(shadowStrength(y + 0.03, 1)).toBeGreaterThanOrEqual(SH_STRENGTH_FLOOR);
  });

  it('active = effect on, outdoors, strength above 0', () => {
    const rows: Array<[boolean, boolean, number, boolean]> = [[true, false, 0.5, true], [false, false, 0.5, false], [true, true, 0.5, false], [true, false, 0, false]];
    for (const [on, sealed, s, want] of rows) expect([on, sealed, s, shadowsActive(on, sealed, s)]).toEqual([on, sealed, s, want]);
  });
});

describe('near cascade fit: what the record carries', () => {
  it('publishVolume and publishMap write the record the install and the offscreen net read: the near volume, then the map and the receiver state', () => {
    const rec = new ShadowRecord();
    const fit = new NearCascadeFit(SH_LEGACY_FIT);
    const g = GOLDEN[0];
    const { view, proj } = matrices(g);
    fit.fit(view, proj, g.pos, g.sun);
    fit.publishVolume(rec);
    expect([rec.volumeValid, rec.valid]).toEqual([true, false]);
    near([rec.cx, rec.cy, rec.cz], g.center, 1e-8);
    near([rec.sx, rec.sy, rec.sz], [fit.z[0], fit.z[1], fit.z[2]], 1e-15); // the volume's sun is the basis z (the quantized sun)
    expect([rec.radius, rec.centerDepth, rec.pullback, rec.texel]).toEqual([fit.radius, fit.centerDepth, SH_PULLBACK_M, fit.texel]);
    fit.publishMap(rec, 0.5);
    expect(rec.valid).toBe(true);
    near(rec.map, g.map, 1e-9);
    near([rec.sx, rec.sy, rec.sz], g.sunQ, 1e-12);
    expect([rec.strength, rec.size]).toEqual([0.5, 2048]);
    expect(rec.offset).toBeCloseTo(g.texel * SH_NORMAL_OFFSET_TEXELS, 12);
    expect(rec.bias).toBeCloseTo(SH_DEPTH_BIAS_M / g.depthRange, 15);
    rec.invalidate();
    expect([rec.valid, rec.volumeValid]).toEqual([false, true]); // the volume outlives the frame
    rec.takeover = () => true; rec.onFit = () => {}; rec.drawn = true;
    rec.reset();
    expect([rec.valid, rec.volumeValid, rec.drawn, rec.size, rec.takeover !== null, rec.onFit !== null]).toEqual([false, false, false, 0, true, true]); // the install hooks are left alone
  });
});
