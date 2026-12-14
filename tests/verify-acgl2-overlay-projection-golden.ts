/**
 * The screen-space overlays' projection is three-free (world-geom cameraMatrices): the combat head anchor (combat/headAnchor.projectToScreen, which hung floating numbers over a
 * creature) and the quest direction marker (QuestDirectionMarker.place, via worldToViewInto + placeDirection) project world points the way the three camera did.
 *
 * GOLDEN: every expected value below was computed from the PRE-CHANGE code (origin/acgl2 317da8e4: `Vector3.project(camera)` in projectToScreen, and
 * `Vector3.applyMatrix4(camera.matrixWorldInverse)` plus placeDirection in QuestDirectionMarker.place) on a real three PerspectiveCamera, three cameras (plain at the origin; a
 * mirrored one far from the origin with a yaw; a mirrored, pitched, north-facing wide one) and nine world points each (ahead, off to the sides, behind, far, fractional). The
 * viewport is 1000 x 800 for the head anchor and 1024 x 768 for the quest marker. The three-free matrices repeat three's arithmetic operation for operation, so equality is exact.
 */
import { describe, expect, it } from 'vitest';
import { cameraProjectionInto, cameraViewMatrixInto, worldToViewInto } from '@ac/world-geom/cameraMatrices.js';
import { projectToScreen, type ScreenPoint } from '../packages/renderer/src/dreamweave/combat/headAnchor.js';
import { QUEST_DIRECTION_EDGE_INSET, QUEST_DIRECTION_LIFT, makePlacement, placeDirection } from '../packages/renderer/src/dreamweave/quests/questDirectionMath.js';

/** Field-wise `===`: JSON dropped the sign of zero in the golden, and -0 === +0 is the comparison a screen position needs. */
function expectSame(actual: object, expected: object): void {
  const a = actual as Record<string, unknown>, e = expected as Record<string, unknown>;
  for (const k of Object.keys(e)) expect(a[k] === e[k], `${k}: ${String(a[k])} vs ${String(e[k])}`).toBe(true);
}

