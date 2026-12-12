/**
 * Perf-lab ablation catalog (plan docs/superpowers/specs/2026-12-03-perf-lab-plan.md, PR4).
 *
 * An ablation removes ONE kind of work from a live session (hide a bucket of draws, stub a per-frame update, skip the world draw) so that
 * the frame time measured with it, against the frame time without it in the same session, attributes cost to that kind. This is the only
 * evidence that attributes shared paths (the matrix walk, draw submission) to an object kind: counts are context, never cost.
 *
 * Each entry is `{ name, apply, revert, control }`, all page tasks (JS source strings evaluated in the game page, like tools/lib/inline-ab.ts):
 *   - apply   puts the ablation in force. Idempotent: a second apply re-sweeps for roots created since (spawns, streamed blocks) without
 *             overwriting what the first one saved. Answers a JSON info object (what it touched).
 *   - revert  puts back exactly what apply saved (the previous `visible` of every hidden root, or the stubbed property's own-ness and value)
 *             and drops its record. Answers a JSON info object.
 *   - control `observe` is an async page expression that measures, over CONTROL_FRAMES frames, the one quantity the ablation must change;
 *             `expect` says how it must change. The runner observes it in the adjacent BASE slice and in the ablation slice and judges the
 *             pair with `judgeControl`: a control that cannot see the effect (the quantity was already zero in base, or did not drop) REFUSES
 *             the row. The quantity is draws per frame for the hidden kinds and for render.null, and real calls per frame of the stubbed
 *             method for objects.anim and hud.hidden.
 *
 * Handles used, all already on `window.__ac` (packages/renderer/src/main.ts, the `exposeDebugGlobal('__ac', {...})` block): serverObjectManager,
 * landblockObjects, terrainRenderer, skybox, gameUI and sceneManager. Because every one is reachable, no entry needs a game-side hook:
 * `updateBuildingShells` (main.ts) is a one-line forwarder to `landblockObjects.updateBuildingShells`, which is a bounding-box loop and not a
 * draw cost, so it is not an ablation.
 *
 * What "hidden" means for the matrix walk: the scene's per-frame matrix walk stops at a hidden TOP-LEVEL child (scene/HiddenSubtreeMatrixSkip.ts).
 * Kinds whose roots are top-level scene children (the pooled scenery, statics and building meshes, the server-object meshes, the terrain pool meshes,
 * the retail sky) therefore shed their matrix walk AND their draw submission, so their delta is the whole of their cost on those two paths.
 * objects.hidden additionally sheds the game's per-object applyVisibility work and the per-frame consumers that gate on `mesh.visible` (see its describe).
 * Particles and the Veil are NESTED (or override updateMatrixWorld) and shed only the draw submission: their matrix walk stays in the delta of nothing,
 * i.e. it is NOT measured. None of them sheds the kind's per-frame JS outside the scene (objects.anim and hud.hidden stub those separately).
 *
 * Fidelity: an ablation changes what is drawn on purpose, so none of this may enter a shipping path. It lives only in tools/ and is driven through
 * page.evaluate; there is no game-side code.
 */
import { hideParticlesTask, restoreParticlesTask, PARTICLE_NAME_SOURCE } from './inline-ab.ts';

/** Frames a control observes over. */
export const CONTROL_FRAMES = 3;

/** How a control's quantity must change from the base observation to the ablated one. */
export type ControlExpect =
  /** every ablated observation is 0 (the base observations are all above 0). */
  | { kind: 'zero' }
  /** every ablated observation is at most (1 - frac) of the smallest base observation. */
  | { kind: 'dropBy'; frac: number }
  /**
   * every ablated observation is within `tol` of `value` (a condition the row SETS, such as a canvas size, rather than work it removes). The base observations are not judged: the base
   * slice is by definition in the other state, and the "base quantity was 0" vacuity rule does not apply (there is nothing to remove).
   */
  | { kind: 'equals'; value: number; tol: number; /** How a reading is written in the verdict (a row whose number encodes a state, such as the ladder's drawing-buffer code, decodes it here); default: the number. Not serialised. */ show?: (v: number) => string };

export interface AblationControl {
  /** What `observe` measures, per frame (for the report). */
  quantity: string;
  /** Async page expression answering the quantity as a number. Leaves the page exactly as it found it. */
  observe: string;
  expect: ControlExpect;
}

export interface Ablation {
  name: string;
  /** One line: what is removed, and what is NOT. */
  describe: string;
  apply: string;
  revert: string;
  control: AblationControl;
  /**
   * The entry ADDS work (it puts a shipped optimisation back), so its measured delta is the candidate's SAVING, not a cost: a positive
   * deltaMs reads as `costMs` positive for the screen (perf-ab-lib pickLatestAblate flips the sign for it). Absent on every entry that removes work.
   */
  addsWork?: true;
  /**
   * Page switches the base arm must be opened with (k, v), so the row measures the rule against its ABSENCE instead of relying on a default: the doorway rules
   * are on by default in the DreamWeave edition, so each doorway row opens the page with its own rule explicitly off (`?doorwayflood=0`) and apply turns it on.
   * perf-ablate adds these to the session URL before the caller's own `--param`s, and a key the caller sets itself wins (apply then refuses if the rule is on).
   */
  baseParams?: ReadonlyArray<readonly [string, string]>;
  /**
   * A page meter the runner runs over the WHOLE of every slice (base and ablation alike), for a cost the per-frame `work` metric cannot see because it is paid outside
   * the frame loop (network-message tasks). See PageMeter. The row then reports the meter's reading for the base arm beside the ablated arm, and the rAF / frame interval
   * percentiles the recorder already captures.
   */
  meter?: PageMeter;
  /**
   * Node-side hooks, for a row whose state lives OUTSIDE the page's JS (the browser window, a CDP emulation override, key presses: the reality ladder, tools/perf-ladder.ts).
   * `apply` runs before the row's page `apply` and `revert` after the page `revert`, each answering a JSON-able record of what it did (it lands in the slice record's
   * `nodeInfo`). `settled`, when given, runs after the row's settle wait and answers evidence (it also lands in `nodeInfo`). A throw anywhere in the slice runs `revert` too, so an emulation
   * override never outlives a failed slice. `apply` must be idempotent and `revert` must be safe to call when `apply` did not finish.
   */
  node?: NodeHooks;
  /** Settle wait for THIS row's slices instead of the run's `settleMs` (a window resize or a pixel-ratio change needs longer than a page-side stub): the larger of the two is used. */
  settleMs?: number;
}

/** The node-side half of an ablation row: see Ablation.node. The argument is the run's page (evaluate / waitForTimeout) so a hook can also read the page. */
export interface NodeHooks {
  apply(page: import('./perf-scenario.ts').PerfPage): Promise<unknown>;
  revert(page: import('./perf-scenario.ts').PerfPage): Promise<unknown>;
  settled?(page: import('./perf-scenario.ts').PerfPage): Promise<unknown>;
}

/**
 * A page-side meter that spans a whole slice. `install` is a page task run after the ablation is applied and before the frame recorder is reset; `read` is a page task
 * run after the recorder is read that answers a JSON object (numbers only are summarised) and ALSO takes the meter off again (it leaves the page as it found it).
 * A meter wraps PROTOTYPES, never instances, so an ablation's own-property stub still shadows it and the meter then reads the real calls: 0.
 */
export interface PageMeter {
  name: string;
  install: string;
  read: string;
}

/** The page switches the named ablations ask for (Ablation.baseParams), merged in order; two ablations asking for different values of one key throw (their base arms cannot share a page). */
export function ablationBaseParams(names: readonly string[], catalog: readonly Pick<Ablation, 'name' | 'baseParams'>[] = ABLATIONS): Array<[string, string]> {
  const out = new Map<string, { v: string; by: string }>();
  for (const n of names) {
    for (const [k, v] of catalog.find((a) => a.name === n)?.baseParams ?? []) {
      const prev = out.get(k);
      if (prev && prev.v !== v) throw new Error(`${prev.by} and ${n} need ?${k}=${prev.v} and ?${k}=${v}: their base arms cannot share one page, run them as separate perf-ablate sessions`);
      if (!prev) out.set(k, { v, by: n });
    }
  }
  return [...out].map(([k, x]) => [k, x.v]);
}

/** Whether the named catalog entry adds work (see Ablation.addsWork); false for an unknown name. */
export function ablationAddsWork(name: string): boolean {
  return ABLATIONS.find((a) => a.name === name)?.addsWork === true;
}

/** `vacuous` is true only for the refusal "the base quantity was 0": the ablation had nothing to remove at this place, which is data about the place, not a fault of the run. */
export interface ControlJudgement { ok: boolean; reason: string; vacuous?: boolean }

/**
 * Judge a control from its base and ablated observations. A control that would pass with nothing measured fails here: an empty list, a
 * non-finite number, or a base quantity of 0 (the ablation had nothing to remove, so "ablated is 0" proves nothing) are all refusals.
 */
export function judgeControl(expect: ControlExpect, base: readonly number[], ablated: readonly number[]): ControlJudgement {
  if (expect.kind === 'equals') {
    // A condition the row sets: only the ablated readings are judged. An empty or non-finite reading refuses; there is no vacuous case.
    if (ablated.length === 0) return { ok: false, reason: 'no observation (ablated 0)' };
    for (const v of ablated) if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, reason: `non-finite observation ${String(v)}` };
    const off = ablated.filter((v) => Math.abs(v - expect.value) > expect.tol);
    const show = expect.show ?? String;
    const seen = [...new Set(ablated)].map(show).join('/');
    return off.length === 0
      ? { ok: true, reason: `ablated ${seen} = ${show(expect.value)} (tol ${expect.tol})` }
      : { ok: false, reason: `the condition did not take effect: wanted ${show(expect.value)} (tol ${expect.tol}), observed ${seen}` };
  }
  if (base.length === 0 || ablated.length === 0) return { ok: false, reason: `no observation (base ${base.length}, ablated ${ablated.length})` };
  // A base slice with nothing to remove is DATA (vacuous) even when the ablated arm had no reading either (no live emitter at all); a bad base reading, or an ablated reading
  // that is missing while the base had something to remove, is a refusal.
  for (const v of base) if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, reason: `non-finite observation ${String(v)}` };
  const minBase = Math.min(...base);
  if (!(minBase > 0)) return { ok: false, vacuous: true, reason: `vacuous: the base quantity was ${minBase} in at least one base slice, so the ablation had nothing to remove` };
  for (const v of ablated) if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, reason: `non-finite observation ${String(v)}` };
  const maxAbl = Math.max(...ablated);
  if (expect.kind === 'zero') {
    return maxAbl === 0
      ? { ok: true, reason: `base >= ${minBase}, ablated 0` }
      : { ok: false, reason: `the ablation did not take effect: ablated quantity reached ${maxAbl} (base >= ${minBase})` };
  }
  const limit = (1 - expect.frac) * minBase;
  return maxAbl <= limit
    ? { ok: true, reason: `base >= ${minBase}, ablated <= ${maxAbl} (limit ${limit})` }
    : { ok: false, reason: `the ablation did not take effect: ablated quantity reached ${maxAbl}, limit ${limit} (base >= ${minBase})` };
}

// ---------------------------------------------------------------------------------------------------------------------
// Page-task builders

/** Awaits k frames in the page. */
const FRAMES_JS = `const frames = (k) => new Promise((res) => { let i = 0; const t = () => { if (++i > k) res(); else requestAnimationFrame(t); }; requestAnimationFrame(t); });
    // Frames the game really ran while a wrapper was installed (FramePhaseTimer.begin counts them, and a begin and its draws share one callback),
    // so a per-frame quantity does not depend on where this task's own rAF callback falls relative to the game's.
    const ran = (f0) => { const t = window.__ac && window.__ac.framePhases; return t && typeof t.frames === 'number' ? Math.max(1, t.frames - f0) : ${CONTROL_FRAMES}; };
    const f0 = () => { const t = window.__ac && window.__ac.framePhases; return t && typeof t.frames === 'number' ? t.frames : 0; };`;

/**
 * Hide every root a page expression `rootsJs` (`() => Object3D[]`) answers. The previous `visible` of each root is saved the first time it is
 * seen. Re-applying re-hides roots the game showed again and picks up new ones. Answers the uuids of every root touched (the restore check
 * compares those nodes, and only those). `extra` runs inside the record (objects.hidden remembers the owning server objects).
 */
function hideRootsApply(name: string, rootsJs: string, extra = ''): string {
  return `(() => {
    const S = (window.__perfAbl ||= {}); const rec = (S[${JSON.stringify(name)}] ||= { prev: new Map(), objs: new Set() });
    let hidden = 0;
    for (const o of (${rootsJs})()) { if (!o) continue; if (!rec.prev.has(o)) rec.prev.set(o, o.visible); if (o.visible) hidden++; o.visible = false; }
    ${extra}
    return { roots: rec.prev.size, hiddenNow: hidden, touched: [...rec.prev.keys()].map((o) => o.uuid) };
  })()`;
}

/**
 * Put back only what the ablation itself wrote: a root still hidden (the ablation's own write) goes back to its saved value; a root the game
 * showed meanwhile is left as the game has it, and is reported in `gameOwned` (its state may legitimately differ from the fingerprint taken
 * before apply). `extra` runs after the restore (objects.hidden has the game re-derive each object's visibility).
 *
 * KNOWN LIMITATION: a pooled root that was visible at apply (saved `true`) and that the game hides mid-slice is indistinguishable from one the ablation
 * still holds hidden, so revert shows it again. Only objects.hidden is protected (its revert re-derives visibility through the game); for the pooled
 * kinds the game's own next write corrects it. The restore check cannot see this (the node ends as it began).
 */
function hideRootsRevert(name: string, extra = ''): string {
  return `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(name)}]; if (!rec) return { restored: 0, gameOwned: [], replacedByGame: false };
    let n = 0; const owned = []; let replaced = false;
    for (const [o, v] of rec.prev) {
      if (!o.visible) { if (v) { o.visible = true; n++; } }
      else if (!v) owned.push(o.uuid);
    }
    ${extra}
    delete S[${JSON.stringify(name)}]; return { restored: n, gameOwned: owned, replacedByGame: replaced };
  })()`;
}

/** Draws per frame whose object sits under one of `rootsJs`' roots (counted at renderer.renderBufferDirect, the way scene-census's drawCensus does). */
function observeDrawsJs(rootsJs: string): string {
  return `(async () => {
    ${FRAMES_JS}
    const r = window.__ac.sceneManager.renderer;
    const roots = new Set((${rootsJs})());
    const inBucket = (o) => { for (let n = o; n; n = n.parent) if (roots.has(n)) return true; return false; };
    const memo = new WeakMap(); let n = 0;
    const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect;
    r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
      let c = memo.get(object); if (c === undefined) { c = inBucket(object); memo.set(object, c); }
      if (c) n++;
      return orig.call(this, camera, scene, geometry, material, object, group);
    };
    const start = f0();
    try { await frames(${CONTROL_FRAMES}); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
    return n / ran(start);
  })()`;
}

/**
 * Real calls per frame of `method` on the class (prototype) of `targetJs`. The count wraps the prototype, so a stub installed as an own
 * property of the instance shadows it and reads 0, while an unablated frame loop reads about 1.
 */
function observeCallsJs(targetJs: string, method: string): string {
  return `(async () => {
    ${FRAMES_JS}
    const target = (${targetJs}); if (!target) throw new Error('observe: the target object is missing');
    const proto = Object.getPrototypeOf(target);
    if (typeof proto[${JSON.stringify(method)}] !== 'function') throw new Error('observe: ' + ${JSON.stringify(method)} + ' is not a prototype method');
    const own = Object.prototype.hasOwnProperty.call(proto, ${JSON.stringify(method)}); const orig = proto[${JSON.stringify(method)}]; let n = 0;
    proto[${JSON.stringify(method)}] = function () { n++; return orig.apply(this, arguments); };
    const start = f0();
    try { await frames(${CONTROL_FRAMES}); } finally { if (own) proto[${JSON.stringify(method)}] = orig; else delete proto[${JSON.stringify(method)}]; }
    return n / ran(start);
  })()`;
}

