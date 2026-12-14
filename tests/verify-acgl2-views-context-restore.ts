/**
 * The creature views and a lost context (install.ts `onRestored`, creatureViews.ts gate). The host's redraw of the offscreen views must run AFTER acgl2 has finished its own
 * `webglcontextrestored` handling: a listener registered earlier on the same canvas runs first, while `contextLost` is still true and every view refuses, so every view blanked
 * and nothing redrew them. `installAcgl2` calls `deps.onRestored` once the restore is done; this pins the order and what the views answer at that moment.
 */
import { cameraRecordOf, recordOfCamera } from './_harness/cameraRecordOf.js';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Acgl2Dats, Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';

const STATS: FrameStats = { draws: 1, glCalls: 1, programSwitches: 1, textureBinds: 1, triangles: 1, partsTested: 1, partsDrawn: 1, cullMs: 0, submitMs: 0, blocksLoaded: 0, blocksCapacity: 0, blocksRefused: 0, ...({} as object) } as FrameStats;
const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

async function rig(opts: { restoreThrows?: boolean } = {}) {
  const order: string[] = [];
  const health: Acgl2Health = { ok: true };
  const vp = { dispose: () => undefined } as never;
  const a = {
    health, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false, dispose: () => undefined,
    invalidateGlState: () => undefined, beginFrame: () => undefined, drawOpaque: () => undefined, drawAlpha: () => undefined,
    attachDats: () => null, loadBlock: () => true, setFocus: () => undefined, unloadBlock: () => undefined, setObjectsLoaded: () => undefined,
    restoreContext: () => { order.push('restoreContext'); if (opts.restoreThrows) throw new Error('restore broke'); },
    viewports: { create: () => vp },
  } as unknown as Acgl2Instance;
  const canvas = new EventTarget();
  const gl = new Proxy({} as Record<string, unknown>, { get: () => () => undefined });
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  mirrorCameraX(camera);
  const host: Acgl2SceneHost = {
    scene, camera, cameraRecord: recordOfCamera(camera), worldDrawHook: null,
    renderer: {
      autoClear: true, info: { autoReset: true, reset() {} }, resetState() {}, getRenderTarget: () => null, setRenderTarget() {}, render() {},
      getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: canvas,
    } as unknown as THREE.WebGLRenderer,
  };
  const seen: Array<'view' | 'refused'> = [];
  const inst = installAcgl2({
    host, search: '?acgl2=1', debugBag: () => ({}), hub: new Acgl2FeedHub(),
    roots: { skyPivots: () => null },
    sources: { degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => FAKE_DATS, outdoors: () => true,
    load: () => Promise.resolve(() => a), log: () => undefined, now: () => 0,
    onRestored: () => { order.push('onRestored'); seen.push(inst.creatureViews.open('barber') ? 'view' : 'refused'); },
  });
  inst.setEnabled(true);
  await new Promise<void>((r) => setTimeout(r, 0));
  return { inst, canvas, order, seen };
}

describe('creature views and a lost context', () => {
  it('lost: the views refuse; restored: onRestored fires once, after acgl2 restored, and the views open again', async () => {
    const r = await rig();
    expect(r.inst.creatureViews.open('barber')).not.toBeNull();
    r.canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(r.inst.creatureViews.open('barber')).toBeNull(); // a redraw now finds the view refused (the old three-canvas listener ran here)
    expect(r.order).toEqual([]);
    r.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(r.order).toEqual(['restoreContext', 'onRestored']);
    expect(r.seen).toEqual(['view']); // the redraw finds the views open
  });

  it('a restore that throws still tells the host (the views refuse; their areas stay empty rather than keeping a stale image)', async () => {
    const r = await rig({ restoreThrows: true });
    r.canvas.dispatchEvent(new Event('webglcontextlost'));
    r.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(r.order).toEqual(['restoreContext', 'onRestored']);
    expect(r.seen).toEqual(['refused']);
  });
});
