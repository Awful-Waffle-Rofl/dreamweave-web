/**
 * The acgl2-only object census (tools/acgl2-object-census.ts): does every server object the HOST says is live, in range and in the frustum appear in acgl2's feed with a drawn stamp?
 * The reference is the host's own object records (`__ac.serverObjectManager`: position in render axes, physics state, setup id, holder) and a plain frustum test of that position
 * against the camera's view and projection matrices (the world camera the frame used, built from tools of @ac/world-geom cameraMatrices). Nothing here asks three what it drew,
 * so the census survives three's removal (acgl2 is the only renderer; the older census whose reference was three's draws was removed with the hybrid frame).
 *
 * Per object, in order: drawn stamp (the feed posed its record this frame: `drawnFrame`) -> `drawn`; else a reason the host itself gives -> `expected` (NoDraw, no setup, not live, held item whose holder
 * is judged instead, outside or on the edge of the frustum, culled by cell); else `MISSING`. The page string and the verdict are pure, so tests/verify-acgl2-object-census.ts runs them
 * over fakes. Redaction for anything written to disk: a player object's guid and name become placeholders (`player#N`, `<player N>`), the own character is `<own-player>`.
 */
/** The tier rows the scenario files carry for each preset (eastham-square vs eastham-square-classic; TIER_ROWS in qualityTiers.ts). */
export const TIER_SCENARIO_ROWS: Readonly<Record<'classic' | 'high', { landscapeDrawDistance: number; degradeDistance: number; adaptiveDegrade: boolean; adaptiveDegradeBias: number }>> = {
  classic: { landscapeDrawDistance: 5, degradeDistance: 25, adaptiveDegrade: true, adaptiveDegradeBias: -0.5 },
  high: { landscapeDrawDistance: 15, degradeDistance: 100, adaptiveDegrade: true, adaptiveDegradeBias: 1 },
};

/** The scenario at `preset` without a new committed file: same view and pins, the preset and its tier rows swapped in (the committed pairs differ in exactly these). */
export function scenarioAtPreset<S extends { preset: string; tier: object; name: string }>(base: S, preset: 'classic' | 'high'): S {
  if (base.preset === preset) return base;
  return { ...base, preset, tier: { ...base.tier, ...TIER_SCENARIO_ROWS[preset] } };
}

/** Constants the page needs, from the shared enums (the tool passes them in so the page string has no import). */
export interface PageConsts { itemTypeCreature: number; descFlagPlayer: number }

export const EXIT_PASS = 0;
export const EXIT_MISSING = 4;
export const EXIT_UNTRUSTED = 3;

/** NDC margin of the frustum test: an object whose centre is within this of the screen edge is `edge` (not judged): its box may straddle the edge. */
export const DEFAULT_EDGE_MARGIN = 0.1;
/** PhysicsState.NoDraw (packages/shared ace-enums.ts); passed to the page and used by the pure judge. */
export const PHYSICS_NO_DRAW = 0x20;
/** Env cells at or above this (low 16 bits) are interior cells. */
export const INTERIOR_CELL = 0x100;

export interface CensusObject {
  guid: number; wcid: number | null; name: string; setupId: number | null; kind: 'player' | 'creature' | 'item'; wielderId: number; physicsState: number;
  /** The record's position in render axes (the frame the camera matrices are in). Null when the record has none. */
  x: number | null; y: number | null; z: number | null;
  hasRecord: boolean; drawn: boolean; why: string | null;
  /** The host's own liveness: false when the record says lostCell or outOfWorld. */
  live: boolean;
  /** The host's cell rule hides the object: its interior env cell is not drawn this frame (ServerObject._culledByCell, set by updateInteriorVisibility from the surface / dungeon cell answer). Absent = not captured. */
  culledByCell?: boolean;
  /** The dungeon drawn set (acDebug.dungeonCellDrawn: the DungeonViewRecord's drawn cells, else the PVS slot) says the object's interior env cell is NOT drawn. surfaceCellDrawn answers undefined for a dungeon cell, so this is the dungeon's own answer. Absent = not in a dungeon, or not captured. */
  cellDrawn?: boolean;
  /** The surface cell record's drawn flag for the object's env cell at census time (acDebug.surfaceCellDrawn): false = the cell is really not drawn; true / undefined = not explained by the cell record. */
  cellSlotVisible?: boolean;
  /** Low 16 bits of the object's env cell (0x100 and above = an interior cell): the host object's own `objCellId`, else its record's `cellId`; absent = unknown. */
  cell?: number;
  own: boolean;
}

