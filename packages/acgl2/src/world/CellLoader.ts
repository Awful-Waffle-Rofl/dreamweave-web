/**
 * Cell filing (M2, A2.2): env cells as part lists in the World. `loadCell` builds the cell's mesh through CellLib and files it, plus every static object
 * (stab) inside it, into the cell's list; `unloadCell` gives all of it back.
 *
 *  - The cell's own mesh is one part (`PART_CELL | PART_CELL_MESH`) at the cell frame; its outside-portal punch id is the one CellLib registered with the World (`CellRec.punchId`), given to the part as its punch.
 *  - A stab goes through `ModelLib.objectFor` + `World.addCellObject` at its exact DAT frame (landblock-local frame plus the block offset, what the three.js
 *    EnvCellRenderer does and what `WorldLoader` does for a landblock static). Its parts are filed in the OWNER cell's list and in every cell the stab reaches into
 *    (world-geom `cellStaticSpill`, computed per stab), so a stair bigger than its room is found from either room. Parts share the World's draw-once stamp
 *    with outdoor parts: `World.claimPart`.
 *  - WHICH stabs acgl2 takes (`CellStabPolicy`): a Setup with a default animation loops it (C3-an; retail makes every DAT static the same STATIC object, `CEnvCell::init_static_objects @ 0052c350`):
 *    it is held by the landscape's static-animation layer (`StaticAnimations.tryAddCell`: one mechanism for both), filed in the stab's cells' lists as a dynamic-band object, and given back
 *    with the cell. A stab the layer refuses is filed at its Resting frame. A Setup with a default SCRIPT (torch flames, brazier fire) is a static mesh plus emitters; the mesh is
 *    filed here and the emitters stay with three (its script anchor), and a Setup with BOTH gets both: the anchor and the animated pose.
 *  - The cell's block slot: the landblock's own when loaded, else a terrain-less cell-only block (World.ensureCellBlock). A block holding open cells is never
 *    evicted and keeps its slot when its terrain is unloaded.
 *  - Refusal: `loadCell` is false (nothing kept) when the dats have no such cell, or the world is full and no block farther from the focus can give up its slot.
 *
 * Load-time only; nothing here is in the frame path.
 */
import { acFrameMatrix, cellStaticSpill, getPartPlacements, type Box, type SpillSources } from '@ac/world-geom';
import type { CellStruct } from '@ac/dat-parser/file-types/Environment.js';
import { PortalFileType } from '@ac/dat-parser/DatFileType.js';
import type { CellLib, CellRec, CellSource } from './CellLib.js';
import type { ModelLib } from './ModelLib.js';
import { BLOCK_SIZE, PART_CELL, PART_CELL_MESH, type World } from './World.js';
import { CELL_LIGHT_FLOATS, type CellLightStore } from './CellLights.js';
import { structuralMisses } from './MissGate.js';
import type { StaticAnimations } from './StaticAnimations.js';

interface V3 { x: number; y: number; z: number }
interface Q4 { w: number; x: number; y: number; z: number }
interface FrameLike { origin: V3; orientation: Q4 }

/** What a cell supplies beyond its mesh source: its statics and portals (an EnvCell has all of it). */
export interface CellData {
  cellStruct: CellStruct;
  source: CellSource & {
    staticObjects: ReadonlyArray<{ id: number; frame: FrameLike }>;
  };
}

/** Where cells are read from (CellLib.read on real dats; a fake in tests). */
export interface CellReader { read(cellId: number): CellData | null }

/** The slots cells live in (WorldLoader.slotForCell). */
export interface CellSlots { slotForCell(landblockId: number): number }

export interface CellStabPolicy {
  /**
   * File a stab whose Setup has a default animation (default true, C3-an). With the static-animation layer it is HELD: a dynamic-band object that loops the animation at retail's
   * pace (`StaticAnimations.tryAddCell`); one the layer refuses (a hook that restyles the object, an unreadable animation, a full band) and every animated stab of a loader
   * built without the layer is filed at its Resting frame as a static part. false: not filed at all (the stab is not drawn).
   */
  fileAnimated: boolean;
  /** File a stab whose Setup has a default script (the mesh only; the emitters stay on three; default true). */
  fileScripted: boolean;
}

