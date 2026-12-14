/**
 * The landblock events record (@ac/world-geom records/landblockEvents.ts) and the terrain streamer that writes it (the acgl2 host's terrain feed). Ported from the
 * TerrainRenderer observer tests (C3-tr): the record reports what TerrainManager.update loaded and unloaded as the DATA loads, and clear() reports every
 * landblock whose data is loaded (F5 of the #441 review: a clear during a held arrival once left the world model holding blocks the renderer had dropped).
 *
 * Real TerrainStreamer on a fake terrain manager: no DOM, no dats.
 */
import { describe, expect, it } from 'vitest';
import { LandblockEvents } from '@ac/world-geom/records/landblockEvents.js';
import { TerrainStreamer } from '../packages/renderer/src/terrain/TerrainStreamer.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import { Acgl2FeedHub, type Acgl2WorldFeed } from '../packages/renderer/src/dreamweave/acgl2/feed.js';
import { createFarTerrainDriver } from '../packages/renderer/src/dreamweave/gfx/farTerrain.js';
import type { LandblockMesh } from '../packages/renderer/src/terrain/LandblockMesh.js';

const fid = (x: number, y: number) => TerrainManager.blockToFileId(x, y);
const IDS = [fid(0x40, 0x40), fid(0x41, 0x40), fid(0x40, 0x41)];

function drained(events: LandblockEvents): string[] {
  const out: string[] = [];
  events.drain((id, loaded) => { out.push(`${loaded ? 'load' : 'unload'} ${id.toString(16)}`); });
  return out;
}

function rig() {
  const live = new Map<number, LandblockMesh>();
  let script: { loaded: number[]; unloaded: number[] } | null = null;
  const manager = {
    clear: () => { live.clear(); },
    getLoadedMeshes: () => live,
    update: () => {
      if (script) { const r = script; script = null; for (const id of r.unloaded) live.delete(id); for (const id of r.loaded) live.set(id, {} as LandblockMesh); return r; }
      const loaded = IDS.filter((id) => !live.has(id));
      for (const id of loaded) live.set(id, {} as LandblockMesh);
      return { loaded, unloaded: [] as number[] };
    },
  } as unknown as TerrainManager;
  const events = new LandblockEvents();
  const streamer = new TerrainStreamer(manager, events);
  return { streamer, events, next: (s: { loaded: number[]; unloaded: number[] }) => { script = s; } };
}

describe('terrain streamer -> landblock events record', () => {
  it('reports the loaded ids as the data loads, and counts the blocks', () => {
    const { streamer, events } = rig();
    expect(streamer.update(0x40 * 192 + 96, 0x40 * 192 + 96)).toEqual({ added: 3, removed: 0 });
    expect(streamer.loadedBlockCount).toBe(3);
    expect(drained(events)).toEqual(IDS.map((id) => `load ${id.toString(16)}`));
    expect(streamer.update(0x40 * 192 + 96, 0x40 * 192 + 96)).toEqual({ added: 0, removed: 0 });
    expect(events.pending).toBe(0);
  });

  it('one update appends its unloads before its loads, so an id in both ends loaded', () => {
    const { streamer, events, next } = rig();
    next({ loaded: [0x10, 0x20], unloaded: [0x20, 0x30] });
    streamer.update(0, 0);
    expect(drained(events)).toEqual(['unload 20', 'unload 30', 'load 10', 'load 20']);
  });

  it('clear() reports EVERY loaded landblock as unloaded, then forgets them; with nothing loaded it reports nothing', () => {
    const { streamer, events } = rig();
    streamer.clear();
    expect(events.pending).toBe(0);
    streamer.update(0x40 * 192 + 96, 0x40 * 192 + 96);
    drained(events);
    streamer.clear();
    expect(drained(events)).toEqual(IDS.map((id) => `unload ${id.toString(16)}`));
    expect(streamer.loadedBlockCount).toBe(0);
  });
});