export interface CensusCamera { view: number[]; proj: number[] }

export interface CensusCapture {
  ok: boolean; why?: string;
  objects: CensusObject[]; objectsTotal: number;
  player: { present: boolean; drawn: boolean } | null;
  camera: CensusCamera | null;
  acgl2Enabled: boolean | null;
  /** The dungeon cells (low 16 bits, 0x100..0x1ff) the dungeon drawn set holds this frame; absent / empty outside a dungeon. Diagnostic: what a culled object's cell is judged against. */
  drawnCells?: number[];
  feed: { tracked: number; held: number; drawn: number; faults: number; declined: Record<string, number> } | null;
}

/** Whether the capture holds any object other than the own character (objectsTotal counts the own character too, so it is never 0 on a logged-in page). */
export function hasNonOwnObjects(cap: Pick<CensusCapture, 'objects'>): boolean { return cap.objects.some((o) => !o.own); }

/** Page task: advance a few frames (frame time 0) and return the feed's `not-live` decline count (null when there is no feed or game loop). No backtick may appear in this string. */
export function notLiveProbeJs(frames = 3): string {
  return `(() => {
  const ac = window.__ac, T = window.__twin, h = ac && ac.acgl2, feed = h && typeof h.objectFeed === 'function' ? h.objectFeed() : null;
  if (!T || typeof T.loop !== 'function' || !feed) return null;
  const realRaf = window.requestAnimationFrame;
  if (typeof feed.traceWhy === 'function') feed.traceWhy(true);
  for (let i = 0; i < ${frames}; i++) { window.requestAnimationFrame = () => 0; try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; } }
  const d = feed.counts && feed.counts.declined;
  return d && typeof d[5] === 'number' ? d[5] : null;
})()`;
}

export interface SettleResult { settled: boolean; count: number | null; waitedMs: number; polls: number }

/**
 * Poll the feed's not-live decline count until it has been unchanged for `stable` consecutive samples, bounded by `timeoutMs`. The indoor cell feed fills in over
 * the first seconds, and objects it has not yet resolved are declined as not-live: sampling before it settles reads them as MISSING. A probe that returns null (no feed)
 * ends the wait unsettled. `wait` and `now` are injected so a test runs it on a fake clock.
 */
export async function settleNotLive(probe: () => Promise<number | null>, wait: (ms: number) => Promise<void>, opts: { stable?: number; pollMs?: number; timeoutMs?: number; now?: () => number } = {}): Promise<SettleResult> {
  const stable = opts.stable ?? 3, pollMs = opts.pollMs ?? 1000, timeoutMs = opts.timeoutMs ?? 15_000, now = opts.now ?? Date.now;
  const t0 = now();
  let last: number | null = null, streak = 0, polls = 0;
  for (;;) {
    const c = await probe();
    polls++;
    if (c === null) return { settled: false, count: null, waitedMs: now() - t0, polls };
    streak = c === last ? streak + 1 : 1;
    last = c;
    if (streak >= stable) return { settled: true, count: c, waitedMs: now() - t0, polls };
    if (now() - t0 >= timeoutMs) return { settled: false, count: c, waitedMs: now() - t0, polls };
    await wait(pollMs);
  }
}

/**
 * The page task: run `warm` frames (frame time 0: nothing advances) (acgl2 is on), then read the host's object
 * records, the feed's verdicts and the camera matrices. No backtick may appear in this string.
 */
