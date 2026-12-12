/**
 * FROZEN values printed from the three.js portal tunnel (PortalSpaceRenderer's camera steps and PortalAnimClock) before the acgl2 viewport existed.
 * Printed at 1280x720; each camera case is (game FOV deg or undefined = the default, view-distance ratio, roll deg). Do not regenerate from acgl2.
 * Generator: `threeCamera` in tests/verify-acgl2-viewport-golden.ts (the three.js tunnel camera), run for the five keys 'd|null|0', 'd|1|33.5',
 * '110|2.5|180', 'd|120|301' and '90|1000|77'; the test asserts the table equals its live output bit for bit.
 */
export interface GoldenCamera { key: string; gameFov: number | undefined; ratio: number | null; roll: number; fov: number; near: number; view: number[]; proj: number[] }
export const GOLDEN_CAMERA: GoldenCamera[] = [
  { key: 'd|null|0', gameFov: undefined, ratio: null, roll: 0, fov: 53.64238410596027, near: 0.1,
    view: [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0.24, -0.88, -2.7, 1],
    proj: [-1.1125380534418101, 0, 0, 0, 0, 1.9778454283409959, 0, 0, 0, 0, -1.0002000200020003, -1, 0, 0, -0.20002000200020004, 0] },
  { key: 'd|1|33.5', gameFov: undefined, ratio: 1, roll: 33.5, fov: 53.64238410596026, near: 0.1,
    view: [-0.8338858220671678, 0.5519369853120579, 0, 0, 0.5519369853120579, 0.8338858220671681, 0, 0, 0, 0, -0.9999999999999996, 0, -0.2855719497784907, -0.866284399894002, -2.6999999999999993, 1],
    proj: [-1.1125380534418101, 0, 0, 0, 0, 1.9778454283409959, 0, 0, 0, 0, -1.0002000200020003, -1, 0, 0, -0.20002000200020004, 0] },
  { key: '110|2.5|180', gameFov: 110, ratio: 2.5, roll: 180, fov: 116.30952478400384, near: 0.1,
    view: [1, 1.2246467991473532e-16, 0, 0, 1.2246467991473532e-16, -1, 0, 0, 0, 0, -1, 0, -0.2400000000000001, 0.88, -2.7, 1],
    proj: [-0.34937993064811357, 0, 0, 0, 0, 0.6211198767077574, 0, 0, 0, 0, -1.0002000200020003, -1, 0, 0, -0.20002000200020004, 0] },
  { key: 'd|120|301', gameFov: undefined, ratio: 120, roll: 301, fov: 178.1114677395762, near: 0.004120511309043722,
    view: [-0.515038074910054, -0.8571673007021123, 0, 0, -0.8571673007021123, 0.5150380749100543, 0, 0, 0, 0, -1, 0, 0.8779163625962718, -0.24751335375234082, -2.7, 1],
    proj: [-0.009271150445348375, 0, 0, 0, 0, 0.01648204523617489, 0, 0, 0, 0, -1.0000082410565754, -1, 0, 0, -0.008241056575454262, 0] },
  { key: '90|1000|77', gameFov: 90, ratio: 1000, roll: 77, fov: 179, near: 0.002181716947689688,
    view: [-0.22495105434386473, 0.9743700647852351, 0, 0, 0.9743700647852351, 0.22495105434386506, 0, 0, 0, 0, -0.9999999999999996, 0, -0.8034574039684794, -0.43180574337105765, -2.699999999999999, 1],
    proj: [-0.004908863132301797, 0, 0, 0, 0, 0.008726867790758751, 0, 0, 0, 0, -1.0000043634434153, -1, 0, 0, -0.004363443415177825, 0] },
];
/** `PortalAnimClock.frame` at the given seconds after start (120 frames, 40 fps, looped). */
export const GOLDEN_FRAMES: Record<string, number> = {"0": 0, "1": 40, "3": 0, "0.0249": 0, "0.025": 1, "2.999": 119, "3.025": 1, "61.3": 52};
