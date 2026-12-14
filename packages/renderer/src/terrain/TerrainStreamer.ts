import type { LandblockEvents } from '@ac/world-geom/records/landblockEvents.js';
import type { TerrainManager } from './TerrainManager.js';

/**
 * Streams the landscape's terrain DATA around the viewer and reports it on the landblock events record (@ac/world-geom records/landblockEvents.ts).
 *
 * It replaces TerrainRenderer. That class also built three.js meshes for every block (the base and overlay pools); acgl2 plans and meshes its own terrain from
 * the dats, and the three frame draws nothing, so those meshes were built for nobody. What remains is the part the world still needs: TerrainManager's
 * heights (terrain collision, the horizon ring, the object streamer) and the load / unload events acgl2's world feed follows.
 */
export class TerrainStreamer {
  constructor(
    private readonly terrainManager: TerrainManager,
    private readonly events: LandblockEvents,
  ) {}

  /** Load and unload blocks around the world position; the events record gets the unloads first, then the loads (the order the observer saw). */
  update(worldX: number, worldZ: number): { added: number; removed: number } {
    const { loaded, unloaded } = this.terrainManager.update(worldX, worldZ);
    if (unloaded.length > 0) this.events.pushUnloaded(unloaded);
    if (loaded.length > 0) this.events.pushLoaded(loaded);
    return { added: loaded.length, removed: unloaded.length };
  }

  /** How many blocks' data is loaded now. */
  get loadedBlockCount(): number {
    return this.terrainManager.getLoadedMeshes().size;
  }

  /** Every loaded block is reported unloaded (the world model must not keep one the streamer dropped), then the manager forgets them. */
  clear(): void {
    const ids = [...this.terrainManager.getLoadedMeshes().keys()];
    if (ids.length > 0) this.events.pushUnloaded(ids);
    this.terrainManager.clear();
  }
}