export function objectCensusJs(c: PageConsts, warm: number, maxObjects = 4000): string {
  return `(() => {
  const ac = window.__ac, T = window.__twin, sm = ac.sceneManager;
  const out = { ok: true, objects: [], objectsTotal: 0, player: null, camera: null, acgl2Enabled: null, feed: null };
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'no game loop hook' };
  const realRaf = window.requestAnimationFrame;
  const h = ac.acgl2, feed = h && typeof h.objectFeed === 'function' ? h.objectFeed() : null;
  if (!h) return { ok: false, why: 'no acgl2 host' };
  try {
    if (feed && typeof feed.traceWhy === 'function') feed.traceWhy(true);
    for (let i = 0; i < ${warm} + 3; i++) { window.requestAnimationFrame = () => 0; try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; } }
    const NAMES = ${JSON.stringify(['drawn', 'knob-kind', 'recolour', 'part-state', 'bare-translucent', 'not-live', 'backoff', 'dress-cap', 'create-refused', 'copies-incomplete', 'cell-unknown', 'cell-not-held', 'not-filed', 'faulted'])};
    const som = ac.serverObjectManager, all = som && som.getAllObjects ? som.getAllObjects() : new Map();
    const selfRec = som && som.records ? som.records.self : null;
    const stampOf = (rec) => (rec && typeof rec.drawnFrame === 'number' && rec.drawnFrame >= 0 ? rec.drawnFrame : undefined);
    let max = -1;
    for (const o of all.values()) { const v = stampOf(o.record); if (v !== undefined && v > max) max = v; }
    { const v = stampOf(selfRec); if (v !== undefined && v > max) max = v; }
    const dungeonDrawn = (o) => { const c = typeof o.objCellId === 'number' ? o.objCellId : 0; if ((c & 0xffff) < 0x100 || !window.acDebug || typeof window.acDebug.dungeonCellDrawn !== 'function') return undefined; const v = window.acDebug.dungeonCellDrawn(c >>> 0); return typeof v === 'boolean' ? v : undefined; };
    const own = new Set(som && typeof som.ownGuids === 'function' ? Array.from(som.ownGuids()) : []);
    out.objectsTotal = all.size;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    for (const [guid, o] of all) {
      if (out.objects.length >= ${maxObjects}) break;
      const rc = o.record || null;
      const w = feed && typeof feed.whyOf === 'function' ? feed.whyOf(guid) : -1;
      const flags = typeof o.objectDescFlags === 'number' ? o.objectDescFlags : 0, it = typeof o.itemType === 'number' ? o.itemType : 0;
      const kind = (flags & ${c.descFlagPlayer}) !== 0 ? 'player' : ((it & ${c.itemTypeCreature}) !== 0 ? 'creature' : 'item');
      const stamp = stampOf(o.record);
      out.objects.push({ guid, wcid: num(o.weenieClassId), name: String(o.name || ''), setupId: num(o.setupId), kind, wielderId: o.wielderId || 0, physicsState: typeof o.physicsState === 'number' ? o.physicsState : 0,
        x: num(o.worldX), y: num(o.worldY), z: num(o.worldZ), hasRecord: !!rc, drawn: stamp !== undefined && stamp === max && max >= 0, why: w >= 0 ? NAMES[w] : null,
        live: !(o.lostCell === true || o.outOfWorld === true), culledByCell: o._culledByCell === true,
        cellDrawn: dungeonDrawn(o),
        cellSlotVisible: (() => { const d = window.acDebug, id = typeof o.objCellId === 'number' && o.objCellId !== 0 ? o.objCellId : (rc && typeof rc.cellId === 'number' && rc.cellId !== 0 && rc.cellId !== -1 ? rc.cellId >>> 0 : 0); return d && typeof d.surfaceCellDrawn === 'function' && id !== 0 ? d.surfaceCellDrawn(id) : undefined; })(),
        cell: typeof o.objCellId === 'number' && o.objCellId !== 0 ? (o.objCellId & 0xffff) : (rc && typeof rc.cellId === 'number' && rc.cellId !== 0 && rc.cellId !== -1 ? (rc.cellId & 0xffff) : undefined), own: own.has(guid) });
    }
    const anyCell = (Array.from(all.values()).map((o) => (typeof o.objCellId === 'number' ? o.objCellId : 0)).find((c) => (c & 0xffff) >= 0x100) || 0) >>> 0;
    out.drawnCells = [];
    if (anyCell && window.acDebug && typeof window.acDebug.dungeonCellDrawn === 'function') { const lb = (anyCell >>> 16) * 65536; for (let i = 0x100; i < 0x200; i++) { if (window.acDebug.dungeonCellDrawn((lb + i) >>> 0) === true) out.drawnCells.push(i); } }
    const pm = selfRec && selfRec.partCount > 0; // C1b-3e-3: the player exists while its record holds its parts
    if (pm) { const s = stampOf(selfRec); out.player = { present: true, drawn: s !== undefined && s === max && max >= 0 }; }
    const cam = sm.camera;
    if (cam && cam.projectionMatrix && cam.matrixWorldInverse) { cam.updateMatrixWorld(true); out.camera = { view: Array.from(cam.matrixWorldInverse.elements), proj: Array.from(cam.projectionMatrix.elements) }; }
    out.acgl2Enabled = h.enabled === true;
    if (feed && feed.counts) {
      const k = feed.counts, dec = {};
      (k.declined || []).forEach((v, i) => { if (i > 0 && v) dec[NAMES[i]] = v; });
      out.feed = { tracked: k.tracked, held: k.held, drawn: k.drawn, faults: k.faults, declined: dec };
    }
  } finally {
    window.requestAnimationFrame = realRaf;
    if (feed && typeof feed.traceWhy === 'function') feed.traceWhy(false);
  }
  return out;
})()`;
}