export const DEFAULT_STAB_POLICY: Readonly<CellStabPolicy> = { fileAnimated: true, fileScripted: true };

export interface CellLoaderStats {
  /** Cells held now. */
  cells: number;
  /** `loadCell` calls that returned false: no data for the id / the world was full. */
  noData: number;
  refused: number;
  /** Stabs filed, stabs not filed because their Setup is animated (or scripted, when the policy says so), stabs filed in at least one other cell. */
  stabs: number;
  animatedSkipped: number;
  /** Animated stabs HELD by the static-animation layer (they loop), and animated stabs filed at their Resting frame because the layer refused them or there is none. Both count in `stabs` too. */
  animatedHeld: number;
  animatedRest: number;
  /** Stabs whose Setup has a DefaultAnimation, counted before any policy or filing (a census: the dat's own count of what is in the loaded cells). */
  animatedSeen: number;
  scriptedSkipped: number;
  spilled: number;
  /** A stab whose spill could not be computed (a cell on its portal walk has no dat data): filed in its own cell only. */
  spillUnknown: number;
  /** Cells with an outside-portal punch but no drawable mesh: they have no part to carry the punch, so it is dropped. 0 in the retail dat (measured over all 734976 env cells). */
  punchOnlyDropped: number;
}

/** Why a stab of a loaded cell is not filed in acgl2: `animated` / `scripted` by the policy, `noModel` when its id names no readable Setup or GfxObj, `noGeometry` when it has nothing drawable. */
export type UnfiledReason = 'animated' | 'scripted' | 'noModel' | 'noGeometry';
/** A stab of the cell's DAT list that acgl2 did NOT file: `index` is its position in the EnvCell's `staticObjects`, `id` its Setup / GfxObj id. */
export interface UnfiledStab { index: number; id: number; reason: UnfiledReason }
/** What a loaded cell's stabs came to: `filed` = positions in the EnvCell's `staticObjects` that acgl2 holds parts for, `unfiled` = the rest (with `id` 0 entries skipped). */
export interface CellStabs { readonly filed: readonly number[]; readonly unfiled: readonly UnfiledStab[] }

interface LoadedCell { rec: CellRec; slot: number; punchId: number; parts: number; stabs: number; filed: number[]; unfiled: UnfiledStab[] }

/** `lights`: the Setup's LightInfo as [offset x, y, z (render axes), r, g, b (bytes / 255), intensity, falloff] each. */
interface StabInfo { animated: boolean; animId: number; scripted: boolean; lights: number[]; parts: Array<{ box: Box; frame: FrameLike | null; scale: V3 | null }> }

/** The model-keyed caches (a Setup's or GfxObj's boxes: small, shared by every block) hold this many entries; the oldest go first. */
const CACHE_LIMIT = 4096;

/** `map.set` that drops the oldest entry past `CACHE_LIMIT` (a Map iterates in insertion order). */
function remember<K, V>(map: Map<K, V>, key: K, value: V): V {
  if (map.size >= CACHE_LIMIT) map.delete(map.keys().next().value as K);
  map.set(key, value);
  return value;
}

export class CellLoader {
  private readonly loaded = new Map<number, LoadedCell>();
  /** The cell-keyed caches are per BLOCK (key: the landblock's high 16 bits) and live while the block has an open cell, so a 600-cell dungeon is parsed once
   *  whole, however many neighbours its spill reads touch. Dropped with the block's last cell. */
  private readonly blockCaches = new Map<number, { cells: Map<number, CellData | null>; boxes: Map<number, Box | null> }>();
  private readonly gfxBoxCache = new Map<number, Box | null>();
  private readonly stabCache = new Map<number, StabInfo | null>();
  private readonly scratchM = new Float64Array(16);
  readonly stats: CellLoaderStats = { cells: 0, noData: 0, refused: 0, stabs: 0, animatedSkipped: 0, animatedHeld: 0, animatedRest: 0, animatedSeen: 0, scriptedSkipped: 0, spilled: 0, spillUnknown: 0, punchOnlyDropped: 0 };

