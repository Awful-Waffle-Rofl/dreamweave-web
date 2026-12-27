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
 * landblockObjects, terrainStreamer, skybox, gameUI and sceneManager. Because every one is reachable, no entry needs a game-side hook:
 * `updateBuildingShells` (main.ts) is a one-line forwarder to `landblockObjects.updateBuildingShells`, which is a bounding-box loop and not a
 * draw cost, so it is not an ablation.
 *
 * What "hidden" means for the matrix walk: the scene's per-frame matrix walk stops at a hidden TOP-LEVEL child (tests/_harness/hiddenSubtreeMatrixSkipOracle.ts (deleted from the game in C13c)).
 * Kinds whose roots are top-level scene children (the pooled scenery, statics and building meshes, the terrain pool meshes,
 * the retail sky) therefore shed their matrix walk AND their draw submission, so their delta is the whole of their cost on those two paths.
 * objects.hidden is not a scene root at all since C1b-3f-5: a server object is its record, and the row closes the draw gate acgl2's object feed reads (`record.drawn`), shedding the feed's filing and
 * posing and acgl2's draw of those parts (see its describe); it measures no three matrix walk.
 * Particles and the Veil are NESTED (or override updateMatrixWorld) and shed only the draw submission: their matrix walk stays in the delta of nothing,
 * i.e. it is NOT measured. None of them sheds the kind's per-frame JS outside the scene (objects.anim and hud.hidden stub those separately).
 *
 * Fidelity: an ablation changes what is drawn on purpose, so none of this may enter a shipping path. It lives only in tools/ and is driven through
 * page.evaluate; there is no game-side code.
 */