// ---- the pure half ------------------------------------------------------------------------------------------------------------------------------------

export type Zone = 'in-frustum' | 'edge' | 'outside' | 'behind' | 'beyond-far' | 'no-position';

/** Column-major 4x4 times a point (w = 1): the clip coordinates. */
function clipOf(m: ArrayLike<number>, x: number, y: number, z: number, w = 1): [number, number, number, number] {
  return [m[0] * x + m[4] * y + m[8] * z + m[12] * w, m[1] * x + m[5] * y + m[9] * z + m[13] * w, m[2] * x + m[6] * y + m[10] * z + m[14] * w, m[3] * x + m[7] * y + m[11] * z + m[15] * w];
}

const finite16 = (a: readonly number[] | undefined): a is number[] => Array.isArray(a) && a.length === 16 && a.every((v) => Number.isFinite(v));

/** Where a point sits against the camera frustum: a plain clip-space test (view, then projection; x and y within the NDC box, depth within near..far). `edge` = inside the box but within `edgeMargin` of a side. */
export function zoneOf(cam: CensusCamera, p: { x: number | null; y: number | null; z: number | null }, edgeMargin = DEFAULT_EDGE_MARGIN, rangeM?: number): Zone {
  if (p.x === null || p.y === null || p.z === null) return 'no-position';
  const v = clipOf(cam.view, p.x, p.y, p.z);
  const c = clipOf(cam.proj, v[0], v[1], v[2], 1);
  if (!(c[3] > 0)) return 'behind';
  if (rangeM !== undefined && Math.hypot(v[0], v[1], v[2]) > rangeM) return 'beyond-far';
  const nx = c[0] / c[3], ny = c[1] / c[3], nz = c[2] / c[3];
  if (nz > 1) return 'beyond-far';
  if (nz < -1) return 'behind';
  if (Math.abs(nx) > 1 || Math.abs(ny) > 1) return 'outside';
  if (Math.abs(nx) > 1 - edgeMargin || Math.abs(ny) > 1 - edgeMargin) return 'edge';
  return 'in-frustum';
}

export type Status = 'drawn' | 'expected' | 'MISSING';
export interface ObjectRow { id: string; name: string; wcid: number | null; setupId: number | null; kind: CensusObject['kind']; zone: Zone; status: Status; reason: string; /** The env cell (low 16 bits) the census read, null when the record gave none; the feed's decline name. */ cell: number | null; why: string | null; /** Diagnostics: the render-axes position, the dungeon drawn set's answer for the object's cell, the host's cell cull flag. */ pos: [number, number, number] | null; cellDrawn: boolean | null; culledByCell: boolean }

export interface CensusOptions { edgeMargin?: number; rangeM?: number; minJudged?: number }

