/**
 * The M6 step 10 missing-content census (tools/acgl2-missing-census.ts): what the three.js frame shows that the three-off frame
 * (`?acgl2threeoff=1`, acgl2 alone) does not, by category, with each category marked drawn by acgl2, absent by ruling or absent unexpected.
 *
 * The page half (`knobsJs`, `inventoryJs`) is a source string (no backtick may appear inside it). The census draws themselves come from the three
 * census page task (acgl2-three-census-lib.ts `censusTaskJs`, run once per arm); this file adds a per-arm inventory (the scene graph, the server objects
 * with the feed's own verdicts, acgl2's stats and knobs) and the pure half that joins them. The pure half takes saved arm data only, so a saved
 * missing-census.json can be re-reported without a browser, and the tests drive it with fakes.
 *
 * Arms (one page and one game state: clock, Math.random and camera are held within each arm, but the arms run back to back, so the server's own state can still
 * move between them; the controls check that by the object count and by a repeated three-off arm):
 *   three          acgl2 off: what three.js draws, the reference.
 *   acgl2          acgl2 on, three still in the frame: the draws three keeps (the residue, the part acgl2 declines).
 *   threeoff       acgl2 on with `knobs.threeOff` (the same switch `?acgl2threeoff=1` sets), the page's other knobs as shipped: what the owner sees.
 *   acgl2-knobs / threeoff-knobs  the same two with the default-off takeover knobs forced on (sky, sky layers, shadow). A knob the TOOL forced on is never
 *                  evidence that acgl2 draws something; this variant only shows what an item does when the page's own default is changed.
 *   threeoff-last  the threeoff arm again, last: its draws, partsDrawn (5%), worldParticles, per-item evidence and drawn objects must match the first threeoff's, or arm order (warm-up) biased the result; the first threeoff arm gets 4x the warm-up frames. The takeover arms' warm-up is NOT isolated: they run after the first threeoff, once, with the normal warm-up.
 *
 * `offscreen-held`: a server object three draws, which the feed declines as `not-live` because the host's offscreen-objects decision holds its root outside the frustum (no pixel;
 * three draws it only because that feature keeps every non-creature while a sun-shadow pass is expected). Traced on eastham-square High (wcid 475 and 412).
 * Status of a three-side item: `drawn` (the feed or a counter says acgl2 draws it in the three-off frame), `absent-by-ruling` (an Enhanced feature dropped on
 * purpose, docs/acgl2-dropped-enhanced.md), `absent-unexpected` (measured: acgl2 declines it or reports none) or `not-verified` (three stops drawing it, but this
 * tool has no counter that says acgl2 draws it: never counted as drawn). A category with no three item in a scene is `not exercised`, which is not clean.
 */
import { ownerOf, type CensusRow, type CensusFrameResult } from './acgl2-three-census-lib.ts';

export const CATEGORIES = ['statics', 'server-objects', 'particles', 'sky', 'water', 'markers', 'nameplates', 'shadows', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];
export type Status = 'drawn' | 'absent-by-ruling' | 'absent-unexpected' | 'not-verified' | 'offscreen-held';

export const CATEGORY_TITLES: Readonly<Record<Category, string>> = {
  statics: 'statics and landblock objects (terrain, cells, buildings, scenery)',
  'server-objects': 'server objects (creatures, players, items, held items)',
  particles: 'particles and emitters',
  sky: 'sky layers',
  water: 'water',
  markers: 'world markers',
  nameplates: 'nameplates and labels',
  shadows: 'shadows',
  other: 'other three-side scene children',
};

/** The arms the tool runs, in order. `on`: acgl2 switch; `threeOff`: `knobs.threeOff`; `takeover`: the default-off takeover knobs forced on. */
/** `warmFactor` multiplies the tool's warm-up frames for that arm (the first three-off arm needs more: its own warm-up effect showed in the repeat arm). */
export interface MissingArmSpec { name: string; on: boolean; threeOff: boolean; takeover: boolean; warmFactor?: number }
/** The first and last three-off arms must agree on draws and partsDrawn within this fraction. */
export const REPEAT_ARM_TOLERANCE = 0.05;
/** At most this many objects three did not show may go live or not-live between them. */
export const REPEAT_ARM_MAX_LIVE_FLIPS = 3;

export const MISSING_ARMS: readonly MissingArmSpec[] = [
  { name: 'three', on: false, threeOff: false, takeover: false },
  { name: 'acgl2', on: true, threeOff: false, takeover: false },
  { name: 'threeoff', on: true, threeOff: true, takeover: false, warmFactor: 4 },
  { name: 'acgl2-knobs', on: true, threeOff: false, takeover: true },
  { name: 'threeoff-knobs', on: true, threeOff: true, takeover: true },
  { name: 'threeoff-last', on: true, threeOff: true, takeover: false },
];

// ---- scenario at a tier ----------------------------------------------------------------------------------------------------------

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

// ---- the page half -----------------------------------------------------------------------------------------------------------------

/** Constants the page needs, from the shared enums (the tool passes them in so the page string has no import). */
export interface PageConsts { itemTypeCreature: number; descFlagPlayer: number }

/**
 * Set or restore the acgl2 knobs this census varies (`threeOff`, and the takeover group sky / skyClouds / skyDetail / skyVeil / shadow). The page's own values
 * are saved once on window and put back by `restore`. No backtick may appear in this string.
 */
export function knobsJs(mode: { threeOff: boolean; takeover: boolean } | 'restore'): string {
  return `(() => {
  const ac = window.__ac, k = ac && ac.acgl2 && ac.acgl2.knobs;
  if (!k) return { ok: false, why: 'no acgl2 knobs' };
  const KEYS = ['threeOff', 'sky', 'skyClouds', 'skyDetail', 'skyVeil', 'shadow'];
  if (!window.__missingKnobDefaults) { const d = {}; for (const key of KEYS) d[key] = k[key]; window.__missingKnobDefaults = d; }
  const d = window.__missingKnobDefaults, mode = ${JSON.stringify(mode)};
  for (const key of KEYS) k[key] = d[key];
  if (mode !== 'restore') {
    k.threeOff = mode.threeOff;
    if (mode.takeover) { k.sky = true; k.skyClouds = true; k.skyDetail = true; k.skyVeil = true; k.shadow = true; }
  } else { window.__missingKnobDefaults = undefined; }
  const now = {}; for (const key of KEYS) now[key] = k[key];
  return { ok: true, defaults: d, now };
})()`;
}

/** One scene-graph group the page reports. */
export interface SceneGroup { name: string; type: string; roots: number; visibleRoots: number; drawables: number; visibleDrawables: number; examples: string[] }

/** One server object as the page reports it. */
export interface ObjectInv {
  guid: number; wcid: number | null; name: string; setupId: number | null; kind: 'player' | 'creature' | 'item'; wielderId: number;
  /** The feed stamped the object's root as posed this frame (acgl2 holds and draws it). */
  drawn: boolean; why: string | null; hasMesh: boolean; rootVisible: boolean; inBatch: boolean;
  /** The offscreen-objects decision holds the root suppressed (outside the frustum) as of the last frame; absent in data saved before the field existed. */
  offscreen?: boolean;
  /** The env-cell index (low 16 bits of the root's `objCellId`): 0x100 and above is an interior cell, where the offscreen decision can also suppress an in-frustum root the cell flood does not reach. */
  cell?: number;
}

