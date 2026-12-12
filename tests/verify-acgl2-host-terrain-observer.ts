/**
 * TerrainRenderer's landblock observer (the acgl2 host's terrain feed): it reports what TerrainManager.update loaded and unloaded as the
 * DATA loads, and clear() reports every landblock whose data is loaded - including the ones a deferred arrival has not built visuals for
 * yet (F5 of the #441 review: clear() used to report only `this.meshes`, the built ones, so a clear during a held arrival left the
 * world model holding blocks the renderer had dropped).
 *
 * Real TerrainRenderer on a fake terrain manager: no DOM, no dats.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { TerrainRenderer } from '../packages/renderer/src/terrain/TerrainRenderer.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import type { LandblockMesh } from '../packages/renderer/src/terrain/LandblockMesh.js';

const fid = (x: number, y: number) => TerrainManager.blockToFileId(x, y);
const IDS = [fid(0x40, 0x40), fid(0x41, 0x40), fid(0x40, 0x41)];

function rig() {
  const live = new Map<number, LandblockMesh>();
  const manager = {
    clear: () => { live.clear(); },
    getLoadedMeshes: () => live,
    getMesh: (id: number) => live.get(id),
    update: () => { const loaded = IDS.filter((id) => !live.has(id)); for (const id of loaded) live.set(id, {} as LandblockMesh); return { loaded, unloaded: [] as number[] }; },
  } as unknown as TerrainManager;
  const tr = new TerrainRenderer(new THREE.Scene(), manager);
  const events: string[] = [];
  tr.setLandblockObserver((loaded, unloaded) => { events.push(`loaded=${[...loaded].sort().join(',')} unloaded=${[...unloaded].sort().join(',')}`); });
  return { tr, events };
}

describe('TerrainRenderer landblock observer', () => {
  it('reports the loaded ids as the data loads, before any deferred visuals are built', () => {
    const { tr, events } = rig();
    tr.update(0x40 * 192 + 96, 0x40 * 192 + 96, { deferVisuals: true });
    expect(tr.meshCount).toBe(0); // nothing built yet
    expect(events).toEqual([`loaded=${[...IDS].sort().join(',')} unloaded=`]);
  });

  it('clear() during a held (deferred) arrival reports EVERY loaded landblock as unloaded, though none has a built mesh', () => {
    const { tr, events } = rig();
    tr.update(0x40 * 192 + 96, 0x40 * 192 + 96, { deferVisuals: true });
    events.length = 0;
    tr.clear();
    expect(events).toEqual([`loaded= unloaded=${[...IDS].sort().join(',')}`]);
  });

  it('clear() with nothing loaded reports nothing', () => {
    const { tr, events } = rig();
    tr.clear();
    expect(events).toEqual([]);
  });
});