import { hideParticlesTask, restoreParticlesTask, PARTICLE_NAME_SOURCE } from './inline-ab.ts';
import { SERVER_OBJECT_RECORDS_JS } from './server-object-records.ts';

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
   * are on by default in the DreamWeave edition, so a row opens the page with its own rule explicitly off and apply turns it on.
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
    return { roots: rec.prev.size, hiddenNow: hidden, touched: [...rec.prev.keys()].map((o) => o.uuid).concat(rec.recIds ? [...rec.recIds] : []) };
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
function hiddenKind(name: string, describe: string, rootsJs: string, extra: { apply?: string; revert?: string; control?: AblationControl } = {}): Ablation {
  return {
    name, describe,
    apply: hideRootsApply(name, rootsJs, extra.apply),
    revert: hideRootsRevert(name, extra.revert),
    control: extra.control ?? { quantity: 'draws per frame under the hidden roots', observe: observeDrawsJs(rootsJs), expect: { kind: 'zero' } },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Roots by kind (page expressions `() => Object3D[]`)

/** C14z: the world has no scene graph, so a build without one reads an EMPTY scene here (every node-based row then finds nothing instead of throwing). */
const SCENE = `(window.__ac.sceneManager.scene || { children: [], userData: {}, traverse() {}, isNoScene: true })`;
/** Top-level scene children whose name starts with a pool prefix (main.ts: 'sceneryinst', 'staticinst', 'bldginst'; SceneryInstancePool names a mesh `${prefix}_${gfxObjId}${suffix}`). */
const poolRoots = (prefix: string): string => `() => ${SCENE}.children.filter((o) => typeof o.name === 'string' && o.name.startsWith(${JSON.stringify(prefix + '_')}))`;

/**
 * Remote server objects as a page expression `() => ServerObject[]`: the objects with parts on their record, the local player excluded. A server object has no mesh since
 * C1b-3f-5 (acgl2 draws it from its record), so this answers the OBJECTS, not nodes: the rows that hide or count them work on `record.drawn` (see server-object-records.ts).
 */
export const REMOTE_OBJECTS_JS = `() => {
  ${SERVER_OBJECT_RECORDS_JS}
  return remoteObjects(window.__ac.serverObjectManager);
}`;

/** The objects.hidden control: remote server objects the acgl2 object feed filed and posed (or held unposed as off camera) per frame (the feed's own `drewRecord` stamp), which must reach 0 while their `record.drawn` is held false. */
const OBJECTS_DRAWN_CONTROL: AblationControl = {
  quantity: 'remote server objects the acgl2 object feed drew per frame (feed.drewRecord)',
  observe: `(async () => {
    ${FRAMES_JS}
    ${SERVER_OBJECT_RECORDS_JS}
    const som = window.__ac.serverObjectManager; if (!som) throw new Error('observe: __ac.serverObjectManager is missing');
    const start = f0(); let sum = 0, k = 0;
    for (let i = 0; i < ${CONTROL_FRAMES}; i++) { await frames(1); sum += remoteDrawn(som); k++; }
    ran(start);
    return sum / k;
  })()`,
  expect: { kind: 'zero' },
};

/** The userData key the streamers tag land-cell objects with (DegradeLod.LAND_CELL_KEY; LandblockObjectStreamer.ts:1208 tags the building fallbacks). */
export const LAND_CELL_KEY = 'acLandCell';

/**
 * The pooled building exteriors (bldginst_*) plus the building FALLBACK meshes the streamer keeps (loadedBuildingMeshes). That list held the
 * interior EnvCell meshes until C3-cl (the cells are not in it now: acgl2 draws them), which are not buildings' exteriors and must not be hidden: only members tagged
 * with the land-cell key (set on the fallbacks at :1208, never on cell meshes) are taken.
 */
export const BUILDING_ROOTS_JS = `() => {
  const out = (${poolRoots('bldginst')})();
  const lo = window.__ac.landblockObjects;
  if (lo && lo.loadedBuildingMeshes) for (const list of lo.loadedBuildingMeshes.values()) for (const m of list) if (m && m.userData && m.userData[${JSON.stringify(LAND_CELL_KEY)}] === true) out.push(m);
  return out;
}`;

/**
 * The three sky objects (SkyboxRenderer.skyObjectsGroup). Since C4-sk layer 4 the group holds only the Setup anchors (empty carriers); every GfxObj sky object is a record layer or a SkyPass
 * draw of acgl2's. Hiding a group with no mesh would measure nothing and read as "the sky is free", so a group with no mesh under it fails the row loudly. Cost the sky through acgl2's own sky
 * pass (`?acgl2sky=0`, knobs.sky) instead.
 */
export const SKY_ROOTS_JS = `() => {
  const sb = window.__ac.skybox; const out = [];
  if (sb && sb.skyObjectsGroup) {
    let meshes = 0; sb.skyObjectsGroup.traverse((o) => { if (o.isMesh) meshes++; });
    if (meshes === 0) throw new Error('sky.hidden: skyObjectsGroup holds no mesh (only the Setup anchors since C4-sk layer 4); the sky is drawn by acgl2 - use the acgl2sky knob to cost it');
    out.push(sb.skyObjectsGroup);
  }
  return out;
}`;

/**
 * The interior cell groups: every scene node named `envcell_<id>` (EnvCellRenderer.createCellAnchors: since C3-cl a group of script anchors, no geometry), found by a walk that does not descend into one, so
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
 * The emitter census, as a page expression: how many live emitters (the handles of `ac.spellEffects.forEachSystem`, effects/SpellEffects.ts) there are and what state each is in. Three builds no particle meshes
 * any more (C5a), so the per-emitter state is the root's own: `rootHidden` counts hidden roots (hidden or suspended owners), `frozen` the visible roots on the frozen path (degraded out
 * beyond the degrade distance, or - in a build that has the in-view rule - their cell out of view; `userData.frozenBy`), `frozenView` those tagged 'view', and `drawing` the visible,
 * unfrozen ones (acgl2 lays these out; an emitter with no live particle yet is counted too). `instances` and `draws` are acgl2's own books for the world emitters (`debugInstance().particles.stats`
 * `instances` and `records`), 0 when the page has no instance. Counts are context, never cost.
 */
export const PARTICLE_CENSUS_JS = `(() => {
  const ac = window.__ac;
  const c = { total: 0, drawing: 0, frozen: 0, frozenView: 0, rootHidden: 0, instances: 0, draws: 0 };
  // C5c: an emitter is no scene node; SpellEffects.forEachSystem hands each system's handle (the same \`visible\` and \`userData.frozenBy\` the scene nodes carried).
  if (ac.spellEffects) ac.spellEffects.forEachSystem((s, o) => {
    c.total++;
    if (!o.visible) { c.rootHidden++; return; }
    const by = o.userData && o.userData.frozenBy;
    if (by) { c.frozen++; if (by === 'view') c.frozenView++; return; }
    c.drawing++;
  });
  const g = ac.acgl2 && typeof ac.acgl2.debugInstance === 'function' ? ac.acgl2.debugInstance() : null;
  const st = g && g.particles ? g.particles.stats : null;
  if (st) { c.instances = st.instances; c.draws = st.records; }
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
 * objects.hidden. A server object is its ObjectRecord (C1b-3f-5): acgl2's object feed files and poses it only while `record.drawn` is true, so the row closes that draw gate
 * (`record.drawn = false`) instead of hiding a node. An object in the Hidden-only state is filed frozen whatever `drawn` says (objectFeed.ts, the `rc.hidden` branch of `visible`), so the
 * gate write also holds `record.hidden` false; revert has the game's own applyVisibility re-derive both. Writing it once is NOT enough: the frame loop calls `ServerObjectManager.updateInteriorVisibility` every frame
 * (main.ts, the stream phase, before the draw), which runs `applyVisibility` on EVERY object and re-derives `record.drawn` (`!NoDraw && !culled`), so the gate would be open again before the
 * feed runs. (The first live run of the three-era row saw exactly that with `mesh.visible`: 6 of 10 meshes hidden at apply, 24 draws per frame under them in base AND ablated.)
 * So apply also replaces `applyVisibility` on the manager instance (an own property over the prototype method, the way the stub ablations patch a handle): for a non-local-player object
 * with parts the replacement does NOT call the real method (it would open the gate again); it remembers the record's previous `drawn` (with its epoch, so a record handed back to the pool and
 * reused by another object is never restored) the first time it sees it, writes `drawn = false` and returns. Every other call goes to the real method. Revert removes the replacement
 * (only while it is still the one installed; otherwise `replacedByGame` refuses the row) and then has the real method re-derive each remembered object's `drawn`.
 * What the row sheds: the feed's filing and posing of those objects and acgl2's draw of their parts, and every per-frame consumer that gates on `record.drawn` / `drewRecord`. It does NOT
 * shed the objects' animation, physics or the manager's own per-frame work (objects.anim stubs the animation separately).
 */
const OBJECTS_HIDDEN_APPLY = `${SERVER_OBJECT_RECORDS_JS}
    const som = ${SOM};
    rec.recPrev ||= new Map(); rec.recIds ||= new Set(); rec.objs ||= new Set();
    const closeGate = (ob) => { const r = recOf(ob); if (!r) return; if (!rec.recPrev.has(r)) rec.recPrev.set(r, { v: r.drawn, epoch: r.epoch }); rec.recIds.add(recId(ob)); rec.objs.add(ob); r.drawn = false; r.hidden = false; };
    if (som) for (const ob of remoteObjects(som)) closeGate(ob);
    if (som && !rec.stub) {
      if (typeof som.applyVisibility !== 'function') throw new Error('objects.hidden: serverObjectManager.applyVisibility is missing (renamed?), so the game would open the draw gate of the objects again each frame');
      rec.own = Object.prototype.hasOwnProperty.call(som, 'applyVisibility'); rec.fn = som.applyVisibility;
      rec.stub = function (ob) {
        if (ob && ob.guid !== this.localPlayerGuid && recOf(ob)) { closeGate(ob); return; }
        return rec.fn.apply(this, arguments);
      };
      som.applyVisibility = rec.stub;
    }`;
const OBJECTS_HIDDEN_REVERT = `const som = ${SOM};
    if (som && rec.stub) { if (som.applyVisibility === rec.stub) { if (rec.own) som.applyVisibility = rec.fn; else delete som.applyVisibility; } else replaced = true; }
    if (rec.recPrev) for (const [r, p] of rec.recPrev) if (r.epoch === p.epoch && r.drawn === false && p.v) r.drawn = true;
    if (som && typeof som.applyVisibility === 'function') for (const ob of rec.objs) { const r = ob.record; if (!r || r.geometry !== true) continue; const was = r.drawn; som.applyVisibility(ob); if (r.drawn !== was) owned.push('rec:' + (ob.guid >>> 0).toString(16)); }`;

const AC_DEBUG = `window.acDebug`;

/**
 * shadows.indoorskip.off: the A/B for perf/indoor-shadow-skip (packages/renderer/src/dreamweave/acgl2/shadowHost.ts, `?shadowindoorskip=`). It ADDS work: with the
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
  describe: 'puts the sun shadow caster pass back on indoor frames that draw no landscape (gfxDebug shadowIndoorSkip off): the pass is otherwise skipped there (dreamweave/acgl2/shadowHost.ts), because only the no-sun cell kinds are drawn and no map is read; the row\'s delta is what the indoor shadow skip saves at the pose, and it reads 0 in base (refused as vacuous) outdoors, in a dungeon or with a doorway in view',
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
 * shadows.fit.legacy / shadows.fit.s2048 / shadows.fit.r48: the paired A/B for the shadow-distance change (packages/world-geom/src/shadowFit.ts, dreamweave/acgl2/shadowHost.ts). The shipped fit
 * covers the view slice out to SH_REACH_M (64 m) in a 4096 map; each of these puts a SMALLER fit in force for the ablation slice, so each REMOVES work and its delta is what the extra reach costs:
 *   legacy: the fit from before the change (an 18 m slice in a 2048 map, a fixed 150 m pullback) - the old arm of the owner's "building shadow cut off at 25-40 m" report;
 *   s2048:  the shipped reach in a 2048 map (the same area, a quarter of the texels: the map-size half of the cost);
 *   r48:    a 48 m reach in the 4096 map (the reach half of the cost).
 * Apply sets `gfxDebug.shadowLegacyFit` (legacy: true; others: false = the shipped fit) and then `shadowReach` / `shadowMapSize`; revert puts the shipped fit back (`shadowLegacyFit` false). The control reads
 * `gfxDebug.info().shadows.mapSize` (legacy, s2048: 2048) or `.reachM` (r48: 48), which the row SETS, so the base slice (4096 / 64) is not judged. A page without the switch throws instead of measuring nothing.
 */
function shadowFitArm(name: string, describe: string, apply: string, quantity: string, read: string, value: number): Ablation {
  const q = JSON.stringify(name);
  return {
    name,
    describe,
    apply: `(() => {
      const g = window.__ac.gfxDebug; if (!g || typeof g.set !== 'function' || typeof g.info !== 'function') throw new Error(${q} + ': __ac.gfxDebug is missing (Enhanced graphics is not installed on this page)');
      const S = (window.__perfAbl ||= {}); if (S[${q}]) return { already: true, touched: [] };
      const rep = g.info().shadows; if (!rep || typeof rep.reachM !== 'number') throw new Error(${q} + ': gfxDebug.info().shadows.reachM is missing (the page predates the shadow-distance change)');
      S[${q}] = { was: { reachM: rep.reachM, mapSize: rep.mapSize } };
      ${apply}
      const now = g.info().shadows;
      return { was: S[${q}].was, now: { reachM: now.reachM, mapSize: now.mapSize }, touched: [] };
    })()`,
    revert: `(() => {
      const S = window.__perfAbl; const rec = S && S[${q}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
      const g = window.__ac.gfxDebug; let ok = false;
      if (g) { g.set('shadowLegacyFit', false); const r = g.info().shadows; ok = !!r && r.reachM === rec.was.reachM && r.mapSize === rec.was.mapSize; }
      delete S[${q}];
      return { restored: ok, replacedByGame: !ok, gameOwned: [] };
    })()`,
    control: {
      quantity,
      observe: `(async () => {
        ${FRAMES_JS}
        const g = window.__ac.gfxDebug; if (!g || typeof g.info !== 'function') throw new Error('observe: __ac.gfxDebug is missing (Enhanced graphics is not installed on this page)');
        await frames(${CONTROL_FRAMES}); // the fit is made at the next frame: let one run before reading the report
        const r = g.info().shadows; if (!r || typeof r.${read} !== 'number') throw new Error('observe: gfxDebug.info().shadows.${read} is missing (the page predates the shadow-distance change)');
        return r.${read};
      })()`,
      expect: { kind: 'equals', value, tol: 0.5 },
    },
  };
}

const shadowsFitLegacy = shadowFitArm('shadows.fit.legacy', 'puts the fit from before the shadow-distance change in force (gfxDebug shadowLegacyFit: an 18 m view slice in a 2048 map, a fixed 150 m pullback) for the ablation slice; the row\'s delta is what the longer reach costs the frame (the shadow pass and the receivers\' map reads); it reads the map\'s side in texels (2048) as its control', `g.set('shadowLegacyFit', true);`, 'the shadow map\'s side in texels (gfxDebug.info().shadows.mapSize)', 'mapSize', 2048);
const shadowsFitS2048 = shadowFitArm('shadows.fit.s2048', 'keeps the shipped reach but fits it in a 2048 map (gfxDebug shadowMapSize 2048) for the ablation slice: the row\'s delta is the cost of the 4096 map over a 2048 one (clear, fill and the receivers\' cache misses); the control reads the map\'s side', `g.set('shadowLegacyFit', false); g.set('shadowMapSize', 2048);`, 'the shadow map\'s side in texels (gfxDebug.info().shadows.mapSize)', 'mapSize', 2048);
const shadowsFitR48 = shadowFitArm('shadows.fit.r48', 'fits a 48 m view slice (gfxDebug shadowReach 48) in the shipped 4096 map for the ablation slice: the row\'s delta is the cost of the last 16 m of reach (more casters in the map, no extra texels); the control reads the reach', `g.set('shadowLegacyFit', false); g.set('shadowReach', 48);`, 'the fit\'s reach in metres (gfxDebug.info().shadows.reachM)', 'reachM', 48);

/**
 * shadows.soft.off / shadows.soft.narrow / shadows.soft.aa: the paired A/B for the soft shadow filter and the every-frame sun (shadowHost.ts `shadowSoft`, `shadowSunStep`). The shipped state is
 * strength 2 (9 taps), the sun followed every frame; each row's delta is (that arm) minus (shipped):
 *   off:    one hardware tap and the earlier stepped sun, the state before the change, so the change's cost is MINUS this row's delta;
 *   narrow: the 4-tap width;
 *   aa:     the shipped values set again, the A/A control (its delta is the run's noise).
 */
function shadowSoftArm(name: string, describe: string, soft: number, step: number, softM: number): Ablation {
  const q = JSON.stringify(name);
  const read = `(() => { const g = window.__ac.gfxDebug; if (!g || typeof g.info !== 'function') throw new Error(${q} + ': __ac.gfxDebug is missing (Enhanced graphics is not installed on this page)'); const r = g.info().shadows; if (!r || typeof r.softM !== 'number') throw new Error(${q} + ': gfxDebug.info().shadows.softM is missing (the page predates the soft shadow)'); return r; })()`;
  return {
    name,
    describe,
    apply: `(() => {
      const S = (window.__perfAbl ||= {}); if (S[${q}]) return { already: true, touched: [] };
      const was = ${read}; S[${q}] = { softM: was.softM, sunStepDeg: was.sunStepDeg };
      const g = window.__ac.gfxDebug; g.set('shadowSoft', ${soft}); g.set('shadowSunStep', ${step});
      return { was: S[${q}], touched: [] };
    })()`,
    revert: `(() => {
      const S = window.__perfAbl; const rec = S && S[${q}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
      window.__ac.gfxDebug.set('shadowLegacyFit', false);
      const r = ${read}; const ok = r.softM === rec.softM && r.sunStepDeg === rec.sunStepDeg;
      delete S[${q}];
      return { restored: ok, replacedByGame: !ok, gameOwned: [] };
    })()`,
    control: {
      quantity: 'the soft filter width in metres (gfxDebug.info().shadows.softM)',
      observe: `(async () => {
        ${FRAMES_JS}
        await frames(${CONTROL_FRAMES});
        return ${read}.softM;
      })()`,
      expect: { kind: 'equals', value: softM, tol: 0.001 },
    },
  };
}

const shadowsSoftOff = shadowSoftArm('shadows.soft.off', 'puts one hardware tap and the earlier stepped sun back (gfxDebug shadowSoft 0, shadowSunStep -1) for the ablation slice: the row\'s delta is MINUS what the soft, smoothly moving shadow costs', 0, -1, 0);
const shadowsSoftNarrow = shadowSoftArm('shadows.soft.narrow', 'draws the 4-tap soft width (gfxDebug shadowSoft 1) for the ablation slice: the row\'s delta is what the 4 taps save against the shipped 9', 1, 0, 0.08);
const shadowsSoftAa = shadowSoftArm('shadows.soft.aa', 'sets the shipped shadow filter and sun rule again (gfxDebug shadowSoft 2, shadowSunStep 0): the A/A control of the soft shadow rows', 2, 0, 0.14);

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

// ---------------------------------------------------------------------------------------------------------------------
// perf/indoor-waste: what an indoor frame spends on server objects and emitters the viewer cannot see
//
// The game draws a dungeon by the viewer's PVS alone (DungeonRenderer.applyPortalVisibility -> ServerObjectManager.updateInteriorVisibility): an object is
// culled only when its cell is outside the PVS. `__ac.cellVisibility()` (main.ts, probe) answers the retail portal flood from the camera's cell instead
// (world-geom portalFlood.ts floodIndoorView: portals on screen, clipped to the view so far). The "unreached" rows act on what the flood does not reach, which is the
// set a retail-style cull would drop; they refuse (throw at apply) outside a dungeon or before portal data is loaded. The set is taken at apply and
// stays for the slice (the camera stands still in these scenarios). They are measurements of a saving, never shipping code.
// NOTE: the game already culls the OBJECTS the flood does not reach (ServerObjectManager.applyFloodCull, C2-ob; it has no switch of its own since the `?unreachedobjects`
// switch and its ablation row were deleted), so `objects.unreached.hidden` reads about 0 in a dungeon. The EMITTERS were not covered by it (their draw nodes are scene children, outside the
// object's root); `particles.unreached.hidden` read the whole draw saving until perf/cull-unreached-emitters (`?unreachedemitters=`, default on) took it: on a base with that
// switch on the row reads about 0, so price it with `?unreachedemitters=0`. The anim and update rows are not covered by either fix and stay meaningful.

/** Page prelude shared by the unreached rows: `flood`, `low`, `objCell`, `inFrustum` and the helpers that list the unreached objects and emitters. */
const UNREACHED_PRELUDE = `
    ${SERVER_OBJECT_RECORDS_JS}
    const ac = window.__ac, cam = ac.sceneManager.cameraRecord, som = ac.serverObjectManager;
    const cv = ac.cellVisibility ? ac.cellVisibility() : null;
    if (!cv || !cv.flood) throw new Error('unreached rows: __ac.cellVisibility() answered no flood (not in a dungeon, or its portal data is not loaded)');
    const flood = new Set(cv.flood); const low = (c) => (c >>> 0) & 0xffff;
    const objCell = (o) => low((o.physics && o.physics.inCell ? o.physics.cell : o.objCellId) || 0);
    const vp = cam.viewProj;
    const rowOf = (i) => [vp[i], vp[i + 4], vp[i + 8], vp[i + 12]]; const r3 = rowOf(3); const planes = [];
    for (const i of [0, 1, 2]) { const r = rowOf(i); planes.push(r3.map((v, k) => v + r[k]), r3.map((v, k) => v - r[k])); }
    const inFrustum = (x, y, z, rad) => { for (const p of planes) { const l = Math.hypot(p[0], p[1], p[2]); if ((p[0] * x + p[1] * y + p[2] * z + p[3]) / l < -rad) return false; } return true; };
    // Remote server objects standing in an env cell the flood does not reach; with inView, only those whose root sphere (1 m up, 2 m radius) is inside the camera frustum.
    const unreachedObjects = (inView) => {
      const out = []; const me = som.localPlayerGuid;
      for (const o of som.getAllObjects().values()) {
        if (!o || !recOf(o) || o.guid === me || o.wielderId || o.outOfWorld) continue;
        const c = objCell(o); if (c < 0x100 || flood.has(c)) continue;
        const p = o.record.pos; if (inView && !inFrustum(p[0], p[1] + 0.9, p[2], 2.0)) continue;
        out.push(o);
      }
      return out;
    };
    // Live particle systems whose emitter stands in an env cell the flood does not reach.
    const unreachedEmitters = () => {
      const out = []; const dc = ac.dungeonCollision; const lb = cv.camCell >>> 0; const V = function () { this.x = 0; this.y = 0; this.z = 0; };
      for (const ps of ac.spellEffects.activeParticleSystems) {
        const w = ps.system.anchorWorldPosition(new V()); if (!w) continue; // C5c: an emitter is no scene node; its parent frame answers where it stands
        const c = low(dc.findCellContaining(w.x, w.z, w.y + 0.5, lb)); if (c < 0x100 || flood.has(c)) continue;
        out.push(ps);
      }
      return out;
    };`;

/** hideRootsApply's `extra` for an object subset (objects.hidden's applyVisibility replacement, restricted to the guids in rec.guids): the same record draw gate as objects.hidden. */
const objectsSubsetApply = (listJs: string): string => `{ ${UNREACHED_PRELUDE}
    rec.guids = new Set((${listJs}).map((o) => o.guid));
    rec.recPrev ||= new Map(); rec.recIds ||= new Set(); rec.objs ||= new Set();
    const closeGate = (ob) => { const r = recOf(ob); if (!r) return; if (!rec.recPrev.has(r)) rec.recPrev.set(r, { v: r.drawn, epoch: r.epoch }); rec.recIds.add(recId(ob)); rec.objs.add(ob); r.drawn = false; r.hidden = false; };
    const som2 = ${SOM};
    if (som2) for (const ob of som2.getAllObjects().values()) if (ob && recOf(ob) && rec.guids.has(ob.guid)) closeGate(ob);
    if (som2 && !rec.stub) {
      if (typeof som2.applyVisibility !== 'function') throw new Error('applyVisibility is missing (renamed?), so the game would open the draw gate of the objects again each frame');
      rec.own = Object.prototype.hasOwnProperty.call(som2, 'applyVisibility'); rec.fn = som2.applyVisibility;
      rec.stub = function (ob) {
        if (ob && recOf(ob) && rec.guids.has(ob.guid)) { closeGate(ob); return; }
        return rec.fn.apply(this, arguments);
      };
      som2.applyVisibility = rec.stub;
    } }`;

/** The unreached-objects control: of the objects in the set (the flood does not reach their cell and their root sphere is in view), how many the acgl2 object feed drew per frame. */
const UNREACHED_OBJECTS_DRAWN_CONTROL: AblationControl = {
  quantity: 'unreached in-view remote server objects the acgl2 object feed drew per frame (feed.drewRecord)',
  observe: `(async () => {
    ${FRAMES_JS}
    ${UNREACHED_PRELUDE}
    const feed = objectFeed(); const set = unreachedObjects(true);
    const start = f0(); let sum = 0, k = 0;
    for (let i = 0; i < ${CONTROL_FRAMES}; i++) { await frames(1); let n = 0; for (const o of set) if (o.record && feed.drewRecord(o.record)) n++; sum += n; k++; }
    ran(start);
    return sum / k;
  })()`,
  expect: { kind: 'zero' },
};

const UNREACHED_EMITTER_NODES_JS = `() => { ${UNREACHED_PRELUDE}
    return unreachedEmitters().map((ps) => ps.parent); }`;

const objectsUnreachedHidden: Ablation = hiddenKind('objects.unreached.hidden',
    'hides the remote server objects that stand in an env cell the camera\'s portal flood does not reach AND whose root sphere is inside the camera frustum (the objects behind a wall that the game still draws, because their cell is in the PVS); the game\'s per-frame visibility pass is replaced for those objects only, so the row sheds their draw submission, matrix walk and per-object visibility cost; animation still runs; outside-frustum objects are not in the set (the offscreen-objects rule already hides them for the draw); revert has the game re-derive each object\'s visibility',
    '() => []',
    { apply: objectsSubsetApply(`unreachedObjects(true)`), revert: OBJECTS_HIDDEN_REVERT, control: UNREACHED_OBJECTS_DRAWN_CONTROL });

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

// ---------------------------------------------------------------------------------------------------------------------
// Culling rules: the existing acgl2 culls measured one at a time, rule ON in the base arm and OFF in the ablated arm (m0-cull-retime).
// All four ADD work (the row puts the cull's absence back), so the row's delta is the rule's net saving. No renderer behaviour changes:
// each row drives a switch that already exists (acDebug.setDoorwayCull / setDoorwayPlanes / setFarInterior, Acgl2.setBackdropClip).

/** The acgl2 World of the page's instance (null when there is none). */
const ACGL2_WORLD = `(() => { const a = window.__ac && window.__ac.acgl2; const i = a && a.debugInstance ? a.debugInstance() : null; return i && i.world || null; })()`;
const ACGL2_INSTANCE = `(() => { const a = window.__ac && window.__ac.acgl2; return a && a.debugInstance ? a.debugInstance() : null; })()`;

export const CULL_METER_NAME = 'cull-rules';
/**
 * The cull rows' meter. It measures NOTHING inside the timed slice: `install` only remembers the DoorwayCull prototype (a live judge exists only while the rule is on, so the
 * first base slice records it) and wraps no method, so the frames the recorder times run the shipped code in both arms. All of the work is `read`, which the runner calls AFTER the
 * frame recorder was read and while the slice's arm is still in force: it runs a short UNTIMED probe (PROBE_FRAMES game frames, the recorder is reset by the next slice) that
 *   1. wraps the judge's cullSphere / cullBox for PROBE_SAMPLE_FRAMES frames to keep up to 96 argument sets, then unwraps them;
 *   2. wraps World.cull, DoorwayCull.update and BackdropClip.prepare for the remaining frames and reads the cull counters after every cull;
 *   3. unwraps everything and replays the kept judge calls in a hot loop to price one cullSphere / cullBox call (a lower bound: the loop is cache-hot).
 * Reported per World.cull call (a game frame runs one, `cullCallsPerGameFrame` says so): the time inside World.cull, the cull counters, the rule's own time (the doorway update, the
 * backdrop prepare) and the replayed per-call judge cost. The three per-frame wrappers of step 2 are in both arms, and the timer reads cost well under the clock's 0.1 ms resolution,
 * so the means over the probe are the numbers, never one frame. Because the probe is not timed, the paired CPU and GPU deltas of the rows carry no meter overhead at all (review F1 of #785).
 */
const PROBE_FRAMES = 60;
const PROBE_SAMPLE_FRAMES = 3;
export const CULL_METER: PageMeter = {
  name: CULL_METER_NAME,
  install: `(() => {
    const M = (window.__perfMeters ||= {}); if (M[${JSON.stringify(CULL_METER_NAME)}]) throw new Error('cull meter: already installed');
    const w = ${ACGL2_WORLD}; if (!w) throw new Error('cull meter: no acgl2 world (the page has no acgl2 instance)');
    const S = (window.__perfCullProto ||= {}); const dw0 = w.doorway; if (dw0) S.dw = Object.getPrototypeOf(dw0);
    M[${JSON.stringify(CULL_METER_NAME)}] = { t0: performance.now() };
    return true;
  })()`,
  read: `(async () => {
    const M = window.__perfMeters; const mark = M && M[${JSON.stringify(CULL_METER_NAME)}]; if (!mark) return null;
    delete M[${JSON.stringify(CULL_METER_NAME)}];
    const w = ${ACGL2_WORLD}; if (!w) return null;
    const S = (window.__perfCullProto ||= {}); const dw0 = w.doorway; if (dw0) S.dw = Object.getPrototypeOf(dw0);
    const wraps = [];
    const wrap = (proto, name, make) => { if (!proto || typeof proto[name] !== 'function') return null; const own = Object.prototype.hasOwnProperty.call(proto, name); const orig = proto[name]; const fn = make(orig); proto[name] = fn; const e = { proto, name, own, orig, fn }; wraps.push(e); return e; };
    const unwrap = (e) => { if (!e) return; if (e.proto[e.name] === e.fn) { if (e.own) e.proto[e.name] = e.orig; else delete e.proto[e.name]; } };
    const frame = () => new Promise((res) => requestAnimationFrame(() => res()));
    const sph = [], box = [];
    try {
      // 1. the judge's arguments, for the first frames only (the wrappers are gone before anything is timed)
      const ws = wrap(S.dw, 'cullSphere', (orig) => function (bk, cell, scope, b) { if (sph.length < 96) sph.push([bk, cell, scope, [b[0], b[1], b[2], b[3]]]); return orig.apply(this, arguments); });
      const wb = wrap(S.dw, 'cullBox', (orig) => function (bk, cell, c) { if (box.length < 96) box.push([bk, cell, Array.from(c)]); return orig.apply(this, arguments); });
      for (let i = 0; i < ${PROBE_SAMPLE_FRAMES}; i++) await frame();
      unwrap(wb); unwrap(ws);
      // 2. the per-cull wrappers
      const rec = { calls: 0, cullMs: 0, partsTested: 0, partsDrawn: 0, records: 0, alphaRecords: 0, blocksDrawn: 0, dwTested: 0, dwCulled: 0, dwFrames: 0, dwUpdates: 0, dwUpdateMs: 0, bdPrepares: 0, bdPrepareMs: 0, bdActive: 0, bdPartsTested: 0, bdPartsCulled: 0, bdBlocksTested: 0, bdBlocksCulled: 0 };
      wrap(Object.getPrototypeOf(w), 'cull', (orig) => function () {
        const t = performance.now(); try { return orig.apply(this, arguments); } finally {
          rec.cullMs += performance.now() - t; rec.calls++;
          const st = this.stats; rec.partsTested += st.partsTested; rec.partsDrawn += st.partsDrawn; rec.records += st.records; rec.alphaRecords += st.alphaRecords; rec.blocksDrawn += st.blocksDrawn; rec.dwTested += st.doorwayTested; rec.dwCulled += st.doorwayCulled;
          const b = this.backdrop; if (b && b.active) { rec.bdActive++; rec.bdPartsTested += b.stats.partsTested; rec.bdPartsCulled += b.stats.partsCulled; rec.bdBlocksTested += b.stats.blocksTested; rec.bdBlocksCulled += b.stats.blocksCulled; }
          if (this.doorway) rec.dwFrames++;
        }
      });
      wrap(S.dw, 'update', (orig) => function () { const t = performance.now(); try { return orig.apply(this, arguments); } finally { rec.dwUpdateMs += performance.now() - t; rec.dwUpdates++; } });
      wrap(Object.getPrototypeOf(w.backdrop), 'prepare', (orig) => function () { const t = performance.now(); try { return orig.apply(this, arguments); } finally { rec.bdPrepareMs += performance.now() - t; rec.bdPrepares++; } });
      const f0 = window.__ac && window.__ac.framePhases && typeof window.__ac.framePhases.frames === 'number' ? window.__ac.framePhases.frames : 0;
      for (let i = 0; i < ${PROBE_FRAMES - PROBE_SAMPLE_FRAMES}; i++) await frame();
      const f1 = window.__ac && window.__ac.framePhases && typeof window.__ac.framePhases.frames === 'number' ? window.__ac.framePhases.frames : f0;
      // 3. nothing wrapped any more: price the judge on the kept calls
      for (const e of wraps.slice().reverse()) unwrap(e);
      const dw = w.doorway; let sphereNs = 0, boxNs = 0;
      if (dw && dw.active) {
        const K = 400;
        if (sph.length) { const t = performance.now(); for (let k = 0; k < K; k++) for (const s of sph) dw.cullSphere(s[0], s[1], s[2], s[3]); sphereNs = (performance.now() - t) * 1e6 / (K * sph.length); }
        if (box.length) { const t = performance.now(); for (let k = 0; k < K; k++) for (const s of box) dw.cullBox(s[0], s[1], s[2]); boxNs = (performance.now() - t) * 1e6 / (K * box.length); }
      }
      const c = Math.max(1, rec.calls), games = Math.max(1, f1 - f0);
      return { probeFrames: ${PROBE_FRAMES - PROBE_SAMPLE_FRAMES}, cullCalls: rec.calls, cullCallsPerGameFrame: rec.calls / games,
        cullMs: rec.cullMs / c, partsTested: rec.partsTested / c, partsDrawn: rec.partsDrawn / c, records: (rec.records + rec.alphaRecords) / c, blocksDrawn: rec.blocksDrawn / c,
        doorwayFramesFrac: rec.dwFrames / c, doorwayTested: rec.dwTested / c, doorwayCulled: rec.dwCulled / c, doorwayUpdateMs: rec.dwUpdateMs / c,
        judgeSphereNsPerCall: sphereNs, judgeBoxNsPerCall: boxNs, judgeSamples: sph.length + box.length,
        backdropActiveFrac: rec.bdActive / c, backdropPrepareMs: rec.bdPrepareMs / c, backdropPartsTested: rec.bdPartsTested / c, backdropPartsCulled: rec.bdPartsCulled / c, backdropBlocksTested: rec.bdBlocksTested / c, backdropBlocksCulled: rec.bdBlocksCulled / c };
    } finally { for (const e of wraps.slice().reverse()) unwrap(e); }
  })()`,
};

/** One cull row: `switchJs` is the page expression that reads the rule's state (an object with `on` and `override`) and `setJs(x)` the one that forces it. */
function cullRuleOff(spec: { name: string; describe: string; baseParams?: Ablation['baseParams']; getJs: string; setJs: (arg: string) => string; onOf: string; precheckJs: string; quantity: string; observeValueJs: string; expect: ControlExpect }): Ablation {
  const K = JSON.stringify(spec.name);
  return {
    name: spec.name,
    addsWork: true,
    describe: spec.describe,
    ...(spec.baseParams === undefined ? {} : { baseParams: spec.baseParams }),
    meter: CULL_METER,
    apply: `(async () => {
      ${spec.precheckJs}
      const S = (window.__perfAbl ||= {}); if (S[${K}]) { ${spec.setJs('false')}; return { already: true, touched: [] }; }
      const cur = (${spec.getJs});
      // A rule found off is NOT an error: the row still applies, its control reads 0 in the base arm and refuses it as vacuous (data, and the other rows of the session go on).
      S[${K}] = { was: cur.override === undefined ? null : cur.override };
      ${spec.setJs('false')};
      return { was: S[${K}].was, wasOn: !!(${spec.onOf}), touched: [] };
    })()`,
    revert: `(() => {
      const S = window.__perfAbl; const rec = S && S[${K}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
      ${spec.setJs('rec.was')};
      const now = (${spec.getJs});
      delete S[${K}];
      return { restored: now.override === rec.was || (now.override === undefined && rec.was === null), replacedByGame: false, gameOwned: [] };
    })()`,
    control: {
      quantity: spec.quantity,
      observe: `(async () => {
        ${FRAMES_JS}
        ${spec.precheckJs}
        let sum = 0, n = 0;
        for (let i = 0; i < ${CONTROL_FRAMES}; i++) { await new Promise((res) => requestAnimationFrame(() => res())); sum += (${spec.observeValueJs}); n++; }
        return n ? sum / n : 0;
      })()`,
      expect: spec.expect,
    },
  };
}

const DOORWAY_PRECHECK = `{ const d = window.acDebug; if (!d || typeof d.setDoorwayCull !== 'function' || typeof d.setDoorwayPlanes !== 'function') throw new Error('acDebug.setDoorwayCull / setDoorwayPlanes is missing (renamed, or the page predates the candidate)'); if (!(${ACGL2_WORLD})) throw new Error('no acgl2 world'); }`;

const doorwayCullOff = cullRuleOff({
  name: 'doorway.cull.off',
  describe: 'stands the outdoor doorway cull down (acDebug.setDoorwayCull(false); world-geom doorwayCull.ts, ported into acgl2 by #699): no DoorwayCull.update per outdoor frame and no per-part judge in World.cull, so the parts of building cells the shown doorways cannot show are submitted and depth-tested away again; the delta is the rule\'s net saving. The meter reports the update and judge cost directly',
  getJs: `window.acDebug.setDoorwayCull()`, setJs: (a) => `window.acDebug.setDoorwayCull(${a})`, onOf: `cur.on`, precheckJs: DOORWAY_PRECHECK,
  quantity: 'doorway-cull parts skipped per frame (World.stats.doorwayCulled)', observeValueJs: `(${ACGL2_WORLD}).stats.doorwayCulled`, expect: { kind: 'zero' },
});

const doorwayPlanesOff = cullRuleOff({
  name: 'doorway.planes.off',
  describe: 'stands the planes stage of the doorway cull down (acDebug.setDoorwayPlanes(false)): the rectangle stages (union, flood) still run, the per-doorway frustum planes (PortalViews.addTriangle and the plane test per part) do not. The planes stage is OFF by default since 2026-12-19, so the row opens the base arm with ?doorwayplanes=1 (the opt-in stage) and the delta is the saving of leaving it off (the shipped state)',
  baseParams: [['doorwayplanes', '1']],
  getJs: `window.acDebug.setDoorwayPlanes()`, setJs: (a) => `window.acDebug.setDoorwayPlanes(${a})`, onOf: `cur.on`, precheckJs: DOORWAY_PRECHECK,
  quantity: 'planes-stage openings held per frame (DoorwayCull.stats.planesOpenings)', observeValueJs: `((${ACGL2_WORLD}).doorway ? (${ACGL2_WORLD}).doorway.stats.planesOpenings : 0)`, expect: { kind: 'zero' },
});

const BACKDROP_PRECHECK = `{ const i = (${ACGL2_INSTANCE}); if (!i || typeof i.setBackdropClip !== 'function' || !i.world) throw new Error('Acgl2.setBackdropClip is missing (no acgl2 instance)'); }`;
const backdropClipOff = ((): Ablation => {
  const K = JSON.stringify('backdrop.clip.off');
  return {
    name: 'backdrop.clip.off',
    addsWork: true,
    describe: 'draws the landscape whole in an indoor view (Acgl2.setBackdropClip(false) on the page\'s instance: World.backdrop.enabled = false): the clip bounds the openings (BackdropClip.prepare) and skips the parts and terrain blocks wholly outside every opening; off, prepare returns at once and nothing is skipped. The delta is the clip\'s net saving; the meter reports prepare\'s own time and the parts / blocks hidden',
    meter: CULL_METER,
    apply: `(() => {
      ${BACKDROP_PRECHECK}
      const i = (${ACGL2_INSTANCE}); const S = (window.__perfAbl ||= {}); if (S[${K}]) { i.setBackdropClip(false); return { already: true, touched: [] }; }
      const was = i.world.backdrop.enabled === true; // found state, restored by revert; found off: the control reads 0 in base and the row is refused as vacuous
      S[${K}] = { was }; i.setBackdropClip(false);
      return { was, wasOn: was, touched: [] };
    })()`,
    revert: `(() => {
      const S = window.__perfAbl; const rec = S && S[${K}]; if (!rec) return { restored: false, replacedByGame: false, gameOwned: [] };
      const i = (${ACGL2_INSTANCE}); if (i) i.setBackdropClip(rec.was); delete S[${K}];
      return { restored: !!i && i.world.backdrop.enabled === rec.was, replacedByGame: false, gameOwned: [] };
    })()`,
    control: {
      quantity: 'landscape parts and terrain blocks the backdrop clip hid, per frame (World.backdrop.stats, bounded frames only)',
      observe: `(async () => {
        ${FRAMES_JS}
        ${BACKDROP_PRECHECK}
        let sum = 0, n = 0;
        for (let k = 0; k < ${CONTROL_FRAMES}; k++) { await new Promise((res) => requestAnimationFrame(() => res())); const b = (${ACGL2_WORLD}).backdrop; sum += b.active ? b.stats.partsCulled + b.stats.blocksCulled : 0; n++; }
        return n ? sum / n : 0;
      })()`,
      expect: { kind: 'zero' },
    },
  };
})();

const interiorsFarOff = cullRuleOff({
  name: 'interiors.far.off',
  describe: 'stands the far-interior rule down (acDebug.setFarInterior(false), on by default; the mirror of interiors.far, which opens the page with ?farinterior=0 and turns it on): a building whose current degrade level has no doorway polygon draws its interior from outside again; the delta is the rule\'s net saving',
  getJs: `window.acDebug.setFarInterior()`, setJs: (a) => `window.acDebug.setFarInterior(${a})`, onOf: `cur.on`,
  precheckJs: `{ const d = window.acDebug; if (!d || typeof d.setFarInterior !== 'function') throw new Error('acDebug.setFarInterior is missing'); }`,
  quantity: 'doorway gates the far-interior rule closed per frame (acDebug.setFarInterior().closedGates)', observeValueJs: `(window.acDebug.setFarInterior().closedGates | 0)`, expect: { kind: 'zero' },
});

/**
 * doorway.doorclose.off: the closed-door gate rule (dreamweave/world/closedDoorGate.ts, W3): a building doorway whose doors are all closed and opaque opens only its entry cells, so the rooms behind
 * it are not drawn from outside. ON by default; the row stands it down (acDebug.setClosedDoorGate(false)) and the delta is the rule's net saving. The control reads the surface-cell pass's own count of
 * cells the rule kept shut (closedDoorStats.droppedCells: beyond the entry cell and reached by no other open gate); a spot with no closed door in view, or whose closed doorways are all backed by an
 * open one, reads 0 in the base arm and the row is refused as vacuous.
 */
const doorwayDoorcloseOff = cullRuleOff({
  name: 'doorway.doorclose.off',
  describe: 'stands the closed-door gate rule down (acDebug.setClosedDoorGate(false), on by default): a building doorway whose doors are all closed and opaque draws the rooms behind it from outside again (the doorway punch, the door and the entry cell are drawn either way); the delta is the rule\'s net saving, and it refuses as vacuous when no closed door stands in a doorway in view',
  getJs: `window.acDebug.setClosedDoorGate()`, setJs: (a) => `window.acDebug.setClosedDoorGate(${a})`, onOf: `cur.on`,
  precheckJs: `{ const d = window.acDebug; if (!d || typeof d.setClosedDoorGate !== 'function') throw new Error('acDebug.setClosedDoorGate is missing (renamed, or the page predates the candidate)'); }`,
  quantity: 'interior cells the closed-door rule kept shut per frame (acDebug.setClosedDoorGate().droppedCells: cells beyond the entry that no other open gate reaches)', observeValueJs: `(window.acDebug.setClosedDoorGate().droppedCells | 0)`, expect: { kind: 'zero' },
});

/**
 * doorway.query.off: the hidden-doorway rule (world-geom gateQuery.ts, acgl2 DoorwayQueries; dreamweave-web W4). On by default, so the row stands it down (`acDebug.setDoorwayQuery(false)`): no doorway probe is drawn,
 * no query is issued or read, and no gate is closed for a doorway that drew no samples last frame. The delta (off minus on) is the rule's NET effect: the probe draws and the query reads it costs against the
 * cells (rooms, furniture, their parts) it saves by closing the gates of doorways nobody can see. Needs a pose with doorways hidden behind terrain or another building, or the control reads zero in the base arm
 * and the row is refused as vacuous.
 */
const doorwayQueryOff = cullRuleOff({
  name: 'doorway.query.off',
  describe: 'stands the hidden-doorway rule down (acDebug.setDoorwayQuery(false); world-geom gateQuery.ts + acgl2 DoorwayQueries): no doorway probe is drawn, no occlusion query is issued or read, and the gate of a doorway that drew no samples last frame opens again, so its rooms are drawn; the delta is the rule\'s net saving, probe draws and query reads included. The control needs at least one doorway hidden at the pose',
  getJs: `window.acDebug.setDoorwayQuery()`, setJs: (a) => `window.acDebug.setDoorwayQuery(${a})`, onOf: `cur.on`,
  precheckJs: `{ const d = window.acDebug; if (!d || typeof d.setDoorwayQuery !== 'function') throw new Error('acDebug.setDoorwayQuery is missing'); }`,
  quantity: 'gates the hidden-doorway rule closed per frame (acDebug.setDoorwayQuery().closedGates)', observeValueJs: `(window.acDebug.setDoorwayQuery().closedGates | 0)`, expect: { kind: 'zero' },
});

/** The v1 catalog, in the plan's order. */
export const ABLATIONS: readonly Ablation[] = [
  objectsAnim,
  objectsAnimRemote,
  hiddenKind('objects.hidden', 'closes the draw gate of every server object except the local player (record.drawn = false, which acgl2\'s object feed reads: creatures and NPCs, corpses, projectiles, doors and portals, items on the ground, and the items other players and monsters hold or wield, whose copies the feed judges by their holder); the row sheds the feed\'s filing and posing and acgl2\'s draw of those parts, and every per-frame consumer that gates on the record\'s drawn flag; the game\'s per-frame visibility pass is replaced while applied, not wrapped, and animation still runs unless objects.anim is also on; revert restores the real method and has the game re-derive each object\'s drawn flag (a culled one stays hidden)', '() => []',
    { apply: OBJECTS_HIDDEN_APPLY, revert: OBJECTS_HIDDEN_REVERT, control: OBJECTS_DRAWN_CONTROL }),
  hiddenKind('buildings.hidden', 'hides the pooled building exteriors (bldginst_*) and the streamer\'s building fallback meshes (the ones tagged with the land-cell key); interior EnvCell meshes are not touched', BUILDING_ROOTS_JS),
  hiddenKind('scenery.hidden', 'hides the pooled landscape scenery (sceneryinst_*: trees, rocks, plants); landblock statics (staticinst_*) are not touched', poolRoots('sceneryinst')),
  hiddenKind('statics.hidden', 'hides the pooled landblock statics (staticinst_*: wells, carts, signs); scenery (sceneryinst_*) is not touched', poolRoots('staticinst')),
  particlesHidden,
  hiddenKind('sky.hidden', 'hides the three sky objects (skyObjectsGroup); since C4-sk layer 4 that group has no mesh, so on a current build the row throws (see SKY_ROOTS_JS): the sky is acgl2\'s', SKY_ROOTS_JS),
  hudHidden,
  renderNull,
  interiorsHidden,
  interiorsFar,
  shadowsIndoorSkipOff,
  shadowsFitLegacy,
  shadowsFitS2048,
  shadowsSoftOff,
  shadowsSoftNarrow,
  shadowsSoftAa,
  shadowsFitR48,
  remoteTransitionOff,
  chatAppendOff,
  combatOverlayOff,
  particlesUpdateOff,
  dungeonCellsFloodOff,
  lodFastOff,
  animLodOff,
  objectsUnreachedHidden,
  objectsUnreachedAnimOff,
  particlesUnreachedHidden,
  particlesUnreachedUpdateOff,
  particlesCullOff,
  particlesFreezeOff,
  doorwayCullOff,
  doorwayPlanesOff,
  backdropClipOff,
  interiorsFarOff,
  doorwayDoorcloseOff,
  doorwayQueryOff,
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
    const nodes = {}; if (sm.scene) sm.scene.traverse((o) => { nodes[o.uuid] = o.visible ? 1 : 0; });
    // A server object has no node (C1b-3f-5): the draw gate the object rows close is its record's \`drawn\`, carried under the id the rows name it by (rec:<guid hex>).
    const som0 = ac.serverObjectManager;
    if (som0 && typeof som0.getAllObjects === 'function') for (const o of som0.getAllObjects().values()) if (o && o.record && o.record.geometry === true) nodes['rec:' + (o.guid >>> 0).toString(16)] = o.record.drawn ? 1 : 0;
    const c = ac.gameUI && ac.gameUI.container;
    const dbg = window.acDebug;
    const handles = {
      'serverObjectManager.updateAnimations': own(ac.serverObjectManager, 'updateAnimations') ? idOf(ac.serverObjectManager.updateAnimations) : 'proto',
      'serverObjectManager.applyVisibility': own(ac.serverObjectManager, 'applyVisibility') ? idOf(ac.serverObjectManager.applyVisibility) : 'proto',
      'gameUI.updateHUD': own(ac.gameUI, 'updateHUD') ? idOf(ac.gameUI.updateHUD) : 'proto',
      'sceneManager.frameHook': idOf(sm.frameHook),
      'renderer.render': own(sm.renderer, 'render') ? idOf(sm.renderer.render) : 'proto',
      'acDebug.farInterior': dbg && typeof dbg.setFarInterior === 'function' ? String(dbg.setFarInterior().override) : 'none',
      'acDebug.doorwayQuery': dbg && typeof dbg.setDoorwayQuery === 'function' ? String(dbg.setDoorwayQuery().override) : 'none',
      // The perf-lab candidate switches (lod.fast.off, anim.lod.off). A no-argument call reports the override; it also
      // resets that report's per-frame counter, which each row's control resets itself before it counts.
      'acDebug.unreachedEmitters': dbg && typeof dbg.setUnreachedEmitters === 'function' ? String(dbg.setUnreachedEmitters().override) : 'none',
      'acDebug.dungeonCellFlood': dbg && typeof dbg.setDungeonCellFlood === 'function' ? String(dbg.setDungeonCellFlood().override) : 'none',
      'acDebug.doorwayCull': dbg && typeof dbg.setDoorwayCull === 'function' ? String(dbg.setDoorwayCull().override) : 'none',
      'acDebug.closedDoorGate': dbg && typeof dbg.setClosedDoorGate === 'function' ? String(dbg.setClosedDoorGate().override) : 'none',
      'acDebug.doorwayPlanes': dbg && typeof dbg.setDoorwayPlanes === 'function' ? String(dbg.setDoorwayPlanes().override) : 'none',
      'acgl2.backdropClip': (() => { const i = ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null; return i && i.world ? String(i.world.backdrop.enabled) : 'none'; })(),
      'acDebug.lodFast': dbg && typeof dbg.setLodFast === 'function' ? String(dbg.setLodFast().override) : 'none',
      'acDebug.animLod': dbg && typeof dbg.setAnimLod === 'function' ? String(dbg.setAnimLod().override) : 'none',
      'acDebug.particleCull': dbg && typeof dbg.setParticleCull === 'function' ? String(dbg.setParticleCull().override) : 'none',
      'acDebug.particleViewFreeze': dbg && typeof dbg.setParticleViewFreeze === 'function' ? String(dbg.setParticleViewFreeze().override) : 'none',
      'renderer.renderBufferDirect': own(sm.renderer, 'renderBufferDirect') ? idOf(sm.renderer.renderBufferDirect) : 'proto',
      'serverObjectManager.remoteTransitionWorld': ac.serverObjectManager && 'remoteTransitionWorld' in ac.serverObjectManager ? (ac.serverObjectManager.remoteTransitionWorld === null ? 'null' : 'set') : 'none',
      'gameUI.appendLineToTab': own(ac.gameUI, 'appendLineToTab') ? idOf(ac.gameUI.appendLineToTab) : 'proto',
      'combatOverlay.frame': ac.combatOverlay ? (own(ac.combatOverlay, 'frame') ? idOf(ac.combatOverlay.frame) : 'proto') : 'none',
      'spellEffects.update': ac.spellEffects ? (own(ac.spellEffects, 'update') ? idOf(ac.spellEffects.update) : 'proto') : 'none',
      'hudContainer.visibility': c && c.style ? String(c.style.visibility) : 'none',
      // perf/indoor-shadow-skip: the indoor skip switch (shadows.indoorskip.off) is module state too; the shadows report is where it reads.
      'gfxDebug.shadowIndoorSkip': ac.gfxDebug && typeof ac.gfxDebug.info === 'function' && ac.gfxDebug.info().shadows ? String(ac.gfxDebug.info().shadows.indoorSkip) : 'none',
      // the shadow fit (shadows.fit.*) is module state too: its reach and map side read from the shadows report.
      'gfxDebug.shadowFit': ac.gfxDebug && typeof ac.gfxDebug.info === 'function' && ac.gfxDebug.info().shadows ? String(ac.gfxDebug.info().shadows.reachM) + '/' + String(ac.gfxDebug.info().shadows.mapSize) : 'none',
      // acgl2 is the only renderer: whether it is enabled (absent = a page without the acgl2 handle).
      'acgl2.enabled': ac.acgl2 ? String(ac.acgl2.enabled) : 'none',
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