export interface Inventory {
  objects: ObjectInv[];
  objectsTotal: number;
  /** `guids`: the local player's own guids (`serverObjectManager.ownGuids()`), absent in data saved before the field existed. */
  player: { present: boolean; drawn: boolean; visible: boolean; guids?: number[] } | null;
  /** The offscreen decision's counters for this arm (read and reset by this inventory: they run since the previous arm's inventory). `unreached` counts roots suppressed because their env cell was not reached by the flood while IN the frustum. */
  offscreenStats?: { on: boolean; unreached: number; skipped: number; tested: number } | null;
  scene: SceneGroup[];
  /** Special node types anywhere under the scene (Sprite, Points, Line, CSS label objects): count and example chains. */
  special: Record<string, { count: number; visible: number; examples: string[] }>;
  feed: { tracked: number; held: number; drawn: number; refused: number; copies: number; copiesRefused: number; faults: number; declined: Record<string, number> } | null;
  /** acgl2's own report after the frames: stats, knobs (primitives), the world's stats object when the debug instance has one, and the instance's key names. */
  acgl2: { stats: Record<string, number> | null; /** The adopted world emitters acgl2 reports (`acgl2.worldParticles()`); null where the page has no such accessor. */ worldParticles: number | null; knobs: Record<string, unknown> | null; worldStats: unknown; instanceKeys: string[]; worldKeys: string[] } | null;
  /** __ac.gfxDebug.info(), cut down to JSON-safe primitives. */
  gfx: unknown;
}

/**
 * The inventory page task: run right after an arm's census frames, with the arm's state still set. It runs three frames of its own (real clock) with the feed's
 * why-trace on, then reads the objects, the scene graph and acgl2's report. No backtick may appear in this string.
 */
export function inventoryJs(c: PageConsts, maxObjects = 800): string {
  return `(() => {
  const ac = window.__ac, T = window.__twin, sm = ac.sceneManager;
  const out = { ok: true, objects: [], objectsTotal: 0, player: null, offscreenStats: null, scene: [], special: {}, feed: null, acgl2: null, gfx: null };
  const fold = (s) => String(s || '').replace(/[0-9a-fx]{6,}/g, '#');
  const realRaf = window.requestAnimationFrame;
  const h = ac.acgl2, feed = h && typeof h.objectFeed === 'function' ? h.objectFeed() : null;
  try {
    if (feed && typeof feed.traceWhy === 'function') feed.traceWhy(true);
    if (T && typeof T.loop === 'function') for (let i = 0; i < 3; i++) { window.requestAnimationFrame = () => 0; try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; } }
    const NAMES = ${JSON.stringify(['drawn', 'knob-kind', 'recolour', 'part-state', 'bare-translucent', 'not-live', 'backoff', 'dress-cap', 'create-refused', 'copies-incomplete', 'cell-unknown', 'cell-not-held', 'not-filed', 'faulted'])};
    const stampOf = (root) => { for (const sym of Object.getOwnPropertySymbols(root)) if (sym.description === 'acgl2DrawnFrame') return root[sym]; return undefined; };
    let max = -1;
    for (const root of sm.scene.children) { const v = stampOf(root); if (v !== undefined && v > max) max = v; }
    const suppressedBy = (r) => { for (const sym of Object.getOwnPropertySymbols(r)) { if (String(sym.description) === 'dwOffscreenSuppressed') return r[sym] === true; } return false; };
    const visChain = (o) => { for (let n = o; n; n = n.parent) if (n.visible === false) return false; return true; };
    const drawable = (n) => n.isMesh || n.isPoints || n.isLine || n.isSprite || n.isInstancedMesh || n.isBatchedMesh;
    // The roots the object batch shows (a BatchedMesh draw stands for many roots).
    const reg = window.__acObjectBatch || null, inBatch = new Set();
    try { if (reg && reg.batchClasses) for (const c of reg.batchClasses.values()) for (const e of c.entries) if (e.shown && e.root) inBatch.add(e.root); } catch (e) { /* the batch is optional */ }
    const som = ac.serverObjectManager, all = som && som.getAllObjects ? som.getAllObjects() : new Map();
    out.objectsTotal = all.size;
    for (const [guid, o] of all) {
      if (out.objects.length >= ${maxObjects}) break;
      const root = o.mesh || null;
      const w = feed && typeof feed.whyOf === 'function' ? feed.whyOf(guid) : -1;
      const flags = typeof o.objectDescFlags === 'number' ? o.objectDescFlags : 0, it = typeof o.itemType === 'number' ? o.itemType : 0;
      const kind = (flags & ${c.descFlagPlayer}) !== 0 ? 'player' : ((it & ${c.itemTypeCreature}) !== 0 ? 'creature' : 'item');
      const stamp = root ? stampOf(root) : undefined;
      out.objects.push({ guid, wcid: typeof o.weenieClassId === 'number' ? o.weenieClassId : null, name: String(o.name || ''), setupId: typeof o.setupId === 'number' ? o.setupId : null, kind,
        wielderId: o.wielderId || 0, drawn: stamp !== undefined && stamp === max && max >= 0, why: w >= 0 ? NAMES[w] : null, hasMesh: !!root, rootVisible: root ? visChain(root) : false, inBatch: root ? inBatch.has(root) : false, offscreen: root ? suppressedBy(root) : false, cell: root && root.userData && typeof root.userData.objCellId === 'number' ? (root.userData.objCellId & 0xffff) : undefined });
    }
    const pm = ac.playerModel;
    if (pm) { const s = stampOf(pm); out.player = { present: true, drawn: s !== undefined && s === max && max >= 0, visible: visChain(pm), guids: som && typeof som.ownGuids === 'function' ? Array.from(som.ownGuids()) : [] }; }
    try { const so = window.acDebug && typeof window.acDebug.setOffscreenObjects === 'function' ? window.acDebug.setOffscreenObjects() : null; out.offscreenStats = so ? { on: so.on === true, unreached: Number(so.unreached || 0), skipped: Number(so.skipped || 0), tested: Number(so.tested || 0) } : null; } catch (e) { out.offscreenStats = null; }
    // Scene graph: the top-level children grouped by folded name (server roots by their own group), with drawable counts and examples.
    const groups = new Map();
    for (const ch of sm.scene.children) {
      const nm = /^server_/.test(ch.name || '') ? 'server_*' : (fold(ch.name) || ('<' + ch.type + '>'));
      const g = groups.get(nm) || { name: nm, type: ch.type, roots: 0, visibleRoots: 0, drawables: 0, visibleDrawables: 0, examples: [] };
      g.roots++; const vis = visChain(ch); if (vis) g.visibleRoots++;
      const st = [ch]; let guard = 0;
      while (st.length && guard++ < 6000) { const n = st.pop(); if (drawable(n)) { g.drawables++; if (vis && visChain(n)) g.visibleDrawables++; } for (const k of n.children || []) st.push(k); }
      if (g.examples.length < 3) g.examples.push(fold(ch.name) || ch.type);
      groups.set(nm, g);
    }
    out.scene = Array.from(groups.values());
    // Special node types anywhere: sprites, points, lines, and CSS-style label objects.
    const st2 = [sm.scene]; let guard2 = 0;
    const chainOf = (n) => { const a = []; for (let x = n; x && !x.isScene && a.length < 4; x = x.parent) a.push(fold(x.name) || ('<' + x.type + '>')); return a.join(' < '); };
    while (st2.length && guard2++ < 60000) {
      const n = st2.pop();
      const t = n.isSprite ? 'Sprite' : n.isPoints ? 'Points' : n.isLine ? 'Line' : (n.isCSS2DObject || n.isCSS3DObject) ? 'CSSObject' : null;
      if (t) { const e = out.special[t] || (out.special[t] = { count: 0, visible: 0, examples: [] }); e.count++; if (visChain(n)) e.visible++; if (e.examples.length < 6) e.examples.push(chainOf(n)); }
      for (const k of n.children || []) st2.push(k);
    }
    if (feed && feed.counts) {
      const c = feed.counts, dec = {};
      (c.declined || []).forEach((v, i) => { if (i > 0 && v) dec[NAMES[i]] = v; });
      out.feed = { tracked: c.tracked, held: c.held, drawn: c.drawn, refused: c.refused, copies: c.copies, copiesRefused: c.copiesRefused, faults: c.faults, declined: dec };
    }
    const safe = (v, d) => {
      if (v === null || v === undefined) return null;
      const t = typeof v;
      if (t === 'number' || t === 'boolean' || t === 'string') return v;
      if (d <= 0 || t !== 'object') return null;
      if (Array.isArray(v)) return v.slice(0, 12).map((x) => safe(x, d - 1));
      const o = {}; let n = 0;
      for (const k of Object.keys(v)) { if (n++ >= 40) break; const x = v[k]; if (typeof x === 'function') continue; o[k] = safe(x, d - 1); }
      return o;
    };
    if (h) {
      let inst = null, wk = [], ws = null, ik = [];
      try { inst = typeof h.debugInstance === 'function' ? h.debugInstance() : null; } catch (e) { inst = null; }
      if (inst) { ik = Object.keys(inst).slice(0, 60); if (inst.world) { wk = Object.keys(inst.world).slice(0, 60); ws = safe(inst.world.stats, 3); } }
      let wp = null;
      try { const f = typeof h.worldParticles === 'function' ? h.worldParticles : (window.acDebug && typeof window.acDebug.worldParticles === 'function' ? window.acDebug.worldParticles : null); wp = f ? Number(f()) : null; if (wp !== null && !Number.isFinite(wp)) wp = null; } catch (e) { wp = null; }
      out.acgl2 = { stats: h.stats ? JSON.parse(JSON.stringify(h.stats)) : null, worldParticles: wp, knobs: safe(h.knobs, 2), worldStats: ws, instanceKeys: ik, worldKeys: wk };
    }
    try { const gd = ac.gfxDebug; out.gfx = gd && typeof gd.info === 'function' ? safe(gd.info(), 4) : null; } catch (e) { out.gfx = null; }
  } finally {
    window.requestAnimationFrame = realRaf;
    if (feed && typeof feed.traceWhy === 'function') feed.traceWhy(false);
  }
  return out;
})()`;
}

