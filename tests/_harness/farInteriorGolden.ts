/**
 * Case set for the far-building-interior golden pin (tests/verify-far-building-interior-golden.ts): the records
 * resolveBuildingInteriorLod builds from fake deps, through building frames with yaw / tilt / offsets, a Setup part 0 with
 * rotation and non-uniform scale, a zero scale (the invScale fallback) and the null returns. No three import: the caller
 * supplies `center` to build a chain's sort centre.
 */
export type Resolve = (building: never, worldOffsetX: number, worldOffsetZ: number, deps: never) => unknown;

const q = (ax: number, ay: number, az: number, deg: number): { x: number; y: number; z: number; w: number } => {
  const n = Math.hypot(ax, ay, az), h = (deg * Math.PI) / 360, s = Math.sin(h) / n;
  return { x: ax * s, y: ay * s, z: az * s, w: Math.cos(h) };
};
const ID = { x: 0, y: 0, z: 0, w: 1 };

export function runFarInteriorCases(resolve: Resolve, center: (x: number, y: number, z: number) => unknown): Record<string, unknown> {
  const portalNode = { inPortals: [{ polygonId: 1 }] };
  const gfx = { drawingBSP: { rootNode: portalNode } };
  const noPortal = { drawingBSP: { rootNode: {} } };
  const chainOf = (sc: [number, number, number], l0 = 0x01000010): unknown => ({ infoId: 1, degrades: [], levelIds: [l0], sortCenter: center(...sc) });
  const setupWith = (frame: { origin: { x: number; y: number; z: number }; orientation: { x: number; y: number; z: number; w: number } }, scale?: { x: number; y: number; z: number }): unknown => ({
    parts: [0x01000020], parentIndex: [], defaultScale: scale ? [scale] : [], placementFrames: new Map([[0, { frames: [frame] }]]),
  });
  const mkDeps = (setup: unknown | null, chain: unknown | null, loaded: unknown = gfx): never => ({
    setupModels: { loadSetupModel: () => setup },
    models: { loadGfxObj: () => loaded },
    chainFor: () => chain,
  }) as never;
  const b = (modelId: number, ox: number, oy: number, oz: number, o: { x: number; y: number; z: number; w: number }): never =>
    ({ modelId, frame: { origin: { x: ox, y: oy, z: oz }, orientation: o } }) as never;
  const out: Record<string, unknown> = {};
  const rec = (name: string, r: unknown): void => { const v = r as { cx: number; cy: number; cz: number; invScale: number; levelHasPortals: boolean[] } | null; out[name] = v && { cx: v.cx, cy: v.cy, cz: v.cz, invScale: v.invScale, levelHasPortals: v.levelHasPortals }; };

  rec('gfx identity', resolve(b(0x01000010, 10, 20, 5, ID), 0, 0, mkDeps(null, chainOf([1, 2, 3]))));
  rec('gfx yaw 37 offset', resolve(b(0x01000010, 84.5, 101.25, 12.5, q(0, 0, 1, 37)), 1920, 1920, mkDeps(null, chainOf([0, 5, 0]))));
  rec('gfx tilted', resolve(b(0x01000010, 33.3, 71.7, 0.4, q(1, 2, 3, 71)), 3840, 192, mkDeps(null, chainOf([-2.5, 4.25, 1.125]))));
  rec('gfx yaw 180 negative centre', resolve(b(0x01000010, 1, 2, 3, q(0, 0, 1, 180)), 192, 384, mkDeps(null, chainOf([-7, -3, 9]))));
  rec('setup part rotated scaled', resolve(b(0x02000001, 50, 60, 7, q(0, 0, 1, 90)), 576, 768,
    mkDeps(setupWith({ origin: { x: 1.5, y: -2, z: 3 }, orientation: q(1, 1, 0, 30) }, { x: 2, y: 3, z: 0.5 }), chainOf([1, 1, 1]))));
  rec('setup part no scale', resolve(b(0x02000001, 50, 60, 7, q(0, 0, 1, 15)), 0, 0,
    mkDeps(setupWith({ origin: { x: -4, y: 6, z: 0.25 }, orientation: q(0, 1, 0, 45) }), chainOf([0.5, 8, -1]))));
  rec('setup zero scale falls back to invScale 1', resolve(b(0x02000001, 5, 6, 7, ID), 0, 0,
    mkDeps(setupWith({ origin: { x: 0, y: 0, z: 0 }, orientation: ID }, { x: 0, y: 0, z: 0 }), chainOf([1, 2, 3]))));
  rec('setup tiny scale', resolve(b(0x02000001, 5, 6, 7, ID), 0, 0,
    mkDeps(setupWith({ origin: { x: 0, y: 0, z: 0 }, orientation: ID }, { x: 1e-7, y: 1e-7, z: 1e-7 }), chainOf([1, 2, 3]))));
  rec('setup uniform 1.25', resolve(b(0x02000001, 5, 6, 7, q(0, 0, 1, 10)), 0, 0,
    mkDeps(setupWith({ origin: { x: 0, y: 0, z: 0 }, orientation: ID }, { x: 1.25, y: 1.25, z: 1.25 }), chainOf([3, 3, 3]))));
  rec('setup without parts', resolve(b(0x02000001, 5, 6, 7, ID), 0, 0, mkDeps({ parts: [], parentIndex: [], defaultScale: [], placementFrames: new Map() }, chainOf([1, 2, 3]))));
  rec('setup not loaded', resolve(b(0x02000001, 5, 6, 7, ID), 0, 0, mkDeps(null, chainOf([1, 2, 3]))));
  rec('other model type', resolve(b(0x09000001, 5, 6, 7, ID), 0, 0, mkDeps(null, chainOf([1, 2, 3]))));
  rec('no degrade chain', resolve(b(0x01000010, 5, 6, 7, ID), 0, 0, mkDeps(null, null)));
  rec('level 0 has no portal node', resolve(b(0x01000010, 5, 6, 7, ID), 0, 0, mkDeps(null, chainOf([1, 2, 3]), noPortal)));
  rec('a level did not load', resolve(b(0x01000010, 5, 6, 7, ID), 0, 0, mkDeps(null, chainOf([1, 2, 3]), null)));
  return out;
}
