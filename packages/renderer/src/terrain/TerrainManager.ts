import { LandblockMesh } from './LandblockMesh.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';

/**
 * TerrainManager — manages loading/unloading of terrain landblocks
 * around the camera position.
 *
 * Each landblock covers 192m × 192m in world space.
 * World position: x = blockX * 192, z = blockY * 192
 * where blockX = (landblockId >> 24) & 0xFF, blockY = (landblockId >> 16) & 0xFF
 */
export interface TerrainManagerConfig {
  /** How many landblocks to load around the camera in each direction (default: 2 = 5×5 grid) */
  loadRadius?: number;
  /** LandHeightTable from RegionDesc for accurate terrain heights */
  landHeightTable?: Float32Array;
}

export interface CellLandblockData {
  heights: number[];
  terrain?: number[];
}

/**
 * A read-only block read (TerrainManager.readBlock): `absent` (no such file, no cell.dat yet, or unreadable bytes),
 * `pending` (the file exists in a streamed DAT but is not resident yet: the read missed and the store is fetching it), or
 * the block's data.
 */
export type CellLandblockRead = { kind: 'absent' } | { kind: 'pending' } | { kind: 'data'; data: CellLandblockData };
const READ_ABSENT: CellLandblockRead = Object.freeze({ kind: 'absent' });
const READ_PENDING: CellLandblockRead = Object.freeze({ kind: 'pending' });

export interface DatDatabaseLike {
  hasFile(fileId: number): boolean;
  getReader(fileId: number): any;
}

export interface CellLandblockReader {
  read(reader: any): CellLandblockData;
}

export class TerrainManager {
  private loadRadius: number;
  /** The radius the last update() loaded the grid at (0 before the first): setLoadRadius takes effect only on the next update. */
  private loadedRadius = 0;
  /** The centre block of the last update()'s grid (null before the first). */
  private loadedCentre: { blockX: number; blockY: number } | null = null;
  private loadedBlocks: Map<number, LandblockMesh> = new Map();
  private cellDb: DatDatabaseLike | null = null;
  private landblockReader: CellLandblockReader | null = null;
  private landHeightTable: Float32Array | undefined;

  constructor(config?: TerrainManagerConfig) {
    this.loadRadius = config?.loadRadius ?? 2;
    this.landHeightTable = config?.landHeightTable;
  }

  /** Set the land height table (from RegionDesc) for accurate terrain heights */
  setLandHeightTable(table: Float32Array): void {
    this.landHeightTable = table;
  }

  /** Current radius in landblocks (the grid is (2R+1)² blocks — LScape::mid_width). */
  getLoadRadius(): number {
    return this.loadRadius;
  }

  /**
   * The radius the grid is actually loaded at: the radius of the last update() (0 before the first). After a
   * setLoadRadius raise it stays at the old radius until the next update() loads the wider window. A plain field read.
   */
  getLoadedRadius(): number {
    return this.loadedRadius;
  }

  /**
   * CORE.17.h.g.a — resize the streamed grid (retail LScape::SetMidRadius @
   * 00504c00: only a positive radius is accepted; mid_width = 2R + 1). The
   * next update() loads the blocks a larger window now needs and unloads the
   * ones a smaller window no longer covers — already-loaded blocks inside the
   * new window are kept as they are. Returns whether the radius changed.
   */
  setLoadRadius(radius: number): boolean {
    if (!Number.isInteger(radius) || radius <= 0) return false;
    if (radius === this.loadRadius) return false;
    this.loadRadius = radius;
    return true;
  }

  /** Connect the terrain manager to a cell.dat database and parser */
  init(cellDb: DatDatabaseLike, landblockReader: CellLandblockReader): void {
    this.cellDb = cellDb;
    this.landblockReader = landblockReader;
  }

  /** Convert world coordinates to landblock grid coordinates */
  static worldToBlock(worldX: number, worldZ: number): { blockX: number; blockY: number } {
    return {
      blockX: Math.floor(worldX / 192) & 0xff,
      blockY: Math.floor(worldZ / 192) & 0xff,
    };
  }

  /** Convert block grid coordinates to a landblock file ID (for cell.dat) */
  static blockToFileId(blockX: number, blockY: number): number {
    return (((blockX & 0xff) << 24) | ((blockY & 0xff) << 16) | 0xffff) >>> 0;
  }