const KNOWN_FEED_WHY = new Set(['drawn', 'knob-kind', 'recolour', 'part-state', 'bare-translucent', 'not-live', 'backoff', 'dress-cap', 'create-refused', 'copies-incomplete', 'cell-unknown', 'cell-not-held', 'not-filed', 'faulted']);

/** Judge one object that is not held and not the own player. Pure. */
export function judgeObject(o: CensusObject, zone: Zone): { status: Status; reason: string } {
  if (o.drawn) return { status: 'drawn', reason: 'the feed posed the root' };
  if ((o.physicsState & PHYSICS_NO_DRAW) !== 0) return { status: 'expected', reason: 'NoDraw: the host hides the object (physics state bit 0x20)' };
  if (o.setupId === null || o.setupId === 0) return { status: 'expected', reason: 'no setup model: nothing to draw' };
  if (!o.live) return { status: 'expected', reason: 'not live: the record says lostCell or outOfWorld' };
  // A cell cull is reported as one wherever the object stands against the frustum (C2-ob): the flood culls objects behind the view too, and "outside the frustum" would hide that the host culled them.
  // A decline of a live, drawable object is a missing draw unless the cell explains it.
  const interior = o.cell !== undefined && o.cell >= INTERIOR_CELL;
  // A cell decline excuses only an INTERIOR object (env cell 0x100 and above): an exterior object (a land cell, or a cell the record does not give) is never behind a cell wall, so a decline there is a missing draw.
  if (interior && (o.why === 'cell-not-held' || o.why === 'cell-unknown')) return { status: 'expected', reason: `culled by cell: the feed declines it (${o.why}) because its interior env cell is not held` };
  if (o.why === 'not-live' && o.cellDrawn === false && interior) return { status: 'expected', reason: 'culled by cell: the dungeon drawn set does not hold its interior env cell' };
  if (o.why === 'not-live' && o.culledByCell === true && o.cellSlotVisible === false && interior) return { status: 'expected', reason: 'culled by cell: the host cell rule culls it and the surface cell record shows the cell undrawn at census time (a far building past its degrade level, or a doorway seen from its closed side)' };
  if (zone === 'no-position') return { status: 'expected', reason: 'the record has no position' };
  if (zone === 'outside' || zone === 'behind' || zone === 'beyond-far') return { status: 'expected', reason: `outside the frustum (${zone}): centre not on screen` };
  if (zone === 'edge') return { status: 'expected', reason: 'on the frustum edge: its box may straddle the screen side (not judged)' };
  const why = o.why !== null && KNOWN_FEED_WHY.has(o.why) ? o.why : (o.hasRecord ? 'no feed verdict' : 'no record');
  return { status: 'MISSING', reason: `in the frustum and live, but not drawn: ${why}` };
}

export interface CensusControls { ok: boolean; failures: string[] }
export interface CensusReport { rows: ObjectRow[]; counts: Record<Status, number>; judged: number; cellCulled: number; byZone: Record<string, number>; controls: CensusControls; pass: boolean; exitCode: number }

/** Placeholders for anything written to disk: players are numbered in guid order, the own character is `<own-player>`. */
export function redactionOf(objects: readonly CensusObject[]): (o: CensusObject) => { id: string; name: string } {
  const order = objects.filter((o) => o.kind === 'player' && !o.own).map((o) => o.guid).sort((a, b) => a - b);
  return (o) => {
    if (o.own) return { id: 'own-player', name: '<own-player>' };
    if (o.kind === 'player') { const n = order.indexOf(o.guid) + 1; return { id: `player#${n}`, name: `<player ${n}>` }; }
    return { id: `guid:${o.guid}`, name: o.name };
  };
}

/**
 * The census verdict of one capture. Controls (any failure = exit 3, never a pass): the capture is ok; acgl2 was enabled;
 * both camera matrices are finite; the feed reported; at least `minJudged` objects were judged (drawn or MISSING, in the frustum, other than the own character), at least one object other than the own character carries a drawn stamp, and the feed reports more than 0 drawn: a census of an empty scene, or one where every object is declined and excused, would otherwise pass vacuously. Then any `MISSING` row = exit 4.
 */
