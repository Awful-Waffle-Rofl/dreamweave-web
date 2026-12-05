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
  | { kind: 'dropBy'; frac: number };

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
}

export interface ControlJudgement { ok: boolean; reason: string }

/**
 * Judge a control from its base and ablated observations. A control that would pass with nothing measured fails here: an empty list, a
 * non-finite number, or a base quantity of 0 (the ablation had nothing to remove, so "ablated is 0" proves nothing) are all refusals.
 */
export function judgeControl(expect: ControlExpect, base: readonly number[], ablated: readonly number[]): ControlJudgement {
  if (base.length === 0 || ablated.length === 0) return { ok: false, reason: `no observation (base ${base.length}, ablated ${ablated.length})` };
  for (const v of [...base, ...ablated]) if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, reason: `non-finite observation ${String(v)}` };
  const minBase = Math.min(...base);
  if (!(minBase > 0)) return { ok: false, reason: `vacuous: the base quantity was ${minBase} in at least one base slice, so the ablation had nothing to remove` };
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
    delete S[${JSON.stringify(name)}]; return { restored: !replaced, replacedByGame: replaced, swallowed: rec.swallowed, mergedKeys: rec.merged || 0, gameOwned: [] };
  })()`;
}

const SOM = `window.__ac.serverObjectManager`;
const GAME_UI = `window.__ac.gameUI`;
const SM = `window.__ac.sceneManager`;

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

const particlesHidden: Ablation = {
  name: 'particles.hidden',
  describe: 'hides every particle object (inline-ab hideParticlesTask: particles_<id> emitter groups and particle_gfx<n> meshes); they are nested, so only their draw submission is shed, and revert shows them all again',
  apply: `(() => { const hidden = (${hideParticlesTask()}); return { hidden, touched: [...(window.__abParticlesHidden || [])].map((o) => o.uuid) }; })()`,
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
 * progsort.on (perf-lab candidate 4, dreamweave/perf/programSort.ts): not a removal of work but the candidate itself, switched on inside one session so the
 * screen can size it: `renderer.setOpaqueSort` gets the program-grouping comparator, and revert sets the sort back to three's default (null). The page
 * task below is a second implementation of programSort.ts's comparator (a page task cannot import the module), kept equal by the catalog test that runs
 * both on the same random items (tests/verify-perf-ablate.ts, 'progsort.on comparator').
 *
 * A negative deltaMs here is a SAVING (the ablated arm is faster). It only applies to a page whose sort is three's default: on a build that already
 * installs the program sort (the DreamWeave default since this candidate) apply THROWS and the row is refused, because a second install would measure
 * nothing; load the page with `?progsort=0` for that build's base arm. The ablated arm draws the opaque list in a different order, so it is NOT a pixel
 * claim: pixels are the A/B's job (tools/perf-pixels.ts).
 */
export const PROGRAM_SORT_MARK = '__dwProgramSort';

/** The comparator factory as a page expression (`(r) => (a, b) => number`); the numbers are three's constants (LessDepth 2, LessEqualDepth 3, NoBlending 0, NormalBlending 1). */
export const PROGRAM_SORT_FACTORY_JS = `((r) => {
    const PINNED = Number.MAX_SAFE_INTEGER;
    const plain = (m) => !!(m.depthTest && m.depthWrite && m.colorWrite && (m.depthFunc === 2 || m.depthFunc === 3) && (m.blending === 0 || m.blending === 1) && !(m.stencilWrite && m.stencilWriteMask !== 0));
    const progOf = (m) => { const p = r.properties.get(m); return p && p.currentProgram ? p.currentProgram.id : -1; };
    const objectKey = (it) => {
      const mat = it.object.material !== undefined ? it.object.material : it.material;
      if (!Array.isArray(mat)) return plain(mat) ? progOf(mat) : PINNED;
      let first = null;
      for (let i = 0; i < mat.length; i++) { const m = mat[i]; if (!m) continue; if (!plain(m)) return PINNED; if (first === null || m.id < first.id) first = m; }
      return first === null ? PINNED : progOf(first);
    };
    const keyOf = (it) => {
      const stamp = r.info.render.frame;
      if (it.psStamp === stamp && it.psKey !== undefined) return it.psKey;
      const k = it.groupOrder === 0 && it.renderOrder === 0 ? objectKey(it) : 0;
      it.psKey = k; it.psStamp = stamp; return k;
    };
    return (a, b) => {
      if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
      if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
      if (a.groupOrder === 0 && a.renderOrder === 0) { const ka = keyOf(a), kb = keyOf(b); if (ka !== kb) return ka < kb ? -1 : 1; }
      if (a.material.id !== b.material.id) return a.material.id - b.material.id;
      if (a.materialVariant !== b.materialVariant) return a.materialVariant - b.materialVariant;
      if (a.z !== b.z) return a.z - b.z;
      return a.id - b.id;
    };
  })`;

/**
 * Program changes per frame in the main scene's draws: consecutive renderBufferDirect calls whose material drew with a different program
 * (renderer.properties.get(material).currentProgram.id, read after the call: three sets it inside). Draws of other scenes (the shadow and mirror carriers)
 * are not counted.
 */
function observeProgramChangesJs(): string {
  return `(async () => {
    ${FRAMES_JS}
    const r = window.__ac.sceneManager.renderer; const main = window.__ac.sceneManager.scene;
    const progOf = (m) => { const p = r.properties && r.properties.get(m); return p && p.currentProgram ? p.currentProgram.id : -1; };
    let n = 0; let prev = null;
    const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect;
    r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
      const ret = orig.call(this, camera, scene, geometry, material, object, group);
      if (scene === main) { const p = progOf(material); if (p !== prev) n++; prev = p; }
      return ret;
    };
    const start = f0();
    try { await frames(${CONTROL_FRAMES}); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
    return n / ran(start);
  })()`;
}

const progSortOnApply = `(() => {
    const r = window.__ac.sceneManager.renderer; const S = (window.__perfAbl ||= {});
    if (S['progsort.on']) return { already: true, touched: [] };
    if (typeof r.setOpaqueSort !== 'function') throw new Error('progsort.on: renderer.setOpaqueSort is missing');
    if (Object.prototype.hasOwnProperty.call(r, ${JSON.stringify(PROGRAM_SORT_MARK)})) throw new Error('progsort.on: this build already sorts the opaque list by program (programSort.ts); load the page with ?progsort=0 for the base arm');
    const cmp = (${PROGRAM_SORT_FACTORY_JS})(r);
    S['progsort.on'] = { cmp };
    r.setOpaqueSort(cmp); r[${JSON.stringify(PROGRAM_SORT_MARK)}] = cmp;
    return { installed: true, touched: [] };
  })()`;

const progSortOnRevert = `(() => {
    const r = window.__ac.sceneManager.renderer; const S = window.__perfAbl; const rec = S && S['progsort.on'];
    if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
    let replaced = false;
    if (r[${JSON.stringify(PROGRAM_SORT_MARK)}] === rec.cmp) { r.setOpaqueSort(null); delete r[${JSON.stringify(PROGRAM_SORT_MARK)}]; } else replaced = true;
    delete S['progsort.on']; return { restored: !replaced, replacedByGame: replaced, gameOwned: [] };
  })()`;

const progSortOn: Ablation = {
  name: 'progsort.on',
  describe: 'puts the program-grouping opaque sort (dreamweave/perf/programSort.ts) on the renderer for the slice and sets three\'s default sort back at revert: a negative delta is the SAVING; only for a page whose sort is the default (a build that installs it by default refuses apply, use ?progsort=0 for its base arm); draw order changes, so this is not a pixel claim',
  apply: progSortOnApply,
  revert: progSortOnRevert,
  control: { quantity: 'program changes per frame in the main scene\'s draws', observe: observeProgramChangesJs(), expect: { kind: 'dropBy', frac: 0.15 } },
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
  renderNull,
  progSortOn,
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
    const handles = {
      'serverObjectManager.updateAnimations': own(ac.serverObjectManager, 'updateAnimations') ? idOf(ac.serverObjectManager.updateAnimations) : 'proto',
      'serverObjectManager.applyVisibility': own(ac.serverObjectManager, 'applyVisibility') ? idOf(ac.serverObjectManager.applyVisibility) : 'proto',
      'gameUI.updateHUD': own(ac.gameUI, 'updateHUD') ? idOf(ac.gameUI.updateHUD) : 'proto',
      'sceneManager.frameHook': idOf(sm.frameHook),
      'renderer.renderBufferDirect': own(sm.renderer, 'renderBufferDirect') ? idOf(sm.renderer.renderBufferDirect) : 'proto',
      'renderer.programSort': own(sm.renderer, '__dwProgramSort') ? idOf(sm.renderer['__dwProgramSort']) : 'none',
      'hudContainer.visibility': c && c.style ? String(c.style.visibility) : 'none',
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
