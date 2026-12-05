/**
 * DreamWeave world map set: the wire format, shared by the build tool
 * (tools/build-world-map.ts, which writes it) and the browser client
 * (dreamweave/map/worldMapImage.ts, which reads it). No Node-only APIs.
 *
 * The set is ONE baked picture of the landscape (and a downscaled overview of
 * it), rendered from the pinned cell.dat and portal.dat by the owner-run tool.
 * It is hosted on DreamWeave's own server, outside git, under an owner-approved
 * exception to the no-world-data rule (2026-12-04, see CLAUDE.md). Layout,
 * relative to a base URL the deployer chooses:
 *
 *   worldmap/v1/pointer.json      no-cache; names the current images
 *   worldmap/v1/<sha256>.jpg      immutable; the full map and the overview
 *
 * Every image name is the lower-case hex SHA-256 of the stored JPEG bytes. The
 * reader checks the pointer's cell / portal pins against DAT_PINS and refuses a
 * pointer built from other files (the markers and the click-to-teleport math
 * assume the pinned world).
 *
 * Picture geometry: north up, x east. FULL_PX_PER_CELL image pixels per 24 m
 * landscape cell, cell (0, 0) at the south-west corner, so image pixel
 * (px, py) covers cell x = px / FULL_PX_PER_CELL and cell row
 * (MAP_CELLS - 1) - floor(py / FULL_PX_PER_CELL) counted from the south. This is
 * the same orientation coordsToPixel (ui/maps/landscapeMapModel.ts) uses at
 * one pixel per cell.
 */

export const WORLD_MAP_VERSION = 1;
/** Landscape cells a side: 255 landblocks x 8. */
export const MAP_CELLS = 2040;
/** The full picture: 2 px per cell. */
export const FULL_PX_PER_CELL = 2;
export const FULL_SIZE = MAP_CELLS * FULL_PX_PER_CELL;
/** The overview: a quarter of the full picture a side (0.5 px per cell). */
export const OVERVIEW_SIZE = FULL_SIZE / 4;
/** The sea colour of the baked picture (the bake draws every sea pixel exactly this; the edge repair snaps to it). */
export const SEA_RGB: readonly [number, number, number] = [46, 78, 92];
/**
 * The first bake version whose picture has no land-coloured strip along the west and south edges; older
 * pictures get an approximate repair on load (worldMapEdge.ts); only a re-bake is exact. Mirrors WORLD_MAP_BAKE_VERSION's bump to 2.
 */
export const EDGE_FIXED_BAKE = 2;
/** Sanity ceiling on a declared image size (the real full map is ~3.7 MB). */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

export class WorldMapSetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorldMapSetError';
  }
}

export interface WorldMapImageRef {
  /** sha256 of the stored JPEG bytes; also its file name (<hash>.jpg). */
  hash: string;
  /** Stored JPEG bytes. */
  bytes: number;
  /** Pixel size; the picture is square. */
  size: number;
}

export interface WorldMapPointer {
  v: typeof WORLD_MAP_VERSION;
  /** DAT_PINS.cell.sha256 of the cell.dat the picture was rendered from. */
  cell: string;
  /** DAT_PINS.portal.sha256 of the portal.dat its colours and textures came from. */
  portal: string;
  /** The bake algorithm's version (tools/build-world-map.ts); bumped on any visual change. */
  bake: number;
  full: WorldMapImageRef;
  overview: WorldMapImageRef;
}

const HEX64 = /^[0-9a-f]{64}$/;
const withSlash = (base: string): string => (base === '' || base.endsWith('/') ? base : `${base}/`);

export const WORLD_MAP_ROOT = `worldmap/v${WORLD_MAP_VERSION}`;
export const pointerPath = (): string => `${WORLD_MAP_ROOT}/pointer.json`;
export const imagePath = (hash: string): string => {
  if (!HEX64.test(hash)) throw new WorldMapSetError(`bad hash "${hash}"`);
  return `${WORLD_MAP_ROOT}/${hash}.jpg`;
};
export const pointerUrl = (base = ''): string => withSlash(base) + pointerPath();
export const imageUrl = (hash: string, base = ''): string => withSlash(base) + imagePath(hash);

function parseImageRef(raw: unknown, name: string, size: number): WorldMapImageRef {
  if (typeof raw !== 'object' || raw === null) throw new WorldMapSetError(`${name}: not an object`);
  const r = raw as Record<string, unknown>;
  if (typeof r.hash !== 'string' || !HEX64.test(r.hash)) throw new WorldMapSetError(`${name}: bad hash`);
  if (typeof r.bytes !== 'number' || !Number.isInteger(r.bytes) || r.bytes <= 0 || r.bytes > MAX_IMAGE_BYTES) {
    throw new WorldMapSetError(`${name}: bad byte count`);
  }
  if (r.size !== size) throw new WorldMapSetError(`${name}: size ${String(r.size)}, expected ${size}`);
  return { hash: r.hash, bytes: r.bytes, size };
}

/**
 * Parse and validate a pointer. `pins` are the expected cell / portal SHA-256s
 * (DAT_PINS); a pointer built from any other files is refused.
 */
export function parseWorldMapPointer(json: string, pins: { cell: string; portal: string }): WorldMapPointer {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new WorldMapSetError('pointer is not JSON');
  }
  if (typeof raw !== 'object' || raw === null) throw new WorldMapSetError('pointer is not an object');
  const p = raw as Record<string, unknown>;
  if (p.v !== WORLD_MAP_VERSION) throw new WorldMapSetError(`unsupported version ${String(p.v)}`);
  if (p.cell !== pins.cell) throw new WorldMapSetError('built from a different cell.dat');
  if (p.portal !== pins.portal) throw new WorldMapSetError('built from a different portal.dat');
  if (typeof p.bake !== 'number' || !Number.isInteger(p.bake) || p.bake < 1) throw new WorldMapSetError('bad bake version');
  return {
    v: WORLD_MAP_VERSION,
    cell: pins.cell,
    portal: pins.portal,
    bake: p.bake,
    full: parseImageRef(p.full, 'full', FULL_SIZE),
    overview: parseImageRef(p.overview, 'overview', OVERVIEW_SIZE),
  };
}

/** The pointer's canonical JSON (what the tool writes). */
export function serializeWorldMapPointer(p: WorldMapPointer): string {
  return `${JSON.stringify({ v: p.v, cell: p.cell, portal: p.portal, bake: p.bake, full: p.full, overview: p.overview }, null, 2)}\n`;
}