  constructor(
    private readonly world: World,
    private readonly lib: ModelLib,
    private readonly cells: CellLib,
    private readonly reader: CellReader,
    private readonly slots: CellSlots,
    readonly policy: CellStabPolicy = { ...DEFAULT_STAB_POLICY },
    /** Where each cell's static lights are filed for the per-frame pool (see CellLights.ts); null = none are kept. */
    private readonly lightStore: CellLightStore | null = null,
    /** The default-animation statics layer (`WorldLoader.statics`): holds the animated stabs. null = none (an animated stab is then filed at its Resting frame). */
    private readonly statics: StaticAnimations | null = null,
  ) {}

  has(cellId: number): boolean { return this.loaded.has(cellId >>> 0); }
  get liveCells(): number { return this.loaded.size; }
  /** What was filed for one cell (tests, diagnostics). */
  info(cellId: number): Readonly<LoadedCell> | undefined { return this.loaded.get(cellId >>> 0); }

  /** Build cell `cellId` (a FULL id, cell index 0x0100 and up) and file it. True when the cell is held (also when it was already); false when nothing was taken. */
  loadCell(cellId: number): boolean {
    const id = cellId >>> 0;
    if (this.loaded.has(id)) return true;
    if ((id & 0xffff) < 0x100 || (id & 0xffff) === 0xffff) { this.stats.noData++; return false; }
    const data = this.read(id);
    if (!data) { this.stats.noData++; this.dropBlockCaches(id); return false; }
    // A Surface of the cell has not arrived (streaming): the cell's mesh would bind the magenta missing layer for good. Not taken now; the host asks again.
    if (this.lib.surfacesPending(data.source.surfaces)) { this.stats.noData++; this.dropBlockCaches(id); return false; }
    const slot = this.slots.slotForCell(id);
    if (slot < 0) { this.stats.refused++; this.dropBlockCaches(id); return false; }
    this.lib.beginLoad();
    const rec = this.cells.acquireBuilt(id, data.cellStruct, data.source);
    if (!this.world.openCell(id, slot)) { this.cells.release(rec); this.stats.refused++; this.dropBlockCaches(id); return false; }
    const bx = (id >>> 24) & 0xff, by = (id >>> 16) & 0xff;
    const ox = bx * BLOCK_SIZE, oz = by * BLOCK_SIZE;
    const entry: LoadedCell = { rec, slot, punchId: -1, parts: 0, stabs: 0, filed: [], unfiled: [] };

    const stats = this.stats, before = { ...stats }; // restored if the cell is undone below

    // The cell's own mesh.
    const m = this.cells.writeWorldMatrix(rec, this.scratchM);
    // A cell with a punch but no drawable mesh (chain < 0, punchCount > 0) has no part to carry the punch, so the punch is not drawn. CellLib allows that state;
    // no retail cell is in it (0 of 734976 env cells, measured), so it is counted (`punchOnlyDropped`) to show up for a modded or other-era dat.
    if (rec.chain < 0 && rec.punchId >= 0) this.stats.punchOnlyDropped++;
    if (rec.chain >= 0) {
      const part = this.world.addCellPart(id, rec.chain, m, m[12], m[13], m[14], PART_CELL | PART_CELL_MESH, rec.punchId);
      if (part >= 0) { entry.parts++; entry.punchId = rec.punchId; }
    }
    // The indoor view's backdrop clip reads the cell's hole and see-through boxes with its world matrix (BackdropClip.ts); given back with the cell.
    this.world.backdrop.setCell(id, m, rec.holeBoxes, rec.seeThroughBoxes);

    // Its stabs. A stab whose model (Setup, GfxObj, a mesh Surface) is still on its way (streaming) must not be dropped for the cell's lifetime: the cell is undone after the loop and
    // refused, and the host's retry (`CELL_REFUSED_RETRY_FRAMES`) builds it again when the file is here. A model the dat does not hold at all moves no counter and stays a final noModel.
    const lights: number[] = [];
    const stabList = data.source.staticObjects;
    let stabMissed = false;
    for (let si = 0; si < stabList.length; si++) {
      const stab = stabList[si];
      if (!stab.id) continue;
      let m = structuralMisses();
      const info = this.stabInfo(stab.id);
      if (structuralMisses() !== m) { stabMissed = true; break; } // the first miss decides: the rest would be built (neighbour reads, parts) only to be undone
      if (!info) { entry.unfiled.push({ index: si, id: stab.id, reason: 'noModel' }); continue; }
      // A stab's DAT lights join the cell's pool whether or not acgl2 files the stab: an animated or scripted stab stays on three, but its LightInfo still counts in the
      // cell's light pool there (and a stab with no drawable geometry can still carry a light), so the bake and the objects must see it too.
      const sm = acFrameMatrix(stab.frame.origin, stab.frame.orientation, null);
      sm[12] += ox; sm[14] += oz;
      if (info.lights.length > 0) {
        // The object frame applied to each LightInfo offset (render axes): the world position of a static light.
        for (let k = 0; k + CELL_LIGHT_FLOATS <= info.lights.length; k += CELL_LIGHT_FLOATS) {
          const lx = info.lights[k], ly = info.lights[k + 1], lz = info.lights[k + 2];
          lights.push(sm[0] * lx + sm[4] * ly + sm[8] * lz + sm[12], sm[1] * lx + sm[5] * ly + sm[9] * lz + sm[13], sm[2] * lx + sm[6] * ly + sm[10] * lz + sm[14],
            info.lights[k + 3], info.lights[k + 4], info.lights[k + 5], info.lights[k + 6], info.lights[k + 7]);
        }
      }
      if (info.animated) this.stats.animatedSeen++;
      if (info.animated && !this.policy.fileAnimated) { this.stats.animatedSkipped++; entry.unfiled.push({ index: si, id: stab.id, reason: 'animated' }); continue; }
      if (info.scripted && !this.policy.fileScripted) { this.stats.scriptedSkipped++; entry.unfiled.push({ index: si, id: stab.id, reason: 'scripted' }); continue; }
      m = structuralMisses();
      const orec = this.lib.objectFor(stab.id, false);
      if (structuralMisses() !== m) { stabMissed = true; break; }
      if (!orec) { entry.unfiled.push({ index: si, id: stab.id, reason: 'noModel' }); continue; }
      const spill = this.spillOf(id, stab, info, data);
      let n = 0;
      if (info.animated && this.statics) {
        // C3-an: a looping stab is a dynamic-band object filed in its cells' lists (the owner, then the spill), posed on frame 0 now and stepped by `updateStatics`.
        m = structuralMisses();
        const held = this.statics.tryAddCell(id, [id, ...spill], stab.id, info.animId, orec, sm);
        if (structuralMisses() !== m) { stabMissed = true; break; } // its Animation is still on its way: the retry builds the cell again (a refused stab would stay at its Resting frame for the cell's life)
        if (held) { n = orec.parts.length; this.stats.animatedHeld++; }
      }
      if (n === 0) {
        n = this.world.addCellObject(id, orec, sm, PART_CELL, spill, info.scripted ? this.lib.uvVelocityOf(stab.id) : null); // a scripted stab's DefaultScript texture scroll (ScriptScroll.ts)
        if (n > 0 && info.animated) this.stats.animatedRest++;
      }
      if (n > 0) {
        entry.parts += n; entry.stabs++; this.stats.stabs++; entry.filed.push(si);
        if (spill.length > 0) this.stats.spilled++;
      } else entry.unfiled.push({ index: si, id: stab.id, reason: 'noGeometry' });
    }
    if (stabMissed) {
      // Undo exactly what this call did (as `unloadCell` does for a held cell) and count nothing: the retry counts the stabs once.
      this.statics?.removeCell(id);
      this.world.removeCell(id);
      this.world.backdrop.dropCell(id);
      this.cells.release(rec);
      Object.assign(stats, before); // every counter this attempt moved (stabs, skips, spills, punchOnlyDropped, spillUnknown): the retry counts them once. A refused attempt is not counted as `noData` either.
      this.dropBlockCaches(id);
      return false;
    }
    this.lightStore?.set(id, lights.length > 0 ? Float64Array.from(lights) : null);
    this.loaded.set(id, entry);
    this.stats.cells = this.loaded.size;
    return true;
  }