interface Row {
  world: number[]; ok: boolean; ndc: { x: number; y: number; z: number }; screen: { x: number; y: number } | null;
  view: { x: number; y: number; z: number }; place: { kind: string; x: number; y: number; angle: number };
}
const CAMERAS: Array<{
  name: string; fovDeg: number; aspect: number; near: number; far: number; mirror: boolean;
  position: { x: number; y: number; z: number }; quat: { x: number; y: number; z: number; w: number }; rows: Row[];
}> = [
  {
    name: 'origin-plain', fovDeg: 60, aspect: 1.25, near: 0.1, far: 1000, mirror: false,
    position: { x: 0, y: 0, z: 0 }, quat: { x: 0, y: 0, z: 0, w: 1 },
    rows: [
      { world: [0, 0, -10], ok: true, ndc: { x: 0, y: 0, z: 0.9801980198019804 }, screen: { x: 500, y: 400 }, view: { x: 0, y: 2, z: -10 }, place: { kind: 'inview', x: 512, y: 250.9784979787102, angle: 0 } },
      { world: [3, 1, -10], ok: true, ndc: { x: 0.4156921938165306, y: 0.17320508075688776, z: 0.9801980198019804 }, screen: { x: 707.8460969082653, y: 330.7179676972449 }, view: { x: 3, y: 3, z: -10 }, place: { kind: 'inview', x: 724.8344032340636, y: 184.4677469680653, angle: 0 } },
      { world: [-3, 1.5, -10], ok: true, ndc: { x: -0.4156921938165306, y: 0.2598076211353316, z: 0.9801980198019804 }, screen: { x: 292.1539030917347, y: 296.07695154586736 }, view: { x: -3, y: 3.5, z: -10 }, place: { kind: 'inview', x: 299.16559676593636, y: 151.21237146274285, angle: 0 } },
      { world: [12, -2, -25], ok: true, ndc: { x: 0.665107510106449, y: -0.13856406460551018, z: 0.9921992199219922 }, screen: { x: 832.5537550532244, y: 455.42562584220406 }, view: { x: 12, y: 0, z: -25 }, place: { kind: 'inview', x: 852.5350451745019, y: 384, angle: 0 } },
      { world: [9, 0, -4], ok: false, ndc: { x: 3.1176914536239795, y: 0, z: 0.9501950195019503 }, screen: null, view: { x: 9, y: 2, z: -4 }, place: { kind: 'edge', x: 976, y: 287.3333333333333, angle: -0.20539538918976738 } },
      { world: [0, 0, 10], ok: false, ndc: { x: 0, y: 0, z: 1.0202020202020203 }, screen: null, view: { x: 0, y: 2, z: 10 }, place: { kind: 'edge', x: 512, y: 48, angle: -1.5707963267948966 } },
      { world: [5, 1, 6], ok: false, ndc: { x: -1.1547005383792517, y: -0.28867513459481287, z: 1.0335366870020335 }, screen: null, view: { x: 5, y: 3, z: 6 }, place: { kind: 'edge', x: 976, y: 123.00000000000006, angle: -0.5123894603107376 } },
      { world: [-50, 20, -60], ok: false, ndc: { x: -1.1547005383792517, y: 0.5773502691896258, z: 0.9968663533019969 }, screen: null, view: { x: -50, y: 22, z: -60 }, place: { kind: 'edge', x: 47.99999999999994, y: 192.6, angle: -2.750357074462619 } },
      { world: [0.123456789, 0.987654321, -10], ok: true, ndc: { x: 0.01710667448698484, y: 0.17106674642869413, z: 0.9801980198019804 }, screen: { x: 508.55333724349236, y: 331.57330142852237 }, view: { x: 0.123456789, y: 2.987654321, z: -10 }, place: { kind: 'inview', x: 520.7586173373362, y: 185.28886735009166, angle: 0 } },
    ],
  },
  {
    name: 'far-mirrored-yaw', fovDeg: 90, aspect: 1.3333333333333333, near: 0.1, far: 2000, mirror: true,
    position: { x: 5000.5, y: 83.2, z: -3121.7 }, quat: { x: 0, y: 0.34289780745545134, z: 0, w: 0.9393727128473789 },
    rows: [
      { world: [4994.057823127623, 83.2, -3129.3484218728445], ok: true, ndc: { x: 6.821210263297273e-14, y: 0, z: 0.9800990049502465 }, screen: { x: 500.0000000000341, y: 400 }, view: { x: -9.094947017729282e-13, y: 2, z: -9.999999999999545 }, place: { kind: 'inview', x: 512.0000000000349, y: 307.1999999999965, angle: 0 } },
      { world: [4996.352349689477, 84.2, -3131.2810749345576], ok: true, ndc: { x: -0.2250000000000001, y: 0.10000000000000003, z: 0.9800990049502474 }, screen: { x: 387.49999999999994, y: 359.99999999999994 }, view: { x: 3, y: 3, z: -10 }, place: { kind: 'inview', x: 396.79999999999995, y: 268.79999999999995, angle: 0 } },
      { world: [4991.763296565769, 84.7, -3127.4157688111313], ok: true, ndc: { x: 0.22500000000007853, y: 0.15000000000000685, z: 0.9800990049502465 }, screen: { x: 612.5000000000392, y: 339.99999999999727 }, view: { x: -3.0000000000009095, y: 3.5, z: -9.999999999999545 }, place: { kind: 'inview', x: 627.2000000000402, y: 249.59999999999388, angle: 0 } },
      { world: [4993.572664066472, 81.2, -3148.551666928964], ok: true, ndc: { x: -0.35999999999997934, y: -0.08000000000000147, z: 0.9920996049802489 }, screen: { x: 320.00000000001035, y: 432.00000000000057 }, view: { x: 11.99999999999909, y: 0, z: -24.999999999999545 }, place: { kind: 'inview', x: 327.6800000000106, y: 384, angle: 0 } },
      { world: [5004.8067089366095, 83.2, -3130.5573279342766], ok: false, ndc: { x: -1.6874999999998512, y: 0, z: 0.950097504875238 }, screen: null, view: { x: 8.999999999998181, y: 2, z: -3.9999999999995453 }, place: { kind: 'edge', x: 48, y: 280.88888888886805, angle: -2.9229237077158086 } },
      { world: [5006.942176872377, 83.2, -3114.051578127155], ok: false, ndc: { x: 0, y: 0, z: 1.0201010050502526 }, screen: null, view: { x: 0, y: 2, z: 10 }, place: { kind: 'edge', x: 512, y: 48, angle: -1.5707963267948966 } },
      { world: [5008.189517059849, 84.2, -3120.3320353124814], ok: false, ndc: { x: 0.6249999999999527, y: -0.16666666666665406, z: 1.033435005083585 }, screen: null, view: { x: 5, y: 3, z: 6.000000000000455 }, place: { kind: 'edge', x: 48, y: 105.59999999999997, angle: -2.601173153319209 } },
      { world: [4923.6048294015145, 103.2, -3135.379646875185], ok: true, ndc: { x: 0.6250000000000049, y: 0.33333333333333587, z: 0.9967665049919161 }, screen: { x: 812.5000000000024, y: 266.6666666666656 }, view: { x: -50, y: 22, z: -59.999999999999545 }, place: { kind: 'inview', x: 832.0000000000025, y: 243.1999999999989, angle: 0 } },
      { world: [4994.152248088157, 84.187654321, -3129.4279549199277], ok: true, ndc: { x: -0.009259259174905313, y: 0.0987654320999994, z: 0.9800990049502474 }, screen: { x: 495.37037041254735, y: 360.49382716000025 }, view: { x: 0.12345678899873747, y: 2.9876543209999937, z: -10 }, place: { kind: 'inview', x: 507.25925930244847, y: 269.2740740736002, angle: 0 } },
    ],
  },
  {
    name: 'north-facing-pitched', fovDeg: 50, aspect: 1.7777777777777777, near: 0.05, far: 4000, mirror: true,
    position: { x: 10, y: 1.5, z: -20 }, quat: { x: -6.11303370722411e-18, y: 0.9950041652780257, z: -0.09983341664682815, w: 6.092643330730091e-17 },
    rows: [
      { world: [9.999999999999998, 3.4866933079506124, -10.199334221587586], ok: true, ndc: { x: -2.142792863655933e-16, y: 0, z: 0.9900248753109414 }, screen: { x: 499.9999999999999, y: 400 }, view: { x: 1.7763568394002505e-15, y: 1.9601331556824828, z: -10.397338661590119 }, place: { kind: 'inview', x: 511.9999999999999, y: 228.75341299828662, angle: 0 } },
      { world: [6.999999999999999, 4.486693307950612, -10.199334221587586], ok: true, ndc: { x: -0.3548360389950759, y: 0.20608174366378998, z: 0.9902196770127604 }, screen: { x: 322.58198050246205, y: 317.56730253448404 }, view: { x: 3, y: 2.940199733523725, z: -10.596007992385182 }, place: { kind: 'inview', x: 337.13660043935306, y: 155.49630187054808, angle: 0 } },
      { world: [12.999999999999996, 4.986693307950612, -10.199334221587586], ok: true, ndc: { x: 0.3514132864677323, y: 0.3061408151789994, z: 0.990314259274474 }, screen: { x: 675.7066432338661, y: 277.54367392840027 }, view: { x: -2.9999999999999982, y: 3.4302330224443462, z: -10.695342657782712 }, place: { kind: 'inview', x: 685.2393284260029, y: 119.88832659868581, angle: 0 } },
      { world: [-2, 4.4667332698765305, 4.501664446031034], ok: true, ndc: { x: -0.5883681246646425, y: -0.17085627687435412, z: 0.9959603485807215 }, screen: { x: 205.81593766767875, y: 468.3425107497417 }, view: { x: 12, y: 0, z: -25 }, place: { kind: 'inview', x: 215.54336330875861, y: 384, angle: 0 } },
      { world: [1.0000000000000018, 2.294677323180245, -16.079733688635034], ok: false, ndc: { x: -2.7141415712699115, y: 0, z: 0.9750246878085976 }, screen: null, view: { x: 9, y: 1.9601331556824828, z: -4.397338661590121 }, place: { kind: 'edge', x: 48, y: 249.25899492790043, angle: -2.8589754341559592 } },
      { world: [10.000000000000002, -0.48669330795061216, -29.800665778412416], ok: false, ndc: { x: 0, y: -1.9047047676941612e-16, z: 1.0100251253140664 }, screen: null, view: { x: 0, y: 1.9601331556824837, z: 9.602661338409881 }, place: { kind: 'edge', x: 512, y: 48, angle: -1.5707963267948966 } },
      { world: [5.000000000000001, 1.3079840152296325, -25.880399467047447], ok: false, ndc: { x: 1.039662459847291, y: -0.3622892192471254, z: 1.0172626403847134 }, screen: null, view: { x: 5.000000000000001, y: 2.9401997335237233, z: 5.403992007614814 }, place: { kind: 'edge', x: 83.45768512469874, y: 48, angle: -2.4766512502717064 } },
      { world: [59.99999999999998, 33.42015984770367, 38.80399467047449], ok: true, ndc: { x: 0.9428023171801199, y: 0.6570730955232091, z: 0.9984618307617651 }, screen: { x: 971.4011585900599, y: 137.17076179071634 }, view: { x: -50, y: 21.561464712507316, z: -64.37072527749135 }, place: { kind: 'edge', x: 976, y: 117.21280995724288, angle: -0.5218135316728738 } },
      { world: [9.876543210999998, 4.474347628950612, -10.199334221587586], ok: true, ndc: { x: -0.014605818594591986, y: 0.20358648571753166, z: 0.9902173183346662 }, screen: { x: 492.69709070270403, y: 318.56540571298734 }, view: { x: 0.12345678900000223, y: 2.928100146155069, z: -10.59355528460004 }, place: { kind: 'inview', x: 504.8023093089032, y: 156.3839589512387, angle: 0 } },
    ],
  },
];