/**
 * A held item (wielded or worn by another object, no position of its own). The holder decides WHETHER it is judged: a holder that is expected-absent (outside the frustum, NoDraw ...) excuses it,
 * a MISSING holder makes it MISSING. A holder that is DRAWN is not enough to call the item drawn: the item needs its own drawn stamp, or an excuse it carries itself (NoDraw, no setup, not live).
 */
function heldVerdict(o: CensusObject, h: { status: Status; reason: string; zone: Zone }): { status: Status; reason: string; zone: Zone } {
  if (h.status !== 'drawn') return { status: h.status, reason: `held: judged by its holder (${h.reason})`, zone: h.zone };
  const own = judgeObject(o, 'in-frustum');
  return { status: own.status, reason: own.status === 'drawn' ? 'held: the feed posed the item\'s own root, and its holder is drawn' : `held by a drawn holder: ${own.reason}`, zone: h.zone };
}

export function judgeCensus(cap: CensusCapture, opts: CensusOptions = {}): CensusReport {
  const margin = opts.edgeMargin ?? DEFAULT_EDGE_MARGIN, minJudged = opts.minJudged ?? 1;
  const failures: string[] = [];
  if (!cap.ok) failures.push(`the page task failed: ${cap.why ?? 'no reason'}`);
  if (cap.acgl2Enabled !== true) failures.push('acgl2 was not enabled');
  if (!cap.camera || !finite16(cap.camera.view) || !finite16(cap.camera.proj)) failures.push('the camera matrices are missing or not finite');
  if (!cap.feed) failures.push('the object feed reported nothing');
  const redact = redactionOf(cap.objects);
  const byGuid = new Map(cap.objects.map((o) => [o.guid, o] as const));
  const rows: ObjectRow[] = [];
  const zoneOfObject = (o: CensusObject): Zone => (cap.camera && finite16(cap.camera.view) && finite16(cap.camera.proj) ? zoneOf(cap.camera, o, margin, opts.rangeM) : 'no-position');
  const verdicts = new Map<number, { status: Status; reason: string; zone: Zone }>();
  // Roots first; held items take their holder's verdict.
  for (const o of cap.objects) {
    if (o.own || o.wielderId !== 0) continue;
    const z = zoneOfObject(o);
    verdicts.set(o.guid, { ...judgeObject(o, z), zone: z });
  }
  for (const o of cap.objects) {
    const r = redact(o);
    let v: { status: Status; reason: string; zone: Zone };
    if (o.own) {
      const p = cap.player;
      v = p && p.drawn ? { status: 'drawn', reason: 'the feed posed the own player root', zone: 'in-frustum' } : { status: 'MISSING', reason: p ? 'the feed did not pose the own player root' : 'no player model on the page', zone: 'in-frustum' };
    } else if (o.wielderId !== 0) {
      const h = verdicts.get(o.wielderId), holder = byGuid.get(o.wielderId);
      if (!holder) v = { status: 'expected', reason: 'held by an object this client does not have', zone: 'no-position' };
      else if (holder.own) v = cap.player?.drawn ? heldVerdict(o, { status: 'drawn', reason: 'the own character root is drawn', zone: 'in-frustum' }) : { status: 'MISSING', reason: 'held by the own character, whose root is not drawn', zone: 'in-frustum' };
      else v = h ? heldVerdict(o, h) : { status: 'expected', reason: 'held: holder not judged', zone: 'no-position' };
    } else v = verdicts.get(o.guid)!;
    rows.push({ id: r.id, name: r.name, wcid: o.wcid, setupId: o.setupId, kind: o.kind, zone: v.zone, status: v.status, reason: v.reason, cell: o.cell ?? null, why: o.why, pos: o.x === null || o.y === null || o.z === null ? null : [Math.round(o.x * 100) / 100, Math.round(o.y * 100) / 100, Math.round(o.z * 100) / 100], cellDrawn: o.cellDrawn ?? null, culledByCell: o.culledByCell === true });
  }
  const counts: Record<Status, number> = { drawn: 0, expected: 0, MISSING: 0 };
  const byZone: Record<string, number> = {};
  for (const r of rows) { counts[r.status]++; byZone[r.zone] = (byZone[r.zone] ?? 0) + 1; }
  // Judged = objects the test actually bound: in the frustum, live and drawable, other than the own character (a scene with only the own model is an empty census). A drawn root, a MISSING one and one a cell explains all count.
  const judged = rows.filter((r) => r.id !== 'own-player' && r.zone === 'in-frustum' && r.status !== 'expected').length;
  // Objects an interior cell explains are reported on their own line: they are not judged (the test could not bind them), and a scene where every object is cell-culled must not read as a pass.
  const cellCulled = rows.filter((r) => r.status === 'expected' && r.reason.startsWith('culled by cell')).length;
  const othersDrawn = cap.objects.filter((o) => !o.own && o.drawn).length;
  if (othersDrawn === 0) failures.push('no object other than the own character carries a drawn stamp: a feed that drew nothing cannot pass');
  if (cap.feed && cap.feed.drawn === 0) failures.push('the feed reports 0 drawn objects');
  // An interior scene (the own player in env cell 0x100 or above) is not judged: the plain frustum test and the cell flood do not bind there, so a MISSING row would be a finding about the test, not about the feed. Exit 3, never 4.
  const ownCell = cap.objects.find((o) => o.own)?.cell;
  if (ownCell !== undefined && ownCell >= INTERIOR_CELL) failures.push(`interior scene: not judged (the own player is in cell 0x${ownCell.toString(16)}, an interior cell; the census judges exterior scenes)`);
  if (judged < minJudged) failures.push(`only ${judged} objects were judged (in the frustum, live, drawable); at least ${minJudged} needed: a census of nothing is not a pass`);
  const controls = { ok: failures.length === 0, failures };
  const exitCode = !controls.ok ? EXIT_UNTRUSTED : counts.MISSING > 0 ? EXIT_MISSING : EXIT_PASS;
  return { rows, counts, judged, cellCulled, byZone, controls, pass: exitCode === EXIT_PASS, exitCode };
}

