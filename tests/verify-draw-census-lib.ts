/**
 * tools/lib/draw-census-lib.ts - the draw census's pure parts, on synthetic three.js scenes drawn by a real
 * THREE.WebGLRenderer over the recording stub context (no DATs, no world). Counting: an InstancedMesh is one draw,
 * a three-group mesh three, a double-sided transparent mesh two, a mesh outside the frustum none; passes are
 * attributed to the render / shadow-map entry that issued them. The matrix walk count matches what the shipped
 * hidden-subtree skip actually visits. Ratchet and calibration verdicts, the row plan and the virtual clock.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createStubRenderer } from './_harness/stubGl.js';
import { installHiddenSubtreeMatrixSkip } from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import {
  CALIBRATION_EXCLUDE, calibrationPasses, censusRows, checkExitCode, compareCalibrationHeading, compareCensus, createVirtualClock,
  defaultCensusFrames, headingSector, headingYaw, matrixWalkVisits, measureFrame, type CensusResult, type HeadingResult,
} from '../tools/lib/draw-census-lib.js';

function camera(): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(60, 2, 0.1, 1000);
  c.position.set(0, 0, 10);
  c.lookAt(0, 0, 0);
  c.updateMatrixWorld();
  return c;
}

function box(): THREE.BoxGeometry { return new THREE.BoxGeometry(1, 1, 1); }

async function drawsOf(build: (scene: THREE.Scene) => void): Promise<Awaited<ReturnType<typeof measureFrame>>> {
  const { renderer } = createStubRenderer(128, 64);
  const scene = new THREE.Scene();
  build(scene);
  const cam = camera();
  return measureFrame(renderer, () => renderer.render(scene, cam));
}

describe('draw counting (three.js decides, DRAW_CENSUS_SRC counts)', () => {
  it('an InstancedMesh with many instances is one draw', async () => {
    const r = await drawsOf((s) => {
      const m = new THREE.InstancedMesh(box(), new THREE.MeshBasicMaterial(), 64);
      m.name = 'sceneryinst_01000abc';
      s.add(m);
    });
    expect(r.draws).toBe(1);
    expect(r.buckets).toEqual({ 'sceneryinst_#': 1 });
  });

  it('a mesh with three geometry groups and three materials is three draws', async () => {
    const r = await drawsOf((s) => {
      const g = box();
      g.clearGroups(); g.addGroup(0, 12, 0); g.addGroup(12, 12, 1); g.addGroup(24, 12, 2);
      const m = new THREE.Mesh(g, [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial()]);
      m.name = 'envcell_a9b40105';
      s.add(m);
    });
    expect(r.draws).toBe(3);
    expect(r.buckets).toEqual({ 'envcell_#': 3 });
  });

  it('a double-sided transparent mesh is two draws (back faces, then front)', async () => {
    const r = await drawsOf((s) => {
      s.add(new THREE.Mesh(box(), new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide })));
    });
    expect(r.draws).toBe(2);
    expect(r.blend).toEqual({ transparent: 2 });
  });

  it('a mesh outside the frustum is no draw', async () => {
    const r = await drawsOf((s) => {
      const behind = new THREE.Mesh(box(), new THREE.MeshBasicMaterial());
      behind.position.set(0, 0, 50); // behind the camera at z 10 looking at -z
      s.add(behind);
      s.add(new THREE.Mesh(box(), new THREE.MeshBasicMaterial()));
    });
    expect(r.draws).toBe(1);
  });

  it('one render is one pass keyed by its root and target', async () => {
    const r = await drawsOf((s) => { s.add(new THREE.Mesh(box(), new THREE.MeshBasicMaterial())); });
    expect(r.passes).toEqual([{ key: 'render:Scene>screen', draws: 1 }]);
  });

  it('an extra render to a target and a shadow-map render are their own passes', async () => {
    const { renderer } = createStubRenderer(128, 64);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.autoUpdate = false;
    const scene = new THREE.Scene();
    const caster = new THREE.Mesh(box(), new THREE.MeshLambertMaterial());
    caster.castShadow = true;
    scene.add(caster);
    const sun = new THREE.DirectionalLight();
    sun.castShadow = true;
    sun.position.set(5, 10, 5);
    scene.add(sun, sun.target);
    const rt = new THREE.WebGLRenderTarget(32, 16);
    const quadScene = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
    quadScene.name = 'post';
    const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const cam = camera();
    // As gfx/shadows/pass.ts does: the cascades render from inside a render() of an empty carrier (three has a
    // render state only there), so the carrier's own entry draws nothing and the shadow entry is innermost.
    const carrier = new THREE.Scene();
    carrier.name = 'carrier';
    carrier.onAfterRender = () => {
      sun.shadow.needsUpdate = true;
      renderer.shadowMap.needsUpdate = true; // autoUpdate off: this render is the only shadow pass
      renderer.shadowMap.render([sun], scene, cam);
    };
    const r = await measureFrame(renderer, () => {
      scene.updateMatrixWorld();
      renderer.render(carrier, cam);
      renderer.setRenderTarget(rt);
      renderer.render(scene, cam);
      renderer.setRenderTarget(null);
      renderer.render(quadScene, quadCam);
    });
    expect(r.passes).toEqual([
      { key: 'shadow:Scene', draws: 1 },
      { key: 'render:Scene>rt32x16', draws: 1 },
      { key: 'render:post>screen', draws: 1 },
    ]);
    expect(r.draws).toBe(3);
  });

  it('averages over several measured frames, after one warm-up', async () => {
    const { renderer } = createStubRenderer(64, 64);
    const scene = new THREE.Scene();
    const m = new THREE.Mesh(box(), new THREE.MeshBasicMaterial());
    scene.add(m);
    const cam = camera();
    let frame = 0;
    // A pass with a cadence: the mesh draws on even frames only (frame 0 is the warm-up).
    const r = await measureFrame(renderer, () => { m.visible = frame++ % 2 === 0; renderer.render(scene, cam); }, 4);
    expect(r.draws).toBe(0.5);
    expect(r.passes).toEqual([{ key: 'render:Scene>screen', draws: 0.5 }]);
  });

  it('counts a pass that runs every 4th frame, at every phase, as its exact per-frame mean', async () => {
    // The far shadow cascade's shape: a shadow pass from a carrier render on one frame in four (SH_FAR_EVERY).
    for (let phase = 0; phase < 4; phase++) {
      const { renderer } = createStubRenderer(64, 64);
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.autoUpdate = false;
      const scene = new THREE.Scene();
      const sun = new THREE.DirectionalLight();
      sun.castShadow = true;
      scene.add(sun);
      const m = new THREE.Mesh(box(), new THREE.MeshBasicMaterial());
      m.name = 'caster';
      m.castShadow = true;
      scene.add(m);
      const cam = camera();
      const carrier = new THREE.Scene();
      carrier.name = 'carrier';
      let frame = 0;
      carrier.onAfterRender = () => {
        if (frame % 4 !== phase) return;
        sun.shadow.needsUpdate = true;
        renderer.shadowMap.needsUpdate = true;
        renderer.shadowMap.render([sun], scene, cam);
      };
      const r = await measureFrame(renderer, () => {
        scene.updateMatrixWorld();
        renderer.render(carrier, cam);
        renderer.render(scene, cam);
        frame++;
      }, defaultCensusFrames('high'));
      // Pass order is first-seen, which depends on the phase; the counts do not.
      expect([...r.passes].sort((a, b) => a.key.localeCompare(b.key))).toEqual([
        { key: 'render:Scene>screen', draws: 1 },
        { key: 'shadow:Scene', draws: 0.25 },
      ]);
      expect(r.draws).toBe(1.25);
      expect(r.buckets).toEqual({ caster: 1.25 });
    }
  });

  it('keeps classic at one measured frame and enhanced presets at four, and refuses a non-power-of-two count', async () => {
    expect(defaultCensusFrames('classic')).toBe(1);
    expect(['low', 'medium', 'high'].map((p) => defaultCensusFrames(p as 'low'))).toEqual([4, 4, 4]);
    const { renderer } = createStubRenderer(64, 64);
    await expect(measureFrame(renderer, () => renderer.render(new THREE.Scene(), camera()), 3)).rejects.toThrow(/frames must be one of/);
  });

  it('restores the renderer after measuring', async () => {
    const { renderer } = createStubRenderer(64, 64);
    const before = [renderer.render, renderer.renderBufferDirect, renderer.shadowMap.render];
    await measureFrame(renderer, () => renderer.render(new THREE.Scene(), camera()));
    const after = [renderer.render, renderer.renderBufferDirect, renderer.shadowMap.render];
    after.forEach((f, i) => expect(f).toBe(before[i]));
  });
});

describe('matrixWalkVisits matches the shipped hidden-subtree skip', () => {
  const base = THREE.Object3D.prototype.updateMatrix;
  afterEach(() => { THREE.Object3D.prototype.updateMatrix = base; });

  function tree(depth: number, fan: number): THREE.Group {
    const g = new THREE.Group();
    if (depth > 0) for (let i = 0; i < fan; i++) g.add(tree(depth - 1, fan));
    else g.add(new THREE.Mesh(box(), new THREE.MeshBasicMaterial()));
    return g;
  }

  it('counts every node of visible top-level subtrees and only the root of hidden ones', () => {
    const scene = new THREE.Scene();
    installHiddenSubtreeMatrixSkip(scene);
    const shown = tree(2, 3), hidden = tree(3, 2), hiddenLeaf = new THREE.Mesh(box(), new THREE.MeshBasicMaterial());
    // A hidden node below a visible top-level object is walked (the skip stops only at top-level children).
    const inner = tree(1, 2); inner.visible = false; shown.add(inner);
    scene.add(shown, hidden, hiddenLeaf);
    hidden.visible = false; hiddenLeaf.visible = false;
    scene.updateMatrixWorld(); // first walk: settle the skip's stale flags
    let calls = 0;
    THREE.Object3D.prototype.updateMatrix = function (this: THREE.Object3D) { calls++; return base.call(this); };
    scene.updateMatrixWorld();
    const counted = matrixWalkVisits(scene);
    expect(counted.visits).toBe(calls);
    expect(counted.recomposes).toBe(calls);
    let all = 0; scene.traverse(() => { all++; });
    expect(counted.visits).toBeLessThan(all);
  });

  it('counts nodes with matrixAutoUpdate off as visits but not recomposes', () => {
    const scene = new THREE.Scene();
    installHiddenSubtreeMatrixSkip(scene);
    const frozen = tree(1, 4);
    frozen.traverse((o) => { o.matrixAutoUpdate = false; });
    scene.add(frozen);
    const w = matrixWalkVisits(scene);
    let n = 0; frozen.traverse(() => { n++; });
    expect(w.visits).toBe(n + 1);
    expect(w.recomposes).toBe(1); // the scene itself
  });
});

function result(rows: Array<{ id: string; frames?: number; headings: Array<Partial<HeadingResult> & { draws: number; buckets: Record<string, number> }> }>): CensusResult {
  return {
    schema: 2, tool: 'draw-census', label: 'x', generatedAt: 't', commit: 'c',
    spot: { landblock: '0xa9b4', x: 1, z: 2, feetY: 3 }, viewport: { width: 1568, height: 775 }, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
    headingCount: 1, framesOverride: null, poses: 'rig', serverObjects: { modeled: false, fixture: null, count: 0 }, notModeled: [], calibration: null,
    rows: rows.map((r) => ({
      id: r.id, preset: 'classic', ldd: 8, ratchet: true, framesPerHeading: r.frames ?? 1, effects: [],
      headings: r.headings.map((h, i) => ({
        heading: i, yaw: 0, sector: 0, blend: {}, distinctMaterials: 0, distinctGeometries: 0,
        passes: [{ key: 'render:Scene>screen', draws: h.draws }], matrixWalk: { visits: 10, recomposes: 5 }, ...h,
      })),
      totals: { meanDraws: 0, maxDraws: 0, minDraws: 0, meanPasses: 1 }, estimate: { frameMs: 0, fps: 0, calibration: 'uncalibrated' },
    })),
  };
}

describe('ratchet', () => {
  const base = result([{ id: 'classic@ldd8', headings: [{ draws: 10, buckets: { 'staticinst_#': 6, terrainpool: 4 } }] }]);

  it('identical results are the same and pass', () => {
    const c = compareCensus(base, result([{ id: 'classic@ldd8', headings: [{ draws: 10, buckets: { 'staticinst_#': 6, terrainpool: 4 } }] }]));
    expect(c.verdict).toBe('same');
    expect(checkExitCode(c)).toBe(0);
  });

  it('label, timestamp and commit never count', () => {
    const cur = { ...base, label: 'other', generatedAt: 'later', commit: 'd' };
    expect(compareCensus(base, cur).verdict).toBe('same');
  });

  it('a rise in any bucket fails with exit 3', () => {
    const c = compareCensus(base, result([{ id: 'classic@ldd8', headings: [{ draws: 11, buckets: { 'staticinst_#': 7, terrainpool: 4 } }] }]));
    expect(c.verdict).toBe('rise');
    expect(c.rises.map((d) => d.path)).toContain('classic@ldd8/h0/bucket/staticinst_#');
    expect(checkExitCode(c)).toBe(3);
  });

  it('a fall passes and is reported', () => {
    const c = compareCensus(base, result([{ id: 'classic@ldd8', headings: [{ draws: 9, buckets: { 'staticinst_#': 5, terrainpool: 4 } }] }]));
    expect(c.verdict).toBe('fall');
    expect(checkExitCode(c)).toBe(0);
  });

  it('a renamed bucket is a fall of the old name and a rise of the new one, and fails', () => {
    const c = compareCensus(base, result([{ id: 'classic@ldd8', headings: [{ draws: 10, buckets: { 'staticpool_#': 6, terrainpool: 4 } }] }]));
    expect(c.verdict).toBe('mixed');
    expect(c.rises).toEqual([{ path: 'classic@ldd8/h0/bucket/staticpool_#', baseline: 0, current: 6 }]);
    expect(c.falls).toEqual([{ path: 'classic@ldd8/h0/bucket/staticinst_#', baseline: 6, current: 0 }]);
    expect(checkExitCode(c)).toBe(3);
  });

  it('a different row set or setup is a mismatch and fails', () => {
    const c = compareCensus(base, result([{ id: 'classic@ldd5', headings: [{ draws: 10, buckets: { 'staticinst_#': 6, terrainpool: 4 } }] }]));
    expect(c.mismatch.length).toBe(1);
    expect(checkExitCode(c)).toBe(3);
  });

  it('a matrix-walk rise fails too', () => {
    const c = compareCensus(base, result([{ id: 'classic@ldd8', headings: [{ draws: 10, buckets: { 'staticinst_#': 6, terrainpool: 4 }, matrixWalk: { visits: 11, recomposes: 5 } }] }]));
    expect(c.rises.map((d) => d.path)).toEqual(['classic@ldd8/h0/matrixWalk/visits']);
  });
});

describe('calibration', () => {
  it('passes inside tolerance and judges only buckets of 20 or more draws', () => {
    const row = compareCalibrationHeading(0, { 'staticinst_#': 100, terrainpool: 10, 'particles_#': 400 }, { 'staticinst_#': 106, terrainpool: 3 });
    expect(row.total).toEqual({ live: 110, census: 109, ok: true }); // particles excluded
    expect(row.buckets.find((b) => b.bucket === 'staticinst_#')!.ok).toBe(true); // 6 <= 10% of 100
    expect(row.buckets.find((b) => b.bucket === 'terrainpool')!.ok).toBeNull(); // under 20: not judged
    expect(calibrationPasses([row])).toBe(true);
  });

  it('fails a total off by more than 5% and a bucket off by more than 10% and 5 draws', () => {
    const row = compareCalibrationHeading(0, { 'staticinst_#': 100, terrainpool: 100 }, { 'staticinst_#': 120, terrainpool: 100 });
    expect(row.total).toEqual({ live: 200, census: 220, ok: false }); // 10% off
    expect(row.buckets.find((b) => b.bucket === 'staticinst_#')!.ok).toBe(false); // 20 off: over both 10% and 5
    expect(row.buckets.find((b) => b.bucket === 'terrainpool')!.ok).toBe(true);
    expect(calibrationPasses([row])).toBe(false);
  });

  it('a small bucket within 5 draws passes even past 10%', () => {
    const row = compareCalibrationHeading(0, { 'staticinst_#': 24, terrainpool: 1000 }, { 'staticinst_#': 28, terrainpool: 1000 });
    expect(row.buckets.find((b) => b.bucket === 'staticinst_#')!.ok).toBe(true);
  });

  it('excludes particles, scripts, markers and the player by name', () => {
    for (const k of ['particles_#', 'static_script_#', 'scenery_script_#', 'quest-marker-warmup', 'patrol-markers', 'player_character']) expect(CALIBRATION_EXCLUDE.test(k)).toBe(true);
    for (const k of ['staticinst_#', 'part', 'envcell_#', 'terrainpool', 'dw-horizon-sector']) expect(CALIBRATION_EXCLUDE.test(k)).toBe(false);
  });
});

describe('row plan, headings and the virtual clock', () => {
  it('each preset at its tier draw distance, then classic at the ratchet LDD', () => {
    const ldd = { classic: 5, low: 8, medium: 11, high: 15 } as const;
    expect(censusRows(['classic', 'low', 'medium', 'high'], (p) => ldd[p]).map((r) => r.id))
      .toEqual(['classic@ldd5', 'low@ldd8', 'medium@ldd11', 'high@ldd15', 'classic@ldd8']);
    expect(censusRows(['high'], (p) => ldd[p]).map((r) => r.id)).toEqual(['high@ldd15']);
    expect(censusRows(['classic'], (p) => ldd[p], 10).map((r) => [r.id, r.ratchet])).toEqual([['classic@ldd5', false], ['classic@ldd10', true]]);
  });

  it('12 headings land one per ratchet sector, heading 0 at yaw 0', () => {
    const sectors = Array.from({ length: 12 }, (_, k) => headingSector(headingYaw(k, 12)));
    expect(sectors).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(headingYaw(0, 12)).toBe(0);
  });

  it('a wall-time budget loop ends and repeats exactly under the virtual clock', () => {
    const run = (): number[] => {
      const clock = createVirtualClock(0.25);
      clock.install();
      try {
        const out: number[] = [];
        for (let frame = 0; frame < 3; frame++) {
          clock.advance(16);
          const t0 = performance.now();
          let n = 0;
          while (performance.now() - t0 < 2) n++;
          out.push(n);
        }
        return out;
      } finally { clock.uninstall(); }
    };
    const a = run();
    expect(a).toEqual([7, 7, 7]);
    expect(run()).toEqual(a);
    expect(performance.now()).toBeGreaterThan(0); // restored
  });
});