  /** Give cell `cellId` back: its parts, list nodes, punch id, and the CellLib record (mesh, surfaces, texture layers). A cell that is not held is ignored. */
  unloadCell(cellId: number): void {
    const id = cellId >>> 0;
    const c = this.loaded.get(id);
    if (!c) return;
    this.lightStore?.delete(id);
    this.statics?.removeCell(id);
    this.world.removeCell(id);
    this.world.backdrop.dropCell(id);
    this.cells.release(c.rec);
    this.loaded.delete(id);
    this.stats.cells = this.loaded.size;
    this.dropBlockCaches(id);
  }

  /** Which of a loaded cell's stabs acgl2 filed and which it did not (A2.5: hide only what was filed). Undefined when the cell is not held. The arrays are the loader's own: do not modify. */
  stabsOf(cellId: number): CellStabs | undefined {
    const c = this.loaded.get(cellId >>> 0);
    return c ? { filed: c.filed, unfiled: c.unfiled } : undefined;
  }

  /** Forget the block's parsed cells and boxes once no cell of the block is open. */
  private dropBlockCaches(id: number): void {
    const key = id >>> 16;
    if (!this.blockCaches.has(key)) return;
    for (const k of this.loaded.keys()) if (k >>> 16 === key) return;
    this.blockCaches.delete(key);
  }

