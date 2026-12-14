/**
 * The acgl2 half of the draw census (`--acgl2`): what @ac/acgl2 draws for the SAME row, spot and camera poses the three.js census
 * measured. The three.js world has already streamed the row (so its loaded terrain blocks and the blocks it holds objects for are the
 * block set); this loads those blocks into an Acgl2 over the recording fake context (tests/_harness/acgl2FakeGl.ts) and runs one
 * frame per captured camera: beginFrame (cull, pick levels, fill the lists), drawOpaque, drawAlpha. The counts are the cache's own
 * (draws, GL calls, program switches, texture binds, triangles) and the world's (parts tested and drawn), plus the draw lists tallied
 * per pipeline kind. No timing is recorded: cullMs and submitMs are wall times.
 */
import type { FrameInput } from '../../../packages/acgl2/src/index.js';
import { Acgl2 } from '../../../packages/acgl2/src/index.js';
import { createFakeGl } from '../../../tests/_harness/acgl2FakeGl.js';
import { acgl2RowTotals, tallyKinds, type Acgl2HeadingResult, type Acgl2RowResult } from '../draw-census-acgl2-lib.js';
import type { CensusWorld } from './world.js';

/** One heading's camera as the three.js census left it after measuring that heading. */
export interface CapturedPose { heading: number; yaw: number; view: Float64Array; proj: Float32Array; pos: Float64Array }

/** Read the world camera (call after placeCamera, which updates its world matrix). */
export function capturePose(world: CensusWorld, heading: number, yaw: number): CapturedPose {
  const cam = world.sceneManager.camera;
  cam.updateMatrixWorld(true);
  return {
    heading, yaw,
    view: Float64Array.from(cam.matrixWorldInverse.elements),
    proj: Float32Array.from(cam.projectionMatrix.elements),
    pos: Float64Array.from([cam.position.x, cam.position.y, cam.position.z]),
  };
}

/**
 * The landblocks the three.js row holds: every loaded terrain block (file id), and the blocks whose objects are shown (block key bx << 8 | by -> file id).
 * C3-sc: the three object pools this once read (statics, scenery, buildings) are retired - the streamer no longer feeds them, they stay empty in the census world - so
 * the blocks carrying objects are the streamer's SHOWN blocks, the same fact `objectsShown` hands acgl2's hub in the host. The blocks carrying objects are a subset of the terrain blocks.
 */
export function rowBlocks(world: CensusWorld): { terrain: number[]; objects: Set<number> } {
  const terrain = [...world.terrainManager.getLoadedMeshes().keys()].sort((a, b) => a - b);
  const objects = new Set<number>();
  for (const id of terrain) if (world.landblockObjects.isBlockShown(id >>> 24, (id >>> 16) & 0xff)) objects.add(id);
  return { terrain, objects };
}

const VIEW_W = 1568, VIEW_H = 775;

function frameInput(p: CapturedPose, degMul: number, degradeDistance: number, frameNo: number): FrameInput {
  return {
    view: p.view, proj: p.proj, cameraPos: p.pos,
    // Lighting and fog change colour, not counts; fixed values keep the run deterministic.
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul, degradeDistance, outputSrgb: true, frameNo,
  };
}