/** The saved form of a census: placeholders only (the rows already carry them), plus the counts. No account name, no player guid, no URL. */
export function savedCensus(scenario: string, preset: string, cap: CensusCapture, report: CensusReport): Record<string, unknown> {
  return { scenario, preset, objectsTotal: cap.objectsTotal, feed: cap.feed, judged: report.judged, cellCulled: report.cellCulled, counts: report.counts, byZone: report.byZone, controls: report.controls, drawnCells: cap.drawnCells ?? [], rows: report.rows };
}

export function formatCensus(scenario: string, report: CensusReport): string {
  const lines = [`${scenario}: ${report.rows.length} objects, ${report.judged} judged (drawn or MISSING, in the frustum): ${report.counts.drawn} drawn, ${report.counts.expected} expected-absent, ${report.counts.MISSING} MISSING; ${report.cellCulled} culled by an interior cell (not judged)`];
  lines.push(`zones: ${Object.entries(report.byZone).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  if (!report.controls.ok) for (const f of report.controls.failures) lines.push(`CONTROL FAILED: ${f}`);
  const missing = report.rows.filter((r) => r.status === 'MISSING');
  if (missing.length > 0) { lines.push('', '| object | kind | wcid | zone | cell | reason |', '|---|---|---|---|---|---|'); for (const r of missing.slice(0, 40)) lines.push(`| ${r.id} (${r.name.replace(/\|/g, '/')}) | ${r.kind} | ${r.wcid ?? '-'} | ${r.zone} | ${r.cell === null ? 'none' : '0x' + r.cell.toString(16)} | ${r.reason} |`); }
  const reasons = new Map<string, number>();
  for (const r of report.rows) if (r.status === 'expected') { const k = r.reason.replace(/\(.*$/, '').trim(); reasons.set(k, (reasons.get(k) ?? 0) + 1); }
  if (reasons.size > 0) lines.push('', 'expected-absent by reason:', ...[...reasons.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `- ${n} x ${k}`));
  lines.push('', `verdict: ${report.exitCode === EXIT_PASS ? 'PASS' : report.exitCode === EXIT_MISSING ? 'FAIL (an object that is live, in range and in the frustum is missing from the feed)' : 'NOT JUDGED (a control failed)'}`);
  return lines.join('\n');
}