describe('landblock events record', () => {
  it('keeps order across pushes and grows past its first capacity without losing or reordering an event', () => {
    const e = new LandblockEvents();
    const want: string[] = [];
    for (let i = 0; i < 500; i++) {
      const id = (0xa9b40000 + i * 0x10000 + 0xffff) >>> 0;
      if (i % 3 === 0) { e.pushUnloaded([id]); want.push(`unload ${id.toString(16)}`); } else { e.pushLoaded([id]); want.push(`load ${id.toString(16)}`); }
    }
    expect(e.pending).toBe(500);
    expect(drained(e)).toEqual(want);
    expect(e.pending).toBe(0);
  });

  it('forgets an event before its sink runs: a throwing sink loses that one event and keeps the rest for the next drain', () => {
    const e = new LandblockEvents();
    e.pushLoaded([1, 2, 3]);
    const seen: number[] = [];
    expect(() => e.drain((id) => { seen.push(id); if (id === 2) throw new Error('sink'); })).toThrow('sink');
    expect(seen).toEqual([1, 2]);
    expect(drained(e)).toEqual(['load 3']);
  });

  it('reuses its storage: after a drain a refill of the same size does not grow it (events stay in order)', () => {
    const e = new LandblockEvents();
    for (let round = 0; round < 5; round++) {
      e.pushLoaded(Array.from({ length: 60 }, (_, i) => round * 100 + i));
      expect(drained(e)).toHaveLength(60);
    }
    e.pushLoaded([7]);
    e.pushUnloaded([8]);
    expect(drained(e)).toEqual(['load 7', 'unload 8']);
  });

  it('far-terrain scheme: retail by default; the driver writes it through setFarLodScheme and an unchanged value does nothing', () => {
    const e = new LandblockEvents();
    expect(e.farLodScheme).toBe('retail');
    const gfx = { get: () => ({ active: 'high' }), subscribe: () => () => {} } as never;
    const drv = createFarTerrainDriver(gfx, () => 2, () => e);
    expect(drv.apply()).toBe('high');
    expect(e.farLodScheme).toBe('high');
    e.setFarLodScheme('high');
    expect(e.farLodScheme).toBe('high');
  });
});

describe('the feed hub follows the record', () => {
  const collect = () => {
    const calls: string[] = [];
    const feed: Acgl2WorldFeed = {
      loadBlock: (id) => { calls.push(`load ${id.toString(16)}`); return true; },
      setObjectsLoaded: () => {},
      unloadBlock: (id) => { calls.push(`unload ${id.toString(16)}`); },
    };
    return { calls, feed };
  };

  it('a record event reaches the hub on sync, not before; without a record sync does nothing', () => {
    const e = new LandblockEvents();
    const hub = new Acgl2FeedHub(undefined, e);
    const { calls, feed } = collect();
    hub.attach(feed);
    e.pushLoaded([0xa9b4ffff]);
    expect(calls).toEqual([]);
    hub.sync();
    expect(calls).toEqual(['load a9b4ffff']);
    expect(hub.counts.landblocks).toBe(1);
    expect(() => new Acgl2FeedHub().sync()).not.toThrow();
  });

  it('a block that unloads and loads again between two syncs ends loaded, and a throwing world is reported without stopping the drain', () => {
    const e = new LandblockEvents();
    const errors: string[] = [];
    const hub = new Acgl2FeedHub((where) => { errors.push(where); }, e);
    const seen: string[] = [];
    hub.attach({
      loadBlock: (id) => { seen.push(`load ${id.toString(16)}`); if (id === 0x1) throw new Error('world'); return true; },
      setObjectsLoaded: () => {},
      unloadBlock: (id) => { seen.push(`unload ${id.toString(16)}`); },
    });
    e.pushLoaded([0x2]);
    hub.sync();
    e.pushUnloaded([0x2]);
    e.pushLoaded([0x1, 0x2]);
    hub.sync();
    expect(seen).toEqual(['load 2', 'unload 2', 'load 1', 'load 2']);
    expect(errors).toEqual(['loadBlock']);
    expect(hub.counts.landblocks).toBe(2);
  });
});
