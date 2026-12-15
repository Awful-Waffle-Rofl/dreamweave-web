/**
 * SceneManager.render hands the frame to the acgl2 world draw hook (F2). The file's first two describes pinned the cell-delayed material variant of the retired three lighting
 * path (models/RetailLighting.ts, MaterialOwnership.ts); they went with that path, and only the render-hook describe, which pins live SceneManager behaviour, stays.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager.js';

describe('F2: SceneManager.render runs the world draw hook once per frame', () => {
  it('two real render() calls run the hook once each (the indoor view is no longer drawn through three: the render counter and the memo hand-off to renderIndoorView are gone)', () => {
    const sm = new SceneManager();
    let passes = 0;
    (sm as unknown as { renderer: unknown }).renderer = {
      domElement: { style: { visibility: 'visible' } }, autoClear: true, render: () => {}, clearDepth: () => {}, info: { programs: null },
    };
    sm.worldDrawHook = () => { passes++; };
    for (const n of [1, 2, 3]) {
      passes = 0;
      sm.render();
      expect([n, passes]).toEqual([n, 1]);
    }
    expect((sm as unknown as Record<string, unknown>).renderSerial).toBeUndefined();
    expect((sm as unknown as Record<string, unknown>).indoorView).toBeUndefined();
  });

  it('with no world draw hook (before the acgl2 install, after its dispose) a frame draws nothing: three\'s render is never called, with or without a frame hook, and the hook draws once it is set', () => {
    const sm = new SceneManager();
    let renders = 0;
    (sm as unknown as { renderer: unknown }).renderer = {
      domElement: { style: { visibility: 'visible' } }, autoClear: true, render: () => { renders++; }, clearDepth: () => {}, info: { programs: null },
    };
    sm.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
    expect(sm.worldDrawHook).toBeNull();
    sm.render();
    expect(renders).toBe(0);
    let framed = 0;
    sm.frameHook = (_r, drawWorld) => { framed++; drawWorld(); };
    sm.render();
    expect([framed, renders]).toEqual([1, 0]); // a frame hook runs around a world draw that is empty
    let passes = 0;
    sm.worldDrawHook = () => { passes++; };
    sm.render();
    expect([framed, passes, renders]).toEqual([2, 1, 0]); // the hook draws; three's own render still is not called by the manager
    sm.worldDrawHook = null; // teardown
    sm.render();
    expect([passes, renders]).toEqual([1, 0]);
  });
});