  private blockCache(id: number): { cells: Map<number, CellData | null>; boxes: Map<number, Box | null> } {
    const key = id >>> 16;
    let b = this.blockCaches.get(key);
    if (!b) { b = { cells: new Map(), boxes: new Map() }; this.blockCaches.set(key, b); }
    return b;
  }

  // ------------------------------------------------------------------------------------------------------------------ spill

  private read(id: number): CellData | null {
    const cache = this.blockCache(id).cells;
    const have = cache.get(id);
    if (have !== undefined) return have;
    let d: CellData | null = null;
    const missed = structuralMisses();
    try { d = this.reader.read(id); } catch { d = null; }
    if (structuralMisses() === missed) cache.set(id, d); // a cell (or its Environment) still on its way is not cached as absent
    return d;
  }

  /** The full ids of the OTHER cells stab `stab` of cell `ownerId` reaches into (world-geom `cellStaticSpill` over this stab alone), deduplicated. */
  private spillOf(ownerId: number, stab: { id: number; frame: FrameLike }, info: StabInfo, owner: CellData): number[] {
    if (info.parts.length === 0) return NO_SPILL;
    const prefix = (ownerId & 0xffff0000) >>> 0;
    const src: SpillSources = {
      envCell: (cid) => {
        const d = (cid >>> 0) === ownerId ? owner : this.read(cid >>> 0);
        if (!d) return null;
        return { staticObjects: (cid >>> 0) === ownerId ? [stab] : d.source.staticObjects, cellPortals: d.source.cellPortals };
      },
      cellBox: (cid) => this.cellBox(cid >>> 0),
      staticParts: () => info.parts,
    };
    const answer = cellStaticSpill(ownerId, src);
    if (!answer) { this.stats.spillUnknown++; return NO_SPILL; }
    if (answer.length === 0) return NO_SPILL;
    const out: number[] = [];
    for (const low of answer) { const full = (prefix | low) >>> 0; if (full !== ownerId && !out.includes(full)) out.push(full); }
    return out;
  }

  /** A cell's box in landblock-local AC coordinates: its vertices through its frame. */
  private cellBox(id: number): Box | null {
    const cache = this.blockCache(id).boxes;
    const have = cache.get(id);
    if (have !== undefined) return have;
    const missed = structuralMisses();
    const d = this.read(id);
    let box: Box | null = null;
    if (d) {
      const q = d.source.position.orientation, o = d.source.position.origin;
      const b: Box = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
      for (const v of d.cellStruct.vertexArray.vertices.values()) {
        const r = rotate(q, v.origin);
        const x = o.x + r.x, y = o.y + r.y, z = o.z + r.z;
        if (x < b.minX) b.minX = x; if (x > b.maxX) b.maxX = x;
        if (y < b.minY) b.minY = y; if (y > b.maxY) b.maxY = y;
        if (z < b.minZ) b.minZ = z; if (z > b.maxZ) b.maxZ = z;
      }
      if (b.minX <= b.maxX) box = b;
    }
    if (structuralMisses() === missed) cache.set(id, box); // a neighbour still on its way: no box cached as absent (the stab's spill would skip it for good)
    return box;
  }