  /** Extract block coordinates from a landblock file ID */
  static fileIdToBlock(fileId: number): { blockX: number; blockY: number } {
    return {
      blockX: (fileId >> 24) & 0xff,
      blockY: (fileId >> 16) & 0xff,
    };
  }

  /**
   * Update terrain around the given world position.
   * Loads new landblocks within radius, unloads those outside.
   */
  update(worldX: number, worldZ: number): { loaded: number[]; unloaded: number[] } {
    if (!this.cellDb || !this.landblockReader) {
      return { loaded: [], unloaded: [] };
    }

    const { blockX, blockY } = TerrainManager.worldToBlock(worldX, worldZ);
    const r = this.loadRadius;
    const neededIds = new Set<number>();

    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        const bx = blockX + dx;
        const by = blockY + dy;
        if (bx >= 0 && bx <= 0xff && by >= 0 && by <= 0xff) {
          neededIds.add(TerrainManager.blockToFileId(bx, by));
        }
      }
    }

    // Unload blocks no longer needed
    const unloaded: number[] = [];
    for (const id of this.loadedBlocks.keys()) {
      if (!neededIds.has(id)) {
        this.loadedBlocks.delete(id);
        unloaded.push(id);
      }
    }

    // Load new blocks (synchronously: every needed block is loaded, or absent from the DAT, when this returns)
    const loaded: number[] = [];
    for (const id of neededIds) {
      if (!this.loadedBlocks.has(id) && this.cellDb.hasFile(id)) {
        try {
          const reader = this.cellDb.getReader(id);
          const lb = this.landblockReader.read(reader);
          const mesh = new LandblockMesh({
            ...lb,
            landHeightTable: this.landHeightTable,
            landblockId: id,
          });
          this.loadedBlocks.set(id, mesh);
          loaded.push(id);
        } catch {
          // Skip unreadable landblocks
        }
      }
    }

    this.loadedRadius = r;
    this.loadedCentre = { blockX, blockY };
    return { loaded, unloaded };
  }

  /**
   * The centre block of the grid the last update() loaded (null before the first): the block the loaded square is centred on.
   * A plain field read.
   */
  getLoadedCentre(): { blockX: number; blockY: number } | null {
    return this.loadedCentre;
  }

  /**
   * DreamWeave horizon ring: read one landblock's raw heights and terrain words WITHOUT loading it (no mesh is built and
   * nothing is cached here; the caller caches). Null when the manager has no cell.dat yet, the block is absent, or the read
   * throws. Copied from the far-terrain spike (spike/far-terrain 1b94cb1).
   */
  readBlockData(fileId: number): CellLandblockData | null {
    const r = this.readBlock(fileId);
    return r.kind === 'data' ? r.data : null;
  }

  /**
   * readBlockData with the reason for a missing block. A streamed DAT answers a read of a file that exists but is not resident
   * with null (getReader then throws) and records a miss (DatMiss.ts): that is `pending`. A throw with no miss recorded is a
   * bad block, `absent`, so a corrupt file can never hold a caller waiting forever.
   */
  readBlock(fileId: number): CellLandblockRead {
    if (!this.cellDb || !this.landblockReader || !this.cellDb.hasFile(fileId)) return READ_ABSENT;
    const epoch = datMissEpoch();
    try {
      return { kind: 'data', data: this.landblockReader.read(this.cellDb.getReader(fileId)) };
    } catch {
      return noDatMissSince(epoch) ? READ_ABSENT : READ_PENDING;
    }
  }

  /** The land height table (undefined: heights are raw * 2). */
  getLandHeightTable(): Float32Array | undefined {
    return this.landHeightTable;
  }

  /** Get a loaded landblock mesh by file ID */
  getMesh(fileId: number): LandblockMesh | undefined {
    return this.loadedBlocks.get(fileId);
  }

  /** Get all currently loaded meshes */
  getLoadedMeshes(): Map<number, LandblockMesh> {
    return this.loadedBlocks;
  }

  /** Clear all loaded terrain */
  clear(): void {
    this.loadedBlocks.clear();
    this.loadedRadius = 0;
    this.loadedCentre = null;
  }
}
