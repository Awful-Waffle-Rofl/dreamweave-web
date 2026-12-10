/**
 * tools/lib/draw-census-lib.ts - the draw census's pure parts, on synthetic three.js scenes drawn by a real
 * THREE.WebGLRenderer over the recording stub context (no DATs, no world). Counting: an InstancedMesh is one draw,
 * a three-group mesh three, a double-sided transparent mesh two, a mesh outside the frustum none; passes are
 * attributed to the render / shadow-map entry that issued them. The matrix walk count matches what the shipped
 * hidden-subtree skip actually visits. Ratchet and calibration verdicts, the row plan and the virtual clock.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from '../tools/draw-census.js';
import * as THREE from 'three';
import { createStubRenderer } from './_harness/stubGl.js';
import { installHiddenSubtreeMatrixSkip } from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import {
  CALIBRATION_EXCLUDE, calibrationPasses, censusRows, checkExitCode, compareCalibrationHeading, compareCensus, createVirtualClock,
  CALIBRATION_STALE_COMMITS, calibrationAgeGitArgs, calibrationAgeWarn, calibrationSince,
  DRAW_CENSUS_SCHEMA, LIVE_RECORDING_SCHEMA, applyCalibrationAllow, calibrationNotes, calibrationPassesWithAllow, calibrationRowSpec, defaultCensusFrames, effectGaps, tierConfigRows, type LiveRecording, headingSector, headingYaw, matrixWalkVisits, measureFrame, type CensusResult, type HeadingResult,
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

const CLASSIC_CONFIG = { degradeDistance: 25, adaptiveDegradeBias: -0.5, adaptiveDegrade: true, buildingDetailTextures: false };

function result(rows: Array<{ id: string; frames?: number; walk?: number; config?: typeof CLASSIC_CONFIG; headings: Array<Partial<HeadingResult> & { draws: number; buckets: Record<string, number> }> }>): CensusResult {
  return {
    schema: DRAW_CENSUS_SCHEMA, tool: 'draw-census', label: 'x', generatedAt: 't', commit: 'c',
    dats: { portal: { file: 'client_portal.dat', bytes: 100, headSha256: 'aa' }, cell: { file: 'client_cell_1.dat', bytes: 200, headSha256: 'bb' } },
    spot: { landblock: '0xa9b4', x: 1, z: 2, feetY: 3 }, viewport: { width: 1568, height: 775 }, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
    headingCount: 1, framesOverride: null, poses: 'rig', doorwayFlood: 'on', terrainCull: 'on', overlayArray: 'on', doorwayPlanes: 'on', farInterior: 'on', serverObjects: { modeled: false, fixture: null, count: 0 }, notModeled: [], calibration: null,
    rows: rows.map((r) => ({
      id: r.id, preset: 'classic', ldd: 8, ratchet: true, framesPerHeading: r.frames ?? 1, config: r.config ?? CLASSIC_CONFIG, effects: [],
      headings: r.headings.map((h, i) => ({
        heading: i, yaw: 0, sector: 0, blend: {}, distinctMaterials: 0, distinctGeometries: 0,
        passes: [{ key: 'render:Scene>screen', draws: h.draws }], matrixWalk: { visits: r.walk ?? 10, recomposes: 5 }, ...h,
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
    const c = compareCensus(base, result([{ id: 'classic@ldd8', walk: 11, headings: [{ draws: 10, buckets: { 'staticinst_#': 6, terrainpool: 4 } }] }]));
    expect(c.rises.map((d) => d.path)).toEqual(['classic@ldd8/h0/matrixWalk/visits']);
    expect(checkExitCode(c)).toBe(3);
  });

  it('a change in one pass key alone (same total, same buckets) is a rise and a fall, and fails', () => {
    const cur = result([{ id: 'classic@ldd8', headings: [{ draws: 10, buckets: { 'staticinst_#': 6, terrainpool: 4 }, passes: [{ key: 'render:Scene>rt8x8', draws: 10 }] }] }]);
    const c = compareCensus(base, cur);
    expect(c.mismatch).toEqual([]);
    expect(c.rises).toEqual([{ path: 'classic@ldd8/h0/pass/render:Scene>rt8x8', baseline: 0, current: 10 }]);
    expect(c.falls).toEqual([{ path: 'classic@ldd8/h0/pass/render:Scene>screen', baseline: 10, current: 0 }]);
    expect(checkExitCode(c)).toBe(3);
  });

  // Each setup field alone, with every leaf equal: exactly one mismatch, naming the field, and exit 3.
  const same = (): CensusResult => result([{ id: 'classic@ldd8', headings: [{ draws: 10, buckets: { 'staticinst_#': 6, terrainpool: 4 } }] }]);
  const variants: Array<[string, (r: CensusResult) => CensusResult]> = [
    ['framesPerHeading', (r) => ({ ...r, rows: r.rows.map((x) => ({ ...x, framesPerHeading: 4 })) })],
    ['viewport', (r) => ({ ...r, viewport: { width: 1280, height: 800 } })],
    ['spot', (r) => ({ ...r, spot: { ...r.spot, x: 2 } })],
    ['schema', (r) => ({ ...r, schema: r.schema - 1 })],
    // A flood-on baseline checked against a flood-off run (or a swapped baseline file) is not the same measurement: the header names the state.
    ['doorwayFlood', (r) => ({ ...r, doorwayFlood: 'off' as const })],
    // A cull-on baseline checked against a cull-off run (or a baseline recorded before the stamp, which reads as off) is not the same measurement either.
    ['terrainCull', (r) => ({ ...r, terrainCull: 'off' as const })],
    ['terrainCull (absent)', (r) => { const { terrainCull: _t, ...rest } = r; return rest as CensusResult; }],
    ['overlayArray', (r) => ({ ...r, overlayArray: 'off' as const })],
    ['overlayArray (absent)', (r) => { const { overlayArray: _o, ...rest } = r; return rest as CensusResult; }],
    ['doorwayPlanes', (r) => ({ ...r, doorwayPlanes: 'off' as const })],
    ['doorwayPlanes (absent)', (r) => { const { doorwayPlanes: _d, ...rest } = r; return rest as CensusResult; }],
    ['farInterior', (r) => ({ ...r, farInterior: 'off' as const })],
    ['farInterior (absent)', (r) => { const { farInterior: _f, ...rest } = r; return rest as CensusResult; }],
    ['dats', (r) => ({ ...r, dats: { ...r.dats, cell: { ...r.dats.cell, headSha256: 'cc' } } })],
    ['config', (r) => ({ ...r, rows: r.rows.map((x) => ({ ...x, config: { ...x.config, degradeDistance: 50 } })) })],
  ];
  for (const [field, change] of variants) {
    it(`only ${field} differing is a setup mismatch and fails, with no leaf diffs`, () => {
      const c = compareCensus(base, change(same()));
      expect(c.rises).toEqual([]);
      expect(c.falls).toEqual([]);
      expect(c.mismatch.length).toBe(1);
      expect(c.mismatch[0]).toContain(field === 'framesPerHeading' || field === 'config' ? 'rows' : field.split(' ')[0]);
      expect(checkExitCode(c)).toBe(3);
    });
  }
});

describe('calibration', () => {
  const live = (over: Partial<LiveRecording>): LiveRecording => ({
    schema: LIVE_RECORDING_SCHEMA, tool: 'draw-census-live', label: 'l', commit: 'c', recordedAt: 't',
    spot: { landblock: '0xa9b4', x: 1, z: 2, feetY: 3 }, preset: 'classic', ldd: 8, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
    viewport: { width: 1568, height: 775 }, frames: 30, objectFixture: null,
    config: { degradeDistance: 100, adaptiveDegradeBias: 1, adaptiveDegrade: true, buildingDetailTextures: true },
    effective: { degradeDistanceShift: true, effectiveDegradeDistance: 100, bias: 1, degMul: 1 }, headings: [], ...over,
  });

  it('replays the Config rows the live page recorded, not the tier row', () => {
    const rec = live({});
    const spec = calibrationRowSpec(rec);
    expect(spec).toEqual({ id: 'classic@ldd8-recorded', preset: 'classic', ldd: 8, ratchet: false, config: rec.config });
    expect(spec.config).not.toEqual(tierConfigRows({ degradeDistance: 25, adaptiveDegradeBias: -0.5, adaptiveDegrade: true, buildingDetailTextures: false }));
  });

  const allow = { heading: 1, bucket: 'sceneryinst_#_lod2', live: 23, census: 17, reason: 'frustum-edge' };
  const h1 = (census: number) => compareCalibrationHeading(1, { 'sceneryinst_#_lod2': 23, terrainpool: 300 }, { 'sceneryinst_#_lod2': census, terrainpool: 300 });

  it('a named exception excuses exactly its heading and bucket, up to twice the granted difference', () => {
    const raw = [compareCalibrationHeading(0, { 'sceneryinst_#_lod2': 23, terrainpool: 300 }, { 'sceneryinst_#_lod2': 17, terrainpool: 300 }), h1(17)];
    expect(calibrationPasses(raw)).toBe(false);
    const r = applyCalibrationAllow(raw, [allow]);
    expect(r.rows[1].buckets.find((b) => b.bucket === 'sceneryinst_#_lod2')).toMatchObject({ ok: true, allowed: 'frustum-edge' });
    // The same bucket at another heading is still judged.
    expect(r.rows[0].buckets.find((b) => b.bucket === 'sceneryinst_#_lod2')!.ok).toBe(false);
    expect(calibrationPasses(r.rows)).toBe(false);
    expect(calibrationPasses(applyCalibrationAllow([h1(17)], [allow]).rows)).toBe(true);
    expect(calibrationPasses(applyCalibrationAllow([h1(11)], [allow]).rows)).toBe(true); // diff 12 = 2 x 6
    expect(raw).toEqual([compareCalibrationHeading(0, { 'sceneryinst_#_lod2': 23, terrainpool: 300 }, { 'sceneryinst_#_lod2': 17, terrainpool: 300 }), h1(17)]); // input untouched
  });

  it('an excepted pair that drifts past twice its granted difference still fails', () => {
    const r = applyCalibrationAllow([h1(10)], [allow]); // diff 13 > 12
    expect(calibrationPasses(r.rows)).toBe(false);
    expect(r.applied).toEqual([]);
    expect(r.notes).toEqual(['exception h1 sceneryinst_#_lod2 drifted: difference 13 is over 2 x the granted 6; it fails']);
  });

  it('an excepted pair back in tolerance passes and says the exception can be dropped', () => {
    const r = applyCalibrationAllow([h1(22)], [allow]);
    expect(calibrationPasses(r.rows)).toBe(true);
    expect(r.applied).toEqual([]);
    expect(r.notes).toEqual(['exception h1 sceneryinst_#_lod2 is back in tolerance (live 23, census 22): it can be dropped']);
  });

  it('never excuses a heading total', () => {
    // Only the total fails: every other bucket is under 20 draws (not judged) and the excepted one is applied.
    const live = { 'sceneryinst_#_lod2': 23, a: 10, b: 10, c: 10, d: 10 };
    const census = { 'sceneryinst_#_lod2': 17, a: 9, b: 9, c: 9, d: 9 };
    const row = compareCalibrationHeading(1, live, census);
    expect(row.total).toEqual({ live: 63, census: 53, ok: false });
    expect(row.buckets.filter((b) => b.ok === false).map((b) => b.bucket)).toEqual(['sceneryinst_#_lod2']);
    const r = applyCalibrationAllow([row], [allow]);
    expect(r.applied).toEqual([allow]);
    expect(r.rows[0].buckets.every((b) => b.ok !== false)).toBe(true);
    expect(r.rows[0].total.ok).toBe(false);
    expect(calibrationPassesWithAllow(r)).toBe(false);
  });

  it('refuses an exception granted at an outsized gap, and the calibration fails', () => {
    const big = { heading: 1, bucket: 'sceneryinst_#_lod2', live: 0, census: 1000, reason: 'self-declared' };
    const row = compareCalibrationHeading(1, { 'sceneryinst_#_lod2': 0, terrainpool: 3000 }, { 'sceneryinst_#_lod2': 1000, terrainpool: 3000 });
    const r = applyCalibrationAllow([row], [big]);
    expect(r.applied).toEqual([]);
    expect(r.errors).toEqual(['exception h1 sceneryinst_#_lod2 is granted at a gap of 1000, over max(25% of live 0, 10) = 10: refused']);
    expect(calibrationPassesWithAllow(r)).toBe(false);
    // Today's entry (gap 6 at live 23: limit 10) is admissible.
    expect(applyCalibrationAllow([h1(17)], [allow]).errors).toEqual([]);
  });

  it('refuses an exception whose live value the run no longer matches (a re-recorded run must re-justify it)', () => {
    const row = compareCalibrationHeading(1, { 'sceneryinst_#_lod2': 30, terrainpool: 300 }, { 'sceneryinst_#_lod2': 24, terrainpool: 300 });
    const r = applyCalibrationAllow([row], [allow]); // granted at live 23; 30 is 7 off, over max(2.3, 5)
    expect(r.errors).toEqual(["exception h1 sceneryinst_#_lod2 was granted at live 23, this run's live is 30 (over 5): re-justify it"]);
    expect(calibrationPassesWithAllow(r)).toBe(false);
    expect(applyCalibrationAllow([compareCalibrationHeading(1, { 'sceneryinst_#_lod2': 28, terrainpool: 300 }, { 'sceneryinst_#_lod2': 22, terrainpool: 300 })], [allow]).errors).toEqual([]); // 5 off: within
  });

  it('notes a spot with no calibration, and each row a calibration did not validate', () => {
    const rows = [{ id: 'classic@ldd8', preset: 'classic' as const, ldd: 8 }, { id: 'high@ldd15', preset: 'high' as const, ldd: 15 }];
    expect(calibrationNotes(null, rows)).toEqual(['no calibration recorded for this spot: estimated ms are uncalibrated and the mirrored wiring is unverified against a live page']);
    expect(calibrationNotes({ file: 'f', recordedAtCommit: 'c', since: '2026-12-03T00:00:00.000Z', ageCommits: 0, preset: 'classic', ldd: 8, warn: null }, rows))
      .toEqual(['high@ldd15 is not calibrated (the calibration validated classic at draw distance 8)']);
  });

  it('refuses a recording that predates the Config rows', () => {
    expect(() => calibrationRowSpec(live({ schema: 1, config: undefined as never }))).toThrow(/re-record/);
  });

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

describe('effect evidence', () => {
  it('names a listed effect that left no evidence, and nothing for one that drew', () => {
    const info = {
      water: { mirror: { rendered: false, reason: 'too-little' } }, sky: { pending: true, state: 'baking', lastReason: 'building', inScene: false },
      skydetail: { pending: true }, shadows: { near: { calls: 47 } },
    };
    expect(effectGaps('high@ldd15', ['shadows', 'sky', 'skydetail', 'watermirror'], info)).toEqual([
      'high@ldd15: water mirror pass not drawn (gate: too-little)',
      'high@ldd15: star veil not drawn (sky state baking, gate building)',
      'high@ldd15: sky detail bakes pending (async bakes never settle in Node): dome and disc detail not applied',
    ]);
    expect(effectGaps('low@ldd8', ['sky'], { sky: { pending: false, inScene: true } })).toEqual([]);
    expect(effectGaps('classic@ldd8', [], info)).toEqual([]);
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

describe('calibration age: by time on HEAD, never by ancestry (squash-proof)', () => {
  /** A throwaway repo; each commit gets an explicit committer and author date. */
  function repo(): { dir: string; commit(path: string, iso: string, msg: string): string; count(args: string[]): number } {
    const dir = mkdtempSync(join(tmpdir(), 'census-cal-age-'));
    const git = (args: string[], env: Record<string, string> = {}) => execFileSync('git', args, {
      cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...env },
    }).trim();
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 't@t']); git(['config', 'user.name', 't']); git(['config', 'commit.gpgsign', 'false']);
    return {
      dir,
      commit(path, iso, msg) {
        mkdirSync(join(dir, path, '..'), { recursive: true });
        writeFileSync(join(dir, path), `${msg}\n`);
        git(['add', path]);
        git(['commit', '-q', '-m', msg], { GIT_COMMITTER_DATE: iso, GIT_AUTHOR_DATE: iso });
        return git(['rev-parse', 'HEAD']);
      },
      count(args) { return Number(git(args)); },
    };
  }
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('counts commits after the record that touch the census/renderer paths, though the record\'s commit is not on HEAD', () => {
    const r = repo(); dirs.push(r.dir);
    r.commit('packages/renderer/a.ts', '2026-12-01T00:00:00Z', 'before the record');
    // The calibration was recorded on a PR branch at 2026-12-03T20:47Z; its commit never reaches main (squash).
    const since = calibrationSince({ recordedAt: '2026-12-03T20:47:50.088Z' })!;
    r.commit('packages/renderer/b.ts', '2026-12-03T22:00:00Z', 'the squash merge of that PR');
    r.commit('docs/x.md', '2026-12-04T00:00:00Z', 'docs only: does not age it');
    r.commit('tools/lib/draw-census/frame.ts', '2026-12-05T00:00:00Z', 'census wiring');
    r.commit('tools/draw-census.ts', '2026-12-06T00:00:00Z', 'census tool');
    expect(r.count(calibrationAgeGitArgs(since))).toBe(3);
    // The old rule needed the record's commit as an ancestor: an unknown commit is simply not there.
    expect(() => execFileSync('git', ['merge-base', '--is-ancestor', '3b6dbb9ed8c52eec14a5ac6778b4a92d838b7356', 'HEAD'], { cwd: r.dir, stdio: 'ignore' })).toThrow();
  });

  it('prefers calibratedAt over recordedAt, normalises to ISO, and is null without a readable time', () => {
    expect(calibrationSince({ calibratedAt: '2026-12-04T01:02:03Z', recordedAt: '2026-12-03T00:00:00Z' })).toBe('2026-12-04T01:02:03.000Z');
    expect(calibrationSince({ recordedAt: '2026-12-03T20:47:50.088Z' })).toBe('2026-12-03T20:47:50.088Z');
    expect(calibrationSince({ calibratedAt: 'nope', recordedAt: '2026-12-03T00:00:00Z' })).toBe('2026-12-03T00:00:00.000Z');
    expect(calibrationSince({})).toBeNull();
  });

  it('warns past the stale threshold, when the count fails, and when the record has no time; silent otherwise', () => {
    const t = '2026-12-03T00:00:00.000Z';
    expect(calibrationAgeWarn(0, t)).toBeNull();
    expect(calibrationAgeWarn(CALIBRATION_STALE_COMMITS, t)).toBeNull();
    expect(calibrationAgeWarn(CALIBRATION_STALE_COMMITS + 1, t)).toMatch(/commits old .* recalibrate/);
    expect(calibrationAgeWarn(null, t)).toMatch(/could not count/);
    expect(calibrationAgeWarn(0, null)).toMatch(/no readable/);
    expect(calibrationAgeWarn(3, t)).toBeNull();
  });
});