  private gfxBox(gfxId: number): Box | null {
    const have = this.gfxBoxCache.get(gfxId);
    if (have !== undefined) return have;
    const missed = structuralMisses();
    const g = this.lib.gfxObj(gfxId);
    let box: Box | null = null;
    if (g?.vertexArray && g.vertexArray.vertices.size > 0) {
      box = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
      for (const v of g.vertexArray.vertices.values()) {
        const o = v.origin;
        if (o.x < box.minX) box.minX = o.x; if (o.x > box.maxX) box.maxX = o.x;
        if (o.y < box.minY) box.minY = o.y; if (o.y > box.maxY) box.maxY = o.y;
        if (o.z < box.minZ) box.minZ = o.z; if (o.z > box.maxZ) box.maxZ = o.z;
      }
    }
    return structuralMisses() === missed ? remember(this.gfxBoxCache, gfxId, box) : box; // a GfxObj still on its way is not cached as absent
  }

  /** What a stab's model is: whether its Setup animates or scripts, and the boxes of its parts (a part with no geometry has none). Null: the id names neither a Setup nor a GfxObj. */
  private stabInfo(stabId: number): StabInfo | null {
    const have = this.stabCache.get(stabId);
    if (have !== undefined) return have;
    const hi = (stabId >>> 24) & 0xff;
    const missed = structuralMisses();
    let info: StabInfo | null = null;
    if (hi === PortalFileType.GraphicsObject) {
      const box = this.gfxBox(stabId);
      info = { animated: false, animId: 0, scripted: false, lights: [], parts: box ? [{ box, frame: null, scale: null }] : [] };
    } else if (hi === PortalFileType.Setup) {
      const setup = this.lib.setupOf(stabId);
      if (setup) {
        const parts: StabInfo['parts'] = [];
        for (const pl of getPartPlacements(setup)) {
          const box = this.gfxBox(pl.gfxObjId);
          if (box) parts.push({ box, frame: pl.frame, scale: pl.scale ?? null });
        }
        info = { animated: setup.defaultAnimation !== 0, animId: setup.defaultAnimation, scripted: setup.defaultScript !== 0, lights: setupLights(setup), parts };
      }
    }
    return structuralMisses() === missed ? remember(this.stabCache, stabId, info) : info; // a model still on its way: not cached (its boxes would be missing parts for good)
  }
}

const NO_SPILL: number[] = [];

function rotate(q: Q4, p: V3): V3 {
  const { w, x, y, z } = q;
  const ix = w * p.x + y * p.z - z * p.y, iy = w * p.y + z * p.x - x * p.z, iz = w * p.z + x * p.y - y * p.x, iw = -x * p.x - y * p.y - z * p.z;
  return { x: ix * w - iw * x - iy * z + iz * y, y: iy * w - iw * y - iz * x + ix * z, z: iz * w - iw * z - ix * y + iy * x };
}

/** A Setup's LightInfo as flat records [offset in render axes (x, z, y), r, g, b (bytes / 255), intensity, falloff]; none when the Setup has no lights. */
function setupLights(setup: { lights?: Map<number, { color: number; intensity: number; falloff: number; viewerSpaceLocation: { origin: V3 } }> }): number[] {
  const out: number[] = [];
  if (!setup.lights) return out;
  for (const l of setup.lights.values()) {
    const o = l.viewerSpaceLocation.origin;
    out.push(o.x, o.z, o.y, ((l.color >> 16) & 0xff) / 255, ((l.color >> 8) & 0xff) / 255, (l.color & 0xff) / 255, l.intensity, l.falloff);
  }
  return out;
}