/** Hide a bucket of scene roots: apply, revert and a draws-per-frame control that must reach 0. */
function hiddenKind(name: string, describe: string, rootsJs: string, extra: { apply?: string; revert?: string } = {}): Ablation {
  return {
    name, describe,
    apply: hideRootsApply(name, rootsJs, extra.apply),
    revert: hideRootsRevert(name, extra.revert),
    control: { quantity: 'draws per frame under the hidden roots', observe: observeDrawsJs(rootsJs), expect: { kind: 'zero' } },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Roots by kind (page expressions `() => Object3D[]`)

const SCENE = `window.__ac.sceneManager.scene`;
/** Top-level scene children whose name starts with a pool prefix (main.ts: 'sceneryinst', 'staticinst', 'bldginst'; SceneryInstancePool names a mesh `${prefix}_${gfxObjId}${suffix}`). */
const poolRoots = (prefix: string): string => `() => ${SCENE}.children.filter((o) => typeof o.name === 'string' && o.name.startsWith(${JSON.stringify(prefix + '_')}))`;

/** Remote server objects' meshes (ServerObject.mesh), the local player's own mesh excluded. */
export const OBJECT_ROOTS_JS = `() => {
  const som = window.__ac.serverObjectManager; if (!som) return [];
  const me = som.localPlayerGuid; const out = [];
  for (const o of som.getAllObjects().values()) if (o && o.mesh && o.guid !== me) out.push(o.mesh);
  return out;
}`;

/** The userData key the streamers tag land-cell objects with (DegradeLod.LAND_CELL_KEY; LandblockObjectStreamer.ts:1208 tags the building fallbacks). */
export const LAND_CELL_KEY = 'acLandCell';

/**
 * The pooled building exteriors (bldginst_*) plus the building FALLBACK meshes the streamer keeps (loadedBuildingMeshes). That list also holds the
 * interior EnvCell meshes (LandblockObjectStreamer.ts:200-201, :818), which are not buildings' exteriors and must not be hidden: only members tagged
 * with the land-cell key (set on the fallbacks at :1208, never on cell meshes) are taken.
 */
export const BUILDING_ROOTS_JS = `() => {
  const out = (${poolRoots('bldginst')})();
  const lo = window.__ac.landblockObjects;
  if (lo && lo.loadedBuildingMeshes) for (const list of lo.loadedBuildingMeshes.values()) for (const m of list) if (m && m.userData && m.userData[${JSON.stringify(LAND_CELL_KEY)}] === true) out.push(m);
  return out;
}`;

/** The terrain pool meshes in the scene (TerrainRenderer.poolMeshes: base, then road and blend overlays). */
export const TERRAIN_ROOTS_JS = `() => { const t = window.__ac.terrainRenderer; return t ? t.poolMeshes() : []; }`;

/** The retail sky (SkyboxRenderer.skyObject, skyObjectsGroup) and the Enhanced Veil's sphere and stars (dw_veil_sky, dw_veil_stars). */
export const SKY_ROOTS_JS = `() => {
  const sb = window.__ac.skybox; const out = [];
  if (sb) { if (sb.skyObject) out.push(sb.skyObject); if (sb.skyObjectsGroup) out.push(sb.skyObjectsGroup); }
  ${SCENE}.traverse((o) => { if (typeof o.name === 'string' && /^dw_veil_/.test(o.name)) out.push(o); });
  return out;
}`;

/**
 * The interior cell groups: every scene node named `envcell_<id>` (EnvCellRenderer.createCellMesh), found by a walk that does not descend into one, so
 * the batched furniture pools (`envfurninst_*`) and per-object stabs that hang under a cell group go with it. Cell groups are top-level scene children
 * today (LandblockObjectStreamer.buildCellMesh addToScene); the walk does not depend on that.
 */
export const ENVCELL_ROOTS_JS = `() => {
  const out = []; const stack = [${SCENE}];
  while (stack.length) {
    const n = stack.pop();
    if (typeof n.name === 'string' && n.name.indexOf('envcell_') === 0) { out.push(n); continue; }
    for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
  }
  return out;
}`;

/** Particle objects by name (inline-ab PARTICLE_NAME_SOURCE). */
export const PARTICLE_ROOTS_JS = `() => { const re = new RegExp(${JSON.stringify(PARTICLE_NAME_SOURCE)}); const out = []; ${SCENE}.traverse((o) => { if (re.test(o.name)) out.push(o); }); return out; }`;

// ---------------------------------------------------------------------------------------------------------------------
// Stub ablations

/**
 * Put a stub in place of one property of `holderJs`'s object. The record keeps whether the property was an own property, its value and the STUB itself;
 * revert puts the saved value back (or deletes the own property) only while the property still holds that stub. When the game replaced it meanwhile
 * (the gfx install rewrites `frameHook`), revert leaves the game's value alone and answers `replacedByGame: true`, which refuses the row.
 * `precheck` runs before the record exists (a throw there leaves nothing behind); `extra` runs inside it (`info`, `rec`, `holder` are in scope).
 */
function stubApply(name: string, holderJs: string, prop: string, stubJs: string, extra = '', precheck = ''): string {
  return `(() => {
    const holder = (${holderJs}); if (!holder) throw new Error(${JSON.stringify(name)} + ': the handle is missing');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(name)}]) return { already: true, touched: [] };
    ${precheck}
    const rec = S[${JSON.stringify(name)}] = { own: Object.prototype.hasOwnProperty.call(holder, ${JSON.stringify(prop)}), fn: holder[${JSON.stringify(prop)}], stub: null, swallowed: 0 };
    const info = { stubbed: ${JSON.stringify(prop)}, touched: [] };
    ${extra}
    rec.stub = (${stubJs});
    holder[${JSON.stringify(prop)}] = rec.stub;
    return info;
  })()`;
}

function stubRevert(name: string, holderJs: string, prop: string, extra = ''): string {
  return `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(name)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const holder = (${holderJs}); let replaced = false;
    if (holder) {
      if (holder[${JSON.stringify(prop)}] === rec.stub) { if (rec.own) holder[${JSON.stringify(prop)}] = rec.fn; else delete holder[${JSON.stringify(prop)}]; }
      else replaced = true;
    }
    ${extra}
    delete S[${JSON.stringify(name)}]; return { restored: !replaced, replacedByGame: replaced, swallowed: rec.swallowed, mergedKeys: rec.merged || 0, gameOwned: [], ...(rec.tally ? { tally: rec.tally } : {}) };
  })()`;
}

const SOM = `window.__ac.serverObjectManager`;
const GAME_UI = `window.__ac.gameUI`;
const SM = `window.__ac.sceneManager`;
const SHADOW_MAP = `window.__ac.sceneManager.renderer.shadowMap`;

const objectsAnim: Ablation = {
  name: 'objects.anim',
  describe: 'stubs ALL of ServerObjectManager.updateAnimations: creature sequences, the local player\'s own animation, remote physics (body.update and the mesh sync), projectiles and default animations; the objects still draw and no animation state is changed, so it resumes where it stopped',
  apply: stubApply('objects.anim', SOM, 'updateAnimations', `function () { window.__perfAbl['objects.anim'].swallowed++; }`,
    `try { info.animatedObjects = holder.animatedObjects.size; } catch (e) { info.animatedObjects = null; } info.objects = holder.getAllObjects().size;`),
  revert: stubRevert('objects.anim', SOM, 'updateAnimations'),
  control: { quantity: 'real ServerObjectManager.updateAnimations calls per frame', observe: observeCallsJs(SOM, 'updateAnimations'), expect: { kind: 'zero' } },
};

/**
 * objects.anim.remote: the same method, run for the local player ONLY. The stub swaps `objects`, `animatedObjects` and `defaultAnims` for maps holding
 * just the local player's entry and silences `updateProjectiles` for the duration of one real call, then puts every one back (own-ness included) in a
 * finally. The local player's animation and physics keep running; every remote object, projectile and default animation is skipped.
 */
const REMOTE_ANIM_STUB = `function () {
    const rec = window.__perfAbl['objects.anim.remote']; const s = this; const me = s.localPlayerGuid;
    const pick = (m) => { const out = new Map(); if (m && m.has(me)) out.set(me, m.get(me)); return out; };
    const k = { objects: s.objects, animatedObjects: s.animatedObjects, defaultAnims: s.defaultAnims, up: s.updateProjectiles, upOwn: Object.prototype.hasOwnProperty.call(s, 'updateProjectiles') };
    const t = { objects: pick(k.objects), animatedObjects: pick(k.animatedObjects), defaultAnims: new Map() };
    const picked = { objects: new Set(t.objects.keys()), animatedObjects: new Set(t.animatedObjects.keys()), defaultAnims: new Set() };
    s.objects = t.objects; s.animatedObjects = t.animatedObjects; s.defaultAnims = t.defaultAnims; s.updateProjectiles = function () {};
    try { return rec.fn.apply(s, arguments); }
    finally {
      s.objects = k.objects; s.animatedObjects = k.animatedObjects; s.defaultAnims = k.defaultAnims; if (k.upOwn) s.updateProjectiles = k.up; else delete s.updateProjectiles;
      // Entries the real call ADDED to a temporary map (a spawn handled inside it) belong to the real map: merge them back and count them, so the row is refused rather than silently biased.
      for (const f of ['objects', 'animatedObjects', 'defaultAnims']) for (const [key, v] of t[f]) if (!picked[f].has(key) && !k[f].has(key)) { k[f].set(key, v); rec.merged = (rec.merged || 0) + 1; }
      rec.swallowed++;
    }
  }`;

/**
 * Per-frame REMOTE work: `update` calls of the remote animated entities (everything in animatedObjects but the local player's) PLUS calls of the
 * manager's prototype `updateProjectiles`, summed. Both must reach 0; a renamed updateProjectiles would leave the projectile half unobserved, so the
 * observer throws when it is not a prototype method.
 */
const OBSERVE_REMOTE_ANIM_JS = `(async () => {
    ${FRAMES_JS}
    const som = ${SOM}; if (!som || !som.animatedObjects) throw new Error('observe: serverObjectManager.animatedObjects is missing');
    const proto = Object.getPrototypeOf(som);
    if (typeof proto.updateProjectiles !== 'function') throw new Error('observe: updateProjectiles is not a prototype method of the server object manager');
    const me = som.localPlayerGuid; const ents = [];
    for (const [g, a] of som.animatedObjects) if (g !== me && a) ents.push({ a, own: Object.prototype.hasOwnProperty.call(a, 'update'), fn: a.update });
    let n = 0;
    for (const e of ents) { const orig = e.fn; e.a.update = function () { n++; return orig.apply(this, arguments); }; }
    const upOwn = Object.prototype.hasOwnProperty.call(proto, 'updateProjectiles'); const upOrig = proto.updateProjectiles;
    proto.updateProjectiles = function () { n++; return upOrig.apply(this, arguments); };
    const start = f0();
    try { await frames(${CONTROL_FRAMES}); }
    finally {
      for (const e of ents) { if (e.own) e.a.update = e.fn; else delete e.a.update; }
      if (upOwn) proto.updateProjectiles = upOrig; else delete proto.updateProjectiles;
    }
    return n / ran(start);
  })()`;

const objectsAnimRemote: Ablation = {
  name: 'objects.anim.remote',
  describe: 'runs ServerObjectManager.updateAnimations for the LOCAL PLAYER only: every remote object\'s sequence, remote physics, projectiles and default animations are skipped, the local player\'s animation and physics keep running; the objects still draw',
  apply: stubApply('objects.anim.remote', SOM, 'updateAnimations', REMOTE_ANIM_STUB,
    `info.animatedObjects = holder.animatedObjects.size;`,
    `for (const f of ['objects', 'animatedObjects', 'defaultAnims']) if (!holder[f] || typeof holder[f].get !== 'function') throw new Error('objects.anim.remote: serverObjectManager.' + f + ' is not a Map');
    if (typeof holder.updateProjectiles !== 'function' || Object.prototype.hasOwnProperty.call(holder, 'updateProjectiles')) throw new Error('objects.anim.remote: serverObjectManager.updateProjectiles is not a prototype method (renamed?), so projectiles could not be silenced');`),
  revert: stubRevert('objects.anim.remote', SOM, 'updateAnimations'),
  control: { quantity: 'remote entity update calls plus updateProjectiles calls per frame', observe: OBSERVE_REMOTE_ANIM_JS, expect: { kind: 'zero' } },
};

const hudHidden: Ablation = {
  name: 'hud.hidden',
  describe: 'stubs GameUI.updateHUD, the per-frame HUD update (JS only: the DOM stays as last painted, and GameUI.container is document.body so nothing is hidden); the radar feed, selection queries and examine timer in the same frame phase still run',
  apply: stubApply('hud.hidden', GAME_UI, 'updateHUD', `function () { window.__perfAbl['hud.hidden'].swallowed++; }`),
  revert: stubRevert('hud.hidden', GAME_UI, 'updateHUD'),
  control: { quantity: 'real GameUI.updateHUD calls per frame', observe: observeCallsJs(GAME_UI, 'updateHUD'), expect: { kind: 'zero' } },
};

const renderNull: Ablation = {
  name: 'render.null',
  describe: 'skips the whole world draw: SceneManager.frameHook is replaced by a no-op, so there is no matrix update inside render, no submission, no shadow or post pass and none of the gfx hook\'s own work (Classic, where the hook is null, loses only the draw and the matrix update); everything else in the frame still runs',
  apply: stubApply('render.null', SM, 'frameHook', `function () { window.__perfAbl['render.null'].swallowed++; }`),
  revert: stubRevert('render.null', SM, 'frameHook'),
  control: { quantity: 'draws per frame, whole scene', observe: observeDrawsJs(`() => [${SCENE}]`), expect: { kind: 'dropBy', frac: 0.95 } },
};

/**
 * The emitter census, as a page expression: how many live emitters (`particles_<id>` roots, effects/SpellEffects.ts) there are and what state each is in, read from the scene. An emitter's
 * `drawRoot` (the root's first child, effects/ParticleSystem.ts) is hidden while the emitter is on the frozen path (degraded out beyond its degrade distance, or - in a build that has the
 * in-view rule - its cell out of view), so `frozen` counts hidden draw roots, `frozenView` those a build tagged `userData.frozenBy === 'view'`, `idle` visible ones with no instance to draw,
 * and `drawing` visible ones with at least one. `instances` and `draws` are the instances and the draws (meshes with a nonzero count) of the drawing emitters. Counts are context, never cost.
 */
export const PARTICLE_CENSUS_JS = `(() => {
  const scene = window.__ac.sceneManager.scene;
  const c = { total: 0, drawing: 0, frozen: 0, frozenView: 0, idle: 0, rootHidden: 0, instances: 0, draws: 0 };
  scene.traverse((o) => {
    if (!/^particles_/.test(o.name)) return;
    c.total++;
    const dr = o.children[0];
    if (!o.visible) { c.rootHidden++; return; }
    if (dr && dr.visible === false) { c.frozen++; if (o.userData && o.userData.frozenBy === 'view') c.frozenView++; return; }
    let inst = 0, draws = 0;
    if (dr) for (const m of dr.children) if (m.count > 0) { inst += m.count; draws++; }
    if (inst > 0) { c.drawing++; c.instances += inst; c.draws += draws; } else c.idle++;
  });
  return c;
})()`;

const particlesHidden: Ablation = {
  name: 'particles.hidden',
  describe: 'hides every particle object (inline-ab hideParticlesTask: particles_<id> emitter groups and particle_gfx<n> meshes); they are nested, so only their draw submission is shed, and revert shows them all again; its apply info carries the emitter census of the base state (PARTICLE_CENSUS_JS: total, drawing, frozen, frozenView, idle)',
  apply: `(() => { const census = (${PARTICLE_CENSUS_JS}); const hidden = (${hideParticlesTask()}); return { hidden, census, touched: [...(window.__abParticlesHidden || [])].map((o) => o.uuid) }; })()`,
  revert: `(() => ({ restored: (${restoreParticlesTask()}), gameOwned: [] }))()`,
  control: { quantity: 'draws per frame under the particle objects', observe: observeDrawsJs(PARTICLE_ROOTS_JS), expect: { kind: 'zero' } },
};

/**
 * objects.hidden. Writing `mesh.visible = false` once is NOT enough: the frame loop calls `ServerObjectManager.updateInteriorVisibility` every frame
 * (main.ts:22541, the stream phase, before the draw), which runs `applyVisibility` on EVERY object (ServerObjectManager.ts:2665-2677, :2309-2318:
 * `obj.mesh.visible = !hidden && !culled`) and so shows each hidden mesh again before it is drawn. The first live run saw exactly that: 6 of 10 meshes
 * hidden at apply, 24 draws per frame under them in base AND ablated, and every one visible again at revert (records.json, slice 3: restored 0).
 * So apply also replaces `applyVisibility` on the manager instance (an own property over the prototype method, the way the stub ablations patch a handle):
 * for a non-local-player object with a mesh the replacement does NOT call the real method (it would set `visible` true, and HiddenSubtreeMatrixSkip's
 * `visible` setter would then force a subtree matrix update on the stale hidden subtree, HiddenSubtreeMatrixSkip.ts:70-81, moving that walk into the stream
 * phase): it remembers the mesh's previous `visible` the first time it sees it, writes `visible = false` and returns. Every other call goes to the real
 * method. Revert removes the replacement (only while it is still the one installed; otherwise `replacedByGame` refuses the row) and then has the real
 * method re-derive each remembered object's visibility.
 */
const OBJECTS_HIDDEN_APPLY = `const som = ${SOM};
    if (som) for (const ob of som.getAllObjects().values()) if (ob && ob.mesh && rec.prev.has(ob.mesh)) rec.objs.add(ob);
    if (som && !rec.stub) {
      if (typeof som.applyVisibility !== 'function') throw new Error('objects.hidden: serverObjectManager.applyVisibility is missing (renamed?), so the game would show the objects again each frame');
      rec.own = Object.prototype.hasOwnProperty.call(som, 'applyVisibility'); rec.fn = som.applyVisibility;
      rec.stub = function (ob) {
        if (ob && ob.mesh && ob.guid !== this.localPlayerGuid) {
          if (!rec.prev.has(ob.mesh)) rec.prev.set(ob.mesh, ob.mesh.visible);
          rec.objs.add(ob); ob.mesh.visible = false;
          return;
        }
        return rec.fn.apply(this, arguments);
      };
      som.applyVisibility = rec.stub;
    }`;
const OBJECTS_HIDDEN_REVERT = `const som = ${SOM};
    if (som && rec.stub) { if (som.applyVisibility === rec.stub) { if (rec.own) som.applyVisibility = rec.fn; else delete som.applyVisibility; } else replaced = true; }
    if (som && typeof som.applyVisibility === 'function') for (const ob of rec.objs) { if (!ob.mesh) continue; const was = ob.mesh.visible; som.applyVisibility(ob); if (ob.mesh.visible !== was) owned.push(ob.mesh.uuid); }`;

/**
 * objects.cullcasters-off: the A/B for perf-lab candidate doorway-cull-casters. Unlike the others it ADDS work: with the switch on (the default) the
 * doorway cull hides clipped furniture and object parts that cast a sun shadow for the world draw and lists them for the shadow pass
 * (dreamweave/gfx/shadows/live.ts cullHiddenCasters); the ablation puts the old keep-casters rule back through `acDebug.setCullCasters(false)`, so its
 * delta is the saving of the candidate (a positive delta reads "raises-cost"). Apply remembers the toggle's previous value (a no-argument call reports it)
 * and revert puts that value back, so a page already running with the toggle off is left that way.
 *
 * The control proves the toggle took effect AND that the shadow pass really draws what the cull hid: it counts the shadow pass's draws (three's
 * WebGLShadowMap calls renderBufferDirect with scene null) of meshes still carrying the cull's tag, which are exactly the revealed casters (the tag is
 * dropped by DoorwayRectCull.afterRender, after the render). With the candidate on and shadows live the count is above 0; ablated it must be 0. With no
 * shadow pass (Classic, or sun below the horizon) the base count is 0 and the row is refused as vacuous, which is correct: nothing was hidden there.
 */
/** DOORWAY_CULLED_KEY (dreamweave/world/doorwayRectCull.ts); tests/verify-perf-ablate.ts pins that the two agree. */
export const CULL_TAG_KEY = 'dwDoorwayCullEpoch';
const CULL_CASTERS_NAME = 'objects.cullcasters-off';
const AC_DEBUG = `window.acDebug`;

const objectsCullCastersOff: Ablation = {
  name: CULL_CASTERS_NAME,
  addsWork: true,
  describe: 'puts the old doorway-cull rule back: clipped furniture and object parts that cast a sun shadow are kept in the world draw instead of being culled and shown only to the shadow pass (acDebug.setCullCasters(false)); nothing else changes, so the row\'s delta is what the cull-casters candidate saves, and it needs a live shadow pass (High, sun up) to have anything to measure',
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setCullCasters !== 'function') throw new Error(${JSON.stringify(CULL_CASTERS_NAME)} + ': acDebug.setCullCasters is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(CULL_CASTERS_NAME)}]) return { already: true, touched: [] };
    const was = d.setCullCasters().on;
    S[${JSON.stringify(CULL_CASTERS_NAME)}] = { was };
    const r = d.setCullCasters(false);
    return { was, on: r.on, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(CULL_CASTERS_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setCullCasters === 'function' ? d.setCullCasters(rec.was) : null;
    delete S[${JSON.stringify(CULL_CASTERS_NAME)}];
    return { restored: !!r && r.on === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'shadow-pass draws per frame of casters the doorway cull hid for the world draw',
    observe: `(async () => {
      ${FRAMES_JS}
      const r = window.__ac.sceneManager.renderer;
      const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect; let n = 0;
      r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
        if (scene === null && object && object.userData && object.userData[${JSON.stringify(CULL_TAG_KEY)}] !== undefined) n++;
        return orig.call(this, camera, scene, geometry, material, object, group);
      };
      const start = f0();
      try { await frames(${CONTROL_FRAMES}); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
      return n / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * (Every doorway row's base arm also opens with ?doorwayplanes=0 and ?backdropclip=0, as terrain.cull's does with ?backdropclip=0: the planes stage (PR #312) and the indoor backdrop clip (PR #343) are on by default and would hide more on top of the rule this row prices, and a row's base arm would change with the other rows selected. The doorway row deltas are STANDALONE (the other rules and planes held off in the base arm), so they must not be summed or read as what a rule buys in production: the planes row is the nearest to marginal-on-the-full-stack, but it too holds ?backdropclip=0 (the clip row prices the clip).)
 * doorway.flood: the perf-lab candidate doorway-flood (dreamweave/world/doorwayFlood.ts). The flood is ON by default (owner ruling 2026-12-06), so the row opens the page with ?doorwayflood=0&doorwayquery=0&doorclose=0 (baseParams: the base arm lacks the flood AND both occlusion rules, rule 1 turning on with the flood and rule 2 hiding rooms of its own, so the delta is the flood alone; apply refuses when either rule is on) and this entry turns it ON (a
 * removes-work entry like the hidden kinds: its delta is the cost of the interior draws the flood stops submitting, not a saving put back): walls, furniture and object
 * parts of a building seen from outdoors are tested against the rectangles of the retail portal walk through their own doorway instead of the union of every punch.
 * Apply remembers the toggle's override (`acDebug.setDoorwayFlood()` with no argument reports it) and answers `floodCulled`; it REFUSES when the flood culls
 * nothing at this spot (no open doorway with a room the walk does not reach), because the row would then measure the toggle, not the candidate. Revert puts
 * the override back (null follows the page switch).
 *
 * The control counts the interior draws the flood acts on: every renderBufferDirect call (a world draw, scene not null) of a mesh under a cell group held to the
 * doorway punch (userData.portalPunchClip, PortalPunch.ts CELL_CLIP_KEY): walls and furniture. With the flood on that count must drop by CONTROL_DROP; with no
 * clipped interior in view the base is 0 and the row is refused as vacuous.
 */
const DOORWAY_FLOOD_NAME = 'doorway.flood';
/** PortalPunch.ts CELL_CLIP_KEY: the userData flag on a cell group whose structure and furniture are held to the punch. tests/verify-perf-ablate.ts pins that the two agree. */
export const CELL_CLIP_TAG_KEY = 'portalPunchClip';
const FLOOD_CONTROL_DROP = 0.02;

const doorwayFlood: Ablation = {
  name: DOORWAY_FLOOD_NAME,
  describe: 'turns the doorway flood ON (acDebug.setDoorwayFlood(true); the page is opened with ?doorwayflood=0, the flood being on by default): walls, furniture and object parts of a building seen from outdoors are tested against the rectangles of the retail portal walk through their own doorway instead of the union of every punch, so rooms the walk does not reach stop being drawn; the page is opened with both occlusion rules off too (?doorclose=0&doorwayquery=0), so only the flood changes; it refuses when the flood is already on in the page, either rule is on, the flood culls nothing at this spot or is in dry mode, and the control needs a doorway-clipped interior in view',
  baseParams: [['doorwayflood', '0'], ['doorwayquery', '0'], ['doorclose', '0'], ['doorwayplanes', '0'], ['backdropclip', '0']],
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setDoorwayFlood !== 'function') throw new Error(${JSON.stringify(DOORWAY_FLOOD_NAME)} + ': acDebug.setDoorwayFlood is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(DOORWAY_FLOOD_NAME)}]) { const r0 = d.setDoorwayFlood(true); return { already: true, floodCulled: r0.floodCulled | 0, touched: [] }; }
    const cur = d.setDoorwayFlood();
    if (cur.on) throw new Error(${JSON.stringify(DOORWAY_FLOOD_NAME)} + ': the doorway flood is already on in the base arm (it is on by default), so the row would measure nothing: open the page with ?doorwayflood=0 (perf-ablate adds it unless --param doorwayflood= says otherwise)');
    // Rule 1 needs the flood and rule 2 hides rooms of its own: either one live in the base arm would be switched on (rule 1) or priced (rule 2) by this row too.
    for (const [fn, label] of [['setDoorClose', 'rule 1 (?doorclose=0)'], ['setDoorwayQuery', 'rule 2 (?doorwayquery=0)'], ['setDoorwayPlanes', 'the planes stage (?doorwayplanes=0)']]) {
      const rs = typeof d[fn] === 'function' ? d[fn]() : null;
      if (rs && rs.on && !rs.dry) throw new Error(${JSON.stringify(DOORWAY_FLOOD_NAME)} + ': ' + label + ' is on in the base arm, so the row would price it together with the flood (rule 1 turns on with the flood; both rules and the planes stage are on by default): open the page with ?doorclose=0&doorwayquery=0&doorwayplanes=0 (perf-ablate adds them unless --param says otherwise)');
    }
    const was = cur.override;
    const r = d.setDoorwayFlood(true);
    if (r.dry) { d.setDoorwayFlood(was === undefined ? null : was); throw new Error(${JSON.stringify(DOORWAY_FLOOD_NAME)} + ': the flood is in dry mode (?doorwayflooddry=1 or setDoorwayFlood(on, true)): it computes and tags but hides nothing, so the row would measure nothing; open the page without ?doorwayflooddry'); }
    if (!((r.floodCulled | 0) > 0)) { d.setDoorwayFlood(was === undefined ? null : was); throw new Error(${JSON.stringify(DOORWAY_FLOOD_NAME)} + ': the flood culled nothing at this spot (floodGates ' + (r.floodGates | 0) + ', floodRooms ' + (r.floodRooms | 0) + ', floodFallbackGates ' + (r.floodFallbackGates | 0) + '): no open doorway has a room the walk does not reach, so the row would measure nothing'); }
    S[${JSON.stringify(DOORWAY_FLOOD_NAME)}] = { was: was === undefined ? null : was };
    return { was: was === undefined ? null : was, on: r.on, floodCulled: r.floodCulled | 0, floodGates: r.floodGates | 0, floodRooms: r.floodRooms | 0, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(DOORWAY_FLOOD_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setDoorwayFlood === 'function' ? d.setDoorwayFlood(rec.was) : null;
    delete S[${JSON.stringify(DOORWAY_FLOOD_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'world draws per frame of meshes under a cell group held to the doorway punch (the interior walls and furniture the flood acts on)',
    observe: `(async () => {
      ${FRAMES_JS}
      const r = window.__ac.sceneManager.renderer;
      const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect; let n = 0;
      r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
        if (scene !== null) { for (let p = object; p; p = p.parent) { if (p.userData && p.userData[${JSON.stringify(CELL_CLIP_TAG_KEY)}] === true) { n++; break; } } }
        return orig.call(this, camera, scene, geometry, material, object, group);
      };
      const start = f0();
      try { await frames(${CONTROL_FRAMES}); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
      return n / ran(start);
    })()`,
    expect: { kind: 'dropBy', frac: FLOOD_CONTROL_DROP },
  },
};

/**
 * (Every doorway row's base arm also opens with ?doorwayplanes=0 and ?backdropclip=0, as terrain.cull's does with ?backdropclip=0: the planes stage (PR #312) and the indoor backdrop clip (PR #343) are on by default and would hide more on top of the rule this row prices, and a row's base arm would change with the other rows selected. The doorway row deltas are STANDALONE (the other rules and planes held off in the base arm), so they must not be summed or read as what a rule buys in production: the planes row is the nearest to marginal-on-the-full-stack, but it too holds ?backdropclip=0 (the clip row prices the clip).)
 * doorway.query: the perf-lab candidate doorway-occlusion rule 2 (dreamweave/world/doorwayQuery.ts), measured ON TOP of the doorway flood: the flood must already be
 * on and live (it is on by default; the page is opened with `?doorwayquery=0&doorclose=0` through baseParams, so BOTH arms run the flood, rule 1 is off in both, and only the ablated arm runs rule 2; apply refuses when rule 1 is on), and this entry turns the rule on (`acDebug.setDoorwayQuery(true, false)`):
 * a doorway whose portal-punch mark draw reads zero samples opens nothing, so the rooms only it reaches stop being drawn. A removes-work entry. Apply remembers the
 * override and the dry flag, REFUSES when the rule is already on in the page (the base arm must lack it), when the flood is off or dry (the row would price the flood, or nothing), and when the watchdog had already latched the manager off.
 * Revert answers the manager's counters (`queryStats`, read BEFORE the rule is switched off): they ride in each slice's `revertInfo` in records.json, which is where the
 * night script reads `watchdog`, `suspendedDraws` and `skippedForeign` to decide whether a run is valid.
 *
 * The control cannot wrap `renderBufferDirect` (the manager suspends itself while another tool wraps it, which would switch the rule off and read as "no effect"), so it
 * counts from the cull's own stats, no wrapper: interior meshes the cull considered and did not hide, (clippedMeshes - culled) + (furnitureClipped - furnitureCulled) +
 * (objectPartsClipped - objectPartsCulled), read once per animation frame for CONTROL_FRAMES frames. With the rule on that count must drop by QUERY_CONTROL_DROP.
 */
const DOORWAY_QUERY_NAME = 'doorway.query';
const QUERY_CONTROL_DROP = 0.02;

const doorwayQuery: Ablation = {
  name: DOORWAY_QUERY_NAME,
  describe: 'turns doorway occlusion rule 2 ON (acDebug.setDoorwayQuery(true, false); the page is opened with ?doorwayquery=0, the rule being on by default) on top of the doorway flood, which must be on in the page (its default; never --param doorwayflood=0): a doorway whose portal-punch mark draw reads zero samples opens nothing, so the walls, furniture and object parts only it reaches stop being drawn; rule 1 is held off in both arms (?doorclose=0); it refuses when the rule is already on in the page, rule 1 is on, the flood is off or dry or the watchdog already latched the queries off, and the control needs interior meshes held to a punch in view',
  baseParams: [['doorwayquery', '0'], ['doorclose', '0'], ['doorwayplanes', '0'], ['backdropclip', '0']],
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setDoorwayQuery !== 'function' || typeof d.setDoorwayFlood !== 'function') throw new Error(${JSON.stringify(DOORWAY_QUERY_NAME)} + ': acDebug.setDoorwayQuery or setDoorwayFlood is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(DOORWAY_QUERY_NAME)}]) { const r0 = d.setDoorwayQuery(true, false); return { already: true, queryHiddenGates: r0.queryHiddenGates | 0, touched: [] }; }
    const fl = d.setDoorwayFlood();
    if (!fl.on || fl.dry) throw new Error(${JSON.stringify(DOORWAY_QUERY_NAME)} + ': the doorway flood is ' + (fl.dry ? 'in dry mode' : 'off') + ': the row is measured on top of a live flood (on by default; the page must not be opened with ?doorwayflood=0), otherwise it would price the flood');
    const r1 = typeof d.setDoorClose === 'function' ? d.setDoorClose() : null;
    if (r1 && r1.on && !r1.dry) throw new Error(${JSON.stringify(DOORWAY_QUERY_NAME)} + ': rule 1 is on in the base arm (it is on by default), so the row would price it too: open the page with ?doorclose=0 (perf-ablate adds it unless --param doorclose= says otherwise)');
    const ps = typeof d.setDoorwayPlanes === 'function' ? d.setDoorwayPlanes() : null;
    if (ps && ps.on && !ps.dry) throw new Error(${JSON.stringify(DOORWAY_QUERY_NAME)} + ': the planes stage is on in the base arm (on by default), so the row would price it together with the rule: open the page with ?doorwayplanes=0 (perf-ablate adds it unless --param doorwayplanes= says otherwise)');
    const was = d.setDoorwayQuery();
    if (was.on && !was.dry) throw new Error(${JSON.stringify(DOORWAY_QUERY_NAME)} + ': rule 2 is already on in the base arm (it is on by default), so the row would measure nothing: open the page with ?doorwayquery=0 (perf-ablate adds it unless --param doorwayquery= says otherwise)');
    const wasOverride = was.override === undefined ? null : was.override; const wasDry = !!was.dry;
    const r = d.setDoorwayQuery(true, false);
    if (r.queries && r.queries.watchdog) { d.setDoorwayQuery(wasOverride, wasDry); throw new Error(${JSON.stringify(DOORWAY_QUERY_NAME)} + ': the watchdog already latched the queries off (no answer ever came back): the row would measure nothing'); }
    S[${JSON.stringify(DOORWAY_QUERY_NAME)}] = { override: wasOverride, dry: wasDry };
    return { was: wasOverride, wasDry, on: r.on, queryGates: r.queryGates | 0, queryHiddenGates: r.queryHiddenGates | 0, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(DOORWAY_QUERY_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG});
    const before = d && typeof d.setDoorwayQuery === 'function' ? d.setDoorwayQuery() : null;
    const queryStats = before && before.queries ? { watchdog: !!before.queries.watchdog, suspendedDraws: before.queries.suspendedDraws | 0, skippedForeign: before.queries.skippedForeign | 0, issued: before.queries.issued | 0, results: before.queries.results | 0, queryHiddenGates: before.queryHiddenGates | 0 } : null;
    const r = d && typeof d.setDoorwayQuery === 'function' ? d.setDoorwayQuery(rec.override, rec.dry) : null;
    delete S[${JSON.stringify(DOORWAY_QUERY_NAME)}];
    return { restored: !!r && r.override === rec.override, replacedByGame: false, gameOwned: [], queryStats };
  })()`,
  control: {
    quantity: 'interior meshes held to a doorway punch that the cull considered and did not hide, per frame (clipped walls + furniture + object parts minus those hidden)',
    observe: `(async () => {
      const d = (${AC_DEBUG}); if (!d || typeof d.setDoorwayFlood !== 'function') throw new Error('observe: acDebug.setDoorwayFlood is missing');
      let sum = 0, n = 0;
      for (let i = 0; i < ${CONTROL_FRAMES}; i++) {
        await new Promise((res) => requestAnimationFrame(() => res()));
        const s = d.setDoorwayFlood();
        sum += ((s.clippedMeshes | 0) - (s.culled | 0)) + ((s.furnitureClipped | 0) - (s.furnitureCulled | 0)) + ((s.objectPartsClipped | 0) - (s.objectPartsCulled | 0)); n++;
      }
      return n ? sum / n : 0;
    })()`,
    expect: { kind: 'dropBy', frac: QUERY_CONTROL_DROP },
  },
};

/**
 * doorway.planes: the second stage of the doorway cull (dreamweave/world/portalViews.ts, PR #312), measured ON TOP of whatever the page runs, the indoor backdrop clip held off (the flood and both occlusion rules are on by default).
 * The stage is ON by default in DreamWeave (owner ruling after the PR #312 live proof), so the row opens the page with ?doorwayplanes=0 (baseParams: off in the base arm, and the config kill
 * switch cannot turn it on), as terrain.cull does. This entry turns the stage on (`acDebug.setDoorwayPlanes(true, false)`): walls, furniture and
 * object parts the rectangle cull KEPT are tested again from their true bound against the doorway as world half-spaces, behind-the-eye bounds included. A removes-work entry. Apply remembers
 * the override and the dry flag, and REFUSES when the stage is already on in the page (the base arm must lack it: it is on by default, so ?doorwayplanes=0 opens it off), when the page is in dry mode (`?doorwayplanesdry=1`: it tags and hides nothing), and
 * when the stage culls nothing at this spot (`planesCulled` 0: indoors, no doorway in view, or nothing left for it to hide), because the row would then measure the toggle, not the stage.
 * Revert puts the override and dry flag back and answers the stage's counters read BEFORE the switch-off (`planesStats`), which ride in each slice's `revertInfo`.
 *
 * The control reads the cull's own counts, as doorway.query does (no renderBufferDirect wrapper, so no mesh counts of the scene are involved): interior meshes held to a punch that the cull
 * considered and did not hide, (clippedMeshes - culled) + (furnitureClipped - furnitureCulled) + (objectPartsClipped - objectPartsCulled); `planesCulled` is a subset of the culled counters, so with
 * the stage on that count must drop by PLANES_CONTROL_DROP. The scene fingerprint carries the stage's switch as one scalar handle (`acDebug.doorwayPlanes`: override/dry), so a revert that leaves
 * the override behind fails the restore check.
 */
const DOORWAY_PLANES_NAME = 'doorway.planes';
const PLANES_CONTROL_DROP = 0.02;

const doorwayPlanes: Ablation = {
  name: DOORWAY_PLANES_NAME,
  baseParams: [['doorwayplanes', '0'], ['backdropclip', '0']],
  describe: 'turns the doorway planes stage ON (acDebug.setDoorwayPlanes(true, false); the page is opened with ?doorwayplanes=0, the stage being on by default) on top of the cull the page runs (flood and rules as they default, the indoor backdrop clip held off): the walls, furniture and object parts the rectangle cull kept are tested again from their true bound against the doorway as world half-spaces, behind-the-eye bounds included, and the ones outside every opening stop being drawn; it refuses when the stage is already on in the page (it is on by default), the page is in dry mode (?doorwayplanesdry=1) or the stage culls nothing at this spot, and the control needs interior meshes held to a punch in view',
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setDoorwayPlanes !== 'function') throw new Error(${JSON.stringify(DOORWAY_PLANES_NAME)} + ': acDebug.setDoorwayPlanes is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(DOORWAY_PLANES_NAME)}]) { const r0 = d.setDoorwayPlanes(true, false); return { already: true, planesCulled: r0.planesCulled | 0, touched: [] }; }
    const was = d.setDoorwayPlanes();
    if (was.on && !was.dry) throw new Error(${JSON.stringify(DOORWAY_PLANES_NAME)} + ': the doorway planes stage is already on in the base arm (it is on by default), so the row would measure nothing: open the page with ?doorwayplanes=0 (perf-ablate adds it unless --param doorwayplanes= says otherwise)');
    const wasOverride = was.override === undefined ? null : was.override; const wasDry = !!was.dry;
    const r = d.setDoorwayPlanes(true, false);
    if (r.dry) { d.setDoorwayPlanes(wasOverride, wasDry); throw new Error(${JSON.stringify(DOORWAY_PLANES_NAME)} + ': the stage is in dry mode (?doorwayplanesdry=1): it tags and hides nothing, so the row would measure nothing; open the page without ?doorwayplanesdry'); }
    if (!((r.planesCulled | 0) > 0)) { d.setDoorwayPlanes(wasOverride, wasDry); throw new Error(${JSON.stringify(DOORWAY_PLANES_NAME)} + ': the planes stage culled nothing at this spot (planesOpenings ' + (r.planesOpenings | 0) + ', clippedMeshes ' + (r.clippedMeshes | 0) + '): indoors, no doorway in view, or nothing left for it to hide, so the row would measure nothing'); }
    S[${JSON.stringify(DOORWAY_PLANES_NAME)}] = { override: wasOverride, dry: wasDry };
    return { was: wasOverride, wasDry, on: r.on, planesCulled: r.planesCulled | 0, planesBehindResolved: r.planesBehindResolved | 0, planesOpenings: r.planesOpenings | 0, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(DOORWAY_PLANES_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG});
    const before = d && typeof d.setDoorwayPlanes === 'function' ? d.setDoorwayPlanes() : null;
    const planesStats = before ? { planesCulled: before.planesCulled | 0, planesBehindResolved: before.planesBehindResolved | 0, planesOpenings: before.planesOpenings | 0, culled: before.culled | 0 } : null;
    const r = d && typeof d.setDoorwayPlanes === 'function' ? d.setDoorwayPlanes(rec.override, rec.dry) : null;
    delete S[${JSON.stringify(DOORWAY_PLANES_NAME)}];
    return { restored: !!r && r.override === rec.override, replacedByGame: false, gameOwned: [], planesStats };
  })()`,
  control: {
    quantity: 'interior meshes held to a doorway punch that the cull considered and did not hide, per frame (clipped walls + furniture + object parts minus those hidden)',
    observe: `(async () => {
      const d = (${AC_DEBUG}); if (!d || typeof d.setDoorwayPlanes !== 'function') throw new Error('observe: acDebug.setDoorwayPlanes is missing');
      let sum = 0, n = 0;
      for (let i = 0; i < ${CONTROL_FRAMES}; i++) {
        await new Promise((res) => requestAnimationFrame(() => res()));
        const s = d.setDoorwayPlanes();
        sum += ((s.clippedMeshes | 0) - (s.culled | 0)) + ((s.furnitureClipped | 0) - (s.furnitureCulled | 0)) + ((s.objectPartsClipped | 0) - (s.objectPartsCulled | 0)); n++;
      }
      return n ? sum / n : 0;
    })()`,
    expect: { kind: 'dropBy', frac: PLANES_CONTROL_DROP },
  },
};

/**
 * (Every doorway row's base arm also opens with ?doorwayplanes=0 and ?backdropclip=0, as terrain.cull's does with ?backdropclip=0: the planes stage (PR #312) and the indoor backdrop clip (PR #343) are on by default and would hide more on top of the rule this row prices, and a row's base arm would change with the other rows selected. The doorway row deltas are STANDALONE (the other rules and planes held off in the base arm), so they must not be summed or read as what a rule buys in production: the planes row is the nearest to marginal-on-the-full-stack, but it too holds ?backdropclip=0 (the clip row prices the clip).)
 * doorway.doorclose: the perf-lab candidate doorway-occlusion rule 1 (dreamweave/world/doorwayDoors.ts), measured ON TOP of the doorway flood: the flood must already be on and live
 * (it is on by default; the page is opened with `?doorclose=0&doorwayquery=0` through baseParams, so BOTH arms run the flood, rule 2 is off in both, and only the ablated arm runs rule 1; apply refuses when rule 2 is on), and this entry turns the rule on (`acDebug.setDoorClose(true, false)`): a closed, opaque door
 * blocks its doorway, so the walls, furniture and object parts behind it lose their rectangle and stop being drawn (the door's own parts and the punch stay). A removes-work entry.
 * Apply remembers the override and the dry flag, and REFUSES (restoring them) when the rule is already on in the page (the base arm must lack it), when the flood is off or dry (the row would price the flood, or nothing), or when the cull counts no
 * gate a closed door blocks at this spot (`doorBlockedGates` is 0 after the cull has run enough updates for the door hysteresis, up to 5 calls: the rule has nothing to act on, so the row would measure the toggle).
 * Revert answers `doorStats` (the cull's own `doorBlockedGates`, `doorsClosed`, `doorsPaired`, `doorsSeeThrough`, `culled`, read BEFORE the rule is switched off): they ride in each
 * slice's `revertInfo` in records.json, which is where the night script checks that the rule engaged in every ablated slice.
 *
 * The control counts from the cull's own stats (no renderBufferDirect wrapper, so nothing else changes): interior meshes the cull considered and did not hide,
 * (clippedMeshes - culled) + (furnitureClipped - furnitureCulled) + (objectPartsClipped - objectPartsCulled), once per animation frame for CONTROL_FRAMES frames. With the rule on that
 * count must drop by DOORCLOSE_CONTROL_DROP: rooms stripped by the cull itself, with closed gates counted at apply (after the hysteresis updates).
 */
const DOORWAY_DOORCLOSE_NAME = 'doorway.doorclose';
const DOORCLOSE_CONTROL_DROP = 0.02;

const doorwayDoorclose: Ablation = {
  name: DOORWAY_DOORCLOSE_NAME,
  describe: 'turns doorway occlusion rule 1 ON (acDebug.setDoorClose(true, false); the page is opened with ?doorclose=0, the rule being on by default) on top of the doorway flood, which must be on in the page (its default; never --param doorwayflood=0): a closed, opaque door blocks its doorway, so the walls, furniture and object parts behind it stop being drawn; rule 2 is held off in both arms (?doorwayquery=0); it refuses when the rule is already on in the page, rule 2 is on, the flood is off or dry or the cull counts no gate a closed door blocks here, and the control needs interior meshes held to a punch in view',
  baseParams: [['doorclose', '0'], ['doorwayquery', '0'], ['doorwayplanes', '0'], ['backdropclip', '0']],
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setDoorClose !== 'function' || typeof d.setDoorwayFlood !== 'function') throw new Error(${JSON.stringify(DOORWAY_DOORCLOSE_NAME)} + ': acDebug.setDoorClose or setDoorwayFlood is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(DOORWAY_DOORCLOSE_NAME)}]) { const r0 = d.setDoorClose(true, false); return { already: true, doorBlockedGates: r0.doorBlockedGates | 0, touched: [] }; }
    const fl = d.setDoorwayFlood();
    if (!fl.on || fl.dry) throw new Error(${JSON.stringify(DOORWAY_DOORCLOSE_NAME)} + ': the doorway flood is ' + (fl.dry ? 'in dry mode' : 'off') + ': the row is measured on top of a live flood (on by default; the page must not be opened with ?doorwayflood=0), otherwise it would price the flood');
    const r2 = typeof d.setDoorwayQuery === 'function' ? d.setDoorwayQuery() : null;
    if (r2 && r2.on && !r2.dry) throw new Error(${JSON.stringify(DOORWAY_DOORCLOSE_NAME)} + ': rule 2 is on in the base arm (it is on by default), so the row would price it too: open the page with ?doorwayquery=0 (perf-ablate adds it unless --param doorwayquery= says otherwise)');
    const ps = typeof d.setDoorwayPlanes === 'function' ? d.setDoorwayPlanes() : null;
    if (ps && ps.on && !ps.dry) throw new Error(${JSON.stringify(DOORWAY_DOORCLOSE_NAME)} + ': the planes stage is on in the base arm (on by default), so the row would price it together with the rule: open the page with ?doorwayplanes=0 (perf-ablate adds it unless --param doorwayplanes= says otherwise)');
    const was = d.setDoorClose();
    if (was.on && !was.dry) throw new Error(${JSON.stringify(DOORWAY_DOORCLOSE_NAME)} + ': rule 1 is already on in the base arm (it is on by default), so the row would measure nothing: open the page with ?doorclose=0 (perf-ablate adds it unless --param doorclose= says otherwise)');
    const wasOverride = was.override === undefined ? null : was.override; const wasDry = !!was.dry;
    let r = d.setDoorClose(true, false);
    // Each call re-runs the cull once, and the door tracker needs DOOR_CLOSE_AFTER_FRAMES (2) updates in a row with the rule on before it counts a closed door and pairs a gate: a cold page reads 0 after the first.
    for (let i = 0; i < 4 && !((r.doorBlockedGates | 0) > 0); i++) r = d.setDoorClose(true, false);
    if (!((r.doorBlockedGates | 0) > 0)) { d.setDoorClose(wasOverride, wasDry); throw new Error(${JSON.stringify(DOORWAY_DOORCLOSE_NAME)} + ': the cull counts no gate a closed door blocks at this spot (doors ' + (r.doors | 0) + ', closed ' + (r.doorsClosed | 0) + ', paired ' + (r.doorsPaired | 0) + ', see-through ' + (r.doorsSeeThrough | 0) + '): the rule has nothing to act on, so the row would measure nothing'); }
    S[${JSON.stringify(DOORWAY_DOORCLOSE_NAME)}] = { override: wasOverride, dry: wasDry };
    return { was: wasOverride, wasDry, on: r.on, doors: r.doors | 0, doorsClosed: r.doorsClosed | 0, doorsPaired: r.doorsPaired | 0, doorBlockedGates: r.doorBlockedGates | 0, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(DOORWAY_DOORCLOSE_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG});
    const before = d && typeof d.setDoorClose === 'function' ? d.setDoorClose() : null;
    const doorStats = before ? { doorBlockedGates: before.doorBlockedGates | 0, doorsClosed: before.doorsClosed | 0, doorsPaired: before.doorsPaired | 0, doorsSeeThrough: before.doorsSeeThrough | 0, culled: before.culled | 0, on: !!before.on, dry: !!before.dry } : null;
    const r = d && typeof d.setDoorClose === 'function' ? d.setDoorClose(rec.override, rec.dry) : null;
    delete S[${JSON.stringify(DOORWAY_DOORCLOSE_NAME)}];
    return { restored: !!r && r.override === rec.override, replacedByGame: false, gameOwned: [], doorStats };
  })()`,
  control: {
    quantity: 'interior meshes held to a doorway punch that the cull considered and did not hide, per frame (clipped walls + furniture + object parts minus those hidden)',
    observe: `(async () => {
      const d = (${AC_DEBUG}); if (!d || typeof d.setDoorwayFlood !== 'function') throw new Error('observe: acDebug.setDoorwayFlood is missing');
      let sum = 0, n = 0;
      for (let i = 0; i < ${CONTROL_FRAMES}; i++) {
        await new Promise((res) => requestAnimationFrame(() => res()));
        const s = d.setDoorwayFlood();
        sum += ((s.clippedMeshes | 0) - (s.culled | 0)) + ((s.furnitureClipped | 0) - (s.furnitureCulled | 0)) + ((s.objectPartsClipped | 0) - (s.objectPartsCulled | 0)); n++;
      }
      return n ? sum / n : 0;
    })()`,
    expect: { kind: 'dropBy', frac: DOORCLOSE_CONTROL_DROP },
  },
};

/**
 * Real shadow caster draws per frame: every renderBufferDirect call made while three's `shadowMap.render` is on the stack (the sun pass's cascades;
 * every caster draw comes from dreamweave/gfx/shadows/pass.ts drawCascade, and three's own call inside the carrier render draws nothing). The observation
 * wraps `shadowMap.render` for CONTROL_FRAMES frames and puts it back, so with the ablation applied it wraps the stub and counts 0; with shadows
 * inactive (the sun under SH_STRENGTH_FLOOR, a sealed interior, a preset without shadows) nothing calls it and the base reads 0, which judgeControl
 * refuses as vacuous.
 */
const OBSERVE_SHADOW_DRAWS_JS = `(async () => {
    ${FRAMES_JS}
    const r = window.__ac.sceneManager.renderer; const sm = r.shadowMap;
    if (!sm || typeof sm.render !== 'function') throw new Error('observe: renderer.shadowMap.render is missing');
    const ownSm = Object.prototype.hasOwnProperty.call(sm, 'render'); const origSm = sm.render;
    const ownR = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const origR = r.renderBufferDirect;
    let inShadow = 0, n = 0;
    sm.render = function () { inShadow++; try { return origSm.apply(this, arguments); } finally { inShadow--; } };
    r.renderBufferDirect = function () { if (inShadow) n++; return origR.apply(this, arguments); };
    const start = f0();
    try { await frames(${CONTROL_FRAMES}); } finally {
      if (ownSm) sm.render = origSm; else delete sm.render;
      if (ownR) r.renderBufferDirect = origR; else delete r.renderBufferDirect;
    }
    return n / ran(start);
  })()`;

const shadowsOff: Ablation = {
  name: 'shadows.off',
  describe: 'skips the sun shadow caster pass: renderer.shadowMap.render, which drawCascade (pass.ts) calls once per cascade render (near and far), is replaced by a no-op, so no caster is drawn into either map (three\'s own call in the carrier render draws nothing); the gfx hook, the cascade fit, the receiver sampling and the maps themselves stay (the maps go stale), so the row prices the caster draws only; after revert the far cascade can be up to SH_FAR_EVERY (4) frames stale, which the per-slice settle (perf-ablate-lib.ts:99, DEFAULT_SETTLE_MS 400 ms at perf-ablate.ts:48, about 16-24 frames) covers; a --settle-ms under about 100 ms would not; it reads 0 and is refused when shadows were not active in the base slices (night, sealed interior, a preset without shadows)',
  apply: stubApply('shadows.off', SHADOW_MAP, 'render', `function () { window.__perfAbl['shadows.off'].swallowed++; }`),
  revert: stubRevert('shadows.off', SHADOW_MAP, 'render'),
  control: { quantity: 'shadow caster draws per frame', observe: OBSERVE_SHADOW_DRAWS_JS, expect: { kind: 'zero' } },
};

/**
 * The light-source ablations (lights.weapons.off, lights.setup.off, lights.all.off, shadows+lights.off). They flip the game's own debug switches through
 * `__ac.gfxDebug.set` (the same handle gfx-ab drives): `weaponLights` (weapon and missile lights) and `setupLights` (the retail Setup lights: torches, braziers
 * and every physics object's own lights, DatLightBudget). Both switches are module state, not scene state, so there is nothing for the scene fingerprint to
 * compare: the revert asks the report (`gfxDebug.info().lights`) whether each switch is back where apply found it, and answers `restored: false` when not.
 * The controls read the same report: `weapons` (lights the weapon tracker holds) and `setup` (Setup lights the last budget pass enabled), once per animation
 * frame for CONTROL_FRAMES frames. A page with no Enhanced graphics (no gfxDebug, or a switch that answers false) throws instead of measuring nothing.
 */
const lightsInfoJs = (expr: string, what: string): string => `(async () => {
    ${FRAMES_JS}
    const g = window.__ac.gfxDebug; if (!g || typeof g.info !== 'function') throw new Error('observe: __ac.gfxDebug is missing (Enhanced graphics is not installed on this page)');
    let sum = 0, n = 0;
    for (let i = 0; i < ${CONTROL_FRAMES}; i++) {
      await frames(1);
      const l = g.info().lights;
      if (!l || typeof l.weapons !== 'number' || typeof l.setup !== 'number') throw new Error('observe: gfxDebug.info().lights is missing or malformed (' + ${JSON.stringify(what)} + ')');
      sum += (${expr}); n++;
    }
    return sum / n;
  })()`;

/** Flip the named gfxDebug switches off, remembering where each was (the report's `<which>Enabled`). Throws (nothing recorded) when the handle or a switch is missing. */
function lightSwitchApply(name: string, switches: ReadonlyArray<readonly [string, string]>): string {
  return `(() => {
    const g = window.__ac.gfxDebug; if (!g || typeof g.set !== 'function' || typeof g.info !== 'function') throw new Error(${JSON.stringify(name)} + ': __ac.gfxDebug is missing (Enhanced graphics is not installed on this page)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(name)}]) return { already: true, touched: [] };
    const l0 = g.info().lights; if (!l0) throw new Error(${JSON.stringify(name)} + ': gfxDebug.info().lights is missing');
    const sw = ${JSON.stringify(switches)}; const prev = {};
    for (const [sw1, flag] of sw) { if (typeof l0[flag] !== 'boolean') throw new Error(${JSON.stringify(name)} + ': info().lights.' + flag + ' is missing'); prev[sw1] = l0[flag]; }
    S[${JSON.stringify(name)}] = { prev, swallowed: 0 };
    for (const [sw1] of sw) if (g.set(sw1, false) !== true) { for (const k of Object.keys(prev)) g.set(k, prev[k]); delete S[${JSON.stringify(name)}]; throw new Error(${JSON.stringify(name)} + ': gfxDebug.set(' + sw1 + ') is not a known switch'); }
    return { switched: sw.map((x) => x[0]), touched: [] };
  })()`;
}

function lightSwitchRevert(name: string, switches: ReadonlyArray<readonly [string, string]>): string {
  return `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(name)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const g = window.__ac.gfxDebug; let ok = true;
    if (g) {
      for (const k of Object.keys(rec.prev)) g.set(k, rec.prev[k]);
      const l = g.info().lights; for (const [sw1, flag] of ${JSON.stringify(switches)}) if (!l || l[flag] !== rec.prev[sw1]) ok = false;
    } else ok = false;
    delete S[${JSON.stringify(name)}]; return { restored: ok, replacedByGame: !ok, swallowed: 0, mergedKeys: 0, gameOwned: [] };
  })()`;
}

const WEAPON_SW = [['weaponLights', 'weaponsEnabled']] as const;
const SETUP_SW = [['setupLights', 'setupEnabled']] as const;
const BOTH_SW = [...WEAPON_SW, ...SETUP_SW] as const;

const lightsWeaponsOff: Ablation = {
  name: 'lights.weapons.off',
  describe: 'turns the weapon and missile lights off (gfxDebug weaponLights: the Enhanced light set keeps the outdoor static lamps, the weapon tracker is emptied); the retail Setup lights (torches, braziers, object lights) and the sun shadows are not touched',
  apply: lightSwitchApply('lights.weapons.off', WEAPON_SW),
  revert: lightSwitchRevert('lights.weapons.off', WEAPON_SW),
  control: { quantity: 'weapon lights held (gfxDebug.info().lights.weapons)', observe: lightsInfoJs('l.weapons', 'weapons'), expect: { kind: 'zero' } },
};

const lightsSetupOff: Ablation = {
  name: 'lights.setup.off',
  describe: 'turns the retail Setup (DAT) lights off (gfxDebug setupLights: DatLightBudget enables none of the cells\' static torches and braziers nor any object\'s own Setup lights; the fixed light total keeps its fillers so no program recompiles); the weapon lights, the Enhanced outdoor lamps and the sun shadows are not touched',
  apply: lightSwitchApply('lights.setup.off', SETUP_SW),
  revert: lightSwitchRevert('lights.setup.off', SETUP_SW),
  control: { quantity: 'Setup lights enabled (gfxDebug.info().lights.setup)', observe: lightsInfoJs('l.setup', 'setup'), expect: { kind: 'zero' } },
};

const lightsAllOff: Ablation = {
  name: 'lights.all.off',
  describe: 'turns both light sources off at once: the weapon and missile lights and the retail Setup lights (the two switches above); the outdoor static lamps and the sun shadows are not touched',
  apply: lightSwitchApply('lights.all.off', BOTH_SW),
  revert: lightSwitchRevert('lights.all.off', BOTH_SW),
  control: { quantity: 'weapon lights held plus Setup lights enabled', observe: lightsInfoJs('l.weapons + l.setup', 'weapons + setup'), expect: { kind: 'zero' } },
};

/**
 * lights.total8: a COST UPPER BOUND for retail's per-object light cap (Render::minimize_object_lighting @ 0054d480 picks at most 8 lights per object, dynamic
 * first; `curLightUsage[8]`). dw-web instead pads the scene's point-light total to one constant (caps 60 + 10 plus a reserve of 8) and every lit vertex of a
 * cell (envcell / cellobject kinds, models/RetailLighting.ts GLSL_POINT_GUARD) loops over all of them. The row forces the total three.js sees to 8
 * (`datLightBudget.totalOverride`, effects/DatLightBudget.ts): the nearest 8 DAT lights minus the viewer light, dynamic first, padded with fillers to 8, so the
 * per-vertex loop runs 8 iterations instead of 78. It REMOVES work, and it changes the picture on purpose (far lights go dark), so its delta is the most any
 * 8-light scheme could save, not what retail-faithful selection would save. `lights.setup.off` does NOT measure this: it keeps the loop (fillers hold the total).
 * The first ablated slice also pays the one-off recompile of every lit program at the new light count; the report's per-slice medians absorb it.
 */
const LIGHTS_TOTAL8_NAME = 'lights.total8';
const LIGHTS_TOTAL8 = 8;
const LIGHT_BUDGET = `(window.__ac && window.__ac.datLightBudget)`;

const lightsTotal8: Ablation = {
  name: LIGHTS_TOTAL8_NAME,
  describe: `forces the scene's point-light total to ${LIGHTS_TOTAL8} (datLightBudget.totalOverride): the nearest ${LIGHTS_TOTAL8} DAT lights minus the viewer light, dynamic first, padded with fillers to ${LIGHTS_TOTAL8}, so every lit cell vertex loops over ${LIGHTS_TOTAL8} point lights instead of the fixed total (about 78); a cost UPPER BOUND for retail's per-object 8-light pick (minimize_object_lighting), not a faithful selection (far lights go dark); lights.setup.off keeps the loop and does not measure this; the first ablated slice recompiles the lit programs`,
  apply: `(() => {
    const b = ${LIGHT_BUDGET}; if (!b || !('totalOverride' in b) || typeof b.census !== 'function') throw new Error(${JSON.stringify(LIGHTS_TOTAL8_NAME)} + ': __ac.datLightBudget.totalOverride is missing (renamed, or the page predates the hook)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(LIGHTS_TOTAL8_NAME)}]) return { already: true, touched: [] };
    const before = b.census();
    S[${JSON.stringify(LIGHTS_TOTAL8_NAME)}] = { was: b.totalOverride };
    b.totalOverride = ${LIGHTS_TOTAL8};
    return { was: S[${JSON.stringify(LIGHTS_TOTAL8_NAME)}].was, totalBefore: before.total, enabledBefore: before.staticActive + before.dynamicActive, fillersBefore: before.fillers, caps: before.caps, forced: ${LIGHTS_TOTAL8}, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(LIGHTS_TOTAL8_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const b = ${LIGHT_BUDGET}; if (b) b.totalOverride = rec.was;
    delete S[${JSON.stringify(LIGHTS_TOTAL8_NAME)}];
    return { restored: !!b && b.totalOverride === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'point lights the budget hands three.js (datLightBudget.census().total: enabled DAT lights + fillers + external lights)',
    observe: `(async () => {
      ${FRAMES_JS}
      const b = ${LIGHT_BUDGET}; if (!b || typeof b.census !== 'function') throw new Error('observe: __ac.datLightBudget.census is missing');
      await frames(${CONTROL_FRAMES});
      return b.census().total;
    })()`,
    expect: { kind: 'dropBy', frac: 0.5 },
  },
};

/**
 * lights.filler.skip.off: puts the PRE-skip light loop back. DatLightBudget's zero-intensity filler lights (and the indoor view's pass pads) now carry
 * `distance 0`, which the retail light term rejects on its first line (models/RetailLighting.ts `acPointLight`, `acPartLit`; smooth `dwPxPool`), so the ~60
 * fillers of the fixed 78-light total cost one uniform compare each instead of a full evaluation. The output is identical (a filler is black and out of range
 * either way) and the light COUNT is untouched, so three.js keeps one program. The row flips the gfxDebug switch `fillerSkip` off: the fillers go back to
 * `distance 1` and every vertex evaluates all of them again. It ADDS work, so the delta is the skip's SAVING. The control reads how many visible fillers are skipped
 * (datLightBudget.fillerSkippedCount): the row is vacuous (refused) where the base has no fillers to skip.
 */
const FILLER_SKIP_NAME = 'lights.filler.skip.off';
const FILLER_SW = [['fillerSkip', 'fillerSkipEnabled']] as const;

const lightsFillerSkipOff: Ablation = {
  name: FILLER_SKIP_NAME,
  addsWork: true,
  describe: 'puts the pre-skip light loop back (gfxDebug fillerSkip off: the zero-intensity filler lights carry distance 1 again, so every lit vertex evaluates all ~78 point lights, not just the enabled ones); the light count and the output are the same either way; the delta is the filler skip\'s saving',
  apply: lightSwitchApply(FILLER_SKIP_NAME, FILLER_SW),
  revert: lightSwitchRevert(FILLER_SKIP_NAME, FILLER_SW),
  control: {
    quantity: 'visible filler lights the light term skips (datLightBudget.fillerSkippedCount)',
    observe: `(async () => {
      ${FRAMES_JS}
      const b = ${LIGHT_BUDGET}; if (!b || !('fillerSkippedCount' in b)) throw new Error('observe: __ac.datLightBudget.fillerSkippedCount is missing');
      await frames(${CONTROL_FRAMES});
      return b.fillerSkippedCount;
    })()`,
    expect: { kind: 'zero' },
  },
};

/** Shadow caster draws per frame plus the two light sources, read once per frame: a composite that is 0 only when the sun pass AND both light sources are off. Base reads 0 (vacuous: refused) when either half is 0 on its own. */
const OBSERVE_SHADOWS_AND_LIGHTS_JS = `(async () => {
    ${FRAMES_JS}
    const shadows = await (${OBSERVE_SHADOW_DRAWS_JS.trim()});
    const lights = await (${lightsInfoJs('l.weapons + l.setup', 'weapons + setup').trim()});
    // A composite is only a composite when BOTH halves exist in the base scene. With the composite not applied (the base reading), a half that reads 0 (no sun caster pass at night or
    // in a sealed place, or no lights) makes the row duplicate the other half's ablation, so the base reads 0 and the control refuses the row as vacuous.
    const S = window.__perfAbl || {};
    if (!S['shadows.off'] && (shadows <= 0 || lights <= 0)) return 0;
    return shadows + lights;
  })()`;

const shadowsLightsOff: Ablation = {
  name: 'shadows+lights.off',
  describe: 'shadows.off and lights.all.off together (the sun caster pass skipped, the weapon and Setup lights off): the cost of everything that lights and shades the scene beyond the retail baseline; applied and reverted as one ablation, and the control is the sum of the two quantities, so it reads 0 only when both halves took effect',
  apply: `(() => {
    const a = (${stubApply('shadows.off', SHADOW_MAP, 'render', `function () { window.__perfAbl['shadows.off'].swallowed++; }`)});
    let b; try { b = (${lightSwitchApply('lights.all.off', BOTH_SW)}); } catch (e) { (${stubRevert('shadows.off', SHADOW_MAP, 'render')}); throw e; }
    return { shadows: a, lights: b, touched: [] };
  })()`,
  revert: `(() => {
    const b = (${lightSwitchRevert('lights.all.off', BOTH_SW)}); const a = (${stubRevert('shadows.off', SHADOW_MAP, 'render')});
    return { restored: a.restored && b.restored, replacedByGame: a.replacedByGame || b.replacedByGame, swallowed: a.swallowed || 0, mergedKeys: 0, gameOwned: [] };
  })()`,
  control: { quantity: 'shadow caster draws per frame plus weapon and Setup lights', observe: OBSERVE_SHADOWS_AND_LIGHTS_JS, expect: { kind: 'zero' } },
};

/**
 * shadows.indoorskip.off: the A/B for perf/indoor-shadow-skip (packages/renderer/src/dreamweave/gfx/shadows/indoorSkip.ts, `?shadowindoorskip=`). It ADDS work: with the
 * switch on (the DreamWeave default) the sun shadow pass is skipped on an indoor frame that draws no landscape (the viewer is in a surface building, no outside portal is
 * in view and the near plane stays in the viewer's cell), because no `landscape` or `object` receiver is in that frame; the row puts the pass back through
 * `__ac.gfxDebug.set('shadowIndoorSkip', false)`, so its delta is the candidate's saving at the pose. Apply remembers where the switch was (the report's `indoorSkip`) and revert
 * puts it back. The control counts, per frame, the frames the skip held the pass off (`info().shadows.indoorSkipped` delta): above 0 on, 0 off. Outdoors, in a dungeon (the gate is
 * already off there: sealed interior) and at a doorway heading the skip never fires, base reads 0 and the row is refused as vacuous. The page needs Enhanced graphics with
 * shadows (High); a page without the `shadowIndoorSkip` switch (predates the candidate) throws instead of measuring nothing.
 */
const SHADOW_INDOOR_SKIP_NAME = 'shadows.indoorskip.off';

const shadowsIndoorSkipOff: Ablation = {
  name: SHADOW_INDOOR_SKIP_NAME,
  addsWork: true,
  describe: 'puts the sun shadow caster pass back on indoor frames that draw no landscape (gfxDebug shadowIndoorSkip off): the pass is otherwise skipped there (dreamweave/gfx/shadows/indoorSkip.ts), because only the no-sun cell kinds are drawn and no map is read; the row\'s delta is what the indoor shadow skip saves at the pose, and it reads 0 in base (refused as vacuous) outdoors, in a dungeon or with a doorway in view',
  apply: `(() => {
    const g = window.__ac.gfxDebug; if (!g || typeof g.set !== 'function' || typeof g.info !== 'function') throw new Error(${JSON.stringify(SHADOW_INDOOR_SKIP_NAME)} + ': __ac.gfxDebug is missing (Enhanced graphics is not installed on this page)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(SHADOW_INDOOR_SKIP_NAME)}]) return { already: true, touched: [] };
    const rep = g.info().shadows; if (!rep || typeof rep.indoorSkip !== 'boolean') throw new Error(${JSON.stringify(SHADOW_INDOOR_SKIP_NAME)} + ': gfxDebug.info().shadows.indoorSkip is missing (the page predates the candidate)');
    S[${JSON.stringify(SHADOW_INDOOR_SKIP_NAME)}] = { was: rep.indoorSkip };
    if (g.set('shadowIndoorSkip', false) !== true) { delete S[${JSON.stringify(SHADOW_INDOOR_SKIP_NAME)}]; throw new Error(${JSON.stringify(SHADOW_INDOOR_SKIP_NAME)} + ': gfxDebug.set(shadowIndoorSkip) is not a known switch'); }
    return { wasOn: rep.indoorSkip, on: g.info().shadows.indoorSkip, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(SHADOW_INDOOR_SKIP_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const g = window.__ac.gfxDebug; let ok = false;
    if (g) { g.set('shadowIndoorSkip', rec.was); const r = g.info().shadows; ok = !!r && r.indoorSkip === rec.was; }
    delete S[${JSON.stringify(SHADOW_INDOOR_SKIP_NAME)}];
    return { restored: ok, replacedByGame: !ok, gameOwned: [] };
  })()`,
  control: {
    quantity: 'frames per frame the indoor shadow skip held the sun pass off (gfxDebug.info().shadows.indoorSkipped delta)',
    observe: `(async () => {
      ${FRAMES_JS}
      const g = window.__ac.gfxDebug; if (!g || typeof g.info !== 'function') throw new Error('observe: __ac.gfxDebug is missing (Enhanced graphics is not installed on this page)');
      const rd = () => { const r = g.info().shadows; if (!r || typeof r.indoorSkipped !== 'number') throw new Error('observe: gfxDebug.info().shadows.indoorSkipped is missing (the page predates the candidate)'); return r.indoorSkipped; };
      const a = rd();
      const start = f0();
      await frames(${CONTROL_FRAMES});
      return (rd() - a) / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * interiors.far: the far-interior rule (dreamweave/world/farBuildingInterior.ts, retail gap 7): a building's interior (rooms, furniture, doorway punch) draws from outside only while the
 * building part's CURRENT degrade level has doorway polygons (RenderDeviceD3D::DrawBuilding @ 0059f2a0 draws part 0 portals-only through that level's drawing BSP), so past level 0's range
 * plus the Degrade Distance most buildings' interiors stop drawing. The rule is ON by default in DreamWeave, so the row opens the page with ?farinterior=0 (baseParams: off in the base arm) and this
 * entry turns it ON (`acDebug.setFarInterior(true)`). A removes-work entry. Apply refuses when the rule is already on in the base arm and when it closes no doorway gate at this spot
 * (`closedGates` 0 after two frames: no building with a doorway in view is past its level-0 range), because the row would then measure the toggle. Revert puts the override back.
 *
 * The control reads the surface-cell pass's own counts: doorway gates open by side and frustum minus those the rule closed, per frame; with the rule on that count must drop by FAR_INTERIOR_CONTROL_DROP.
 * The scene fingerprint carries the switch as one scalar handle (`acDebug.farInterior`), so a revert that leaves the override behind fails the restore check.
 */
const FAR_INTERIOR_NAME = 'interiors.far';
const FAR_INTERIOR_CONTROL_DROP = 0.05;

const interiorsFar: Ablation = {
  name: FAR_INTERIOR_NAME,
  baseParams: [['farinterior', '0']],
  describe: 'turns the far-interior rule ON (acDebug.setFarInterior(true); the page is opened with ?farinterior=0, the rule being on by default): a building whose current degrade level has no doorway polygon draws no interior from outside (its rooms, furniture and doorway punch), as retail draws a building only through the polygons of the level it is at; it refuses when the rule is already on in the base arm or closes no doorway gate at this spot, and the control needs a doorway gate open by side and frustum',
  apply: `(async () => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setFarInterior !== 'function') throw new Error(${JSON.stringify(FAR_INTERIOR_NAME)} + ': acDebug.setFarInterior is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(FAR_INTERIOR_NAME)}]) { const r0 = d.setFarInterior(true); return { already: true, closedGates: r0.closedGates | 0, touched: [] }; }
    const was = d.setFarInterior();
    if (was.on) throw new Error(${JSON.stringify(FAR_INTERIOR_NAME)} + ': the far-interior rule is already on in the base arm (it is on by default), so the row would measure nothing: open the page with ?farinterior=0 (perf-ablate adds it unless --param farinterior= says otherwise)');
    const wasOverride = was.override === undefined ? null : was.override;
    d.setFarInterior(true);
    for (let i = 0; i < 2; i++) await new Promise((res) => requestAnimationFrame(() => res()));
    const r = d.setFarInterior();
    if (!((r.closedGates | 0) > 0)) { d.setFarInterior(wasOverride); throw new Error(${JSON.stringify(FAR_INTERIOR_NAME)} + ': the rule closed no doorway gate at this spot (gates ' + (r.gates | 0) + '): no building with a doorway in view is past its level-0 range, so the row would measure nothing'); }
    S[${JSON.stringify(FAR_INTERIOR_NAME)}] = { override: wasOverride };
    return { was: wasOverride, on: r.on, gates: r.gates | 0, closedGates: r.closedGates | 0, closedCells: r.closedCells | 0, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(FAR_INTERIOR_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG});
    const before = d && typeof d.setFarInterior === 'function' ? d.setFarInterior() : null;
    const farStats = before ? { gates: before.gates | 0, closedGates: before.closedGates | 0, closedCells: before.closedCells | 0 } : null;
    const r = d && typeof d.setFarInterior === 'function' ? d.setFarInterior(rec.override) : null;
    delete S[${JSON.stringify(FAR_INTERIOR_NAME)}];
    return { restored: !!r && r.override === rec.override, replacedByGame: false, gameOwned: [], farStats };
  })()`,
  control: {
    quantity: 'doorway gates open by side and frustum that the far-interior rule did not close, per frame',
    observe: `(async () => {
      const d = (${AC_DEBUG}); if (!d || typeof d.setFarInterior !== 'function') throw new Error('observe: acDebug.setFarInterior is missing');
      let sum = 0, n = 0;
      for (let i = 0; i < ${CONTROL_FRAMES}; i++) {
        await new Promise((res) => requestAnimationFrame(() => res()));
        const s = d.setFarInterior();
        sum += (s.gates | 0) - (s.closedGates | 0); n++;
      }
      return n ? sum / n : 0;
    })()`,
    expect: { kind: 'dropBy', frac: FAR_INTERIOR_CONTROL_DROP },
  },
};

/**
 * interiors.hidden: the interior cell groups (envcell_*, with their batched furniture and stabs) are hidden for the duration of every renderer.render call.
 * Writing `visible = false` once is NOT enough: the frame loop rewrites each cell mesh's `visible` every frame (main.ts updateSurfaceCellVisibility ->
 * applySurfaceCellVisibility, buildingCells.ts:368 and :373), the same trap objects.hidden documents. So the stub wraps `renderer.render`: it hides the groups
 * that are visible, runs the real render, and shows exactly those groups again in a finally (only while they still read false), so the game's own visibility state is never left changed. The group list is
 * walked once per JS task, not once per render call (the shadow carrier, each indoor-view group, the AO resolve and the composite all call renderer.render in one frame).
 */
const interiorsHidden: Ablation = {
  name: 'interiors.hidden',
  describe: 'hides the interior cell groups (envcell_*, with the batched furniture and per-object stabs under them) for each renderer.render call: a stub on renderer.render hides the groups that are visible, runs the real render and shows the same groups again after it, because the frame loop rewrites their visible flag every frame (applySurfaceCellVisibility); sheds draw submission (and their shadow-caster draws) and the render-time matrix walk; the doorway portal punches (portal_punch) and the interiors\' server objects are not cell groups and stay; showing a hidden, stale top-level subtree again makes HiddenSubtreeMatrixSkip\'s setter force a subtree matrix update, which is charged to the ablated slice (a small overstatement of cost); with the player inside a building the row removes the room the viewer stands in',
  apply: stubApply('interiors.hidden', 'window.__ac.sceneManager.renderer', 'render', `function () {
    const rec = window.__perfAbl['interiors.hidden']; const hidden = [];
    // One scene walk per JS task (a frame's render calls all run inside the frame callback), not one per render call: the cache is dropped by a microtask, which runs once the task ends.
    if (!rec.roots) { rec.roots = (${ENVCELL_ROOTS_JS})(); Promise.resolve().then(() => { rec.roots = null; }); }
    for (const o of rec.roots) if (o.visible) { o.visible = false; hidden.push(o); }
    rec.swallowed += hidden.length;
    // Only the groups this call hid are touched, and only while they still read false: a group the game wrote true during the render keeps what it wrote.
    try { return rec.fn.apply(this, arguments); } finally { for (const o of hidden) if (o.visible === false) o.visible = true; }
  }`),
  revert: stubRevert('interiors.hidden', 'window.__ac.sceneManager.renderer', 'render'),
  control: { quantity: 'draws per frame under the interior cell groups', observe: observeDrawsJs(ENVCELL_ROOTS_JS), expect: { kind: 'zero' } },
};

/**
 * terrain.cull: the perf-lab candidate terrain frustum culling (dreamweave/perf/terrainCull.ts, PR #310). The flag is ON by default in DreamWeave (owner ruling), so the row opens the page with
 * ?terraincull=0 (baseParams: off in the base arm, and the config kill switch cannot turn it on) and this entry turns it ON for the pooled base and overlay meshes
 * (`window.__ac.terrainRenderer.setTerrainFrustumCull(true)`, which flips frustumCulled on every pool mesh already built; later meshes pick the flag up from the pool).
 * A removes-work entry (like doorway.flood): its delta is the cost of the terrain draws three stops submitting, not a saving put back. Apply REFUSES when a pool mesh is
 * already frustum-culled in the base arm (the row would measure nothing); revert turns the culling off again, which is what apply found.
 *
 * The control counts the terrain pool draws (renderBufferDirect calls with a scene, so not the shadow pass, of the meshes in TerrainRenderer.poolMeshes()) per frame;
 * with the culling on that count must drop by TERRAIN_CULL_CONTROL_DROP. A pose that sees every pool mesh makes the base count equal the ablated one and the control fails, which is correct.
 */
const TERRAIN_CULL_NAME = 'terrain.cull';
const TERRAIN_CULL_CONTROL_DROP = 0.02;

const terrainCull: Ablation = {
  name: TERRAIN_CULL_NAME,
  describe: 'turns terrain frustum culling ON for the pooled base and overlay meshes (terrainRenderer.setTerrainFrustumCull(true); the page is opened with ?terraincull=0, the flag being on by default): pool meshes whose bounding sphere is outside the view frustum stop being submitted; nothing else changes (the horizon ring and every other kind are untouched)',
  baseParams: [['terraincull', '0'], ['backdropclip', '0']],
  apply: `(() => {
    const t = window.__ac && window.__ac.terrainRenderer; if (!t || typeof t.setTerrainFrustumCull !== 'function' || typeof t.poolMeshes !== 'function') throw new Error(${JSON.stringify(TERRAIN_CULL_NAME)} + ': terrainRenderer.setTerrainFrustumCull or poolMeshes is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(TERRAIN_CULL_NAME)}]) { t.setTerrainFrustumCull(true); return { already: true, touched: [] }; }
    const meshes = t.poolMeshes(); if (!meshes.length) throw new Error(${JSON.stringify(TERRAIN_CULL_NAME)} + ': no terrain pool mesh is in the scene, so the row would measure nothing');
    if (meshes.some((m) => m.frustumCulled)) throw new Error(${JSON.stringify(TERRAIN_CULL_NAME)} + ': terrain frustum culling is already on in the base arm (it is on by default), so the row would measure nothing: open the page with ?terraincull=0 (perf-ablate adds it unless --param terraincull= says otherwise)');
    S[${JSON.stringify(TERRAIN_CULL_NAME)}] = { was: false };
    t.setTerrainFrustumCull(true);
    return { was: false, on: true, poolMeshes: meshes.length, culledFlag: t.poolMeshes().filter((m) => m.frustumCulled).length, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(TERRAIN_CULL_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const t = window.__ac && window.__ac.terrainRenderer; if (t && typeof t.setTerrainFrustumCull === 'function') t.setTerrainFrustumCull(rec.was);
    delete S[${JSON.stringify(TERRAIN_CULL_NAME)}];
    return { restored: !!t && t.poolMeshes().every((m) => m.frustumCulled === rec.was), replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'world draws per frame of the terrain pool meshes (base, road and blend overlays)',
    observe: `(async () => {
      ${FRAMES_JS}
      const r = window.__ac.sceneManager.renderer;
      const pool = new Set((${TERRAIN_ROOTS_JS})());
      const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect; let n = 0;
      r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
        if (scene !== null && pool.has(object)) n++;
        return orig.call(this, camera, scene, geometry, material, object, group);
      };
      const start = f0();
      try { await frames(${CONTROL_FRAMES}); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
      return n / ran(start);
    })()`,
    expect: { kind: 'dropBy', frac: TERRAIN_CULL_CONTROL_DROP },
  },
};

/**
 * terrain.overlayarray (perf/draw-merge, candidate 2, dreamweave/perf/overlayArray.ts): the overlay pool's blend and road buckets folded into one texture-array draw per rank and texture class.
 * ON by default in DreamWeave (the owner accepted the residual pixel differences); the row opens the page with ?overlayarray=0 (baseParams: the base arm draws one mesh per bucket) and apply turns it ON through acDebug.setOverlayArray, which
 * regroups the pool at once. Revert hands the switch back to the page (null), so the row ends where it began. The control counts the terrain pool's draws per frame, which fall by about two thirds.
 */
const TERRAIN_OVERLAYARRAY_NAME = 'terrain.overlayarray';
const TERRAIN_OVERLAYARRAY_CONTROL_DROP = 0.2;

const terrainOverlayArray: Ablation = {
  name: TERRAIN_OVERLAYARRAY_NAME,
  describe: 'folds the terrain overlay buckets (blend layers and alpha roads) into one texture-array draw per rank and texture class (acDebug.setOverlayArray(true); the page is opened with ?overlayarray=0, so the base arm is the unmerged pool whatever the default is): the same picture to the eye (a few hundred pixels differ at far edges and over water) from far fewer draws and material binds; water-type overlays and the opaque road are not folded',
  baseParams: [['overlayarray', '0']],
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setOverlayArray !== 'function') throw new Error(${JSON.stringify(TERRAIN_OVERLAYARRAY_NAME)} + ': acDebug.setOverlayArray is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(TERRAIN_OVERLAYARRAY_NAME)}]) { d.setOverlayArray(true); return { already: true, touched: [] }; }
    const cur = d.setOverlayArray();
    if (cur.on) throw new Error(${JSON.stringify(TERRAIN_OVERLAYARRAY_NAME)} + ': the overlay array merge is already on in the base arm, so the row would measure nothing: open the page with ?overlayarray=0 (perf-ablate adds it unless --param overlayarray= says otherwise)');
    S[${JSON.stringify(TERRAIN_OVERLAYARRAY_NAME)}] = { was: cur.override };
    const r = d.setOverlayArray(true);
    return { was: cur.override, on: r.on, groups: r.groups, arrays: r.arrays, layers: r.layers, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(TERRAIN_OVERLAYARRAY_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setOverlayArray === 'function' ? d.setOverlayArray(rec.was) : null;
    delete S[${JSON.stringify(TERRAIN_OVERLAYARRAY_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'world draws per frame of the terrain pool meshes (base, road and blend overlays, merged or not)',
    observe: `(async () => {
      ${FRAMES_JS}
      const r = window.__ac.sceneManager.renderer;
      const pool = new Set((${TERRAIN_ROOTS_JS})());
      const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect; let n = 0;
      r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
        if (scene !== null && pool.has(object)) n++;
        return orig.call(this, camera, scene, geometry, material, object, group);
      };
      const start = f0();
      try { await frames(${CONTROL_FRAMES}); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
      return n / ran(start);
    })()`,
    expect: { kind: 'dropBy', frac: TERRAIN_OVERLAYARRAY_CONTROL_DROP },
  },
};

/**
 * draw.opaquesort (perf/draw-merge, step 2, dreamweave/perf/opaqueProgramSort.ts): the opaque list sorted by shader program before material id. OFF by default (not pixel-identical); the row opens the
 * page with ?opaquesort=0 whatever the default becomes and apply installs the sort through acDebug.setOpaqueProgramSort. The control counts the program changes between neighbouring world draws per frame (the program each
 * material drew with last frame), which fall by more than half.
 */
const DRAW_OPAQUESORT_NAME = 'draw.opaquesort';
const DRAW_OPAQUESORT_CONTROL_DROP = 0.2;

const drawOpaqueSort: Ablation = {
  name: DRAW_OPAQUESORT_NAME,
  describe: 'sorts the opaque draw list by shader program before material id (acDebug.setOpaqueProgramSort(true); the page is opened with ?opaquesort=0, so the base arm is the stock three.js order whatever the default is): the draws are the same and the sub-meshes of one object keep their order, so the picture changes only where two different objects tie on depth, and the program changes fall; transparent and clip-band order is untouched',
  baseParams: [['opaquesort', '0']],
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setOpaqueProgramSort !== 'function') throw new Error(${JSON.stringify(DRAW_OPAQUESORT_NAME)} + ': acDebug.setOpaqueProgramSort is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(DRAW_OPAQUESORT_NAME)}]) { d.setOpaqueProgramSort(true); return { already: true, touched: [] }; }
    const cur = d.setOpaqueProgramSort();
    if (cur.on) throw new Error(${JSON.stringify(DRAW_OPAQUESORT_NAME)} + ': the opaque program sort is already on in the base arm, so the row would measure nothing: open the page with ?opaquesort=0 (perf-ablate adds it unless --param opaquesort= says otherwise)');
    S[${JSON.stringify(DRAW_OPAQUESORT_NAME)}] = { was: cur.override };
    const r = d.setOpaqueProgramSort(true);
    return { was: cur.override, on: r.on, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(DRAW_OPAQUESORT_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setOpaqueProgramSort === 'function' ? d.setOpaqueProgramSort(rec.was) : null;
    delete S[${JSON.stringify(DRAW_OPAQUESORT_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'program changes per frame between neighbouring world draws (the program each material last drew with)',
    observe: `(async () => {
      ${FRAMES_JS}
      const r = window.__ac.sceneManager.renderer;
      const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect; let n = 0, prev = -1;
      r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
        if (scene !== null) { const p = r.properties.get(material); const id = p && p.currentProgram ? p.currentProgram.id : 0; if (prev !== -1 && id !== prev) n++; prev = id; }
        return orig.call(this, camera, scene, geometry, material, object, group);
      };
      const start = f0();
      try { await frames(${CONTROL_FRAMES}); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
      return n / ran(start);
    })()`,
    expect: { kind: 'dropBy', frac: DRAW_OPAQUESORT_CONTROL_DROP },
  },
};

/**
 * indoor.backdropclip: Round 1 H (dreamweave/world/backdropClip.ts), the indoor frame's landscape backdrop clipped to the openings the viewer sees.
 * The clip is ON by default in DreamWeave (owner ruling 2026-12-08), so the row opens the page with ?backdropclip=0 (baseParams: off in the base arm, and the config kill switch cannot turn it on), apply turns it ON through acDebug and
 * revert puts the override back. (A scissor row, indoor.backdropscissor, was dropped on 2026-12-08 with the scissor switch: no GPU saving at the tent, and a 1 px change.) Run it at an indoor pin that sees outside (tent-a1a4): at an outdoor spot the backdrop pass does not exist and the control refuses the row.
 * The row's metric is the per-frame WORK time (CPU: the draw submission the cull sheds, and the cull's own traversal); the GPU time is the visibility sweep's gpu timer
 * (backdrop pass kind, tools/visibility-sweep.ts), the perf-ablate frame recorder has none.
 */
const BACKDROP_CLIP_NAME = 'indoor.backdropclip';
const BACKDROP_CLIP_CONTROL_DROP = 0.02;

function backdropRow(name: string, setter: 'setBackdropClip', describe: string, control: AblationControl): Ablation {
  const N = JSON.stringify(name);
  return {
    name,
    describe,
    baseParams: [['backdropclip', '0']],
    apply: `(() => {
      const d = (${AC_DEBUG}); if (!d || typeof d.${setter} !== 'function') throw new Error(${N} + ': acDebug.${setter} is missing (renamed, or the page predates the candidate)');
      const S = (window.__perfAbl ||= {}); if (S[${N}]) { d.${setter}(true, false); return { already: true, touched: [] }; }
      const was = d.${setter}();
      if (was.on && !was.dry) throw new Error(${N} + ': the switch is already on in the base arm (it is on by default: the page needs ?backdropclip=0), so the row would measure nothing');
      const wasOverride = was.override === undefined ? null : was.override; const wasDry = !!was.dry;
      const r = d.${setter}(true, false);
      if (r.dry) { d.${setter}(wasOverride, wasDry); throw new Error(${N} + ': the dry twin is on in the page: it tags and acts on nothing, so the row would measure nothing'); }
      S[${N}] = { override: wasOverride, dry: wasDry };
      return { was: wasOverride, wasDry, on: r.on, touched: [] };
    })()`,
    revert: `(() => {
      const S = window.__perfAbl; const rec = S && S[${N}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
      const d = (${AC_DEBUG});
      const before = d && typeof d.${setter} === 'function' ? d.${setter}() : null;
      const r = d && typeof d.${setter} === 'function' ? d.${setter}(rec.override, rec.dry) : null;
      delete S[${N}];
      return { restored: !!r && r.override === rec.override, replacedByGame: false, gameOwned: [], backdropStats: before ? { framesBounded: before.framesBounded | 0, culled: before.culled | 0, evaluated: before.evaluated | 0, openings: before.openings | 0 } : null };
    })()`,
    control,
  };
}

const indoorBackdropClip: Ablation = backdropRow(BACKDROP_CLIP_NAME, 'setBackdropClip',
  'turns the indoor backdrop clip ON (acDebug.setBackdropClip(true, false); the page is opened with ?backdropclip=0, the clip being on by default): the landscape pass of an indoor frame stops drawing the meshes whose bounds lie wholly outside every opening the viewer sees (outside portals, see-through cell surfaces, undrawn polygons); the cell pass is untouched; it refuses when the switch is already on in the page or in dry mode, and the control needs an indoor view with a backdrop pass (a viewer in a building cell that sees outside)',
  { quantity: 'draw calls per frame, whole scene (both passes of an indoor frame)', observe: observeDrawsJs(`() => [${SCENE}]`), expect: { kind: 'dropBy', frac: BACKDROP_CLIP_CONTROL_DROP } });

/**
 * indoor.backdrop.skipempty.off / indoor.backdrop.backportals.off: the A/Bs for perf/indoor-backdrop-skip (dreamweave/world/backdropClip.ts, scene/IndoorView.ts openingsFor).
 * Both refinements of the backdrop clip are ON by default in DreamWeave, so each row ADDS work: apply turns ONE of them off through `acDebug.setBackdropSkips`
 * and the delta is that refinement's saving; the clip itself stays on in both arms (these rows are meaningful only where the page's own default has it on, the
 * DreamWeave edition without ?backdropclip=0). skipempty: a bounded indoor frame with no opening at all draws no landscape (the tent at compass 189-195). backportals: a
 * neighbouring cell's closed-side portal into the cell the flood came through is not an opening (the tent at compass 96). Apply remembers each override it found and revert puts it
 * back. The control counts, per frame, the frames the empty skip acted on (`framesEmpty`) or the portals the second rule dropped (`backPortalsSkipped`): above 0 on, 0 off. A pose
 * where the rule never fires reads 0 in base and the row is refused as vacuous.
 */
function backdropSkipRow(name: string, key: 'skipEmpty' | 'backPortals', stat: 'framesEmpty' | 'backPortalsSkipped', describe: string, quantity: string): Ablation {
  const N = JSON.stringify(name);
  return {
    name,
    addsWork: true,
    describe,
    apply: `(() => {
      const d = (${AC_DEBUG}); if (!d || typeof d.setBackdropSkips !== 'function') throw new Error(${N} + ': acDebug.setBackdropSkips is missing (renamed, or the page predates the candidate)');
      const S = (window.__perfAbl ||= {}); if (S[${N}]) return { already: true, touched: [] };
      const cur = d.setBackdropSkips();
      if (!cur.clipOn) throw new Error(${N} + ': the backdrop clip itself is off on this page (?backdropclip=0), so the refinement is not live and the row would measure nothing');
      S[${N}] = { was: cur.${key}Override };
      const r = d.setBackdropSkips({ ${key}: false });
      return { was: cur.${key}Override, wasOn: cur.${key}, on: r.${key}, touched: [] };
    })()`,
    revert: `(() => {
      const S = window.__perfAbl; const rec = S && S[${N}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
      const d = (${AC_DEBUG}); const r = d && typeof d.setBackdropSkips === 'function' ? d.setBackdropSkips({ ${key}: rec.was }) : null;
      delete S[${N}];
      return { restored: !!r && r.${key}Override === rec.was, replacedByGame: false, gameOwned: [] };
    })()`,
    control: {
      quantity,
      observe: `(async () => {
        ${FRAMES_JS}
        const d = (${AC_DEBUG}); if (!d || typeof d.setBackdropSkips !== 'function') throw new Error('observe: acDebug.setBackdropSkips is missing');
        const a = d.setBackdropSkips().${stat};
        const start = f0();
        await frames(${CONTROL_FRAMES});
        return (d.setBackdropSkips().${stat} - a) / ran(start);
      })()`,
      expect: { kind: 'zero' },
    },
  };
}

const backdropSkipEmptyOff = backdropSkipRow('indoor.backdrop.skipempty.off', 'skipEmpty', 'framesEmpty',
  'draws the whole landscape backdrop again in an indoor frame whose openings are known to be none (acDebug.setBackdropSkips({ skipEmpty: false }); the clip stays on), in place of hiding every landscape mesh it can bound',
  'indoor frames per frame whose empty backdrop was skipped (acDebug.setBackdropSkips().framesEmpty delta)');
const backdropBackPortalsOff = backdropSkipRow('indoor.backdrop.backportals.off', 'backPortals', 'backPortalsSkipped',
  'counts a neighbouring cell\'s closed-side portal into the flooded cell as a backdrop opening again (acDebug.setBackdropSkips({ backPortals: false }); the clip stays on), so the landscape behind the doorway draws as before',
  'back portals dropped per frame as openings (acDebug.setBackdropSkips().backPortalsSkipped delta)');

// ---------------------------------------------------------------------------------------------------------------------
// Fight rows (PR: perf-lab/fight-combat-rows). Four costs the standing ml-fight-replay crowd cannot show, because they exist only while creatures
// move, attack, chat and cast.

/**
 * How long the transition and particle controls watch (the chat control has its own, longer window below). A fight is bursty: remote transitions run only when a creature's position changes,
 * hit and spell emitters are short-lived, so a 3-frame window can read 0 between bursts and refuse a live row as vacuous. One second is about 60 frames; the control runs at the end of every slice.
 */
export const TIMED_CONTROL_MS = 1000;

/**
 * remote.transition.off: remote creatures skip their collision transitions. ServerObjectManager.transitionFor (ServerObjectManager.ts:3635) answers null when
 * `remoteTransitionWorld` is null (:3636-3638, documented at :3620-3624: "Null = none: remote motion is not collided"), so every remote object moves without
 * CPhysicsObj::transition; `placementProbe` (:3590) answers null too (the blip placement tests are skipped). The stub is the PROPERTY, not a method: it is set to
 * null and revert puts the world object back (an own field, set once at main.ts:10621).
 * The control is the manager's own counter `transitionStats.runs` (:3627, incremented once per real transition at :3653), per frame over TIMED_CONTROL_MS. A crowd that stands still runs
 * no transition at all, so the base reads 0 and the row is refused as vacuous: it prices a MOVING crowd.
 */
const REMOTE_TRANSITION_NAME = 'remote.transition.off';
const remoteTransitionOff: Ablation = {
  name: REMOTE_TRANSITION_NAME,
  describe: 'sets ServerObjectManager.remoteTransitionWorld to null, so remote creatures\' moves skip their collision transition (transitionFor answers null: they move uncollided) and the blip placement probe is skipped; the objects still move, animate and draw; it reads 0 and is refused as vacuous when no remote object ran a transition in the base slices (a standing crowd)',
  apply: stubApply(REMOTE_TRANSITION_NAME, SOM, 'remoteTransitionWorld', 'null',
    `info.hadWorld = rec.fn !== null && rec.fn !== undefined; try { info.runsSoFar = holder.transitionStats.runs; } catch (e) { info.runsSoFar = null; }`,
    `if (!('transitionStats' in holder) || typeof holder.transitionStats.runs !== 'number') throw new Error(${JSON.stringify(REMOTE_TRANSITION_NAME)} + ': serverObjectManager.transitionStats.runs is missing (renamed?), so the control could not see the effect');`),
  revert: stubRevert(REMOTE_TRANSITION_NAME, SOM, 'remoteTransitionWorld'),
  control: {
    quantity: `remote collision transitions run per frame over ${TIMED_CONTROL_MS} ms (serverObjectManager.transitionStats.runs)`,
    observe: `(async () => {
      ${FRAMES_JS}
      const som = ${SOM}; if (!som || !som.transitionStats || typeof som.transitionStats.runs !== 'number') throw new Error('observe: serverObjectManager.transitionStats.runs is missing');
      const r0 = som.transitionStats.runs; const start = f0(); const t0 = performance.now();
      await frames(${CONTROL_FRAMES}); while (performance.now() - t0 < ${TIMED_CONTROL_MS}) await frames(1);
      return (som.transitionStats.runs - r0) / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/** How long the chat controls watch for lines: a fight appends lines in bursts, so a 3-frame window would read 0 between bursts and refuse a live row as vacuous. */
export const CHAT_CONTROL_MS = 2000;

/**
 * chat.append.off: stubs GameUI.appendLineToTab (ui/GameUI.ts:17859), THE one place a chat line is appended to a window's log. Its callers are addChatMessage (:15326,
 * :15356), showSystemLine (:15486, :15494) and the floaty-window routes (:17846), all reached from network-message handlers (main.ts 'message' / 'gameEvent' cases),
 * NOT from frameStep, so the per-frame `work` metric cannot see this cost: the row's `meter` (chat-append) reports lines per second, the time spent inside the real
 * call and the long-animation-frame / long-task totals for every slice, and the rows carry the frame-interval percentiles of both arms.
 * Removed by the stub: building the line's DOM (makeLine), appendChild, trimChatLog, the scroll pin and the new-text bookkeeping. NOT removed: the line's text
 * formatting, chatRowLinks, the sniffer callback, the chat filters and the combat overlay's own line parse (they run before or beside appendLineToTab).
 * The control counts real calls per second over CHAT_CONTROL_MS (the prototype is wrapped, an own-property stub shadows it): base must be above 0 (a quiet place
 * refuses the row as vacuous), ablated must be 0.
 */
const CHAT_APPEND_NAME = 'chat.append.off';
const CHAT_METER_NAME = 'chat-append';
export const CHAT_METER: PageMeter = {
  name: CHAT_METER_NAME,
  install: `(() => {
    const ui = ${GAME_UI}; if (!ui) throw new Error('chat-append meter: gameUI is missing');
    const proto = Object.getPrototypeOf(ui); if (typeof proto.appendLineToTab !== 'function') throw new Error('chat-append meter: appendLineToTab is not a prototype method (renamed?)');
    const M = (window.__perfMeters ||= {}); if (M[${JSON.stringify(CHAT_METER_NAME)}]) throw new Error('chat-append meter: already installed');
    const own = Object.prototype.hasOwnProperty.call(proto, 'appendLineToTab'); const orig = proto.appendLineToTab;
    const rec = { proto, own, orig, lines: 0, ms: 0, t0: performance.now(), obs: [], loaf: { n: 0, ms: 0, block: 0, max: 0 }, lt: { n: 0, ms: 0, max: 0 }, loafSupported: false, ltSupported: false };
    proto.appendLineToTab = function () { const t = performance.now(); try { return orig.apply(this, arguments); } finally { rec.lines++; rec.ms += performance.now() - t; } };
    rec.wrapper = proto.appendLineToTab;
    try {
      const sup = typeof PerformanceObserver !== 'undefined' && Array.isArray(PerformanceObserver.supportedEntryTypes) ? PerformanceObserver.supportedEntryTypes : [];
      const watch = (type, f) => { const o = new PerformanceObserver((l) => { for (const e of l.getEntries()) f(e); }); o.observe({ type }); rec.obs.push(o); };
      if (sup.includes('long-animation-frame')) { rec.loafSupported = true; watch('long-animation-frame', (e) => { rec.loaf.n++; rec.loaf.ms += e.duration; rec.loaf.block += e.blockingDuration || 0; rec.loaf.max = Math.max(rec.loaf.max, e.duration); }); }
      if (sup.includes('longtask')) { rec.ltSupported = true; watch('longtask', (e) => { rec.lt.n++; rec.lt.ms += e.duration; rec.lt.max = Math.max(rec.lt.max, e.duration); }); }
    } catch (e) { rec.obsError = String(e && e.message || e); }
    M[${JSON.stringify(CHAT_METER_NAME)}] = rec;
    return true;
  })()`,
  read: `(() => {
    const M = window.__perfMeters; const rec = M && M[${JSON.stringify(CHAT_METER_NAME)}]; if (!rec) return null;
    for (const o of rec.obs) { try { for (const e of o.takeRecords()) { if (rec.loafSupported && e.entryType === 'long-animation-frame') { rec.loaf.n++; rec.loaf.ms += e.duration; rec.loaf.block += e.blockingDuration || 0; rec.loaf.max = Math.max(rec.loaf.max, e.duration); } else if (rec.ltSupported && e.entryType === 'longtask') { rec.lt.n++; rec.lt.ms += e.duration; rec.lt.max = Math.max(rec.lt.max, e.duration); } } } catch (e) {} try { o.disconnect(); } catch (e) {} }
    if (rec.proto.appendLineToTab === rec.wrapper) { if (rec.own) rec.proto.appendLineToTab = rec.orig; else delete rec.proto.appendLineToTab; }
    const windowMs = performance.now() - rec.t0; delete M[${JSON.stringify(CHAT_METER_NAME)}];
    return { lines: rec.lines, windowMs, linesPerSec: windowMs > 0 ? rec.lines * 1000 / windowMs : 0, appendMs: rec.ms, appendMsPerSec: windowMs > 0 ? rec.ms * 1000 / windowMs : 0,
      loafSupported: rec.loafSupported ? 1 : 0, loafCount: rec.loaf.n, loafMs: rec.loaf.ms, loafBlockingMs: rec.loaf.block, loafMaxMs: rec.loaf.max,
      longTaskSupported: rec.ltSupported ? 1 : 0, longTaskCount: rec.lt.n, longTaskMs: rec.lt.ms, longTaskMaxMs: rec.lt.max };
  })()`,
};

const chatAppendOff: Ablation = {
  name: CHAT_APPEND_NAME,
  describe: 'stubs GameUI.appendLineToTab, the one place a chat line is appended to a window\'s log (DOM build, appendChild, trim, scroll pin); the lines are still formatted, filtered and sniffed. This cost is paid in network-message tasks OUTSIDE the frame loop, so the work metric cannot see it: the row carries a whole-slice meter (lines per second, ms inside the real call, long-animation-frame and long-task totals) and the frame-interval percentiles of both arms; it reads 0 and is refused as vacuous when no line was appended in the base slices (a quiet place). Meter asymmetry: the meter wraps the prototype, and the row\'s own stub is an own property that shadows it, so the wrapper (two clock reads and a try/finally per line, plus the two observers) is paid by the base arm only and sits inside its appendMs; and in a run that lists this row the meter is installed on every slice, so absolute base levels are not comparable with a run that omits it (the paired deltas are)',
  apply: stubApply(CHAT_APPEND_NAME, GAME_UI, 'appendLineToTab', `function () { window.__perfAbl[${JSON.stringify(CHAT_APPEND_NAME)}].swallowed++; }`),
  revert: stubRevert(CHAT_APPEND_NAME, GAME_UI, 'appendLineToTab'),
  meter: CHAT_METER,
  control: {
    quantity: `real GameUI.appendLineToTab calls per second over ${CHAT_CONTROL_MS} ms`,
    observe: `(async () => {
      ${FRAMES_JS}
      const target = (${GAME_UI}); if (!target) throw new Error('observe: the target object is missing');
      const proto = Object.getPrototypeOf(target);
      if (typeof proto.appendLineToTab !== 'function') throw new Error('observe: appendLineToTab is not a prototype method');
      const own = Object.prototype.hasOwnProperty.call(proto, 'appendLineToTab'); const orig = proto.appendLineToTab; let n = 0;
      proto.appendLineToTab = function () { n++; return orig.apply(this, arguments); };
      const t0 = performance.now();
      try { await frames(${CONTROL_FRAMES}); while (performance.now() - t0 < ${CHAT_CONTROL_MS}) await frames(1); } finally { if (own) proto.appendLineToTab = orig; else delete proto.appendLineToTab; }
      return n * 1000 / (performance.now() - t0);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * combat.overlay.off: stubs CombatOverlayWiring.frame on the live wiring (dreamweave/combat/CombatOverlayWiring.ts:117). main.ts calls it once per frame at :23552,
 * AFTER the camera commit and OUTSIDE GameUI.updateHUD (which hud.hidden stubs), inside the hud phase mark (:23552-23559): the debuff-row and floating-number layout and
 * projection. It needs the wiring on `__ac.combatOverlay` (a debug getter added with this row, main.ts exposeDebugGlobal block; null until the wiring exists). Not removed:
 * the wiring's event feed (onAttacker / onDefender / onServerLine, which run in message tasks) and the DOM already built.
 * The control counts real `frame` calls per frame on the wiring's prototype; the call happens only while a toggle (debuff icons, combat text) is on, so a page with both off
 * reads 0 in base and the row is refused as vacuous.
 */
const COMBAT_OVERLAY = `window.__ac.combatOverlay`;
const combatOverlayOff: Ablation = {
  name: 'combat.overlay.off',
  describe: 'stubs CombatOverlayWiring.frame (the combat overlay\'s per-frame layout and projection of floating numbers and debuff rows, called from main.ts after the camera commit, outside GameUI.updateHUD); the wiring\'s event feed and the DOM already built are not touched; it needs the debug handle __ac.combatOverlay, and reads 0 and is refused as vacuous when both overlay toggles are off or the wiring is absent',
  apply: stubApply('combat.overlay.off', COMBAT_OVERLAY, 'frame', `function () { window.__perfAbl['combat.overlay.off'].swallowed++; }`),
  revert: stubRevert('combat.overlay.off', COMBAT_OVERLAY, 'frame'),
  control: { quantity: 'real CombatOverlayWiring.frame calls per frame', observe: observeCallsJs(COMBAT_OVERLAY, 'frame'), expect: { kind: 'zero' } },
};

/**
 * particles.update.off: the COMPLEMENT of particles.hidden. particles.hidden hides the particle objects, which sheds draw submission only: every ParticleSystem keeps
 * running update() (killExpired, spawnParticle, updateBuffers -> writeInstances, ParticleSystem.ts:656-674, :1109), driven by SpellEffects.update(dt) once per frame
 * (main.ts:23245, inside `if (!cellsBlocking)`). This row stubs SpellEffects.update, so no emitter advances or rewrites its instance buffer; the objects stay in the scene and
 * draw their last buffers, so the submit cost stays in the frame. physicsScriptPlayer.update (which STARTS the emitters) and staticAnimations are not touched.
 * NOT SEPARABLE: SpellEffects.update (effects/SpellEffects.ts:125-139) is also what REAPS finished emitters (removeFromParent, dispose, splice once `system.isDone`), and isDone only
 * turns true inside an emitter's own update, so while the stub is on no emitter ends: the ones a fight keeps starting (hits, evades, spells) pile up in activeParticleSystems and
 * keep drawing their last buffer. The ablated arm therefore pays the draw of emitters that would have been reaped, so the row saves less than the update cost (it can even read positive); on revert the frozen backlog resumes and ends over the following frames (their lifetimes did not run while frozen), which the next slice's settle mostly absorbs. Read it as "update
 * cost minus the cost of emitters that never end", and read particles.hidden beside it.
 * The control counts real ParticleSystem.update calls per frame over TIMED_CONTROL_MS on the prototype of the live systems (SpellEffects.activeParticleSystems, private in TypeScript,
 * plain in the page; the wrapper goes on as soon as an emitter is live). With no live emitter the base reads 0 and the row is refused as vacuous; in the ABLATED arm no live emitter
 * answers null (no reading), which REFUSES the row (the stub had nothing to act on, so a 0 there would only look like it took effect). Null, not NaN: a page answer that goes through JSON turns NaN into null anyway.
 */
const PARTICLES_UPDATE_NAME = 'particles.update.off';
const SPELL_EFFECTS = `window.__ac.spellEffects`;
const particlesUpdateOff: Ablation = {
  name: PARTICLES_UPDATE_NAME,
  describe: 'stubs SpellEffects.update, the once-per-frame advance of every live particle emitter (kill expired, spawn, rewrite the instance buffers); the particle objects stay in the scene and still draw (the complement of particles.hidden, which sheds only the draw); physics-script starts are not touched; NOT SEPARABLE from the reaping of finished emitters (the same method does both, and an emitter only becomes done inside its own update), so while applied no emitter ends: emitters a fight starts pile up and keep drawing their last buffer, the ablated arm pays for them, and the saving reads smaller than the update cost (read it beside particles.hidden); it reads 0 and is refused as vacuous when no emitter is live in the base slices, and is refused (no reading) when none is live in an ablated slice',
  apply: stubApply(PARTICLES_UPDATE_NAME, SPELL_EFFECTS, 'update', `function () { window.__perfAbl[${JSON.stringify(PARTICLES_UPDATE_NAME)}].swallowed++; }`,
    `try { info.systems = holder.activeParticleSystems.length; } catch (e) { info.systems = null; }`,
    `if (typeof Object.getPrototypeOf(holder).update !== 'function') throw new Error(${JSON.stringify(PARTICLES_UPDATE_NAME)} + ': SpellEffects.update is not a prototype method (renamed?)');`),
  revert: stubRevert(PARTICLES_UPDATE_NAME, SPELL_EFFECTS, 'update'),
  control: {
    quantity: `real ParticleSystem.update calls per frame over ${TIMED_CONTROL_MS} ms (the live emitters' own advance)`,
    observe: `(async () => {
      ${FRAMES_JS}
      const se = (${SPELL_EFFECTS}); if (!se || !Array.isArray(se.activeParticleSystems)) throw new Error('observe: spellEffects.activeParticleSystems is missing');
      const ablated = Object.prototype.hasOwnProperty.call(se, 'update'); // the stub is an own property of the instance; the game's method is on the prototype
      let proto = null, own = false, orig = null, n = 0, start = 0;
      const t0 = performance.now();
      try {
        await frames(${CONTROL_FRAMES});
        for (;;) {
          if (!proto) {
            const first = se.activeParticleSystems.find((p) => p && p.system);
            if (first) {
              proto = Object.getPrototypeOf(first.system);
              if (typeof proto.update !== 'function') throw new Error('observe: ParticleSystem.update is not a prototype method');
              own = Object.prototype.hasOwnProperty.call(proto, 'update'); orig = proto.update;
              proto.update = function () { n++; return orig.apply(this, arguments); };
              start = f0();
            }
          }
          if (performance.now() - t0 >= ${TIMED_CONTROL_MS} && (!proto || f0() - start >= ${CONTROL_FRAMES})) break;
          await frames(1);
        }
      } finally { if (proto) { if (own) proto.update = orig; else delete proto.update; } }
      if (!proto) return ablated ? null : 0;
      return n / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * creature.walk.off: the A/B for perf-lab candidate creature-walk (packages/renderer/src/dreamweave/perf/creatureWalk.ts, `?creaturewalk=`). Like
 * objects.cullcasters-off it ADDS work: with the switch on (the DreamWeave default) every server object's root runs the owned matrix walk; the
 * row puts three's own recursive walk back through `acDebug.setCreatureWalk(false)`, so its delta (render.matrix) is the candidate's saving.
 * Both walks produce the same matrices, so the flip is safe live: no scene graph is rebuilt and nothing drawn changes. Apply remembers the
 * override it found (a no-argument call reports it) and revert puts that override back (null hands the walk back to the page switch).
 * The control counts owned-walk calls per frame (the report's `walks`, reset by each read): above 0 on, 0 off. A page with no server object in
 * view, or opened with ?creaturewalk=0, reads 0 in base and the row is refused as vacuous.
 */
const CREATURE_WALK_NAME = 'creature.walk.off';

const creatureWalkOff: Ablation = {
  name: CREATURE_WALK_NAME,
  addsWork: true,
  describe: 'puts three\'s own recursive matrix walk back for every server object (acDebug.setCreatureWalk(false)) in place of the owned walk (dreamweave/perf/creatureWalk.ts), which computes the same matrices in one plain function and copies the parent\'s world matrix into identity leaves; nothing drawn changes, so the row\'s delta (render.matrix) is what the creature-walk candidate saves; projectObject and draw submission are not touched',
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setCreatureWalk !== 'function') throw new Error(${JSON.stringify(CREATURE_WALK_NAME)} + ': acDebug.setCreatureWalk is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(CREATURE_WALK_NAME)}]) return { already: true, touched: [] };
    const cur = d.setCreatureWalk();
    S[${JSON.stringify(CREATURE_WALK_NAME)}] = { was: cur.override };
    const r = d.setCreatureWalk(false);
    return { was: cur.override, wasOn: cur.on, on: r.on, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(CREATURE_WALK_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setCreatureWalk === 'function' ? d.setCreatureWalk(rec.was) : null;
    delete S[${JSON.stringify(CREATURE_WALK_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'owned matrix walks per frame (server-object roots walked by the creature walk; acDebug.setCreatureWalk().walks)',
    observe: `(async () => {
      ${FRAMES_JS}
      const d = (${AC_DEBUG}); if (!d || typeof d.setCreatureWalk !== 'function') throw new Error('observe: acDebug.setCreatureWalk is missing');
      d.setCreatureWalk();
      const start = f0();
      await frames(${CONTROL_FRAMES});
      return d.setCreatureWalk().walks / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * creature.offscreen.off: the A/B for perf-lab lead 2 (packages/renderer/src/dreamweave/perf/offscreenObjects.ts, `?offscreenobjects=`). It
 * ADDS work: with the switch on (the DreamWeave default) a server object whose bounding sphere is outside the frustum is hidden for the world
 * draw only, so its matrix walk, three's projectObject descent, the object batch's pre-draw walk and its DegradeLod update are skipped; the
 * row turns that off through `acDebug.setOffscreenObjects(false)`, so its delta is the candidate's saving. Nothing drawn changes either way
 * (the object is outside the view), so the flip is safe live. Apply remembers the override it found and revert puts it back (null hands the
 * switch back to the page). The control counts suppressed objects per frame (the report's `skipped`, reset by each read): above 0 on, 0 off.
 * A page with every server object in view, or opened with ?offscreenobjects=0, reads 0 in base and the row is refused as vacuous.
 */
const CREATURE_OFFSCREEN_NAME = 'creature.offscreen.off';

const creatureOffscreenOff: Ablation = {
  name: CREATURE_OFFSCREEN_NAME,
  addsWork: true,
  describe: 'draws every server object outside the frustum again (acDebug.setOffscreenObjects(false)) in place of hiding it for the world draw (dreamweave/perf/offscreenObjects.ts), so its matrix walk, the draw descent, the object batch walk and its DegradeLod update come back; the row\'s delta is what the offscreen-objects candidate saves; animation, hooks and everything outside the draw run either way',
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setOffscreenObjects !== 'function') throw new Error(${JSON.stringify(CREATURE_OFFSCREEN_NAME)} + ': acDebug.setOffscreenObjects is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(CREATURE_OFFSCREEN_NAME)}]) return { already: true, touched: [] };
    const cur = d.setOffscreenObjects();
    S[${JSON.stringify(CREATURE_OFFSCREEN_NAME)}] = { was: cur.override };
    const r = d.setOffscreenObjects(false);
    return { was: cur.override, wasOn: cur.on, on: r.on, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(CREATURE_OFFSCREEN_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setOffscreenObjects === 'function' ? d.setOffscreenObjects(rec.was) : null;
    delete S[${JSON.stringify(CREATURE_OFFSCREEN_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'server objects suppressed outside the frustum per frame (acDebug.setOffscreenObjects().skipped)',
    observe: `(async () => {
      ${FRAMES_JS}
      const d = (${AC_DEBUG}); if (!d || typeof d.setOffscreenObjects !== 'function') throw new Error('observe: acDebug.setOffscreenObjects is missing');
      d.setOffscreenObjects();
      const start = f0();
      await frames(${CONTROL_FRAMES});
      return d.setOffscreenObjects().skipped / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * objects.unreached.cull.off: the A/B for perf/indoor-unreached-hide (dreamweave/perf/unreachedCells.ts, `?unreachedobjects=`). It ADDS work: with the
 * switch on (the DreamWeave default) a dungeon server object standing in an env cell the portal flood from the camera's cell does not reach is hidden for
 * the world draw even though it is inside the frustum (the PVS-only dungeon draw keeps it), so its draw calls and the descent into it are skipped. The row
 * turns that off through `acDebug.setUnreachedObjects(false)`; its delta is the fix's saving. What is drawn does not change (the object is behind a wall), so
 * the flip is safe live. Apply remembers the override it found and revert puts it back. The control counts, per frame, the roots suppressed only because
 * their cell is unreached (`acDebug.setOffscreenObjects().unreached`, reset by each read): above 0 on, 0 off. A pose that sees no unreached object, or a
 * page outside a dungeon, reads 0 in base and the row is refused as vacuous.
 */
const UNREACHED_CULL_NAME = 'objects.unreached.cull.off';

const unreachedCullOff: Ablation = {
  name: UNREACHED_CULL_NAME,
  addsWork: true,
  describe: 'draws every dungeon server object of the PVS again (acDebug.setUnreachedObjects(false)) in place of hiding the ones in env cells the portal flood from the camera cell does not reach (dreamweave/perf/unreachedCells.ts), so the rooms behind a wall are submitted to the GPU as before',
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setUnreachedObjects !== 'function') throw new Error(${JSON.stringify(UNREACHED_CULL_NAME)} + ': acDebug.setUnreachedObjects is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(UNREACHED_CULL_NAME)}]) return { already: true, touched: [] };
    const cur = d.setUnreachedObjects();
    S[${JSON.stringify(UNREACHED_CULL_NAME)}] = { was: cur.override };
    const r = d.setUnreachedObjects(false);
    return { was: cur.override, wasOn: cur.on, on: r.on, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(UNREACHED_CULL_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setUnreachedObjects === 'function' ? d.setUnreachedObjects(rec.was) : null;
    delete S[${JSON.stringify(UNREACHED_CULL_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'server objects suppressed only because their env cell is unreached, per frame (acDebug.setOffscreenObjects().unreached)',
    observe: `(async () => {
      ${FRAMES_JS}
      const d = (${AC_DEBUG}); if (!d || typeof d.setOffscreenObjects !== 'function') throw new Error('observe: acDebug.setOffscreenObjects is missing');
      d.setOffscreenObjects();
      const start = f0();
      await frames(${CONTROL_FRAMES});
      return d.setOffscreenObjects().unreached / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * dungeoncells.flood.off: the A/B for perf/dungeon-cell-flood (dreamweave/perf/dungeonCellFlood.ts, `?dungeoncellflood=`). It ADDS work: with the switch on (the DreamWeave
 * default) the dungeon's streamed cell groups draw only when the portal flood from the camera's cell reaches them (plus the player's own cell), so the rooms behind a wall
 * and their baked furniture are not submitted; a cell the player's PVS lacks but the camera sees is drawn. The row turns the rule off through
 * `acDebug.setDungeonCellFlood(false)` (the draw falls back to the player cell's PVS), so its delta is the rule's saving. Apply remembers the override it found and revert
 * puts it back. The control counts the cell groups the rule hid or showed, per frame (the report's hiddenTotal + shownTotal): above 0 on, 0 off. A pose where every
 * streamed cell is reached, or a page outside a dungeon, reads 0 in base and the row is refused as vacuous.
 */
const DUNGEON_CELLS_FLOOD_NAME = 'dungeoncells.flood.off';

const dungeonCellsFloodOff: Ablation = {
  name: DUNGEON_CELLS_FLOOD_NAME,
  addsWork: true,
  describe: 'draws the dungeon cell groups of the player cell\'s PVS again (acDebug.setDungeonCellFlood(false)) in place of only the cells the portal flood from the camera cell reaches (dreamweave/perf/dungeonCellFlood.ts), so the rooms behind a wall and their baked furniture are submitted and depth-tested away again; the delta is the rule\'s saving',
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setDungeonCellFlood !== 'function') throw new Error(${JSON.stringify(DUNGEON_CELLS_FLOOD_NAME)} + ': acDebug.setDungeonCellFlood is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(DUNGEON_CELLS_FLOOD_NAME)}]) return { already: true, touched: [] };
    const cur = d.setDungeonCellFlood();
    S[${JSON.stringify(DUNGEON_CELLS_FLOOD_NAME)}] = { was: cur.override };
    const r = d.setDungeonCellFlood(false);
    return { was: cur.override, wasOn: cur.on, on: r.on, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(DUNGEON_CELLS_FLOOD_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setDungeonCellFlood === 'function' ? d.setDungeonCellFlood(rec.was) : null;
    delete S[${JSON.stringify(DUNGEON_CELLS_FLOOD_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'dungeon cell groups the flood rule hid or showed, per frame (acDebug.setDungeonCellFlood().hiddenTotal + shownTotal)',
    observe: `(async () => {
      ${FRAMES_JS}
      const d = (${AC_DEBUG}); if (!d || typeof d.setDungeonCellFlood !== 'function') throw new Error('observe: acDebug.setDungeonCellFlood is missing');
      const t = () => { const r = d.setDungeonCellFlood(); return r.hiddenTotal + r.shownTotal; };
      const before = t();
      const start = f0();
      await frames(${CONTROL_FRAMES});
      return (t() - before) / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * lod.fast.off: the A/B for perf-lab lead 4 (packages/renderer/src/dreamweave/perf/lodFast.ts, `?lodfast=`). It ADDS work: with the switch on
 * (the DreamWeave default) DegradeLod.updateParts tests each server object once per frame against the range of its distance over which none
 * of its parts can change degrade level, and evaluates the parts only when it left that range (or a degrade parameter changed); the row puts
 * the per-part loop back through `acDebug.setLodFast(false)`, so its delta (the lod phase) is the candidate's saving. Both paths give every
 * part the same level, so the flip is safe live. Apply remembers the override it found and revert puts it back. The control counts parts
 * the grouped path skipped per frame (the report's `skipped`, reset by each read): above 0 on, 0 off.
 */
const LOD_FAST_NAME = 'lod.fast.off';

const lodFastOff: Ablation = {
  name: LOD_FAST_NAME,
  addsWork: true,
  describe: 'puts DegradeLod.updateParts\' per-part loop back (acDebug.setLodFast(false)) in place of the per-object range test (dreamweave/perf/lodFast.ts), which evaluates an object\'s parts only when one of them could change degrade level; every part takes the same level either way, so the row\'s delta (the lod phase) is what the lod-fast candidate saves',
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setLodFast !== 'function') throw new Error(${JSON.stringify(LOD_FAST_NAME)} + ': acDebug.setLodFast is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(LOD_FAST_NAME)}]) return { already: true, touched: [] };
    const cur = d.setLodFast();
    S[${JSON.stringify(LOD_FAST_NAME)}] = { was: cur.override };
    const r = d.setLodFast(false);
    return { was: cur.override, wasOn: cur.on, on: r.on, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(LOD_FAST_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setLodFast === 'function' ? d.setLodFast(rec.was) : null;
    delete S[${JSON.stringify(LOD_FAST_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'degrade parts the grouped path left alone per frame (acDebug.setLodFast().skipped)',
    observe: `(async () => {
      ${FRAMES_JS}
      const d = (${AC_DEBUG}); if (!d || typeof d.setLodFast !== 'function') throw new Error('observe: acDebug.setLodFast is missing');
      d.setLodFast();
      const start = f0();
      await frames(${CONTROL_FRAMES});
      return d.setLodFast().skipped / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * anim.lod.off: the A/B for perf-lab candidate anim-lod (packages/renderer/src/dreamweave/perf/animLod.ts, `?animlod=<metres>`, default 80 in DreamWeave). It
 * ADDS work: with the lever on, a creature that is not engaged and is farther than the lever from the player holds its pose (no sequence step, no part
 * matrix recompose; its body still updates), and so does a looping DAT static; the row turns the lever off through `acDebug.setAnimLod(0)`, so its delta
 * is what the candidate saves at the lever the page was opened with (the base arm; `--param animlod=40` opens the page with another lever). Nothing
 * outside the lever's distance changes, but a held pose is a visible trade, so the saving is a number for the owner to weigh, not a free win. Apply
 * records the base period's distance census (creatures and statics by distance bucket, how many are frozen, engaged, past the 96 m activity gate), so
 * the run says how much of the crowd the lever could ever reach. Apply remembers the override it found and revert puts it back. The control reads the
 * frame gauge of frozen creatures plus frozen statics: above 0 on, 0 off. A scene with nothing past the lever, or a page opened with ?animlod=0,
 * reads 0 in base and the row is refused as vacuous.
 */
const ANIM_LOD_NAME = 'anim.lod.off';

const animLodOff: Ablation = {
  name: ANIM_LOD_NAME,
  addsWork: true,
  describe: 'sets the animation LOD lever to 0 (acDebug.setAnimLod(0)): creatures and looping statics past the lever (80 m by default, dreamweave/perf/animLod.ts) animate and recompose their part matrices again; the row\'s delta is what the anim-lod candidate saves at the page\'s lever; the distance census of the base period is recorded in apply',
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setAnimLod !== 'function') throw new Error(${JSON.stringify(ANIM_LOD_NAME)} + ': acDebug.setAnimLod is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(ANIM_LOD_NAME)}]) return { already: true, touched: [] };
    const cur = d.setAnimLod();
    const edges = [20, 40, 60, 80, 96, 120, 200, 1e9];
    const bucket = (x) => edges.findIndex((e) => x <= e);
    const hist = () => edges.map(() => 0);
    let census = null;
    try {
      const c = typeof d.animLodCensus === 'function' ? d.animLodCensus() : null;
      if (c) {
        const cr = hist(), crFrozen = hist(), crEngaged = hist(), st = hist(), stFrozen = hist();
        for (const o of c.creatures) { const b = bucket(o.d); cr[b]++; if (o.frozen) crFrozen[b]++; if (o.engaged) crEngaged[b]++; }
        for (const o of c.statics) { const b = bucket(o.d); st[b]++; if (o.frozen) stFrozen[b]++; }
        const sorted = c.creatures.map((o) => +o.d.toFixed(1)).sort((a, b) => a - b);
        census = { edges, creatures: cr, creaturesFrozen: crFrozen, creaturesEngagedOrHeld: crEngaged, statics: st, staticsFrozen: stFrozen, creatureDistances: sorted, staticSetups: [...new Set(c.statics.map((o) => '0x' + o.setupId.toString(16)))] };
      }
    } catch (e) { census = { error: String(e) }; }
    S[${JSON.stringify(ANIM_LOD_NAME)}] = { was: cur.override };
    const r = d.setAnimLod(0);
    return { was: cur.override, lever: cur.lever, frozenBefore: cur.frozen, animatedBefore: cur.animated, now: r.lever, census, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(ANIM_LOD_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setAnimLod === 'function' ? d.setAnimLod(rec.was) : null;
    delete S[${JSON.stringify(ANIM_LOD_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'creatures plus looping statics held at their pose by the animation LOD, last frame\'s gauge (acDebug.setAnimLod().frozen)',
    observe: `(async () => {
      ${FRAMES_JS}
      const d = (${AC_DEBUG}); if (!d || typeof d.setAnimLod !== 'function') throw new Error('observe: acDebug.setAnimLod is missing');
      await frames(${CONTROL_FRAMES});
      return d.setAnimLod().frozen;
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * particles.cull.off and particles.freeze.off: the A/Bs for the particle cull (packages/renderer/src/dreamweave/perf/particleCull.ts), one row per switch. Both ADD work: with
 * the switch on (the DreamWeave default) the candidate saves, and the row puts the old behaviour back through acDebug, so its delta is the candidate's saving.
 *  - particles.cull.off (`?particlecull=`, acDebug.setParticleCull): every emitter mesh is frustum-culled against the sphere of its own instances at draw time; off, every emitter
 *    draw is submitted every frame again. The control counts meshes given a draw-time sphere per frame (the report's `bounded`): above 0 on, 0 off. Reads 0 in base and is refused as
 *    vacuous when no emitter has an instance to draw.
 *  - particles.freeze.off (`?particlefreeze=`, acDebug.setParticleViewFreeze): an outdoor emitter whose parent's 24 m land cell is outside the camera frustum takes retail's frozen
 *    path (CPhysicsObj::ShouldDrawParticles @ 0050fe60 + CLandCell::IsInView @ 00532cb0): no particle update, no instance write, no draw; off, it updates and writes as before. The
 *    control counts emitter updates that took the frozen path for the view per frame (`frozenView`): above 0 on, 0 off. It reads 0 in base and is refused as vacuous when every
 *    emitter's cell is in view (a pose facing the crowd): run it with the emitters behind the camera.
 * Both flips are safe live: no scene graph is rebuilt, a frozen emitter resumes where it stopped, and the apply remembers the override it found (revert puts it back).
 */
function particleLeverOff(name: string, setter: 'setParticleCull' | 'setParticleViewFreeze', stat: 'bounded' | 'frozenView', describe: string, quantity: string): Ablation {
  const N = JSON.stringify(name);
  return {
    name,
    addsWork: true,
    describe,
    apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.${setter} !== 'function') throw new Error(${N} + ': acDebug.${setter} is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${N}]) return { already: true, touched: [] };
    const cur = d.${setter}();
    S[${N}] = { was: cur.override };
    const r = d.${setter}(false);
    return { was: cur.override, wasOn: cur.on, on: r.on, touched: [] };
  })()`,
    revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${N}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.${setter} === 'function' ? d.${setter}(rec.was) : null;
    delete S[${N}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
    control: {
      quantity,
      observe: `(async () => {
      ${FRAMES_JS}
      const d = (${AC_DEBUG}); if (!d || typeof d.${setter} !== 'function') throw new Error('observe: acDebug.${setter} is missing');
      d.${setter}();
      const start = f0();
      await frames(${CONTROL_FRAMES});
      return d.${setter}().${stat} / ran(start);
    })()`,
      expect: { kind: 'zero' },
    },
  };
}

const particlesCullOff = particleLeverOff('particles.cull.off', 'setParticleCull', 'bounded',
  'submits every emitter draw every frame again (acDebug.setParticleCull(false)): the instanced meshes of the particle emitters lose their draw-time sphere and frustumCulled goes back to false (dreamweave/perf/particleCull.ts), so the renderer no longer skips the draws of emitters outside the camera; nothing drawn changes; the row\'s delta is what the draw-time cull saves',
  'emitter meshes given a draw-time sphere per frame (acDebug.setParticleCull().bounded)');
const particlesFreezeOff = particleLeverOff('particles.freeze.off', 'setParticleViewFreeze', 'frozenView',
  'turns retail\'s in-view freeze of outdoor emitters off (acDebug.setParticleViewFreeze(false)): an emitter whose parent\'s land cell is outside the camera frustum updates, simulates and writes its instances again instead of taking the frozen path (CPhysicsObj::ShouldDrawParticles @ 0050fe60, CLandCell::IsInView @ 00532cb0); nothing in view changes; the row\'s delta is what the freeze saves, and it needs emitters behind the camera (a facing-the-crowd pose reads 0 and is refused as vacuous)',
  'emitter updates that took the frozen path because their cell was out of view, per frame (acDebug.setParticleViewFreeze().frozenView)');

/**
 * cutout.batch.off: the A/B for perf-lab candidate cutout-batch (packages/renderer/src/dreamweave/perf/cutoutBatch.ts, `?cutoutbatch=`). It ADDS
 * work: with the switch on (the DreamWeave default) server-object parts in retail's clip list (and opaque map-less parts) draw through one
 * BatchedMesh per shared material, while the Enhanced cut-out edges (alpha-to-coverage, ONE / ZERO) make that draw order-independent; the row
 * puts every such part back on its own draw through `acDebug.setCutoutBatch(false)`, so its delta is the candidate's saving. Each part draws
 * the same pixels either way (exact depth ties excepted), so the flip is safe live; it takes effect on the next drawn frame. Apply remembers
 * the override it found and revert puts it back (null hands the switch back to the page). The control counts clip and plain parts a batch
 * drew per frame (`instances / frames`, reset by each read): above 0 on, 0 off. A Classic page (no cut-out edges: neither kind batches), a
 * page with no batched part in view, or one opened with ?cutoutbatch=0 (nothing wired) reads 0 in base and the row is refused as vacuous.
 * Apply also returns the base period's split (`base`: clip vs plain instances, the clip-drawing frame fraction and the guard / latch
 * counters), recorded in the run's context.apply.
 */
const CUTOUT_BATCH_NAME = 'cutout.batch.off';

const cutoutBatchOff: Ablation = {
  name: CUTOUT_BATCH_NAME,
  addsWork: true,
  describe: 'draws every server-object clip-list part (and opaque map-less part) on its own again (acDebug.setCutoutBatch(false)) in place of one BatchedMesh per shared material (dreamweave/perf/cutoutBatch.ts), which the Enhanced cut-out edges make order-independent; the pixels are the same, so the row\'s delta is what the cut-out batch saves in per-draw submission',
  apply: `(() => {
    const d = (${AC_DEBUG}); if (!d || typeof d.setCutoutBatch !== 'function') throw new Error(${JSON.stringify(CUTOUT_BATCH_NAME)} + ': acDebug.setCutoutBatch is missing (renamed, or the page predates the candidate)');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(CUTOUT_BATCH_NAME)}]) return { already: true, touched: [] };
    const cur = d.setCutoutBatch();
    S[${JSON.stringify(CUTOUT_BATCH_NAME)}] = { was: cur.override };
    const r = d.setCutoutBatch(false);
    // The base period's split (counters since the last read: the base control slices): which kind drew, how often the clip classes drew,
    // and why they did not (gate, latch, the walk or foreign order guard), so a live run records it in context.apply.
    const st = cur.stats || null;
    const base = { frames: cur.frames, clipInstances: cur.clipInstances, plainInstances: cur.plainInstances, clipDrawingFraction: cur.clipDrawingFraction, exact: cur.exact,
      stats: st && { clipClasses: st.clipClasses, clipBatchedVisible: st.clipBatchedVisible, plainClasses: st.plainClasses, plainBatchedVisible: st.plainBatchedVisible,
        clipConflictFrames: st.clipConflictFrames, clipForeignConflictFrames: st.clipForeignConflictFrames, clipInexactDraws: st.clipInexactDraws, clipLatched: st.clipLatched, tracked: st.tracked, foreign: st.foreign ?? null, characterParts: st.characterParts ?? null, characterAfter: st.characterAfter ?? null } };
    return { was: cur.override, wasOn: cur.on, on: r.on, wired: r.wired, base, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(CUTOUT_BATCH_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    const d = (${AC_DEBUG}); const r = d && typeof d.setCutoutBatch === 'function' ? d.setCutoutBatch(rec.was) : null;
    delete S[${JSON.stringify(CUTOUT_BATCH_NAME)}];
    return { restored: !!r && r.override === rec.was, replacedByGame: false, gameOwned: [] };
  })()`,
  control: {
    quantity: 'parts a cut-out batch drew per frame, clip-list and plain (acDebug.setCutoutBatch().instances / frames)',
    observe: `(async () => {
      ${FRAMES_JS}
      const d = (${AC_DEBUG}); if (!d || typeof d.setCutoutBatch !== 'function') throw new Error('observe: acDebug.setCutoutBatch is missing');
      d.setCutoutBatch();
      const start = f0();
      await frames(${CONTROL_FRAMES});
      const r = d.setCutoutBatch();
      return (r.instances ?? r.clipInstances) / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

// ---------------------------------------------------------------------------------------------------------------------
// Shadow-pass cost split (branch perf-lab/shadow-rows). One contiguous block: shadows.off prices the whole caster pass, these rows split it.
//
// The CASTER rows (cascade and class) skip single draws INSIDE the pass: while three's `shadowMap.render` is on the stack, `renderer.renderBufferDirect` is wrapped for
// that call only, and a draw the row names is dropped before it reaches the GL. Everything else about the pass runs as shipped (the clears, the render-target switch,
// three's own per-object work: the frustum test, the depth-material lookup). So a row's delta is the GPU (and renderBufferDirect) cost of those draws, not the JS of
// walking past them, and the scene is never written: a creature spawned mid-slice is classified at its first draw, which a `castShadow` flip could not promise.
// The pass is called once per cascade with that cascade's private light (`dwShadow.near`, `dwShadow.far`, shadows/pass.ts), so the light's name says which map.
// The far cascade renders on every SH_FAR_EVERY (4) frames only, so a far row's control observes over three times CONTROL_FRAMES.

/** Page expression: `() => (obj) => class`. A shadow draw's class by what it hangs under: the local player's model, a remote server object's root, or the top-level pool/group name. */
const SHADOW_CLASSIFIER_JS = `() => {
    const ac = window.__ac; const scene = ac.sceneManager.scene; const player = ac.playerModel || null; const roots = new Set();
    const som = ac.serverObjectManager;
    if (som) { const me = som.localPlayerGuid; for (const o of som.getAllObjects().values()) if (o && o.mesh && o.guid !== me) roots.add(o.mesh); }
    return (obj) => {
      for (let n = obj; n; n = n.parent) {
        if (n === player) return 'player';
        if (roots.has(n)) return 'objects';
        if (n.parent === scene) {
          const nm = typeof n.name === 'string' ? n.name : '';
          if (nm.indexOf('sceneryinst_') === 0) return 'scenery';
          if (nm.indexOf('staticinst_') === 0) return 'statics';
          if (nm.indexOf('bldginst_') === 0) return 'buildings';
          if (nm.indexOf('server_') === 0) return 'objects';
          return 'other';
        }
      }
      return 'other';
    };
  }`;

/** The cascade a `shadowMap.render` call is for, from its light's name (shadows/pass.ts names them dwShadow.near and dwShadow.far); '' when it cannot be told. */
const SHADOW_CASCADE_JS = `(lights) => { const nm = lights && lights[0] && lights[0].name; return typeof nm === 'string' && nm.indexOf('dwShadow.') === 0 ? nm.slice(9) : ''; }`;

/**
 * Page expression `(scene, renderer) => IUniform | null`: the shared `dwShOn` uniform object of the shadow receiver (shadows/receiver.ts). Every Enhanced program that carries the
 * receiver holds the SAME object (gfx/shaderRegistry.ts: `Object.assign(shader.uniforms, step.uniforms)`), and three keeps a program's uniforms on `renderer.properties`.
 */
const SHADOW_RECEIVER_FIND_JS = `(scene, r) => {
    if (!r || !r.properties || typeof r.properties.has !== 'function') return null;
    let found = null;
    scene.traverse((o) => {
      if (found || !o.isMesh || !o.material) return;
      for (const m of (Array.isArray(o.material) ? o.material : [o.material])) {
        if (!m || !r.properties.has(m)) continue;
        const p = r.properties.get(m); const u = p && p.uniforms && p.uniforms.dwShOn;
        if (u && typeof u === 'object') { found = u; return; }
      }
    });
    return found;
  }`;

/**
 * The per-draw tally every caster row's stub keeps (rec.tally, answered by revert as `tally`): for each cascade and caster class the draws the pass ATTEMPTED (the stub runs
 * before a row drops anything, so a dropping row still counts what the pass would have submitted), the instances they carry (InstancedMesh.count; 1 for a plain mesh), the
 * triangles those submit (index or position count over the draw range and group, / 3, times instances: what three adds to renderer.info.render.triangles), the draws whose
 * depth material is alpha-tested (`clip`), and the number of times the depth material (`matSw`) and the geometry (`geoSw`) changed from one draw to the next, and the distinct depth materials (`matN`) and distinct map textures (`mapN`) the pass used (matSw against matN is how much sorting by material could save). Counts are
 * context, never cost: they say what the pass hands the GPU, not what it costs.
 */
const SHADOW_TALLY_JS = `(T, cascade, cls, cam, geo, mat, obj, grp, lastMat, lastGeo, seen) => {
    const e = T.by[cascade + '|' + cls] || (T.by[cascade + '|' + cls] = { d: 0, i: 0, t: 0, clip: 0, matSw: 0, geoSw: 0, matN: 0, mapN: 0 });
    const inst = obj && obj.isInstancedMesh ? obj.count : 1;
    const total = geo.index ? geo.index.count : (geo.attributes && geo.attributes.position ? geo.attributes.position.count : 0);
    const dr = geo.drawRange; let s = dr ? dr.start : 0, en = dr ? Math.min(total, dr.start + dr.count) : total;
    if (grp) { s = Math.max(s, grp.start); en = Math.min(en, grp.start + grp.count); }
    e.d++; e.i += inst; e.t += Math.max(0, en - s) / 3 * inst;
    if (mat && mat.alphaTest > 0) e.clip++;
    if (mat !== lastMat) e.matSw++;
    if (geo !== lastGeo) e.geoSw++;
    if (mat && !seen[cascade + '|' + cls + '|m' + mat.id]) { seen[cascade + '|' + cls + '|m' + mat.id] = 1; e.matN++; }
    if (mat && mat.map && !seen[cascade + '|' + cls + '|t' + mat.map.id]) { seen[cascade + '|' + cls + '|t' + mat.map.id] = 1; e.mapN++; }
  }`;

/**
 * The stub a caster row puts on shadowMap.render: wraps renderer.renderBufferDirect for the duration of ONE pass call, runs the real pass, and takes the wrap off again in a
 * finally (put back as it found it: own or inherited). `bodyJs` runs before each draw with `cam, sc, geo, mat, obj, grp`, `cascade` (near, far, or ''), `classify`, `r` and `rec`
 * in scope, and `nth` (this draw's index within the pass call, 0 for the first); it may `return;` to drop the draw (count it in rec.swallowed). `rec` is the apply record the closure holds, so a stub that outlives its revert still has its original.
 */
function shadowFilterStub(bodyJs: string): string {
  return `function () {
    const r = window.__ac.sceneManager.renderer; const cascade = (${SHADOW_CASCADE_JS})(arguments[0]); const classify = (${SHADOW_CLASSIFIER_JS})();
    const ownR = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const origR = r.renderBufferDirect;
    let calls = 0; let lastMat = null, lastGeo = null; const T = rec.tally; const seen = Object.create(null);
    if (T) T.passes[cascade] = (T.passes[cascade] || 0) + 1;
    r.renderBufferDirect = function (cam, sc, geo, mat, obj, grp) {
      const nth = calls++;
      if (T) { try { (${SHADOW_TALLY_JS})(T, cascade, classify(obj), cam, geo, mat, obj, grp, lastMat, lastGeo, seen); } catch (e) { T.errors = (T.errors || 0) + 1; } lastMat = mat; lastGeo = geo; }
      ${bodyJs}
      return origR.apply(this, arguments);
    };
    try { return rec.fn.apply(this, arguments); }
    finally { if (ownR) r.renderBufferDirect = origR; else delete r.renderBufferDirect; }
  }`;
}

/**
 * A control observer for the caster rows: `countJs` runs for every draw made while shadowMap.render is on the stack (`cascade`, `classify`, `r`, `inShadow` in scope, `n` and `d` to
 * bump) and `returnJs` is the quantity. The observer wraps OUTSIDE the row's stub (it is installed by the control, after apply), so a draw the stub drops never reaches it: the
 * quantity is what really reached the GL. `frameMul` stretches the observation (the far cascade renders on every 4th frame only). `viewport` also tracks the last state.viewport.
 */
function shadowPassObserve(countJs: string, returnJs: string, opts: { frameMul?: number; viewport?: boolean } = {}): string {
  const frames = opts.frameMul && opts.frameMul > 1 ? `${CONTROL_FRAMES} * ${opts.frameMul}` : `${CONTROL_FRAMES}`;
  return `(async () => {
    ${FRAMES_JS}
    const r = window.__ac.sceneManager.renderer; const sm = r.shadowMap;
    if (!sm || typeof sm.render !== 'function') throw new Error('observe: renderer.shadowMap.render is missing');
    const ownSm = Object.prototype.hasOwnProperty.call(sm, 'render'); const origSm = sm.render;
    const ownR = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const origR = r.renderBufferDirect;
    const st = r.state; const ownVp = !!st && Object.prototype.hasOwnProperty.call(st, 'viewport'); const origVp = st ? st.viewport : null; let vp = null;
    let inShadow = 0, n = 0, d = 0, cascade = '', classify = null;
    sm.render = function (lights) { inShadow++; cascade = (${SHADOW_CASCADE_JS})(lights); classify = (${SHADOW_CLASSIFIER_JS})(); try { return origSm.apply(this, arguments); } finally { inShadow--; } };
    r.renderBufferDirect = function (cam, sc, geo, mat, obj, grp) { if (inShadow) { d++; ${countJs} } return origR.apply(this, arguments); };
    ${opts.viewport ? 'if (st && typeof origVp === \'function\') st.viewport = function (v) { vp = v; return origVp.apply(this, arguments); };' : ''}
    const start = f0();
    try { await frames(${frames}); } finally {
      if (ownSm) sm.render = origSm; else delete sm.render;
      if (ownR) r.renderBufferDirect = origR; else delete r.renderBufferDirect;
      ${opts.viewport ? 'if (st && typeof origVp === \'function\') { if (ownVp) st.viewport = origVp; else delete st.viewport; }' : ''}
    }
    return ${returnJs};
  })()`;
}

/** The census every caster row's apply reports (info.census): castShadow meshes by class, and how many terrain pool meshes cast (none should: terrain is kind 'landscape'). */
const SHADOW_CENSUS_JS = `{
    const classify = (${SHADOW_CLASSIFIER_JS})(); const cen = {}; let terrain = 0; const terr = new Set((${TERRAIN_ROOTS_JS})());
    ${SCENE}.traverse((o) => { if (o.isMesh && o.castShadow === true) { const c = classify(o); cen[c] = (cen[c] || 0) + 1; if (terr.has(o)) terrain++; } });
    info.census = { casters: cen, terrainCasting: terrain };
  }`;

/** One caster row: a stub on shadowMap.render that drops (or alters) the draws `bodyJs` names. */
function shadowCasterRow(o: { name: string; describe: string; bodyJs: string; quantity: string; countJs: string; returnJs?: string; frameMul?: number; viewport?: boolean; expect?: ControlExpect; extraApply?: string; extraRevert?: string }): Ablation {
  return {
    name: o.name,
    describe: o.describe,
    apply: stubApply(o.name, SHADOW_MAP, 'render', shadowFilterStub(o.bodyJs), `${SHADOW_CENSUS_JS}\n    rec.mats = new Map(); rec.tally = { passes: {}, by: {}, errors: 0 }; ${o.extraApply ?? ''}`),
    revert: stubRevert(o.name, SHADOW_MAP, 'render', o.extraRevert ?? ''),
    control: { quantity: o.quantity, observe: shadowPassObserve(o.countJs, o.returnJs ?? 'n / ran(start)', { frameMul: o.frameMul, viewport: o.viewport }), expect: o.expect ?? { kind: 'zero' } },
  };
}

const SHADOW_ROW_NOTE = 'drops the draws inside the pass (the clears, the render-target switch and three\'s per-object JS still run); the maps keep being cleared and then hold nothing of the dropped draws, so the image changes (an ablation, not a candidate); the control counts the shadow-pass draws that really reached the GL, per frame; refused as vacuous when no pass runs in the base slices (night, sealed interior, a preset without shadows)';

const shadowCascadeRow = (cascade: 'near' | 'far'): Ablation => shadowCasterRow({
  name: `shadows.${cascade}.off`,
  describe: `skips every caster draw of the ${cascade} cascade (${cascade === 'near' ? '2048 map, view depth 0 to 18 m, rendered every frame' : '1024 map, view depth 16 to 120 m, rendered every 4th frame, characters excluded'}); the other cascade is untouched and ${SHADOW_ROW_NOTE}${cascade === 'far' ? '; the far cascade draws on 1 frame in 4, so the control observes 3x CONTROL_FRAMES frames, and GPU time per frame is a median that hides it: read the mean GPU line' : ''}`,
  bodyJs: `if (cascade === '${cascade}') { rec.swallowed++; return; }`,
  quantity: `${cascade}-cascade shadow caster draws per frame that reached the GL`,
  countJs: `if (cascade === '${cascade}') n++;`,
  frameMul: cascade === 'far' ? 3 : undefined,
});

type ShadowClass = 'objects' | 'player' | 'scenery' | 'statics' | 'buildings' | 'other';
const SHADOW_CLASS_WHAT: Record<ShadowClass, string> = {
  objects: 'remote server objects (creatures and NPCs, corpses, doors, items on the ground and the parts they hold: everything under a ServerObjectManager root except the local player)',
  player: 'the local player\'s own model (about 63 part meshes, near cascade only)',
  scenery: 'the pooled landscape scenery (sceneryinst_*: trees, rocks, plants; instanced, so one draw per pool mesh and cascade)',
  statics: 'the pooled landblock statics (staticinst_*: wells, carts, signs; instanced pool meshes)',
  buildings: 'the pooled building exteriors (bldginst_*)',
  other: 'every caster that is none of the above (interior cell objects, the building fallbacks, doorway-held parts, anything top-level the other classes do not name)',
};
const shadowClassRow = (cls: ShadowClass): Ablation => shadowCasterRow({
  name: `shadows.casters.${cls}.off`,
  describe: `drops the shadow-pass draws of ${SHADOW_CLASS_WHAT[cls]}, in both cascades; the classes partition the casters (objects, player, scenery, statics, buildings, other), so the six deltas should sum to about shadows.off minus the pass's fixed cost (clears, target switch); ${SHADOW_ROW_NOTE}. Terrain is not a class: it never casts (kind 'landscape', shadows/casters.ts casterClassOf), and every caster row's apply info carries census.terrainCasting to prove it on the page`,
  bodyJs: `if (classify(obj) === '${cls}') { rec.swallowed++; return; }`,
  quantity: `${cls} shadow caster draws per frame that reached the GL`,
  countJs: `if (classify(obj) === '${cls}') n++;`,
});

/**
 * shadows.fill.off: every caster draw still runs (vertex work, state, the draw call, the clears) but into a 1x1 viewport, so no fragment is shaded or written. What it removes is
 * fill (map resolution x overdraw, the alpha-test texture reads, the colour and depth writes); what stays is the per-draw cost. The control reads the shadow-pass viewport area
 * (the last state.viewport three set, or this row's) at every draw.
 */
const shadowFillOff = shadowCasterRow({
  name: 'shadows.fill.off',
  describe: 'keeps every shadow caster draw but sets the viewport to 1x1 texel before each one (renderer.state.viewport), so the rasteriser has nothing to shade: removes the fill cost (map texels x overdraw, alpha-test texture reads, colour and depth writes) and keeps the per-draw cost (vertex work, state changes, the draw call) and the clears; the maps then hold nothing, so the image changes (an ablation); if this row recovers little of shadows.off the shadow cost is per draw, not per pixel; the control reads the viewport area three/this row set, per caster draw (2048x2048 and 1024x1024 in base, 1 here); refused as vacuous when no pass runs',
  bodyJs: `r.state.viewport({ x: 0, y: 0, z: 1, w: 1 });`,
  quantity: 'mean shadow-pass viewport area (texels) per caster draw',
  countJs: 'if (vp) n += vp.z * vp.w;',
  returnJs: 'd ? n / d : 0',
  viewport: true,
  expect: { kind: 'dropBy', frac: 0.99 },
});

/**
 * shadows.colorwrite.off: the depth materials three draws casters with (MeshDepthMaterial and its alpha-test clones) get colorWrite false. The shadow map is a WebGLRenderTarget
 * WITH a colour attachment (three allocates one for every render target) next to its depth texture, MeshDepthMaterial's fragment shader writes a colour into it, and the receiver
 * only ever samples the depth texture (pass.ts writeUniforms: `map.depthTexture`), so the colour is never read: this row is pixel-identical by construction.
 */
const shadowColorWriteOff = shadowCasterRow({
  name: 'shadows.colorwrite.off',
  describe: 'turns colour writes off on the depth materials three draws shadow casters with (MeshDepthMaterial and its per-material alpha-test clones: colorWrite false, a GL colour mask, no recompile): the shadow maps carry a colour attachment next to the depth texture and the receiver samples only the depth texture (pass.ts writeUniforms), so the image is IDENTICAL; every other draw runs; revert puts back each material\'s own colorWrite; the control counts shadow draws made with colour writes on (all in base, none applied); refused as vacuous when no pass runs',
  bodyJs: `if (mat && mat.isMeshDepthMaterial) { if (!rec.mats.has(mat)) rec.mats.set(mat, mat.colorWrite); if (mat.colorWrite !== false) { mat.colorWrite = false; rec.swallowed++; } }`,
  quantity: 'shadow caster draws per frame made with colour writes on',
  countJs: 'if (!mat || mat.colorWrite !== false) n++;',
  extraRevert: 'for (const [m, v] of rec.mats) m.colorWrite = v; rec.mats.clear();',
});

/**
 * shadows.receive.off: the receiver stops sampling the maps for the world draw. `dwShOn` is a uniform tested by an ordinary `if` in the fragment shader (receiver.ts
 * SHADOWS_FRAGMENT_LIGHT), so forcing it to 0 recompiles nothing: the shared uniform object gets a value accessor that reads 0 and swallows the pass's writes. Every
 * program shares that one object (shaderRegistry.ts), found through renderer.properties.
 */
const SHADOW_RECEIVE_NAME = 'shadows.receive.off';
const shadowReceiveOff: Ablation = {
  name: SHADOW_RECEIVE_NAME,
  describe: 'forces the receiver\'s dwShOn uniform to 0 for the world draw (an accessor on the shared uniform object that reads 0 and swallows the pass\'s writes; the receiver tests it with a plain `if`, so no program recompiles): the caster pass still runs and the maps are still drawn, but no fragment samples them (4 hardware-compare taps per cascade per lit fragment): prices the RECEIVER side on the GPU; the image has no shadows (an ablation); revert puts the data property back; the control counts world-pass draws made while the receiver is armed; refused as vacuous when the pass is off (the uniform reads 0 anyway) and answers 0 for the page with no receiver program',
  apply: `(() => {
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(SHADOW_RECEIVE_NAME)}]) return { already: true, touched: [] };
    const r = window.__ac.sceneManager.renderer; const u = (${SHADOW_RECEIVER_FIND_JS})(${SCENE}, r);
    const rec = S[${JSON.stringify(SHADOW_RECEIVE_NAME)}] = { u, was: null, swallowed: 0 };
    if (!u) return { found: false, touched: [] };
    rec.was = Object.getOwnPropertyDescriptor(u, 'value');
    Object.defineProperty(u, 'value', { get() { rec.swallowed++; return 0; }, set(v) { /* the pass's write is dropped: the receiver stays disarmed */ }, configurable: true, enumerable: true });
    return { found: true, wasValue: rec.was && 'value' in rec.was ? rec.was.value : null, touched: [] };
  })()`,
  revert: `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(SHADOW_RECEIVE_NAME)}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    let replaced = false;
    if (rec.u) {
      const d = Object.getOwnPropertyDescriptor(rec.u, 'value');
      if (d && typeof d.get === 'function' && !('value' in d)) Object.defineProperty(rec.u, 'value', { value: 0, writable: true, configurable: true, enumerable: true });
      else replaced = true;
    }
    delete S[${JSON.stringify(SHADOW_RECEIVE_NAME)}]; return { restored: !replaced, replacedByGame: replaced, swallowed: rec.swallowed, mergedKeys: 0, gameOwned: [] };
  })()`,
  control: {
    quantity: 'world-pass draws per frame made while the shadow receiver is armed (dwShOn reads 1)',
    observe: `(async () => {
      ${FRAMES_JS}
      const r = window.__ac.sceneManager.renderer; const sm = r.shadowMap;
      const u = (${SHADOW_RECEIVER_FIND_JS})(${SCENE}, r); if (!u) return 0;
      const ownR = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const origR = r.renderBufferDirect;
      const ownSm = !!sm && Object.prototype.hasOwnProperty.call(sm, 'render'); const origSm = sm ? sm.render : null;
      let inShadow = 0, n = 0;
      if (sm && typeof origSm === 'function') sm.render = function () { inShadow++; try { return origSm.apply(this, arguments); } finally { inShadow--; } };
      r.renderBufferDirect = function () { if (!inShadow && u.value > 0.5) n++; return origR.apply(this, arguments); };
      const start = f0();
      try { await frames(${CONTROL_FRAMES}); } finally {
        if (sm && typeof origSm === 'function') { if (ownSm) sm.render = origSm; else delete sm.render; }
        if (ownR) r.renderBufferDirect = origR; else delete r.renderBufferDirect;
      }
      return n / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * shadows.keepone: every caster draw of each cascade's pass is dropped except the FIRST one (nth 0), so each cascade still does its clears, its target switch and one draw. It
 * separates a cost that scales with the draw count from one the pass pays once whenever any draw lands in the map (or that the GPU timer pays once because work arrived early): next
 * to shadows.near.off (no draw at all) and shadows.off (no pass), per-draw cost predicts keepone about equal to near.off, and a fixed or timer-attribution cost predicts keepone about
 * equal to base. Read the gpu split line beside it: it says where the time sits (shadow span, or the idle gap).
 */
const shadowKeepOne = shadowCasterRow({
  name: 'shadows.keepone',
  describe: `keeps only the first caster draw of each shadow cascade pass (the cascade's clears and render-target switch still run) and drops every other: tells a per-draw cost from a fixed cost of having any draw in the map, or of the GPU timer starting early; ${SHADOW_ROW_NOTE}`,
  bodyJs: `if (nth > 0) { rec.swallowed++; return; }`,
  quantity: 'shadow caster draws per frame that reached the GL',
  countJs: 'n++;',
  expect: { kind: 'dropBy', frac: 0.9 },
});

/**
 * The scenery split by cascade and the state-class split, to find out which draws carry the cost (the live run found it neither in fill nor in colour writes, and not in the
 * objects). `scenery.near.off` / `scenery.far.off` split the pooled scenery draws by cascade; `clip.off` drops every draw whose depth material is alpha-tested (foliage and
 * fences: a texture bind, a per-draw alphaTest write and a program variant each) and `opaque.off` every other draw, whatever its class. If the clip draws carry the cost
 * with fewer draws than the opaque ones, per-draw alpha-test state is the lever, not the instance count.
 */
const shadowSceneryCascadeRow = (cascade: 'near' | 'far'): Ablation => shadowCasterRow({
  name: `shadows.casters.scenery.${cascade}.off`,
  describe: `drops the pooled scenery (sceneryinst_*) draws of the ${cascade} cascade only; ${SHADOW_ROW_NOTE}${cascade === 'far' ? '; the far cascade draws on 1 frame in 4, so the control observes 3x CONTROL_FRAMES frames and GPU time per frame is best read as the mean' : ''}`,
  bodyJs: `if (cascade === '${cascade}' && classify(obj) === 'scenery') { rec.swallowed++; return; }`,
  quantity: `${cascade}-cascade scenery shadow caster draws per frame that reached the GL`,
  countJs: `if (cascade === '${cascade}' && classify(obj) === 'scenery') n++;`,
  frameMul: cascade === 'far' ? 3 : undefined,
});
const shadowClipRow = (clip: boolean): Ablation => shadowCasterRow({
  name: clip ? 'shadows.casters.clip.off' : 'shadows.casters.opaque.off',
  describe: `drops the shadow-pass draws whose depth material ${clip ? 'IS' : 'is NOT'} alpha-tested (alphaTest above 0 on the material three draws with: the clip-map casters, foliage and fences${clip ? '' : '; every other caster, characters and solid objects included'}), in both cascades, whatever the class; ${SHADOW_ROW_NOTE}`,
  bodyJs: `if (${clip ? '' : '!'}(mat && mat.alphaTest > 0)) { rec.swallowed++; return; }`,
  quantity: `${clip ? 'alpha-tested' : 'opaque'} shadow caster draws per frame that reached the GL`,
  countJs: `if (${clip ? '' : '!'}(mat && mat.alphaTest > 0)) n++;`,
});

const SHADOW_ROWS: readonly Ablation[] = [
  shadowCascadeRow('near'),
  shadowCascadeRow('far'),
  shadowClassRow('objects'),
  shadowClassRow('player'),
  shadowClassRow('scenery'),
  shadowClassRow('statics'),
  shadowClassRow('buildings'),
  shadowClassRow('other'),
  shadowFillOff,
  shadowColorWriteOff,
  shadowReceiveOff,
  shadowKeepOne,
  shadowSceneryCascadeRow('near'),
  shadowSceneryCascadeRow('far'),
  shadowClipRow(true),
  shadowClipRow(false),
];

/** The rows above by name, in catalog order (the live run's `--ablate` list is `shadows.off` plus these). */
export const SHADOW_ROW_NAMES: readonly string[] = SHADOW_ROWS.map((a) => a.name);

// ---------------------------------------------------------------------------------------------------------------------
// perf/indoor-waste: what an indoor frame spends on server objects and emitters the viewer cannot see
//
// The game draws a dungeon by the viewer's PVS alone (DungeonRenderer.applyPortalVisibility -> ServerObjectManager.updateInteriorVisibility): an object is
// culled only when its cell is outside the PVS. `__ac.cellVisibility()` (main.ts, probe) answers the retail portal flood from the camera's cell instead
// (scene/IndoorView.ts floodIndoorView: portals on screen, clipped to the view so far). The "unreached" rows act on what the flood does not reach, which is the
// set a retail-style cull would drop; they refuse (throw at apply) outside a dungeon or before portal data is loaded. The set is taken at apply and
// stays for the slice (the camera stands still in these scenarios). They are measurements of a saving, never shipping code.
// NOTE: once the default-on `unreachedobjects` fix (perf/indoor-unreached-hide) is in the base, the game already hides the OBJECTS for the draw, so
// `objects.unreached.hidden` reads about 0 on it: it measures a base WITHOUT the fix. To price the fix itself, run the base with
// `?unreachedobjects=0` (or use that PR's `unreachedobjects` row, which turns it off). The EMITTERS were not covered by it (their draw nodes are scene children, outside the
// object's root); `particles.unreached.hidden` read the whole draw saving until perf/cull-unreached-emitters (`?unreachedemitters=`, default on) took it: on a base with that
// switch on the row reads about 0, so price it with `?unreachedemitters=0`. The anim and update rows are not covered by either fix and stay meaningful.

/** Page prelude shared by the unreached rows: `flood`, `low`, `objCell`, `inFrustum` and the helpers that list the unreached objects and emitters. */
const UNREACHED_PRELUDE = `
    const ac = window.__ac, cam = ac.sceneManager.camera, som = ac.serverObjectManager;
    const cv = ac.cellVisibility ? ac.cellVisibility() : null;
    if (!cv || !cv.flood) throw new Error('unreached rows: __ac.cellVisibility() answered no flood (not in a dungeon, or its portal data is not loaded)');
    const flood = new Set(cv.flood); const low = (c) => (c >>> 0) & 0xffff;
    const objCell = (o) => low((o.physics && o.physics.inCell ? o.physics.cell : o.objCellId) || 0);
    cam.updateMatrixWorld();
    const vp = cam.projectionMatrix.clone().multiply(cam.matrixWorldInverse).elements;
    const rowOf = (i) => [vp[i], vp[i + 4], vp[i + 8], vp[i + 12]]; const r3 = rowOf(3); const planes = [];
    for (const i of [0, 1, 2]) { const r = rowOf(i); planes.push(r3.map((v, k) => v + r[k]), r3.map((v, k) => v - r[k])); }
    const inFrustum = (x, y, z, rad) => { for (const p of planes) { const l = Math.hypot(p[0], p[1], p[2]); if ((p[0] * x + p[1] * y + p[2] * z + p[3]) / l < -rad) return false; } return true; };
    // Remote server objects standing in an env cell the flood does not reach; with inView, only those whose root sphere (1 m up, 2 m radius) is inside the camera frustum.
    const unreachedObjects = (inView) => {
      const out = []; const me = som.localPlayerGuid;
      for (const o of som.getAllObjects().values()) {
        if (!o || !o.mesh || o.guid === me || o.wielderId || o.outOfWorld) continue;
        const c = objCell(o); if (c < 0x100 || flood.has(c)) continue;
        const p = o.mesh.position; if (inView && !inFrustum(p.x, p.y + 0.9, p.z, 2.0)) continue;
        out.push(o);
      }
      return out;
    };
    // Live particle systems whose emitter stands in an env cell the flood does not reach.
    const unreachedEmitters = () => {
      const out = []; const dc = ac.dungeonCollision; const lb = cv.camCell >>> 0; const V = cam.position.constructor;
      for (const ps of ac.spellEffects.activeParticleSystems) {
        const n = ps.parent; const anchor = n.userData && n.userData.indoorAnchor; const w = (anchor && anchor(new V())) || n.getWorldPosition(new V());
        const c = low(dc.findCellContaining(w.x, w.z, w.y + 0.5, lb)); if (c < 0x100 || flood.has(c)) continue;
        out.push(ps);
      }
      return out;
    };`;

/** hideRootsApply's `extra` for an object subset (objects.hidden's applyVisibility replacement, restricted to the guids in rec.guids). */
const objectsSubsetApply = (listJs: string): string => `{ ${UNREACHED_PRELUDE}
    rec.guids = new Set((${listJs}).map((o) => o.guid));
    const som2 = ${SOM};
    if (som2) for (const ob of som2.getAllObjects().values()) if (ob && ob.mesh && rec.guids.has(ob.guid)) rec.objs.add(ob);
    if (som2 && !rec.stub) {
      if (typeof som2.applyVisibility !== 'function') throw new Error('applyVisibility is missing (renamed?), so the game would show the objects again each frame');
      rec.own = Object.prototype.hasOwnProperty.call(som2, 'applyVisibility'); rec.fn = som2.applyVisibility;
      rec.stub = function (ob) {
        if (ob && ob.mesh && rec.guids.has(ob.guid)) {
          if (!rec.prev.has(ob.mesh)) rec.prev.set(ob.mesh, ob.mesh.visible);
          rec.objs.add(ob); ob.mesh.visible = false;
          return;
        }
        return rec.fn.apply(this, arguments);
      };
      som2.applyVisibility = rec.stub;
    } }`;

const UNREACHED_OBJECT_MESHES_IN_VIEW_JS = `() => { ${UNREACHED_PRELUDE}
    return unreachedObjects(true).map((o) => o.mesh); }`;
const UNREACHED_EMITTER_NODES_JS = `() => { ${UNREACHED_PRELUDE}
    return unreachedEmitters().map((ps) => ps.parent); }`;

const objectsUnreachedHidden: Ablation = hiddenKind('objects.unreached.hidden',
    'hides the remote server objects that stand in an env cell the camera\'s portal flood does not reach AND whose root sphere is inside the camera frustum (the objects behind a wall that the game still draws, because their cell is in the PVS); the game\'s per-frame visibility pass is replaced for those objects only, so the row sheds their draw submission, matrix walk and per-object visibility cost; animation still runs; outside-frustum objects are not in the set (the offscreen-objects rule already hides them for the draw); revert has the game re-derive each object\'s visibility',
    UNREACHED_OBJECT_MESHES_IN_VIEW_JS,
    { apply: objectsSubsetApply(`unreachedObjects(true)`), revert: OBJECTS_HIDDEN_REVERT });

const UNREACHED_ANIM_NAME = 'objects.unreached.anim.off';
const UNREACHED_ANIM_STUB = `function () {
    const rec = window.__perfAbl[${JSON.stringify(UNREACHED_ANIM_NAME)}]; const s = this;
    const k = { objects: s.objects, animatedObjects: s.animatedObjects, defaultAnims: s.defaultAnims };
    const keep = (m) => { const out = new Map(); for (const [g, v] of m) if (!rec.skip.has(g)) out.set(g, v); return out; };
    const t = { objects: keep(k.objects), animatedObjects: keep(k.animatedObjects), defaultAnims: keep(k.defaultAnims) };
    const had = { objects: new Set(t.objects.keys()), animatedObjects: new Set(t.animatedObjects.keys()), defaultAnims: new Set(t.defaultAnims.keys()) };
    s.objects = t.objects; s.animatedObjects = t.animatedObjects; s.defaultAnims = t.defaultAnims;
    try { return rec.fn.apply(s, arguments); }
    finally {
      s.objects = k.objects; s.animatedObjects = k.animatedObjects; s.defaultAnims = k.defaultAnims;
      for (const f of ['objects', 'animatedObjects', 'defaultAnims']) for (const [key, v] of t[f]) if (!had[f].has(key) && !k[f].has(key)) { k[f].set(key, v); rec.merged = (rec.merged || 0) + 1; }
      rec.swallowed++;
    }
  }`;
const objectsUnreachedAnimOff: Ablation = {
  name: UNREACHED_ANIM_NAME,
  describe: 'runs ServerObjectManager.updateAnimations without the remote objects that stand in an env cell the camera\'s portal flood does not reach (whether or not they are in the frustum): their sequence, hooks, remote physics and default animation are skipped, everything else (the other objects, the local player, projectiles) runs; the objects still draw as the game decides; the set is taken at apply (the ablated frame also builds three small maps, a few microseconds); a skipped object\'s animation resumes where it stopped',
  apply: stubApply(UNREACHED_ANIM_NAME, SOM, 'updateAnimations', UNREACHED_ANIM_STUB,
    `{ ${UNREACHED_PRELUDE}
    rec.skip = new Set(unreachedObjects(false).map((o) => o.guid)); info.skipped = rec.skip.size; info.skippedAnimated = [...rec.skip].filter((g) => holder.animatedObjects.has(g)).length; }`,
    `for (const f of ['objects', 'animatedObjects', 'defaultAnims']) if (!holder[f] || typeof holder[f].get !== 'function') throw new Error(${JSON.stringify(UNREACHED_ANIM_NAME)} + ': serverObjectManager.' + f + ' is not a Map');`),
  revert: stubRevert(UNREACHED_ANIM_NAME, SOM, 'updateAnimations'),
  control: {
    quantity: 'update calls per frame of the animated entities the row skips',
    observe: `(async () => {
      ${FRAMES_JS}
      ${UNREACHED_PRELUDE}
      const skip = new Set(unreachedObjects(false).map((o) => o.guid)); const ents = [];
      for (const [g, a] of som.animatedObjects) if (skip.has(g) && a) ents.push({ a, own: Object.prototype.hasOwnProperty.call(a, 'update'), fn: a.update });
      let n = 0;
      for (const e of ents) { const orig = e.fn; e.a.update = function () { n++; return orig.apply(this, arguments); }; }
      const start = f0();
      try { await frames(${CONTROL_FRAMES}); } finally { for (const e of ents) { if (e.own) e.a.update = e.fn; else delete e.a.update; } }
      return n / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

const UNREACHED_PARTICLE_DRAW_NAME = 'particles.unreached.hidden';
const particlesUnreachedHidden: Ablation = hiddenKind(UNREACHED_PARTICLE_DRAW_NAME,
  'hides the draw nodes of the live particle emitters whose emitter stands in an env cell the camera\'s portal flood does not reach, in view or not: the instanced particle meshes are never frustum-culled (ParticleSystem frustumCulled false), so every emitter within its degrade distance submits its draws wherever it stands; only the draw submission is shed (the emitters still update)',
  UNREACHED_EMITTER_NODES_JS);

const UNREACHED_PARTICLE_UPDATE_NAME = 'particles.unreached.update.off';
const particlesUnreachedUpdateOff: Ablation = {
  name: UNREACHED_PARTICLE_UPDATE_NAME,
  describe: 'runs SpellEffects.update without the live particle emitters whose emitter stands in an env cell the camera\'s portal flood does not reach: their kill / spawn / buffer rewrite is skipped (they freeze, and keep drawing their last buffer); every other emitter updates and is reaped as the game does; the set is taken at apply; read it beside particles.unreached.hidden',
  apply: stubApply(UNREACHED_PARTICLE_UPDATE_NAME, SPELL_EFFECTS, 'update', `function (dt) {
      const rec = window.__perfAbl[${JSON.stringify(UNREACHED_PARTICLE_UPDATE_NAME)}]; const list = this.activeParticleSystems;
      for (let i = list.length - 1; i >= 0; i--) {
        const ps = list[i];
        if (rec.skip.has(ps.system)) continue;
        ps.system.update(dt);
        if (ps.system.isDone) { ps.parent.removeFromParent(); ps.system.dispose(); list.splice(i, 1); }
      }
      rec.swallowed++;
    }`,
    `{ ${UNREACHED_PRELUDE}
    rec.skip = new Set(unreachedEmitters().map((ps) => ps.system)); info.skipped = rec.skip.size; info.systems = holder.activeParticleSystems.length; }`,
    `if (typeof Object.getPrototypeOf(holder).update !== 'function') throw new Error(${JSON.stringify(UNREACHED_PARTICLE_UPDATE_NAME)} + ': SpellEffects.update is not a prototype method (renamed?)');`),
  revert: stubRevert(UNREACHED_PARTICLE_UPDATE_NAME, SPELL_EFFECTS, 'update'),
  control: {
    quantity: 'ParticleSystem.update calls per frame of the emitters the row skips',
    observe: `(async () => {
      ${FRAMES_JS}
      ${UNREACHED_PRELUDE}
      const sk = unreachedEmitters(); const ents = [];
      for (const ps of sk) ents.push({ s: ps.system, own: Object.prototype.hasOwnProperty.call(ps.system, 'update'), fn: ps.system.update });
      let n = 0;
      for (const e of ents) { const orig = e.fn; e.s.update = function () { n++; return orig.apply(this, arguments); }; }
      const start = f0();
      try { await frames(${CONTROL_FRAMES}); } finally { for (const e of ents) { if (e.own) e.s.update = e.fn; else delete e.s.update; } }
      return n / ran(start);
    })()`,
    expect: { kind: 'zero' },
  },
};

/**
 * renderer.acgl2: the world drawn by acgl2 (the three-free WebGL2 renderer) instead of three.js, switched live with `acDebug.setAcgl2(on)`. The row swaps one renderer for the other,
 * so its delta means acgl2 MINUS three: NEGATIVE is acgl2 cheaper (it is not a removed kind of work, and it is not `addsWork`). ASSUMPTION, to confirm when the page side lands: acgl2's own CPU time
 * (`__ac.acgl2.frameMs`) is spent outside the timed frame phases, so the row's `work` delta may OMIT it. The recorder carries it as the cost key `render.acgl2` (not part of `work`), and the analysis
 * reports it beside the delta in the row's context as `acgl2Ms {base, ablated}` (null = no acgl2 on the page, never 0) with `acgl2Draws` / `acgl2GlCalls`: read `work` together with `acgl2Ms`. If acgl2 turns out to run
 * INSIDE a timed phase, `render.acgl2` is a subset of `work` and must not be added to it.
 *
 * The control is a condition the row SETS (like the ladder's rows): after apply, over CONTROL_FRAMES frames, acgl2 must be enabled and have drawn (`stats.draws > 0`), observed as 1.
 * It throws, so the run fails loudly and never silently measures three against three, when `acDebug.setAcgl2` or `__ac.acgl2` is missing (a build without the contract) or its stats are malformed.
 */
export const ACGL2_OBSERVE_JS = `(async () => {
    ${FRAMES_JS}
    const dbg = window.acDebug, ac = window.__ac;
    if (!dbg || typeof dbg.setAcgl2 !== 'function') throw new Error('renderer.acgl2: window.acDebug.setAcgl2 is missing (this page build has no acgl2)');
    if (!ac || !ac.acgl2 || typeof ac.acgl2 !== 'object' || !ac.acgl2.stats || typeof ac.acgl2.stats !== 'object') throw new Error('renderer.acgl2: window.__ac.acgl2 (with .stats) is missing (this page build has no acgl2)');
    await frames(${CONTROL_FRAMES});
    const d = ac.acgl2.stats.draws;
    if (typeof d !== 'number' || !Number.isFinite(d)) throw new Error('renderer.acgl2: __ac.acgl2.stats.draws is not a number');
    return ac.acgl2.enabled === true && d > 0 ? 1 : 0;
  })()`;

const rendererAcgl2: Ablation = {
  name: 'renderer.acgl2',
  describe: 'draws the world with acgl2 (the three-free WebGL2 renderer) instead of three.js via acDebug.setAcgl2; the delta is acgl2 MINUS three (negative = acgl2 cheaper); acgl2\'s own CPU time (assumed outside the timed phases) is reported beside it as the row context\'s acgl2Ms',
  apply: `(() => { const d = window.acDebug; if (!d || typeof d.setAcgl2 !== 'function') throw new Error('renderer.acgl2: window.acDebug.setAcgl2 is missing'); d.setAcgl2(true); return { enabled: !!(window.__ac && window.__ac.acgl2 && window.__ac.acgl2.enabled) }; })()`,
  revert: `(() => { const d = window.acDebug; if (!d || typeof d.setAcgl2 !== 'function') throw new Error('renderer.acgl2: window.acDebug.setAcgl2 is missing'); d.setAcgl2(false); return { enabled: !!(window.__ac && window.__ac.acgl2 && window.__ac.acgl2.enabled) }; })()`,
  control: { quantity: '1 when acgl2 is enabled and drew (stats.draws > 0) over the control frames, else 0', observe: ACGL2_OBSERVE_JS, expect: { kind: 'equals', value: 1, tol: 0 } },
};

/** The v1 catalog, in the plan's order. */
export const ABLATIONS: readonly Ablation[] = [
  objectsAnim,
  objectsAnimRemote,
  hiddenKind('objects.hidden', 'hides every server-object mesh except the local player: creatures and NPCs, corpses, projectiles, doors and portals, items on the ground, and the items other players and monsters hold or wield (their copies hang under the holder\'s mesh); the row sheds draw submission, the matrix walk and applyVisibility\'s per-object cost (the game\'s per-frame visibility pass is replaced while applied, not wrapped), and also every per-frame consumer that gates on mesh.visible (nametags and quest markers main.ts:21397 and :21465, picking, weapon lights); animation still runs unless objects.anim is also on; revert restores the real method and has the game re-derive each object\'s visibility (a culled one stays hidden)', OBJECT_ROOTS_JS,
    { apply: OBJECTS_HIDDEN_APPLY, revert: OBJECTS_HIDDEN_REVERT }),
  hiddenKind('buildings.hidden', 'hides the pooled building exteriors (bldginst_*) and the streamer\'s building fallback meshes (the ones tagged with the land-cell key); interior EnvCell meshes are not touched', BUILDING_ROOTS_JS),
  hiddenKind('scenery.hidden', 'hides the pooled landscape scenery (sceneryinst_*: trees, rocks, plants); landblock statics (staticinst_*) are not touched', poolRoots('sceneryinst')),
  hiddenKind('statics.hidden', 'hides the pooled landblock statics (staticinst_*: wells, carts, signs); scenery (sceneryinst_*) is not touched', poolRoots('staticinst')),
  hiddenKind('terrain.hidden', 'hides the terrain pool meshes (base, road and blend overlays); the horizon ring (dw-horizon-sector) is not touched', TERRAIN_ROOTS_JS),
  particlesHidden,
  hiddenKind('sky.hidden', 'hides the retail sky box and its sky objects (top-level: matrix walk and submit shed) and the Veil sphere and stars (submit only); the scene background colour and fog still apply', SKY_ROOTS_JS),
  hudHidden,
  shadowsOff,
  lightsWeaponsOff,
  lightsSetupOff,
  lightsAllOff,
  lightsTotal8,
  lightsFillerSkipOff,
  shadowsLightsOff,
  renderNull,
  rendererAcgl2,
  objectsCullCastersOff,
  interiorsHidden,
  interiorsFar,
  doorwayFlood,
  doorwayQuery,
  doorwayDoorclose,
  terrainCull,
  terrainOverlayArray,
  drawOpaqueSort,
  doorwayPlanes,
  indoorBackdropClip,
  shadowsIndoorSkipOff,
  remoteTransitionOff,
  chatAppendOff,
  combatOverlayOff,
  particlesUpdateOff,
  creatureWalkOff,
  creatureOffscreenOff,
  unreachedCullOff,
  dungeonCellsFloodOff,
  lodFastOff,
  animLodOff,
  cutoutBatchOff,
  backdropSkipEmptyOff,
  backdropBackPortalsOff,
  objectsUnreachedHidden,
  objectsUnreachedAnimOff,
  particlesUnreachedHidden,
  particlesUnreachedUpdateOff,
  particlesCullOff,
  particlesFreezeOff,
  ...SHADOW_ROWS,
];

export const ABLATION_NAMES: readonly string[] = ABLATIONS.map((a) => a.name);

export function ablationByName(name: string): Ablation {
  const a = ABLATIONS.find((x) => x.name === name);
  if (!a) throw new Error(`unknown ablation '${name}' (catalog: ${ABLATION_NAMES.join(', ')})`);
  return a;
}

// ---------------------------------------------------------------------------------------------------------------------
// Scene fingerprint

/**
 * What the ablations touch, as plain JSON: every scene node's `visible` (by uuid), and for each patched handle whether the property is an own
 * property and which function it holds (an id per function), plus the HUD container's inline visibility. Taken before an ablation applies and
 * after it reverts: the two must match.
 */
export function fingerprintTask(): string {
  return `(() => {
    const ac = window.__ac, sm = ac.sceneManager;
    const ids = (window.__perfFnIds ||= new WeakMap()); let next = (window.__perfFnNext ||= 1);
    const idOf = (f) => { if (typeof f !== 'function') return f === null || f === undefined ? 'none' : typeof f; let i = ids.get(f); if (i === undefined) { i = next++; window.__perfFnNext = next; ids.set(f, i); } return 'fn' + i; };
    const own = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
    const nodes = {}; sm.scene.traverse((o) => { nodes[o.uuid] = o.visible ? 1 : 0; });
    const c = ac.gameUI && ac.gameUI.container;
    const dbg = window.acDebug;
    const lightsRep = ac.gfxDebug && typeof ac.gfxDebug.info === 'function' ? ac.gfxDebug.info().lights : null;
    const handles = {
      'serverObjectManager.updateAnimations': own(ac.serverObjectManager, 'updateAnimations') ? idOf(ac.serverObjectManager.updateAnimations) : 'proto',
      'serverObjectManager.applyVisibility': own(ac.serverObjectManager, 'applyVisibility') ? idOf(ac.serverObjectManager.applyVisibility) : 'proto',
      'gameUI.updateHUD': own(ac.gameUI, 'updateHUD') ? idOf(ac.gameUI.updateHUD) : 'proto',
      'sceneManager.frameHook': idOf(sm.frameHook),
      'acDebug.cullCasters': dbg && typeof dbg.setCullCasters === 'function' ? String(dbg.setCullCasters().on) : 'none',
      'renderer.render': own(sm.renderer, 'render') ? idOf(sm.renderer.render) : 'proto',
      'acDebug.doorwayFlood': dbg && typeof dbg.setDoorwayFlood === 'function' ? String(dbg.setDoorwayFlood().override) : 'none',
      'acDebug.doorClose': dbg && typeof dbg.setDoorClose === 'function' ? String(dbg.setDoorClose().override) + '/' + String(!!dbg.setDoorClose().dry) : 'none',
      'acDebug.doorwayQuery': dbg && typeof dbg.setDoorwayQuery === 'function' ? String(dbg.setDoorwayQuery().override) + '/' + String(!!dbg.setDoorwayQuery().dry) : 'none',
      'acDebug.backdropSkips': dbg && typeof dbg.setBackdropSkips === 'function' ? String(dbg.setBackdropSkips().skipEmptyOverride) + '/' + String(dbg.setBackdropSkips().backPortalsOverride) : 'none',
      'acDebug.backdropClip': dbg && typeof dbg.setBackdropClip === 'function' ? String(dbg.setBackdropClip().override) + '/' + String(!!dbg.setBackdropClip().dry) : 'none',
      'acDebug.farInterior': dbg && typeof dbg.setFarInterior === 'function' ? String(dbg.setFarInterior().override) : 'none',
      'acDebug.doorwayPlanes': dbg && typeof dbg.setDoorwayPlanes === 'function' ? String(dbg.setDoorwayPlanes().override) + '/' + String(!!dbg.setDoorwayPlanes().dry) : 'none',
      // The perf-lab candidate switches (creature.walk.off, creature.offscreen.off, lod.fast.off, anim.lod.off, cutout.batch.off). A no-argument call reports the override; it also
      // resets that report's per-frame counter, which each row's control resets itself before it counts.
      'acDebug.creatureWalk': dbg && typeof dbg.setCreatureWalk === 'function' ? String(dbg.setCreatureWalk().override) : 'none',
      'acDebug.offscreenObjects': dbg && typeof dbg.setOffscreenObjects === 'function' ? String(dbg.setOffscreenObjects().override) : 'none',
      'acDebug.unreachedObjects': dbg && typeof dbg.setUnreachedObjects === 'function' ? String(dbg.setUnreachedObjects().override) : 'none',
      'acDebug.unreachedEmitters': dbg && typeof dbg.setUnreachedEmitters === 'function' ? String(dbg.setUnreachedEmitters().override) : 'none',
      'acDebug.dungeonCellFlood': dbg && typeof dbg.setDungeonCellFlood === 'function' ? String(dbg.setDungeonCellFlood().override) : 'none',
      'acDebug.lodFast': dbg && typeof dbg.setLodFast === 'function' ? String(dbg.setLodFast().override) : 'none',
      'acDebug.animLod': dbg && typeof dbg.setAnimLod === 'function' ? String(dbg.setAnimLod().override) : 'none',
      'acDebug.cutoutBatch': dbg && typeof dbg.setCutoutBatch === 'function' ? String(dbg.setCutoutBatch().override) : 'none',
      'acDebug.particleCull': dbg && typeof dbg.setParticleCull === 'function' ? String(dbg.setParticleCull().override) : 'none',
      'acDebug.particleViewFreeze': dbg && typeof dbg.setParticleViewFreeze === 'function' ? String(dbg.setParticleViewFreeze().override) : 'none',
      // perf/draw-merge: the overlay array merge and the opaque program sort (terrain.overlayarray, draw.opaquesort).
      'acDebug.overlayArray': dbg && typeof dbg.setOverlayArray === 'function' ? String(dbg.setOverlayArray().override) : 'none',
      'acDebug.opaqueSort': dbg && typeof dbg.setOpaqueProgramSort === 'function' ? String(dbg.setOpaqueProgramSort().override) : 'none',
      'renderer.shadowMap.render': sm.renderer.shadowMap ? (own(sm.renderer.shadowMap, 'render') ? idOf(sm.renderer.shadowMap.render) : 'proto') : 'none',
      'renderer.renderBufferDirect': own(sm.renderer, 'renderBufferDirect') ? idOf(sm.renderer.renderBufferDirect) : 'proto',
      'terrainPool.frustumCulled': ac.terrainRenderer && typeof ac.terrainRenderer.poolMeshes === 'function' ? (ac.terrainRenderer.poolMeshes().some((m) => m.frustumCulled) ? 'on' : 'off') : 'none', // a scalar: pool meshes come and go while streaming, so a per-mesh string would refuse every row's restore check
      'serverObjectManager.remoteTransitionWorld': ac.serverObjectManager && 'remoteTransitionWorld' in ac.serverObjectManager ? (ac.serverObjectManager.remoteTransitionWorld === null ? 'null' : 'set') : 'none',
      'gameUI.appendLineToTab': own(ac.gameUI, 'appendLineToTab') ? idOf(ac.gameUI.appendLineToTab) : 'proto',
      'combatOverlay.frame': ac.combatOverlay ? (own(ac.combatOverlay, 'frame') ? idOf(ac.combatOverlay.frame) : 'proto') : 'none',
      'spellEffects.update': ac.spellEffects ? (own(ac.spellEffects, 'update') ? idOf(ac.spellEffects.update) : 'proto') : 'none',
      'hudContainer.visibility': c && c.style ? String(c.style.visibility) : 'none',
      // The two light switches (gfxDebug weaponLights / setupLights) are module state, not scene state: the report is the only place they can be read.
      'gfxDebug.weaponLights': lightsRep ? String(lightsRep.weaponsEnabled) : 'none',
      'gfxDebug.setupLights': lightsRep ? String(lightsRep.setupEnabled) : 'none',
      // perf/indoor-shadow-skip: the indoor skip switch (shadows.indoorskip.off) is module state too; the shadows report is where it reads.
      'gfxDebug.shadowIndoorSkip': ac.gfxDebug && typeof ac.gfxDebug.info === 'function' && ac.gfxDebug.info().shadows ? String(ac.gfxDebug.info().shadows.indoorSkip) : 'none',
      // renderer.acgl2: which renderer draws the world (absent = a build without acgl2).
      'acgl2.enabled': ac.acgl2 ? String(ac.acgl2.enabled) : 'none',
      'gfxDebug.fillerSkip': lightsRep ? String(lightsRep.fillerSkipEnabled) : 'none',
      // lights.total8: the budget's forced total (a property of the DatLightBudget instance).
      'datLightBudget.totalOverride': ac.datLightBudget && 'totalOverride' in ac.datLightBudget ? String(ac.datLightBudget.totalOverride) : 'none',
      // shadow-rows: how the receiver's shared dwShOn uniform holds its value (shadows.receive.off swaps the data property for an accessor).
      'shadowReceiver.dwShOn': (() => { const u = (${SHADOW_RECEIVER_FIND_JS})(sm.scene, sm.renderer); if (!u) return 'none'; const d = Object.getOwnPropertyDescriptor(u, 'value'); return d && typeof d.get === 'function' ? 'accessor' : 'data'; })(),
    };
    return { nodes, handles };
  })()`;
}

export interface SceneFingerprint { nodes: Record<string, number>; handles: Record<string, string> }

/**
 * Differences between two fingerprints (empty = identical). `tolerant` ignores nodes present in only one (a live scene gains and loses nodes
 * on its own: spawns, streaming); handles and the visibility of shared nodes are always compared.
 */
export function diffFingerprints(a: SceneFingerprint, b: SceneFingerprint, opts: { tolerant?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const k of Object.keys(a.handles)) if (a.handles[k] !== b.handles[k]) out.push(`handle ${k}: ${a.handles[k]} -> ${b.handles[k]}`);
  for (const k of Object.keys(b.handles)) if (!(k in a.handles)) out.push(`handle ${k}: (absent) -> ${b.handles[k]}`);
  for (const [uuid, v] of Object.entries(a.nodes)) {
    if (!(uuid in b.nodes)) { if (!opts.tolerant) out.push(`node ${uuid}: removed`); continue; }
    if (b.nodes[uuid] !== v) out.push(`node ${uuid}: visible ${v} -> ${b.nodes[uuid]}`);
  }
  if (!opts.tolerant) for (const uuid of Object.keys(b.nodes)) if (!(uuid in a.nodes)) out.push(`node ${uuid}: added`);
  return out;
}

export interface RestoreCheck {
  /** How many scene nodes the ablation wrote (from apply's `touched`). */
  touched: number;
  /** Differences on the touched nodes and on the patched handles ONLY; a non-empty list refuses the row. */
  mismatched: string[];
}

/**
 * Did revert put back what apply took? Compares only (a) the touched nodes' `visible` before apply and after revert, except those revert reported as
 * `gameOwned` (the game changed them mid-slice and revert left its value), and (b) every patched handle's own-ness and function id. An unrelated node
 * flipping by itself during the slice (a spawn, a streamed block) is not this ablation's business: the whole-scene difference is reported separately as
 * `diffFingerprints`, informational only.
 */
export function restoreCheck(before: SceneFingerprint, after: SceneFingerprint, applyInfo: unknown, revertInfo: unknown): RestoreCheck {
  const touched = (applyInfo as { touched?: string[] } | null | undefined)?.touched ?? [];
  const owned = new Set((revertInfo as { gameOwned?: string[] } | null | undefined)?.gameOwned ?? []);
  const mismatched: string[] = [];
  for (const k of Object.keys(before.handles)) if (before.handles[k] !== after.handles[k]) mismatched.push(`handle ${k}: ${before.handles[k]} -> ${after.handles[k]}`);
  for (const u of touched) {
    if (!(u in before.nodes) || !(u in after.nodes) || owned.has(u)) continue;
    if (before.nodes[u] !== after.nodes[u]) mismatched.push(`node ${u}: visible ${before.nodes[u]} -> ${after.nodes[u]}`);
  }
  return { touched: touched.length, mismatched };
}
