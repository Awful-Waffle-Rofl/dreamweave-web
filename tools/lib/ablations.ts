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
 * What "hidden" means for the matrix walk: the scene's per-frame matrix walk stops at a hidden TOP-LEVEL child (scene/HiddenSubtreeMatrixSkip.ts), and
 * every pooled mesh, server-object mesh and sky root is a top-level child, so a hidden kind sheds its matrix walk AND its draw submission. A kind's
 * delta is therefore the whole of its frame cost on those two paths, which is what the ablation is for. It does not shed the kind's per-frame JS
 * outside the scene (objects.anim and hud.hidden stub those separately).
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
 * seen, so a root that was already hidden goes back hidden. Re-applying re-hides roots the game showed again and picks up new ones.
 */
function hideRootsApply(name: string, rootsJs: string): string {
  return `(() => {
    const S = (window.__perfAbl ||= {}); const rec = (S[${JSON.stringify(name)}] ||= { prev: new Map() });
    let hidden = 0;
    for (const o of (${rootsJs})()) { if (!o) continue; if (!rec.prev.has(o)) rec.prev.set(o, o.visible); if (o.visible) hidden++; o.visible = false; }
    return { roots: rec.prev.size, hiddenNow: hidden };
  })()`;
}

function hideRootsRevert(name: string): string {
  return `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(name)}]; if (!rec) return { restored: 0 };
    let n = 0; for (const [o, v] of rec.prev) { o.visible = v; n++; }
    delete S[${JSON.stringify(name)}]; return { restored: n };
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
function hiddenKind(name: string, describe: string, rootsJs: string): Ablation {
  return {
    name, describe,
    apply: hideRootsApply(name, rootsJs),
    revert: hideRootsRevert(name),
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

/** The pooled building exteriors, plus the building fallback meshes the streamer keeps (LandblockObjectStreamer.loadedBuildingMeshes). */
export const BUILDING_ROOTS_JS = `() => {
  const out = (${poolRoots('bldginst')})();
  const lo = window.__ac.landblockObjects;
  if (lo && lo.loadedBuildingMeshes) for (const list of lo.loadedBuildingMeshes.values()) for (const m of list) out.push(m);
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
 * Put a stub in place of one property of `holderJs`'s object: records whether the property was an own property and its value, so revert puts back
 * exactly that (the saved value, or no own property when the method lives on the prototype). `extraApply` / `extraRevert` run inside the same record.
 */
function stubApply(name: string, holderJs: string, prop: string, stubJs: string, extra = ''): string {
  return `(() => {
    const holder = (${holderJs}); if (!holder) throw new Error(${JSON.stringify(name)} + ': the handle is missing');
    const S = (window.__perfAbl ||= {}); if (S[${JSON.stringify(name)}]) return { already: true };
    const rec = S[${JSON.stringify(name)}] = { own: Object.prototype.hasOwnProperty.call(holder, ${JSON.stringify(prop)}), fn: holder[${JSON.stringify(prop)}], swallowed: 0 };
    holder[${JSON.stringify(prop)}] = (${stubJs});
    const info = { stubbed: ${JSON.stringify(prop)} };
    ${extra}
    return info;
  })()`;
}

function stubRevert(name: string, holderJs: string, prop: string, extra = ''): string {
  return `(() => {
    const S = window.__perfAbl; const rec = S && S[${JSON.stringify(name)}]; if (!rec) return { restored: false };
    const holder = (${holderJs});
    if (holder) { if (rec.own) holder[${JSON.stringify(prop)}] = rec.fn; else delete holder[${JSON.stringify(prop)}]; }
    ${extra}
    delete S[${JSON.stringify(name)}]; return { restored: true, swallowed: rec.swallowed };
  })()`;
}

const SOM = `window.__ac.serverObjectManager`;
const GAME_UI = `window.__ac.gameUI`;
const SM = `window.__ac.sceneManager`;

const objectsAnim: Ablation = {
  name: 'objects.anim',
  describe: 'stubs ServerObjectManager.updateAnimations (creature sequences, remote physics, projectiles, default animations); the objects still draw and the animation state is left untouched, so it resumes where it stopped',
  apply: stubApply('objects.anim', SOM, 'updateAnimations', `function () { window.__perfAbl['objects.anim'].swallowed++; }`,
    `try { info.animatedObjects = holder.animatedObjects.size; } catch (e) { info.animatedObjects = null; } info.objects = holder.getAllObjects().size;`),
  revert: stubRevert('objects.anim', SOM, 'updateAnimations'),
  control: { quantity: 'real ServerObjectManager.updateAnimations calls per frame', observe: observeCallsJs(SOM, 'updateAnimations'), expect: { kind: 'zero' } },
};

const hudHidden: Ablation = {
  name: 'hud.hidden',
  describe: 'stubs GameUI.updateHUD (the per-frame HUD DOM update) and hides the HUD container; the radar feed and selection queries in the same frame phase still run',
  apply: stubApply('hud.hidden', GAME_UI, 'updateHUD', `function () { window.__perfAbl['hud.hidden'].swallowed++; }`,
    `const c = holder.container; rec.container = c && c.style ? c : null; if (rec.container) { rec.vis = c.style.visibility; c.style.visibility = 'hidden'; } info.domHidden = !!rec.container;`),
  revert: stubRevert('hud.hidden', GAME_UI, 'updateHUD', `if (rec.container) rec.container.style.visibility = rec.vis;`),
  control: { quantity: 'real GameUI.updateHUD calls per frame', observe: observeCallsJs(GAME_UI, 'updateHUD'), expect: { kind: 'zero' } },
};

const renderNull: Ablation = {
  name: 'render.null',
  describe: 'skips the whole world draw (SceneManager.frameHook replaced by a no-op: no matrix update inside render, no submission, no post or shadow pass): the null-draw control, everything else in the frame still runs',
  apply: stubApply('render.null', SM, 'frameHook', `function () { window.__perfAbl['render.null'].swallowed++; }`),
  revert: stubRevert('render.null', SM, 'frameHook'),
  control: { quantity: 'draws per frame, whole scene', observe: observeDrawsJs(`() => [${SCENE}]`), expect: { kind: 'dropBy', frac: 0.95 } },
};

const particlesHidden: Ablation = {
  name: 'particles.hidden',
  describe: 'hides every particle object (inline-ab hideParticlesTask: particles_<id> emitter groups and particle_gfx<n> meshes)',
  apply: `(() => ({ hidden: (${hideParticlesTask()}) }))()`,
  revert: `(() => ({ restored: (${restoreParticlesTask()}) }))()`,
  control: { quantity: 'draws per frame under the particle objects', observe: observeDrawsJs(PARTICLE_ROOTS_JS), expect: { kind: 'zero' } },
};

/** The v1 catalog, in the plan's order. */
export const ABLATIONS: readonly Ablation[] = [
  objectsAnim,
  hiddenKind('objects.hidden', 'hides every server-object mesh except the local player (creatures, NPCs, items on the ground); their animation still runs unless objects.anim is also on', OBJECT_ROOTS_JS),
  hiddenKind('buildings.hidden', 'hides the pooled building exteriors (bldginst_*) and the streamer\'s building fallback meshes; interiors (EnvCell) are not touched', BUILDING_ROOTS_JS),
  hiddenKind('scenery.hidden', 'hides the pooled landscape scenery (sceneryinst_*: trees, rocks, plants); landblock statics (staticinst_*) are not touched', poolRoots('sceneryinst')),
  hiddenKind('statics.hidden', 'hides the pooled landblock statics (staticinst_*: wells, carts, signs); scenery (sceneryinst_*) is not touched', poolRoots('staticinst')),
  hiddenKind('terrain.hidden', 'hides the terrain pool meshes (base, road and blend overlays); the horizon ring (dw-horizon-sector) is not touched', TERRAIN_ROOTS_JS),
  particlesHidden,
  hiddenKind('sky.hidden', 'hides the retail sky box and its sky objects and the Veil sphere and stars; the scene background colour and fog still apply', SKY_ROOTS_JS),
  hudHidden,
  renderNull,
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
      'gameUI.updateHUD': own(ac.gameUI, 'updateHUD') ? idOf(ac.gameUI.updateHUD) : 'proto',
      'sceneManager.frameHook': idOf(sm.frameHook),
      'renderer.renderBufferDirect': own(sm.renderer, 'renderBufferDirect') ? idOf(sm.renderer.renderBufferDirect) : 'proto',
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
