import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { ClothingTable, type ClothingBaseEffect } from '@ac/dat-parser/file-types/ClothingTable.js';
import { LruMap } from '../utils/LruMap.js';

/**
 * ClothingTables - the portal.dat ClothingTable reads (parsed, cached): the clothing a character wears as plain data. Three-free; the old
 * ClothingRenderer's applyClothingEffect (no callers) is gone with its three-holding constructor.
 */
export class ClothingTables {
  private portalDb: DatDatabase;
  // ASSESS: bounded leak backstop (fresh-eyes audit 2026-06-10). Parsed
  // ClothingTables are plain data; 1024 covers far more distinct 0x10 files
  // than any session equips/sees, and a miss re-parses from the in-memory
  // portal DAT. No disposal needed on evict.
  private clothingCache = new LruMap<number, ClothingTable>(1024);

  constructor(portalDb: DatDatabase) {
    this.portalDb = portalDb;
  }

  /**
   * Load and parse a ClothingTable from portal.dat.
   */
  loadClothingTable(clothingTableId: number): ClothingTable | null {
    const cached = this.clothingCache.get(clothingTableId);
    if (cached) return cached;

    const data = this.portalDb.getFileData(clothingTableId);
    if (!data) return null;

    const ct = new ClothingTable(new DatReader(data));
    this.clothingCache.set(clothingTableId, ct);
    return ct;
  }

  /**
   * Get the clothing base effect for a given setup model.
   */
  getBaseEffect(clothingTableId: number, setupModelId: number): ClothingBaseEffect | null {
    const ct = this.loadClothingTable(clothingTableId);
    if (!ct) return null;
    return ct.clothingBaseEffects.get(setupModelId) ?? null;
  }

  /**
   * Get the number of cached ClothingTables.
   */
  get cacheSize(): number {
    return this.clothingCache.size;
  }

  /**
   * Clear all caches.
   */
  clear(): void {
    this.clothingCache.clear();
  }
}