// ---- the pure half -----------------------------------------------------------------------------------------------------------------

/** One arm's saved evidence. */
export interface MissingArmData {
  arm: string;
  on: boolean;
  threeOff: boolean;
  takeover: boolean;
  /** The census frame result (rows, passes, probe, stats, world). */
  census: Pick<CensusFrameResult, 'ok' | 'rows' | 'probeSeen' | 'enabledSeen' | 'stats' | 'frames'>;
  inventory: Inventory | null;
}

/** One three-side item: a thing the three frame shows. */
export interface Item {
  category: Category;
  sub: string;
  key: string;
  label: string;
  wcid: number | null;
  setupId: number | null;
  /** Draws (or, for server objects, 1). */
  count: number;
}

export interface ItemVerdict extends Item {
  status: Status;
  reason: string;
  /** The status in the knobs-on variant (sky, sky layers, shadow forced on); equal to `status` where no knob matters. */
  statusKnobs: Status;
  reasonKnobs: string;
}

/** The Enhanced features dropped on purpose (docs/acgl2-dropped-enhanced.md): item sub-kinds that map to a section. */
export interface Ruling { section: string; text: string }

/** The ruling that covers an item that three draws and acgl2 does not, or null. Shadows, the sky layers, the horizon ring and haze reach are KEPT under acgl2 (the doc header), so they have none. */
export function rulingOf(item: Pick<Item, 'category' | 'sub' | 'key'>): Ruling | null {
  const s = `${item.sub} ${item.key}`.toLowerCase();
  if (item.sub === 'post-composite') return { section: '1-3', text: 'bloom, ambient occlusion and colour grade are dropped (post passes)' };
  if (item.category === 'water' && /mirror/.test(s)) return { section: '13', text: 'water planar mirror dropped' };
  if (item.category === 'water' && /sky capture|skycapture|cube|capture/.test(s)) return { section: '12', text: 'water sky reflection dropped' };
  if (item.category === 'water' && /moon|glint|foam|ripple/.test(s)) return { section: '12', text: 'water detail dropped' };
  if (item.category === 'other' && /haze/.test(s)) return { section: '14', text: 'haze colour tint and its sky probe dropped' };
  return null;
}

/** Roots of landblock content (the folded names ownerOf's owner rules do not all know: bldginst, setup, blendmerge, roadmerge, portal_punch, ...). */
export const STATIC_ROOT_RE = /^(bldginst|sceneryinst|staticinst|envfurninst|blendmerge|roadmerge|terrainpool|portal_punch|envcell|physcoll|dungeon|setup_|landblock)/;

/** The census category and sub-kind of a three draw row. Pure: the same rules for every arm. */
export function itemOfRow(row: CensusRow): Omit<Item, 'count' | 'wcid' | 'setupId' | 'label'> & { label: string } {
  const owner = ownerOf(row);
  const rootKey = row.rootName || row.name || row.type;
  if (row.pass === 'shadow') return { category: 'shadows', sub: 'shadow depth draw', key: `shadow:${owner}`, label: `shadow-map draws of ${owner}` };
  if (owner === 'ui-overlay') {
    const nm = row.chain.join(' ') + ' ' + row.rootName;
    if (/label/i.test(nm)) return { category: 'nameplates', sub: 'overlay label', key: rootKey, label: rootKey };
    return { category: 'markers', sub: 'overlay marker', key: rootKey, label: rootKey };
  }
  if (row.pass === 'other:Mesh') return { category: 'other', sub: 'post-composite', key: 'post-composite', label: 'post chain full-screen draws (bloom, AO, grade, copy)' };
  // The sky gradient dome: the one unnamed ShaderMaterial mesh at renderOrder -100. three draws it in the sky pre-pass scene while acgl2 is on and in the main scene
  // while acgl2 is off, so it is one item whichever pass it ran in.
  if (row.material === 'ShaderMaterial' && row.rootName === '' && row.renderOrder <= -100) return { category: 'sky', sub: 'sky gradient', key: 'sky-gradient', label: 'sky gradient dome (unnamed ShaderMaterial mesh, renderOrder -100)' };
  if (row.pass === 'other:Scene') return { category: 'sky', sub: 'sky pre-pass', key: 'sky-prepass', label: 'sky pre-pass scene draw' };
  if (row.pass.startsWith('other:')) {
    const sc = row.pass.slice('other:'.length);
    const cat: Category = /wa|water|mirror/i.test(sc) ? 'water' : /shadow/i.test(sc) ? 'shadows' : 'other';
    const sub = /mirror/i.test(sc) ? 'water mirror render' : /sky|cube|capture/i.test(sc) ? 'sky capture render' : /haze/i.test(sc) ? 'haze probe render' : `hook render ${sc}`;
    return { category: cat, sub, key: `hook:${sc}`, label: `${sub} (${sc})` };
  }
  // Landblock content three names by what it is: building, scenery and static instances, merged terrain and road meshes, cell groups, portal punches, setup groups.
  if (owner !== 'server-object' && owner !== 'player' && owner !== 'wielded' && owner !== 'object-batch' && STATIC_ROOT_RE.test(row.rootName)) return { category: 'statics', sub: row.rootName.replace(/_lod\d$/, ''), key: rootKey, label: rootKey };
  switch (owner) {
    case 'server-object': case 'player': case 'wielded': case 'object-batch':
      return { category: 'server-objects', sub: owner, key: row.guid !== null ? `guid:${row.guid}` : owner, label: row.rootName };
    case 'particles': return { category: 'particles', sub: 'particles', key: rootKey, label: rootKey };
    case 'sky': case 'sky-dome': case 'horizon-ring': return { category: 'sky', sub: owner, key: rootKey, label: rootKey };
    case 'water': return { category: 'water', sub: 'water surface', key: rootKey, label: rootKey };
    case 'terrain': case 'cell': case 'static': return { category: 'statics', sub: owner, key: rootKey, label: rootKey };
    case 'post-process': return { category: 'other', sub: 'post-composite', key: 'post-composite', label: 'post chain' };
    default: return { category: 'other', sub: owner, key: rootKey, label: rootKey };
  }
}