/** Measure one row under acgl2: load its blocks, one warm-up frame (first uploads), then one measured frame per pose. */
export function runAcgl2Row(world: CensusWorld, spec: { id: string; preset: string; ldd: number }, poses: readonly CapturedPose[], degMul: number, degradeDistance: number, threeMeanPasses: number): Acgl2RowResult {
  const fake = createFakeGl({ limits: { maxTextureSize: 16384, maxArrayTextureLayers: 2048, maxUniformBlockSize: 65536, maxUniformBufferBindings: 72, maxVertexTextureImageUnits: 32, maxTextureImageUnits: 32 } });
  const a = new Acgl2({ gl: fake.gl });
  const fail = a.finishPrograms();
  if (fail || !a.health.ok) throw new Error(`acgl2 unusable: ${fail ?? a.health.reason}`);
  try {
    a.attachDats({ cell: world.dats.cellDb, portal: world.dats.portalDb as never, region: world.dats.regionDesc });
    const { terrain, objects } = rowBlocks(world);
    // Nearest the spot first: if the world is full the FARTHEST blocks drop, symmetrically, and the row says so (blocks.dropped).
    const bx0 = world.options.blockX, by0 = world.options.blockY;
    const dist = (id: number): number => Math.hypot((id >>> 24) - bx0, ((id >>> 16) & 0xff) - by0);
    const want = [...new Set([...terrain, ...objects])].sort((p, q) => dist(p) - dist(q) || p - q);
    a.setFocus(((bx0 << 24) | (by0 << 16) | 0xffff) >>> 0);
    for (const id of want) a.loadBlock(id, objects.has(id));
    const w = a.world!;
    const target = { framebuffer: null, width: VIEW_W, height: VIEW_H };
    const run = (p: CapturedPose, n: number): void => {
      a.invalidateGlState();
      a.beginFrame(frameInput(p, degMul, degradeDistance, n));
      a.drawOpaque(target);
      a.drawAlpha(target);
      // The fake logs every call; the counts come from the state cache, so the log is dead weight past this point.
      fake.log.length = 0;
    };
    let n = 1;
    run(poses[0], n++);
    const headings: Acgl2HeadingResult[] = [];
    for (const p of poses) {
      run(p, n++);
      const s = a.stats;
      const kinds = tallyKinds(w.alphaList, w.alphaCount, tallyKinds(w.opaqueList, w.opaqueCount));
      headings.push({
        heading: p.heading, yaw: Math.round(p.yaw * 1e6) / 1e6,
        draws: s.draws, glCalls: s.glCalls, programSwitches: s.programSwitches, textureBinds: s.textureBinds, triangles: s.triangles,
        partsTested: s.partsTested, partsDrawn: s.partsDrawn, kinds: Object.fromEntries(Object.entries(kinds).sort(([x], [y]) => (x < y ? -1 : 1))),
      });
    }
    const st = a.stats;
    // ACGL2_BENCH_FRAMES=<n>: wall time of beginFrame (cull, list fill, uniforms) per heading, over n repeated frames after 50 warm-up frames. process.hrtime, not performance.now:
    // the census replaces performance.now with a virtual clock. Printed to stderr only, never stored in the result or a baseline.
    const benchN = Number(process.env.ACGL2_BENCH_FRAMES ?? 0);
    if (benchN > 0) {
      fake.setQuiet(true);
      for (const p of poses) {
        const ms: number[] = [];
        for (let i = 0; i < benchN + 50; i++) {
          const f = frameInput(p, degMul, degradeDistance, 1000 + i);
          const t0 = process.hrtime.bigint();
          a.beginFrame(f);
          const t1 = process.hrtime.bigint();
          if (i >= 50) ms.push(Number(t1 - t0) / 1e6);
        }
        ms.sort((x, y) => x - y);
        const at = (q: number): number => ms[Math.min(ms.length - 1, Math.floor(ms.length * q))];
        console.error(`[acgl2-bench] ${spec.id} heading ${p.heading}: beginFrame median ${at(0.5).toFixed(3)} ms, p10 ${at(0.1).toFixed(3)}, p90 ${at(0.9).toFixed(3)} (n=${ms.length}, parts drawn ${w.stats.partsDrawn})`);
      }
    }
    return { id: spec.id, preset: spec.preset, ldd: spec.ldd, blocks: { requested: want.length, loaded: st.blocksLoaded, dropped: want.length - st.blocksLoaded, refused: st.blocksRefused, evicted: st.blocksEvicted, capacity: st.blocksCapacity, objects: objects.size }, threeMeanPasses, headings, totals: acgl2RowTotals(headings) };
  } finally {
    a.dispose();
  }
}