describe('draw-census parseArgs: the overlay merge flags', () => {
  /** parseArgs prints usage and exits 2 on a refused combination: turn the exit into a throw and capture the message. */
  function refused(argv: string[]): { code: number; message: string } {
    const errors: string[] = [];
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    const err = vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { errors.push(String(m)); });
    try {
      parseArgs(argv);
      return { code: 0, message: '' };
    } catch (e) {
      return { code: Number(/exit (\d+)/.exec((e as Error).message)?.[1] ?? -1), message: errors.join('\n') };
    } finally {
      exit.mockRestore();
      err.mockRestore();
    }
  }

  it('--no-overlay-array changes the counts by design: it exits 2 with --check and with --update-baseline', () => {
    for (const mode of ['--check', '--update-baseline']) {
      const r = refused(['--no-overlay-array', mode]);
      expect(r.code, mode).toBe(2);
      expect(r.message, mode).toContain('--no-overlay-array changes the counts by design');
    }
  });

  it('the default and the explicit on form are accepted with --check and --update-baseline, and --no-overlay-array alone parses', () => {
    for (const mode of ['--check', '--update-baseline']) {
      expect(refused([mode]).code, mode).toBe(0);
      expect(refused(['--overlay-array', mode]).code, mode).toBe(0);
    }
    expect(parseArgs(['--no-overlay-array']).overlayArray).toBe(false);
    expect(parseArgs(['--overlay-array']).overlayArray).toBe(true);
    expect(parseArgs([]).overlayArray).toBeNull();
  });
});