/** The three-side items of the non-object categories: rows folded by (category, key), frame `frame` only. */
export function threeItems(rows: readonly CensusRow[], frame: number): Item[] {
  const m = new Map<string, Item>();
  for (const r of rows) {
    if (r.frame !== frame) continue;
    const it = itemOfRow(r);
    if (it.category === 'server-objects') continue; // objects are joined by guid from the inventory, see objectItems
    const k = `${it.category}|${it.key}`;
    const e = m.get(k);
    if (e) e.count += 1;
    else m.set(k, { category: it.category, sub: it.sub, key: it.key, label: it.label, wcid: null, setupId: null, count: 1 });
  }
  return [...m.values()];
}

/**
 * The server objects the three frame shows: every object whose root three drew (a non-shadow row under its guid), plus those the object batch shows, plus every
 * object held by one of those (a wielded item rides its holder), plus the player when a row says so. `sub` is creature, player, item or held item.
 */
export function objectItems(rows: readonly CensusRow[], frame: number, three: Inventory | null): Item[] {
  if (!three) return [];
  const drew = new Set<number>(), drawsOf = new Map<number, number>();
  let playerRow = false, playerDraws = 0;
  for (const r of rows) {
    if (r.frame !== frame || r.pass === 'shadow' || r.pass.startsWith('other:')) continue;
    if (r.guid !== null) { drew.add(r.guid); drawsOf.set(r.guid, (drawsOf.get(r.guid) ?? 0) + 1); }
    if (r.player) { playerRow = true; playerDraws++; }
  }
  const shown = (o: ObjectInv): boolean => drew.has(o.guid) || o.inBatch;
  const byGuid = new Map(three.objects.map((o) => [o.guid, o] as const));
  const items: Item[] = [];
  for (const o of three.objects) {
    const held = o.wielderId !== 0;
    const holder = held ? byGuid.get(o.wielderId) : undefined;
    const isShown = held ? (holder !== undefined && shown(holder)) || (o.hasMesh && o.rootVisible) : shown(o);
    if (!isShown) continue;
    const sub = held ? 'held item' : o.kind;
    items.push({ category: 'server-objects', sub, key: `guid:${o.guid}`, label: o.kind === 'player' ? '<player>' : o.name, wcid: o.wcid, setupId: o.setupId, count: Math.max(1, drawsOf.get(o.guid) ?? 0) });
  }
  if (playerRow || three.player?.visible) items.push({ category: 'server-objects', sub: 'player', key: 'player-model', label: 'the local player model', wcid: null, setupId: null, count: Math.max(1, playerDraws) });
  return items;
}

/** What an arm's own counters say about an item's category: `yes` (a counter says acgl2 draws it), `no` (measured: it does not) or `unknown` (this tool has no counter). */
export interface Evidence { state: 'yes' | 'no' | 'unknown'; why: string }