describe('overlay projection golden (values from the three camera)', () => {
  for (const c of CAMERAS) {
    const view = new Float64Array(16), projection = new Float64Array(16);
    cameraViewMatrixInto(view, { position: c.position, quaternion: c.quat });
    cameraProjectionInto(projection, c.fovDeg, c.aspect, c.near, c.far, c.mirror);
    const cam = { view, projection };
    it(`${c.name}: projectToScreen gives three's screen points and visibility, and the NDC point is three's`, () => {
      const scratch = { x: 0, y: 0, z: 0 };
      const out: ScreenPoint = { x: 0, y: 0, visible: false };
      for (const r of c.rows) {
        const ok = projectToScreen({ x: r.world[0], y: r.world[1], z: r.world[2] }, cam, 1000, 800, scratch, out);
        expect(ok).toBe(r.ok);
        expect(out.visible).toBe(r.ok);
        expectSame(scratch, r.ndc);
        if (r.screen) { expect(out.x).toBe(r.screen.x); expect(out.y).toBe(r.screen.y); }
      }
    });
    it(`${c.name}: the quest marker's view-space point and placement are three's`, () => {
      const v = { x: 0, y: 0, z: 0 };
      const pl = makePlacement();
      for (const r of c.rows) {
        worldToViewInto(v, cam, r.world[0], r.world[1] + QUEST_DIRECTION_LIFT, r.world[2]);
        expectSame(v, r.view);
        placeDirection(v.x, v.y, v.z, projection[0], projection[5], 1024, 768, QUEST_DIRECTION_EDGE_INSET, pl);
        expectSame({ kind: pl.kind, x: pl.x, y: pl.y, angle: pl.angle }, r.place);
      }
    });
  }
  it('the golden is sighted: the rows include on-screen, off-screen and behind-camera points', () => {
    const rows = CAMERAS.flatMap((c) => c.rows);
    expect(rows.some((r) => r.ok)).toBe(true);
    expect(rows.some((r) => !r.ok)).toBe(true);
    const kinds = new Set(rows.map((r) => r.place.kind));
    expect(kinds.has('inview') && kinds.has('edge')).toBe(true);
  });
});