/** A numeric counter of the acgl2 world's stats (`inventory.acgl2.worldStats`), or null when the page did not report it. */
function worldCounter(ws: unknown, key: string): number | null {
  if (ws === null || typeof ws !== 'object') return null;
  const v = (ws as Record<string, unknown>)[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function skyGradientEvidence(ws: unknown): Evidence {
  const g = worldCounter(ws, 'skyGradientDrawn');
  if (g === null) return { state: 'unknown', why: 'knobs.sky is on; the page reports no world skyGradientDrawn counter (a knob is not evidence)' };
  return g > 0 ? { state: 'yes', why: 'the acgl2 world reports skyGradientDrawn 1 (the gradient sphere drew)' } : { state: 'no', why: 'knobs.sky is on but the acgl2 world reports skyGradientDrawn 0: the gradient sphere did not draw' };
}

/**
 * A positive signal that acgl2 draws an item, from counters the page itself reports. A knob the tool forced on is never evidence.
 *   statics: acgl2 `draws` and `partsDrawn` above zero (an aggregate; the report cautions when blocksDrawn, cellsWalked, envCellsDrawn and envStaticsDrawn are all 0).
 *   particles: `acgl2.worldParticles()` (adopted emitters) above zero; no accessor = unknown.
 *   water: the world's `waterCellsDrawn` (water-typed terrain cells of the listed blocks): above 0 yes, 0 no; a page whose world stats lack the key (a run saved before it existed) is unknown.
 *   sky gradient: `no` while the page's `knobs.sky` is off; once on, the world's `skyGradientDrawn` (1 when the gradient sphere drew): 1 yes, 0 no, key absent unknown. Other sky items: `draws` above zero (aggregate).
 *   shadows: a shadow count in the debug world stats above zero; none exists: unknown (the pixel proof is the check).
 */
export function acgl2Evidence(item: Pick<Item, 'category' | 'key'>, arm: MissingArmData | undefined): Evidence {
  const inv = arm?.inventory?.acgl2 ?? null;
  const st = inv?.stats ?? arm?.census.stats ?? null;
  const knobs = (inv?.knobs ?? {}) as Record<string, unknown>;
  if (!arm || !st) return { state: 'unknown', why: 'no acgl2 stats from this arm' };
  const draws = Number(st['draws'] ?? 0), parts = Number(st['partsDrawn'] ?? 0);
  switch (item.category) {
    case 'statics': return draws > 0 && parts > 0 ? { state: 'yes', why: `acgl2 stats draws ${draws}, partsDrawn ${parts} (aggregate)` } : { state: 'no', why: `acgl2 stats draws ${draws}, partsDrawn ${parts}` };
    case 'water': {
      const wc = worldCounter(inv?.worldStats, 'waterCellsDrawn');
      if (wc === null) return { state: 'unknown', why: 'the page reports no world waterCellsDrawn counter (a run from before it existed; gfxDebug.info().water is three\'s Enhanced patch, not an acgl2 draw)' };
      return wc > 0 ? { state: 'yes', why: `the acgl2 world lists ${wc} water-typed terrain cells this frame (waterCellsDrawn)` } : { state: 'no', why: 'the acgl2 world lists 0 water-typed terrain cells this frame (waterCellsDrawn 0)' };
    }
    case 'particles': {
      const wp = inv?.worldParticles ?? null;
      if (wp === null) return { state: 'unknown', why: 'the page reports no acgl2.worldParticles()' };
      return wp > 0 ? { state: 'yes', why: `acgl2.worldParticles() ${wp} emitters adopted` } : { state: 'no', why: 'acgl2.worldParticles() is 0: no emitter is adopted' };
    }
    case 'sky':
      if (item.key === 'sky-gradient') return knobs['sky'] !== true ? { state: 'no', why: `knobs.sky is ${String(knobs['sky'])}: nothing draws the sky gradient (three's pre-pass is gone and the takeover is off)` } : skyGradientEvidence(inv?.worldStats);
      return draws > 0 ? { state: 'yes', why: `acgl2 draws the sky objects under threeOff (draws ${draws}, aggregate)` } : { state: 'no', why: 'acgl2 reports no draws' };
    case 'shadows': {
      const ws = (inv?.worldStats ?? {}) as Record<string, unknown>;
      const key = Object.keys(ws).find((k) => /shadow/i.test(k) && Number(ws[k]) > 0);
      return key ? { state: 'yes', why: `the acgl2 world reports ${key} ${String(ws[key])}` } : { state: 'unknown', why: `unmeasurable by this tool: the debug world stats carry no shadow count (knobs.shadow is ${String(knobs['shadow'])}${knobs['shadow'] === true ? '' : '; acgl2 draws no shadow while it is off, its default, ?acgl2shadow=1'})` };
    }
    default: return { state: 'unknown', why: 'no acgl2 counterpart is known for this category' };
  }
}

/** Keys three still draws in an arm (the residue of an acgl2-on arm, or the whole frame of the three arm). */
export function drawnKeys(arm: MissingArmData | undefined, frame: number): Set<string> {
  const s = new Set<string>();
  for (const r of arm?.census.rows ?? []) {
    if (r.frame !== frame) continue;
    const it = itemOfRow(r);
    s.add(`${it.category}|${it.key}`);
  }
  return s;
}

/**
 * Why a not-live decline may be classed `offscreen-held`, or null when it may not. The offscreen decision suppresses a root that is OUTSIDE the frustum, and also an IN-frustum root whose env cell the cell flood does not
 * reach, and the per-object mark cannot tell the two apart. So: the root carries the mark in this arm; the same guid is on the three arm WITHOUT the mark (a root three itself holds is not a gap to excuse); and it is either in
 * a land cell (the flood never judges one: only the frustum can have suppressed it) or the decision ran this arm (on, tested above 0) and its counter of in-frustum unreached suppressions is exactly 0.
 */
function offscreenHeldReason(t: ObjectInv, inv: Inventory | null, threeBy: Map<number, ObjectInv>): string | null {
  if (t.why !== 'not-live' || t.offscreen !== true) return null;
  const th = threeBy.get(t.guid);
  if (!th || th.offscreen === true) return null;
  const interior = t.cell === undefined || t.cell >= 0x100;
  const st = inv?.offscreenStats;
  // An interior root also needs proof that the decision ran this arm (on, and it tested roots) and counted no in-frustum unreached suppression; a decision that never ran (tested 0) proves nothing.
  if (interior && !(st && st.on === true && st.tested > 0 && st.unreached === 0)) return null;
  return `the offscreen-objects decision holds the root outside the frustum (no pixel${interior ? '; unreached count 0 in this arm' : '; land cell'}); three draws it only for the sun-shadow exemption`;
}

function judgeObject(o: Item, out: Map<number, ObjectInv>, inv: Inventory | null, byGuid: Map<number, ObjectInv>, threeBy: Map<number, ObjectInv>): { status: Status; reason: string } {
  if (o.key === 'player-model') {
    const p = inv?.player ?? null;
    return p && p.drawn ? { status: 'drawn', reason: 'the feed posed the player root' } : { status: 'absent-unexpected', reason: p ? 'the feed did not pose the player root' : 'no player model on the page' };
  }
  const guid = Number(o.key.slice('guid:'.length));
  const t = out.get(guid);
  if (!t) return { status: 'absent-unexpected', reason: 'object is not on the three-off page' };
  if (o.sub === 'held item') {
    const holder = byGuid.get(t.wielderId);
    const refused = inv?.feed?.copiesRefused ?? 0;
    if (holder && !holder.drawn) { const hr = offscreenHeldReason(holder, inv, threeBy); if (hr) return { status: 'offscreen-held', reason: `holder held offscreen: ${hr}` }; }
    if (!holder || !holder.drawn) return { status: 'absent-unexpected', reason: `holder ${holder ? `not drawn (${holder.why ?? 'unseen'})` : 'unknown'}` };
    return refused > 0 ? { status: 'absent-unexpected', reason: `holder drawn, but the feed refused ${refused} held cop${refused === 1 ? 'y' : 'ies'} (not resolved per item)` } : { status: 'drawn', reason: 'holder drawn, no held copy refused' };
  }
  if (t.drawn) return { status: 'drawn', reason: 'the feed posed the root' };
  const held = offscreenHeldReason(t, inv, threeBy);
  if (held) return { status: 'offscreen-held', reason: `feed decline not-live: ${held}` };
  return { status: 'absent-unexpected', reason: `feed decline: ${t.why ?? (t.hasMesh ? 'unseen' : 'no mesh')}` };
}

export interface SceneReport {
  scenario: string;
  preset: string;
  /** Per category: every three-side item with its verdict. */
  verdicts: Record<Category, ItemVerdict[]>;
  /** Three draws counted in the two three-off arms (must be zero: the census says three draws nothing there). */
  threeOffDraws: { threeoff: number; threeoffKnobs: number };
  /** The instrument controls: every arm's self-test draw was seen, and the three arm drew something. */
  controls: { ok: boolean; failures: string[] };
  /** The time of day the scenario pins (0.5 noon) and whether three's star layer was visible: the night sky layers are exercised only at night. */
  night: { timeOfDay: number | null; label: 'day' | 'night' | 'unknown'; starsVisible: number };
  notes: string[];
}

/**
 * The join. `arms` is keyed by arm name (MISSING_ARMS). Server objects are judged per object from the three-off inventory; every other item is judged
 * from three-off residue evidence: a ruling first, then "three still draws it with acgl2 on" (the residue arm), then the category's acgl2 evidence.
 * A missing arm makes that comparison unknown, which fails closed: the item is absent-unexpected with the reason, never drawn.
 */
export function buildSceneReport(scenario: string, preset: string, arms: Record<string, MissingArmData | undefined>, frame = 0, timeOfDay: number | null = null): SceneReport {
  const three = arms['three'];
  const verdicts = Object.fromEntries(CATEGORIES.map((c) => [c, [] as ItemVerdict[]])) as Record<Category, ItemVerdict[]>;
  const failures: string[] = [];
  for (const spec of MISSING_ARMS) {
    const a = arms[spec.name];
    if (!a) { failures.push(`arm ${spec.name} is missing`); continue; }
    if (a.census.probeSeen !== true) failures.push(`${spec.name}: the self-test draw was not seen (an empty census proves nothing)`);
    if (spec.on && a.census.enabledSeen !== true) failures.push(`${spec.name}: acgl2 was not enabled after the frames`);
  }
  // The arms must have run against the same world: the same server object count in every arm, and the repeated three-off arm must draw the same set as the first.
  const totals = MISSING_ARMS.map((m) => arms[m.name]?.inventory?.objectsTotal).filter((n): n is number => typeof n === 'number');
  if (new Set(totals).size > 1) failures.push(`objectsTotal differs across arms (${MISSING_ARMS.map((m) => `${m.name} ${arms[m.name]?.inventory?.objectsTotal ?? '-'}`).join(', ')}): the arms did not see the same world`);
  // The repeated three-off arm is the order-bias control: the same frame, last. A warm-up effect (the Eastham Classic data showed draws 1007 and partsDrawn 604 against 1042 and 624, and the local player
  // going not-live to drawn) must fail the run, not become a note. The first three-off arm gets extra warm-up frames (`warmFactor`); this control proves the result.
  const liveChange: string[] = [];
  const tOff = arms['threeoff'], tLast = arms['threeoff-last'];
  if (tOff && tLast) {
    const stOff = tOff.inventory?.acgl2?.stats ?? tOff.census.stats ?? null, stLast = tLast.inventory?.acgl2?.stats ?? tLast.census.stats ?? null;
    if (stOff && stLast) {
      for (const k of ['draws', 'partsDrawn'] as const) {
        const x = Number(stOff[k] ?? 0), y = Number(stLast[k] ?? 0), hi = Math.max(x, y);
        if (hi > 0 && Math.abs(x - y) / hi > REPEAT_ARM_TOLERANCE) failures.push(`threeoff vs threeoff-last: ${k} ${x} vs ${y} differs by more than ${REPEAT_ARM_TOLERANCE * 100}% (warm-up or arm-order bias)`);
      }
    }
    const wpOff = tOff.inventory?.acgl2?.worldParticles ?? null, wpLast = tLast.inventory?.acgl2?.worldParticles ?? null;
    if (wpOff !== wpLast) failures.push(`threeoff vs threeoff-last: worldParticles ${wpOff} vs ${wpLast} (must be equal: warm-up or arm-order bias)`);
    // The per-item evidence of every three-shown item must read the same in both arms.
    const evidenceDiff: string[] = [];
    for (const it of threeItems(three?.census.rows ?? [], frame)) {
      if (it.category === 'server-objects') continue;
      const e1 = acgl2Evidence(it, tOff), e2 = acgl2Evidence(it, tLast);
      if (e1.state !== e2.state) evidenceDiff.push(`${it.category}|${it.key} ${e1.state} -> ${e2.state}`);
    }
    if (evidenceDiff.length) failures.push(`threeoff vs threeoff-last: the evidence for ${evidenceDiff.slice(0, 5).join('; ')} changed (warm-up or arm-order bias)`);
    if (tOff.inventory && tLast.inventory) {
      const last = new Map(tLast.inventory.objects.map((o) => [o.guid, o] as const));
      // Three-shown objects as the join judges them (a draw row for the guid, or the object batch), not the stale acgl2 `drawn` stamp the three arm carries from the prebuild.
      const shownKeys = new Set(objectItems(three?.census.rows ?? [], frame, three?.inventory ?? null).map((i) => i.key));
      const onShown: string[] = [], changed: string[] = [];
      for (const o of tOff.inventory.objects) {
        const l = last.get(o.guid);
        if (!l || l.drawn === o.drawn) continue;
        const text = `${o.kind} guid ${o.guid} ${o.why ?? 'drawn'} -> ${l.why ?? 'drawn'}`;
        if (shownKeys.has(`guid:${o.guid}`) || (shownKeys.has('player-model') && (three?.inventory?.player?.guids ?? []).includes(o.guid))) onShown.push(text);
        else if (o.why === 'not-live' || l.why === 'not-live') liveChange.push(text);
        else changed.push(text);
      }
      if (onShown.length) failures.push(`threeoff vs threeoff-last: the feed's verdict flipped for object(s) three showed (warm-up or arm-order bias): ${onShown.slice(0, 5).join('; ')}`);
      if (changed.length) failures.push(`threeoff vs threeoff-last: the feed's verdict changed for live objects between the first and the last arm (warm-up or arm-order bias): ${changed.slice(0, 5).join('; ')}`);
      if (liveChange.length > REPEAT_ARM_MAX_LIVE_FLIPS) failures.push(`threeoff vs threeoff-last: ${liveChange.length} objects went live or not-live between the arms (more than ${REPEAT_ARM_MAX_LIVE_FLIPS}): ${liveChange.slice(0, 5).join('; ')}`);
    }
  }
  const rows3 = three?.census.rows ?? [];
  if (three && rows3.filter((r) => r.frame === frame).length === 0) failures.push('three: the reference arm drew nothing (no draws recorded)');
  const threeoff = arms['threeoff'], threeoffK = arms['threeoff-knobs'], resid = arms['acgl2'], residK = arms['acgl2-knobs'];
  const leak = (a: MissingArmData | undefined): number => (a?.census.rows ?? []).filter((r) => r.frame === frame && ownerOf(r) !== 'ui-overlay').length;
  const notes: string[] = [];

  const judgeOther = (it: Item, off: MissingArmData | undefined, res: MissingArmData | undefined): { status: Status; reason: string } => {
    const rule = rulingOf(it);
    if (rule) return { status: 'absent-by-ruling', reason: `docs/acgl2-dropped-enhanced.md section ${rule.section}: ${rule.text}` };
    if (!off || !res) return { status: 'absent-unexpected', reason: 'a comparison arm is missing, so this cannot be shown drawn' };
    const ev = acgl2Evidence(it, off);
    // Shadows: whether three keeps a shadow draw with acgl2 on says nothing about the three-off frame (the takeover has its own knob), and no counter reads the result.
    if (it.category === 'shadows') return ev.state === 'yes' ? { status: 'drawn', reason: ev.why } : { status: 'not-verified', reason: ev.why };
    if (drawnKeys(res, frame).has(`${it.category}|${it.key}`)) return { status: 'absent-unexpected', reason: `three keeps drawing it with acgl2 on: acgl2 declines it${ev.state === 'yes' ? '' : ` (${ev.why})`}` };
    if (ev.state === 'yes') return { status: 'drawn', reason: `three stops drawing it with acgl2 on; ${ev.why}` };
    if (ev.state === 'no') return { status: 'absent-unexpected', reason: ev.why };
    return { status: 'not-verified', reason: `three stops drawing it with acgl2 on, but ${ev.why}` };
  };

  for (const it of threeItems(rows3, frame)) {
    const d = judgeOther(it, threeoff, resid), k = judgeOther(it, threeoffK, residK);
    verdicts[it.category].push({ ...it, status: d.status, reason: d.reason, statusKnobs: k.status, reasonKnobs: k.reason });
  }
  const mk = (a: MissingArmData | undefined): { map: Map<number, ObjectInv>; byGuid: Map<number, ObjectInv> } => {
    const m = new Map((a?.inventory?.objects ?? []).map((o) => [o.guid, o] as const));
    return { map: m, byGuid: m };
  };
  const threeBy = new Map((three?.inventory?.objects ?? []).map((o) => [o.guid, o] as const));
  const off = mk(threeoff), offK = mk(threeoffK);
  for (const it of objectItems(rows3, frame, three?.inventory ?? null)) {
    const d = judgeObject(it, off.map, threeoff?.inventory ?? null, off.byGuid, threeBy);
    const k = judgeObject(it, offK.map, threeoffK?.inventory ?? null, offK.byGuid, threeBy);
    verdicts['server-objects'].push({ ...it, status: d.status, reason: d.reason, statusKnobs: k.status, reasonKnobs: k.reason });
  }
  if (!threeoff?.inventory) failures.push('threeoff: no inventory (the feed verdicts for server objects are unknown)');
  if (three && three.inventory && three.inventory.objectsTotal > three.inventory.objects.length) notes.push(`object list capped at ${three.inventory.objects.length} of ${three.inventory.objectsTotal}`);
  if (liveChange.length) notes.push(`control: ${liveChange.length} object(s) NOT shown by three went live or not-live between the first and the last three-off arm (within the threshold of ${REPEAT_ARM_MAX_LIVE_FLIPS}; the cause is not established): ${liveChange.slice(0, 5).join('; ')}`);
  notes.push(...sceneNotes(three, threeoff, frame));
  // Statics are judged on an aggregate (draws and partsDrawn); when the world reports no block and no cell walked, that aggregate is the only evidence.
  const ws0 = (threeoff?.inventory?.acgl2?.worldStats ?? null) as Record<string, unknown> | null;
  if (verdicts['statics'].some((v) => v.status === 'drawn') && ws0 && Number(ws0['blocksDrawn'] ?? 0) + Number(ws0['cellsWalked'] ?? 0) === 0) {
    const envCells = Number(ws0['envCellsDrawn'] ?? 0), envStatics = Number(ws0['envStaticsDrawn'] ?? 0);
    if (envCells > 0) notes.push(`statics: the acgl2 world walked ${envCells} env cells and found ${envStatics} statics in view (envCellsDrawn, envStaticsDrawn); blocksDrawn + cellsWalked = 0 is a dungeon view with no landscape`);
    else notes.push('caution: statics are marked drawn on the aggregate acgl2 draws / partsDrawn alone: the acgl2 world reports blocksDrawn + cellsWalked = 0 here, so no terrain block or cell walk backs them');
  }
  const starsVisible = three?.inventory?.special?.['Points']?.visible ?? 0;
  const night: SceneReport['night'] = { timeOfDay, label: timeOfDay === null ? 'unknown' : (timeOfDay < 0.25 || timeOfDay > 0.75 ? 'night' : 'day'), starsVisible };
  const fd = threeoff?.inventory?.feed;
  if (fd) notes.push(`three-off feed: tracked ${fd.tracked}, held ${fd.held}, drawn ${fd.drawn}, refused ${fd.refused}, copies ${fd.copies}, copiesRefused ${fd.copiesRefused}, faults ${fd.faults}; declined ${JSON.stringify(fd.declined)}`);
  return {
    scenario, preset, verdicts,
    threeOffDraws: { threeoff: leak(threeoff), threeoffKnobs: leak(threeoffK) },
    controls: { ok: failures.length === 0, failures },
    night,
    notes,
  };
}

/** The side-by-side counts and the scene-graph walk, as note lines: what three drew by category vs what acgl2 reports, and visible three scene children that drew nothing. */
export function sceneNotes(three: MissingArmData | undefined, off: MissingArmData | undefined, frame: number): string[] {
  const out: string[] = [];
  if (!three) return out;
  const by = new Map<string, { draws: number; roots: Set<string> }>();
  for (const r of three.census.rows ?? []) {
    if (r.frame !== frame) continue;
    const it = itemOfRow(r), e = by.get(it.category) ?? { draws: 0, roots: new Set<string>() };
    e.draws++; e.roots.add(it.key); by.set(it.category, e);
  }
  out.push(`three draws by category (frame ${frame}): ${[...by].map(([c, e]) => `${c} ${e.draws} draws / ${e.roots.size} items`).join(', ') || 'none'}`);
  const a = off?.inventory?.acgl2;
  if (a) out.push(`acgl2 three-off report: stats ${JSON.stringify(a.stats)}; world ${JSON.stringify(a.worldStats)}`);
  // Every server object with a three root, in view or not: how many the feed drew and why the rest were not (the creature and player zero-missing check outside the frustum).
  const withMesh = (off?.inventory?.objects ?? []).filter((o) => o.hasMesh && o.wielderId === 0);
  if (withMesh.length) {
    const notDrawn = withMesh.filter((o) => !o.drawn);
    const tally = new Map<string, number>();
    for (const o of notDrawn) { const k = `${o.kind} ${o.why ?? 'unseen'}`; tally.set(k, (tally.get(k) ?? 0) + 1); }
    out.push(`server objects with a three root (in view or not): ${withMesh.length}, acgl2 drew ${withMesh.length - notDrawn.length}, not drawn ${notDrawn.length}${notDrawn.length ? ` (${[...tally].map(([k, n]) => `${k} x${n}`).join(', ')})` : ''}`);
  }
  const drewRoot = new Set<string>();
  let serverDrew = false;
  for (const r of three.census.rows ?? []) { if (r.frame !== frame) continue; drewRoot.add(r.rootName); if (r.guid !== null) serverDrew = true; }
  const idle = (three.inventory?.scene ?? []).filter((g) => g.visibleDrawables > 0 && !(g.name === 'server_*' ? serverDrew : drewRoot.has(g.name)));
  if (idle.length) out.push(`three scene children with visible drawables but no draw this frame (culled, empty or warmup): ${idle.slice(0, 10).map((g) => `${g.name} x${g.roots} (${g.visibleDrawables} drawables)`).join('; ')}`);
  const sp = three.inventory?.special ?? {};
  const spk = Object.keys(sp);
  if (spk.length) out.push(`special three nodes: ${spk.map((k) => `${k} ${sp[k].count} (${sp[k].visible} visible; e.g. ${sp[k].examples.slice(0, 3).join(' | ')})`).join('; ')}`);
  return out;
}

export interface CategorySummary { category: Category; items: number; drawn: number; byRuling: number; unexpected: number; notVerified: number; offscreenHeld: number; unexpectedKnobs: number; draws: number; notExercised: boolean }

export function summarizeScene(r: SceneReport): CategorySummary[] {
  return CATEGORIES.map((category) => {
    const v = r.verdicts[category];
    return {
      category, items: v.length, drawn: v.filter((x) => x.status === 'drawn').length, byRuling: v.filter((x) => x.status === 'absent-by-ruling').length,
      unexpected: v.filter((x) => x.status === 'absent-unexpected').length, notVerified: v.filter((x) => x.status === 'not-verified').length, offscreenHeld: v.filter((x) => x.status === 'offscreen-held').length,
      unexpectedKnobs: v.filter((x) => x.statusKnobs === 'absent-unexpected').length, draws: v.reduce((n, x) => n + x.count, 0), notExercised: v.length === 0,
    };
  });
}

/** `wcid 123`, `setup 0x02000001`, or the name: what an example line says about an item. */
export function describeItem(i: Pick<Item, 'wcid' | 'setupId' | 'label' | 'key'>): string {
  const bits: string[] = [];
  if (i.wcid !== null) bits.push(`wcid ${i.wcid}`);
  if (i.setupId !== null) bits.push(`setup 0x${(i.setupId >>> 0).toString(16).padStart(8, '0')}`);
  const nm = (i.label || i.key).replace(/\|/g, '/');
  return bits.length ? `${nm} (${bits.join(', ')})` : nm;
}

/** Up to `n` examples of the non-drawn items of a category (unexpected first), as table-safe text. */
export function examplesOf(items: readonly ItemVerdict[], n = 10): string {
  const rank = (s: Status): number => (s === 'absent-unexpected' ? 0 : s === 'not-verified' ? 1 : s === 'offscreen-held' ? 2 : s === 'absent-by-ruling' ? 3 : 4);
  const pick = [...items].filter((x) => x.status !== 'drawn').sort((a, b) => rank(a.status) - rank(b.status)).slice(0, n);
  return pick.map((x) => `${describeItem(x)} [${x.status === 'absent-unexpected' ? 'unexpected' : x.status === 'not-verified' ? 'not verified' : x.status === 'offscreen-held' ? 'held offscreen' : 'ruling'}: ${x.reason}]`).join('; ') || '-';
}

/** The markdown tables for one scene. */
export function formatSceneReport(r: SceneReport): string {
  const out: string[] = [];
  out.push(`### ${r.scenario} (${r.preset})`);
  out.push('');
  out.push(`Time of day: ${r.night.label}${r.night.timeOfDay === null ? '' : ` (pinned ${r.night.timeOfDay})`}, three star layer visible nodes ${r.night.starsVisible}${r.night.label === 'night' ? '' : '; the night sky layers are not exercised in this scene'}.`);
  out.push('');
  out.push('| category | three items | three draws | drawn by acgl2 | absent by ruling | absent, unexpected | not verified | held offscreen | unexpected with takeover knobs on |');
  out.push('|---|---|---|---|---|---|---|---|---|');
  for (const s of summarizeScene(r)) out.push(`| ${CATEGORY_TITLES[s.category]} | ${s.notExercised ? '0 (not exercised)' : s.items} | ${s.draws} | ${s.drawn} | ${s.byRuling} | ${s.unexpected} | ${s.notVerified} | ${s.offscreenHeld} | ${s.unexpectedKnobs} |`);
  out.push('');
  const sub = new Map<string, number>();
  for (const v of r.verdicts['server-objects']) { const k = `${v.sub}: ${v.status}`; sub.set(k, (sub.get(k) ?? 0) + 1); }
  if (sub.size) out.push(`Server objects by kind and status: ${[...sub].sort().map(([k, n]) => `${k} x${n}`).join(', ')}.`, '');
  for (const c of CATEGORIES) {
    const v = r.verdicts[c];
    if (v.length === 0) { out.push(`- ${CATEGORY_TITLES[c]}: not exercised (no three draw in this scene), so nothing here is shown clean`); continue; }
    const drawn = [...new Set(v.filter((x) => x.status === 'drawn').map((x) => describeItem(x)))].slice(0, 5).join('; ');
    out.push(`- ${CATEGORY_TITLES[c]}: drawn, e.g. ${drawn || '-'}. Not drawn: ${examplesOf(v, 10)}`);
  }
  out.push('');
  out.push(`Three draws counted in the three-off arms (must be 0): threeoff ${r.threeOffDraws.threeoff}, threeoff-knobs ${r.threeOffDraws.threeoffKnobs}. Controls: ${r.controls.ok ? 'ok' : 'FAILED - ' + r.controls.failures.join('; ')}.`);
  for (const n of r.notes) out.push(`- ${n}`);
  return out.join('\n');
}

// ---- saved runs and the committed fixture ------------------------------------------------------------------------------------------

/** A saved run (missing-census.json, or a trimmed copy under docs/acgl2-missing-census-data). */
export interface SavedRun { scenario: string; preset: string; timeOfDay?: number | null; at?: string; frames?: number; warm?: number; arms: MissingArmData[] }

/** True for a parsed JSON value that is a saved run (has a scenario and an `arms` array); anything else (a probe dump, a stray file) is not one. */
export function isSavedRun(v: unknown): v is SavedRun {
  return typeof v === 'object' && v !== null && typeof (v as { scenario?: unknown }).scenario === 'string' && Array.isArray((v as { arms?: unknown }).arms);
}

/** A trimmed row: only what the join reads, with `n` identical rows folded into one. */
type TrimRow = Partial<CensusRow> & { n?: number };

// A player's root and server object carry the character name after a plus sign (`player_+Name`, `server_#_+Name`).
const REDACT_PLAYER = /(player_|server_#_)\+[^"]*/g;
const redact = (v: string): string => v.replace(REDACT_PLAYER, '$1+<name>');

/**
 * The run cut down for committing: frame 0 draws only, identical rows folded (`n`), the fields the join does not read dropped, the local player's name and every
 * other player's name replaced, the page's free-form gfx report and scene examples dropped. No host path, address or login survives (none is collected).
 */
export function trimRun(r: SavedRun): SavedRun {
  // Player guids (the character's persistent id) are replaced by stable placeholders, the same one everywhere in the run (object lists, wielders, draw rows, the local player's guids), so every join still works.
  const players = new Set<number>();
  for (const a of r.arms) { for (const o of a.inventory?.objects ?? []) if (o.kind === 'player') players.add(o.guid); for (const g of a.inventory?.player?.guids ?? []) players.add(g); }
  const alias = new Map([...players].sort((x, y) => x - y).map((g, i) => [g, 0x7e000001 + i] as const));
  const gid = (g: number): number => alias.get(g) ?? g;
  const gidn = (g: number | null): number | null => (g === null ? null : gid(g));
  const arms = r.arms.map((a): MissingArmData => {
    const folded = new Map<string, TrimRow>();
    for (const row of a.census.rows ?? []) {
      if (row.frame !== 0) continue;
      const t: TrimRow = {
        frame: 0, pass: row.pass, type: row.type, name: redact(row.name), chain: row.chain.map(redact), rootName: redact(row.rootName), guid: gidn(row.guid), player: row.player, wielded: row.wielded,
        material: row.material, renderOrder: row.renderOrder, rt: row.rt, batch: row.batch ? { shown: row.batch.shown, roots: row.batch.roots, rootsDrawnByAcgl2: row.batch.rootsDrawnByAcgl2, partsUnderDrawnRoots: row.batch.partsUnderDrawnRoots, sample: [] } : null,
      };
      const k = JSON.stringify(t);
      const e = folded.get(k);
      if (e) e.n = (e.n ?? 1) + 1; else folded.set(k, { ...t, n: 1 });
    }
    const iv = a.inventory;
    const inventory: Inventory | null = iv ? {
      objects: iv.objects.map((o) => ({ ...o, guid: gid(o.guid), wielderId: gid(o.wielderId), name: o.kind === 'player' ? '<player>' : o.name })), objectsTotal: iv.objectsTotal, player: iv.player ? { ...iv.player, guids: iv.player.guids?.map(gid) } : iv.player, offscreenStats: iv.offscreenStats ?? null,
      scene: iv.scene.map((g) => ({ ...g, name: redact(g.name), examples: [] })), special: Object.fromEntries(Object.entries(iv.special).map(([k, v]) => [k, { ...v, examples: v.examples.map(redact) }])),
      feed: iv.feed, acgl2: iv.acgl2 ? { ...iv.acgl2, instanceKeys: [], worldKeys: [] } : null, gfx: null,
    } : null;
    return { arm: a.arm, on: a.on, threeOff: a.threeOff, takeover: a.takeover, census: { ok: a.census.ok, rows: [...folded.values()] as unknown as CensusRow[], probeSeen: a.census.probeSeen, enabledSeen: a.census.enabledSeen, stats: a.census.stats, frames: a.census.frames }, inventory };
  });
  return { scenario: r.scenario, preset: r.preset, timeOfDay: r.timeOfDay ?? null, arms };
}

const ROW_DEFAULTS: CensusRow = {
  frame: 0, pass: 'main', type: 'Mesh', name: '', chain: [], rootName: '', rootType: 'Group', guid: null, wcid: null, player: false, wielded: false, material: '', materialName: '', program: null,
  blending: 1, transparent: false, alphaTest: 0, depthWrite: true, layers: 1, cameraLayers: 1, renderOrder: 0, triangles: 0, calls: 1, rt: false, instances: 1, acgl2Drew: null, diag: null, batch: null,
};

/** Undo the folding of `trimRun` (a run that was never trimmed passes through unchanged). */
export function expandRun(r: SavedRun): SavedRun {
  return {
    ...r,
    arms: r.arms.map((a) => ({
      ...a,
      census: {
        ...a.census,
        rows: (a.census.rows ?? []).flatMap((row) => {
          const n = (row as TrimRow).n;
          if (n === undefined) return [row];
          const { n: _n, ...rest } = row as TrimRow;
          return Array.from({ length: n }, () => ({ ...ROW_DEFAULTS, ...rest }) as CensusRow);
        }),
      },
    })),
  };
}

/** The report of one saved run, joined with the current rules. */
export function reportOfRun(r: SavedRun): SceneReport {
  const byName: Record<string, MissingArmData> = {};
  for (const a of expandRun(r).arms) byName[a.arm] = a;
  return buildSceneReport(r.scenario, r.preset, byName, 0, r.timeOfDay ?? null);
}
