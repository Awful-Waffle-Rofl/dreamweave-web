/**
 * The three.js residue census (tools/acgl2-three-census.ts): what three.js still draws in a frame while acgl2 is on, draw by draw.
 *
 * The page task wraps WebGLRenderer.renderBufferDirect (every three draw, shadow depth draws included, goes through it) for a few frozen
 * frames and records, per draw: the object, its ancestor names, the owning server object (guid, wcid, player or wielded), the material and
 * the program it ran, the layer masks, the triangles, and whether acgl2 drew the same ROOT this frame (the `acgl2DrawnFrame` stamp the object
 * feed writes on every root it posed; the newest stamp value is this frame's). A BatchedMesh draw stands for many parts: its row lists the
 * roots whose parts it shows, and how many of those roots acgl2 drew (a part shown under a root acgl2 drew is a double draw).
 *
 * M6 counts EVERY three render in a frame as world-frame residue (the goal is three drawing nothing in the world frame): the shadow pass, the
 * hook-time renders GfxPipeline `before`s run (water mirror, sky captures, haze probe), the sky pre-pass, the post / composite FullScreenQuad
 * draws and the main pass. The only exemption is a draw whose root carries one of the four overlay names (OVERLAY_ROOT_RE). Hook-time renders
 * run before drawAcgl2Frame resets renderer.info, so the per-render() pass counts below come from this tool's own draw counter, not from info.
 *
 * The page half is a source string (no backtick may appear inside it); the pure half classifies and tabulates the rows, so the rules are
 * pinned by tests/verify-acgl2-three-census.ts and can be re-run on a saved census JSON without a browser.
 */

/** One three.js draw as the page records it. */
export interface CensusRow {
  frame: number;
  /** 'main' (the scene), 'shadow' (a depth draw, scene null) or 'other:<scene name>'. */
  pass: string;
  type: string;
  name: string;
  /** Ancestor names, the object first, folded (hex runs to #). */
  chain: string[];
  rootName: string;
  rootType: string;
  /** Server object guid of the root (from its `server_<hex>_` name), or null. */
  guid: number | null;
  wcid: number | null;
  /** The root is the local player's model. */
  player: boolean;
  /** Some ancestor is a `wielded_` node. */
  wielded: boolean;
  material: string;
  materialName: string;
  program: string | null;
  blending: number;
  transparent: boolean;
  alphaTest: number;
  depthWrite: boolean;
  layers: number;
  cameraLayers: number;
  renderOrder: number;
  triangles: number;
  calls: number;
  /** The draw went into an offscreen render target (a shadow map, a mirror, a capture, a post stage) rather than the canvas. */
  rt: boolean;
  /** Instances an InstancedMesh draws (count), else 1. */
  instances: number;
  /** acgl2 stamped the root as drawn this frame (null: the root is not a server object, so the stamp does not apply). */
  acgl2Drew: boolean | null;
  /** Why acgl2 may have declined a server-object root (null for a drawn root or a non-object): what the feed's part-state test reads. */
  diag: { kids: string[]; rootUd: string[]; partUd: string[]; parts: number; translucency: number | null; physicsState: number | null; stamp: boolean } | null;
  /** A BatchedMesh (the object batch): the roots whose parts it shows. */
  batch: { shown: number; roots: number; rootsDrawnByAcgl2: number; partsUnderDrawnRoots: number; sample: string[] } | null;
}

/** The hooks' own report at one moment (the water sky capture, the water mirror, the haze probe); each part null when the page does not report it. */
export interface HookSnap {
  mirror: { rendered: boolean; reason: string; calls: number } | null;
  sky: { reason: string; refreshes: number; faces: number } | null;
  haze: { probeRefreshes: number; colour: string } | null;
}

export interface CensusPass { frame: number; scene: string; calls: number; triangles: number }

export interface CensusFrameResult {
  ok: boolean;
  why?: string;
  arm?: string;
  on?: boolean;
  enabledSeen?: boolean | null;
  frames?: number;
  rows?: CensusRow[];
  /** One entry per renderer.render() call (hook-time renders, the sky pre-pass, the main pass, post quads): the draws and triangles it made (counted per draw, not read from renderer.info, which acgl2 resets mid-frame). A draw is attributed to the INNERMOST render() it ran in, so the entries sum to the rows (a shadow draw inside the main render() counts for the main entry). */
  passes?: CensusPass[];
  /** The hooks' own report (__ac.gfxDebug.info()) before the measured frames and after each one; null snaps where the handle is not on the page. */
  /** The instrument's self-test draw went through the wrapped renderBufferDirect and was seen (then removed from the rows). */
  probeSeen?: boolean;
  /** `ac.acgl2.knobs.threeOff` after the measured frames: three renders nothing in the world frame, so a frame has no main pass at all. */
  threeOff?: boolean;
  /** acgl2's own `stats.draws` after each measured frame (null: not reachable). Under threeOff a frame that draws 0 is a clear, not a clean frame. */
  acgl2Draws?: Array<number | null>;
  /** acgl2's world-marker pass after each measured frame (`debugInstance().markers.stats`: items queued, draws made; null: not reachable). */
  acgl2Markers?: Array<{ items: number; draws: number } | null>;
  /** Visible three scene nodes named nav-beam, nav-ring or nav-label after each measured frame: the Nav waypoint overlay is showing on the three side. */
  navNodes?: number[];
  /** Why the self-test draw was or was not seen: the mesh it drew (null: no plain mesh found), the error it threw, how many scene nodes were scanned. */
  probeInfo?: { mesh: string | null; error: string | null; scanned: number } | null;
  /** The skybox's cloudTime (seconds) after each measured frame: rises when the clock advances (--advance), constant when frozen; null where not reachable. */
  cloudTimes?: Array<number | null>;
  hooks?: { before: HookSnap | null; frames: Array<{ frame: number; snap: HookSnap | null }> } | null;
  /** acgl2's own stats after the last frame. */
  stats?: Record<string, number> | null;
  /** Server objects, drawn roots (newest stamp), batch totals. */
  world?: { serverObjects: number | null; drawnRoots: number; batchShown: number | null; batched: number | null };
  /** The page's renderer info after the last frame (what the host's A/B tool already reports). */
  info?: { calls: number; triangles: number; programs: number | null };
}

/**
 * The page task: `warm` unmeasured frames, then `frames` census frames, with `arm` set the way the A/B tool sets it (`on`: acgl2 switch).
 * Time, Math.random and the camera are held still, like the A/B chunk. No backtick may appear in this string.
 */
export function censusTaskJs(on: boolean, arm: string, warm: number, frames: number, advanceMs = 0, forceThreeOff = false): string {
  const adv = Number.isFinite(advanceMs) && advanceMs > 0 ? advanceMs : 0;
  return `(() => {
  const on = ${JSON.stringify(on)}, armName = ${JSON.stringify(arm)};
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'no game loop hook' };
  const sm = ac.sceneManager, r = sm.renderer;
  const perf = window.performance, realNow = perf.now.bind(perf);
  const ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  const t0 = realNow(), d0 = Date.now(), adv = ${adv};
  let tick = 0;
  let seed = 0;
  const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  const cam0 = sm.camera; let pin = null;
  const hadOwnRbd = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'), prevRbd = r.renderBufferDirect;
  const hadOwnR = Object.prototype.hasOwnProperty.call(r, 'render'), prevR = r.render;
  const out = { ok: true, arm: armName, on, enabledSeen: null, frames: ${frames}, rows: [], passes: [], hooks: null, probeSeen: false, probeInfo: null, threeOff: false, acgl2Draws: [], acgl2Markers: [], navNodes: [], cloudTimes: [], stats: null, world: null, info: null };
  dbg.setAcgl2(on);
  // forceThreeOff: the arm's own knobs.threeOff (what ?acgl2threeoff=1 sets), set at the top of the try (before the warm frames); the page's value is put back in the finally.
  const forceOff = ${JSON.stringify(forceThreeOff === true)};
  const kn0 = ac.acgl2 && ac.acgl2.knobs ? ac.acgl2.knobs : null, offWas = kn0 ? kn0.threeOff : undefined;
  Object.defineProperty(perf, 'now', { value: () => t0 + tick * adv, configurable: true, writable: true }); Date.now = () => d0 + tick * adv;
  Math.random = seeded;
  const fold = (s) => String(s || '').replace(/[0-9a-fx]{6,}/g, '#');
  const rootOf = (o) => { let n = o; while (n.parent && !n.parent.isScene) n = n.parent; return n; };
  const stampOf = (root) => { for (const sym of Object.getOwnPropertySymbols(root)) if (sym.description === 'acgl2DrawnFrame') return root[sym]; return undefined; };
  // The hooks' own report, from the debug handle (acDebug-style, debug pages only): __ac.gfxDebug.info() carries water.sky (reason, refreshes, faces),
  // water.mirror (rendered, reason, calls) and haze (probeRefreshes). Snapshotted before the measured frames and after each one, so the verdict can
  // fail a frame where a hook reports a render the census did not count. Null where the handle is not on the page.
  const hookSnap = () => {
    try {
      const gd = ac.gfxDebug, i = gd && typeof gd.info === 'function' ? gd.info() : null;
      if (!i) return null;
      const w = i.water || null, m = w && w.mirror ? w.mirror : null, k = w && w.sky ? w.sky : null, h = i.haze || null;
      return {
        mirror: m ? { rendered: m.rendered === true, reason: String(m.reason), calls: Number(m.calls) || 0 } : null,
        sky: k ? { reason: String(k.reason), refreshes: Number(k.refreshes) || 0, faces: Number(k.faces) || 0 } : null,
        haze: h ? { probeRefreshes: Number(h.probeRefreshes) || 0, colour: String(h.colour) } : null,
      };
    } catch (e) { return null; }
  };
  let frameNo = 0, measuring = false;
  const pending = [];
  const stack = [];
  try {
    if (forceOff && kn0) kn0.threeOff = true; // inside the try, so a throw anywhere after this still restores the page value
    sm.render = function () {
      const c = sm.camera;
      if (c === cam0 && c.position && c.quaternion) {
        if (!pin) pin = { p: c.position.toArray(), q: c.quaternion.toArray(), s: c.scale.toArray() };
        else { c.position.fromArray(pin.p); c.quaternion.fromArray(pin.q); c.scale.fromArray(pin.s); c.updateMatrixWorld(true); }
      }
      return prevRender.apply(this, arguments);
    };
    const one = () => {
      reseed(); tick++;
      window.requestAnimationFrame = () => 0;
      try { T.loop(adv > 0 ? t0 + tick * adv : 0); } finally { window.requestAnimationFrame = realRaf; }
    };
    for (let i = 0; i < ${warm}; i++) one();
    const tagOf = (scene) => (scene === null || scene === undefined) ? 'shadow' : scene === sm.scene ? 'main' : 'other:' + fold(scene.name || scene.type);
    r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
      const c0 = r.info.render.calls, t0c = r.info.render.triangles;
      const res = prevRbd.apply(this, arguments);
      if (measuring) {
        const tris = r.info.render.triangles - t0c;
        pending.push({ frame: frameNo, pass: tagOf(scene), object, material, camera, calls: 1, tris, rt: r.getRenderTarget() !== null });
        if (stack.length) { const e = stack[stack.length - 1]; e.draws += 1; e.tris += tris; }
      }
      return res;
    };
    r.render = function (scene, camera) {
      const ent = { frame: frameNo, scene: tagOf(scene), calls: 0, triangles: 0, draws: 0, tris: 0 };
      if (measuring) stack.push(ent);
      try { return prevR.apply(this, arguments); } finally {
        if (measuring) { stack.pop(); out.passes.push({ frame: ent.frame, scene: ent.scene, calls: ent.draws, triangles: ent.tris }); }
      }
    };
    out.hooks = { before: hookSnap(), frames: [] };
    measuring = true;
    // Self-test of the instrument: one real draw through the wrapped renderBufferDirect (a clone of a plain world mesh, rendered in a scratch scene). If the
    // wrapper does not see it, nothing it records can be trusted, so the gate fails. The probe row and its pass entry are removed again.
    {
      const plain = (o) => o.isMesh && !o.isInstancedMesh && !o.isBatchedMesh && !o.isSkinnedMesh && o.geometry && o.material && !Array.isArray(o.material);
      const st = [sm.scene]; let pm = null, guard = 0;
      while (st.length && guard++ < 20000) { const o = st.pop(); if (o !== sm.scene && plain(o)) { pm = o; break; } for (const k of o.children || []) st.push(k); }
      const n0 = pending.length, p0 = out.passes.length;
      let perr = null;
      // renderBufferDirect needs three's render state, which only exists inside render(): so the probe is a real render() of a scratch scene holding
      // a clone of that mesh (shared geometry and material), autoClear off, into the current target. The next frame redraws everything.
      if (pm) {
        const prevAuto = r.autoClear;
        try {
          const sc = new sm.scene.constructor(); const c = pm.clone(false);
          c.frustumCulled = false; c.visible = true; c.layers.mask = (sm.camera.layers && sm.camera.layers.mask) || 1; sc.add(c);
          r.autoClear = false; r.render(sc, sm.camera);
        } catch (e) { perr = String(e && e.message ? e.message : e).slice(0, 200); } finally { r.autoClear = prevAuto; }
      }
      out.probeSeen = pending.length > n0;
      out.probeInfo = { mesh: pm ? (fold(pm.name) || pm.type) : null, error: perr, scanned: guard };
      pending.length = n0; out.passes.length = p0;
    }
    for (let i = 0; i < ${frames}; i++) {
      frameNo = i; one();
      out.hooks.frames.push({ frame: i, snap: hookSnap() });
      let ct = null; try { ct = ac.skybox && typeof ac.skybox.cloudTime === 'number' ? ac.skybox.cloudTime : null; } catch (e) { ct = null; }
      out.cloudTimes.push(ct);
      out.acgl2Draws.push(ac.acgl2 && ac.acgl2.stats && typeof ac.acgl2.stats.draws === 'number' ? ac.acgl2.stats.draws : null);
      let mk = null;
      try {
        const inst = ac.acgl2 && typeof ac.acgl2.debugInstance === 'function' ? ac.acgl2.debugInstance() : null;
        const ms = inst && inst.markers ? inst.markers.stats : null;
        if (ms && typeof ms.items === 'number' && typeof ms.draws === 'number') mk = { items: ms.items, draws: ms.draws };
      } catch (e) { mk = null; }
      out.acgl2Markers.push(mk);
      let nn = 0;
      try { sm.scene.traverse((o) => { if (o.visible && (o.name === 'nav-beam' || o.name === 'nav-ring' || o.name === 'nav-label')) nn++; }); } catch (e) { nn = 0; }
      out.navNodes.push(nn);
    }
    measuring = false;
    out.enabledSeen = ac.acgl2 ? ac.acgl2.enabled === true : null;
    out.threeOff = !!(ac.acgl2 && ac.acgl2.knobs && ac.acgl2.knobs.threeOff === true);
    // The roots acgl2 posed in its newest object update carry the newest stamp: those are the roots acgl2 drew this frame.
    let max = -1, drawnRoots = 0;
    const stamped = [];
    for (const root of sm.scene.children) { const v = stampOf(root); if (v !== undefined) { stamped.push([root, v]); if (v > max) max = v; } }
    if (out.enabledSeen) for (const [root, v] of stamped) if (v === max) drawnRoots++;
    const drew = (root) => (out.enabledSeen && stampOf(root) !== undefined) ? stampOf(root) === max : false;
    const som = ac.serverObjectManager, all = som && som.getAllObjects ? som.getAllObjects() : null;
    const reg = window.__acObjectBatch || null;
    const classOf = new Map();
    if (reg && reg.batchClasses) for (const c of reg.batchClasses.values()) classOf.set(c.mesh, c);
    for (const p of pending) {
      const o = p.object, m = p.material, root = rootOf(o);
      const chain = []; for (let n = o; n && !n.isScene && chain.length < 8; n = n.parent) chain.push(fold(n.name) || ('<' + n.type + '>'));
      const rn = root.name || '';
      const mm = /^server_([0-9a-f]+)_/.exec(rn);
      const guid = mm ? parseInt(mm[1], 16) : null;
      const so = guid !== null && all ? all.get(guid) : null;
      const wielded = chain.some((x) => /^wielded_/.test(x));
      let batch = null;
      const cls = classOf.get(o);
      if (cls) {
        const roots = new Map();
        let shown = 0;
        for (const e of cls.entries) if (e.shown) { shown++; if (e.root) roots.set(e.root, (roots.get(e.root) || 0) + 1); }
        let rd = 0, under = 0; const sample = [];
        for (const [rt, n] of roots) { if (drew(rt)) { rd++; under += n; } if (sample.length < 6) sample.push(fold(rt.name) + (drew(rt) ? ' (acgl2 drew)' : '')); }
        batch = { shown, roots: roots.size, rootsDrawnByAcgl2: rd, partsUnderDrawnRoots: under, sample };
      }
      let prog = null;
      try { const pr = r.properties.get(m); prog = pr && pr.currentProgram ? (pr.currentProgram.name || null) : null; } catch (e) { prog = null; }
      let diag = null;
      if (guid !== null && !drew(root)) {
        const parts = root.children.filter((k) => /^part_/.test(k.name));
        diag = { kids: root.children.slice(0, 5).map((k) => fold(k.name) + ':' + k.type), rootUd: Object.keys(root.userData || {}).slice(0, 12),
          partUd: parts.length ? Object.keys(parts[0].userData || {}).slice(0, 12) : [], parts: parts.length,
          translucency: so && typeof so.translucency === 'number' ? so.translucency : null, physicsState: so && typeof so.physicsState === 'number' ? so.physicsState : null, stamp: stampOf(root) !== undefined };
      }
      out.rows.push({
        frame: p.frame, pass: p.pass, type: o.type, name: fold(o.name), chain, rootName: fold(rn), rootType: root.type,
        guid, wcid: so && typeof so.weenieClassId === 'number' ? so.weenieClassId : null,
        player: !!(ac.playerModel && root === ac.playerModel), wielded,
        material: m.type, materialName: fold(m.name), program: prog, blending: m.blending, transparent: !!m.transparent, alphaTest: m.alphaTest || 0, depthWrite: m.depthWrite !== false,
        layers: o.layers ? o.layers.mask : 0, cameraLayers: p.camera && p.camera.layers ? p.camera.layers.mask : 0, renderOrder: o.renderOrder || 0,
        triangles: p.tris, calls: p.calls, rt: p.rt, instances: o.isInstancedMesh ? o.count : 1,
        acgl2Drew: guid !== null ? drew(root) : null, diag, batch,
      });
    }
    out.stats = ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null;
    const bs = reg ? reg.stats() : null;
    out.world = { serverObjects: all ? all.size : null, drawnRoots, batchShown: bs ? bs.batchedVisible : null, batched: bs ? bs.batched : null };
    out.info = { calls: r.info.render.calls, triangles: r.info.render.triangles, programs: r.info.programs ? r.info.programs.length : null };
  } finally {
    measuring = false;
    if (forceOff && kn0) kn0.threeOff = offWas;
    if (hadOwnRbd) r.renderBufferDirect = prevRbd; else delete r.renderBufferDirect;
    if (hadOwnR) r.render = prevR; else delete r.render;
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom; window.requestAnimationFrame = realRaf;
  }
  return out;
})()`;
}

// ---- the pure half ----------------------------------------------------------------------------------------------------------------

/** Who owns a three draw. */
export type Owner =
  | 'server-object' | 'player' | 'wielded' | 'object-batch'
  | 'terrain' | 'horizon-ring' | 'sky' | 'sky-dome' | 'water' | 'particles' | 'cell' | 'static' | 'post-process' | 'ui-overlay' | 'other';

/**
 * The roots of the four tagged overlays (QuestMarkerOverlay, PinBeamOverlay, NavWaypointOverlay, PatrolMarkerOverlay), by the names they give
 * their scene children, warmups included. A draw whose root (or any ancestor) carries one is the only exemption from the M6 residue count.
 * The names are copied here on purpose (the census does not import the overlay modules): a rename turns the overlay into residue, which is loud.
 */
export const OVERLAY_ROOT_RE = /^(quest-marker|pin-beam|pin-pool|pin-label|nav-beam|nav-ring|nav-label|patrol-markers)(-warmup)?$/;

/**
 * A row is an overlay draw when its ROOT node carries an overlay name, or it is a direct child of a root that is not a server object and the child
 * carries one. An overlay name on a deeper descendant, or under a server-object root, is not exempt (it would hide real residue).
 */
export function isOverlayRow(row: Pick<CensusRow, 'guid' | 'chain' | 'rootName'>): boolean {
  if (OVERLAY_ROOT_RE.test(row.rootName)) return true;
  return row.guid === null && row.chain.length === 2 && OVERLAY_ROOT_RE.test(row.chain[0]);
}

/** The census class of a draw: A double draw (acgl2 also drew it), B not yet ported (an M6 work item), C intended three (UI or overlay). */
export type Verdict = 'A' | 'B' | 'C';

const RULES: ReadonlyArray<readonly [Owner, RegExp]> = [
  ['horizon-ring', /horizon/i],
  ['terrain', /terrain|landscape|landblock_ground|ground_pool|height/i],
  ['sky', /sky|cloud|sun|moon|star|weather|horizon|fog_dome/i],
  ['water', /water|ocean|river/i],
  ['particles', /particle|emitter|effect|vfx|spark|trail|decal/i],
  ['cell', /envcell|^cell|dungeon|indoor|portal_?punch/i],
  ['static', /gfxobj|static|scenery|building|landblock|lb_|physcoll/i],
];

/** The owner of a row, from what the page recorded (rules are checked on the chain names, nearest ancestor first). */
export function ownerOf(row: Pick<CensusRow, 'guid' | 'player' | 'wielded' | 'name' | 'rootName' | 'chain' | 'batch' | 'pass' | 'material'>): Owner {
  // The four tagged overlays are the only exemption; a looser name match (label, ring, marker) would hide real residue.
  if (isOverlayRow(row)) return 'ui-overlay';
  // three's FullScreenQuad passes (bloom, AO, copy: renderer.render(mesh, camera)) are the Enhanced post chain; they count as residue.
  if (row.pass === 'other:Mesh') return 'post-process';
  // The one unnamed ShaderMaterial mesh in the sky pre-pass scene is the sky dome (SkyboxRenderer): acgl2 does not draw it.
  if (row.pass === 'other:Scene' && row.material === 'ShaderMaterial' && row.rootName === '') return 'sky-dome';
  if (row.batch) return 'object-batch';
  if (row.player) return row.wielded ? 'wielded' : 'player';
  if (row.guid !== null) return row.wielded ? 'wielded' : 'server-object';
  const names = [row.name, ...row.chain, row.rootName];
  for (const [owner, re] of RULES) if (names.some((n) => re.test(n))) return owner;
  return 'other';
}

/**
 * The verdict of a row. A: a server-object (or batch) draw whose root acgl2 also drew. C: a tagged overlay draw (stays three). Everything else is
 * B, not yet ported - the post chain included - and a shadow-pass draw is B too unless its caster root was drawn by acgl2 (three then draws the
 * caster only for the depth map, which is not a double draw of pixels; see the report, it is listed separately).
 */
export function verdictOf(row: CensusRow): Verdict {
  const owner = ownerOf(row);
  if (owner === 'ui-overlay') return 'C';
  if (row.batch) return row.batch.partsUnderDrawnRoots > 0 && row.pass === 'main' ? 'A' : 'B';
  if (row.acgl2Drew === true && row.pass === 'main') return 'A';
  return 'B';
}

export interface CensusLine { pass: string; owner: Owner; verdict: Verdict; program: string; layers: number; draws: number; triangles: number; sample: string }

/** Rows of one frame folded by (pass, owner, verdict, program, layer mask): the table the report prints. */
export function summarizeCensus(rows: readonly CensusRow[], frame: number): CensusLine[] {
  const m = new Map<string, CensusLine>();
  for (const r of rows) {
    if (r.frame !== frame) continue;
    const owner = ownerOf(r), verdict = verdictOf(r), program = r.program ?? r.material;
    const key = [r.pass, owner, verdict, program, r.layers].join('|');
    const l = m.get(key) ?? { pass: r.pass, owner, verdict, program, layers: r.layers, draws: 0, triangles: 0, sample: r.rootName || r.name };
    l.draws += 1;
    l.triangles += r.triangles;
    m.set(key, l);
  }
  return [...m.values()].sort((a, b) => b.triangles - a.triangles);
}

export function formatCensus(lines: readonly CensusLine[]): string {
  const head = '| pass | owner | verdict | program | layers | draws | triangles | sample root |\n|---|---|---|---|---|---|---|---|';
  const body = lines.map((l) => `| ${l.pass} | ${l.owner} | ${l.verdict} | ${l.program} | ${l.layers} | ${l.draws} | ${l.triangles} | ${l.sample} |`);
  return [head, ...body].join('\n');
}

/**
 * The source of a draw for the M6 residue breakdown: which three render made it. 'overlay' is the exemption; every other source counts.
 * shadow-pass (scene null), post-composite (exactly the scene tag other:Mesh, a FullScreenQuad), sky-prepass (exactly other:Scene), hook:main-rt (a main-scene pass into an offscreen target), hook:<scene> (a named offscreen scene a
 * frame hook rendered: water mirror, sky capture, haze probe), main:<owner> (the main scene, by who owns the draw).
 */
export function sourceOf(row: CensusRow): string {
  const owner = ownerOf(row);
  if (owner === 'ui-overlay') return 'overlay';
  if (row.pass === 'shadow') return 'shadow-pass';
  if (row.pass === 'other:Mesh') return 'post-composite';
  if (row.pass === 'other:Scene') return 'sky-prepass';
  if (row.pass.startsWith('other:')) return `hook:${row.pass.slice('other:'.length)}`;
  if (row.rt) return 'hook:main-rt';
  return `main:${owner}`;
}

export interface Residue {
  /** Draws that are not overlay. Zero is the M6 goal. */
  total: number;
  overlay: number;
  /** Non-overlay draws per source, largest first. */
  bySource: Array<{ source: string; draws: number; triangles: number }>;
}

/** The residue of one frame (every non-overlay three draw), with the per-source breakdown. */
export function residueOf(rows: readonly CensusRow[], frame: number): Residue {
  const m = new Map<string, { draws: number; triangles: number }>();
  let overlay = 0, total = 0;
  for (const r of rows) {
    if (r.frame !== frame) continue;
    const s = sourceOf(r);
    if (s === 'overlay') { overlay++; continue; }
    total++;
    const e = m.get(s) ?? { draws: 0, triangles: 0 };
    e.draws++; e.triangles += r.triangles;
    m.set(s, e);
  }
  return { total, overlay, bySource: [...m].map(([source, v]) => ({ source, ...v })).sort((a, b) => b.draws - a.draws || a.source.localeCompare(b.source)) };
}

export function formatResidue(res: Residue): string {
  const head = `residue ${res.total} draws (overlay exempt: ${res.overlay})`;
  return [head, ...res.bySource.map((s) => `  ${s.source}: ${s.draws} draws, ${s.triangles} triangles`)].join('\n');
}

/** The evidence one measured arm leaves for the --expect-zero verdict. */
export interface ArmEvidence {
  arm: string;
  /** acgl2 was switched on for this arm. */
  on: boolean;
  /** Frames the page reports it measured. */
  frames: number;
  rows: readonly CensusRow[];
  passes: readonly CensusPass[];
  hooks?: { before: HookSnap | null; frames: ReadonlyArray<{ frame: number; snap: HookSnap | null }> } | null;
  /** The self-test draw was seen by the page's wrapper; without it an empty census proves nothing. */
  probeSeen?: boolean;
  /** The page reported `knobs.threeOff`: the main-pass-entry requirement is replaced by zero rows and zero three render() calls. */
  threeOff?: boolean;
  /** acgl2's `stats.draws` after each measured frame; under threeOff every entry must be above 0 (a clear frame records zero rows too). */
  acgl2Draws?: ReadonlyArray<number | null>;
  /** acgl2's world-marker pass per measured frame, and the visible three nodes of the Nav waypoint overlay per frame (see CensusFrameResult). */
  acgl2Markers?: ReadonlyArray<{ items: number; draws: number } | null>;
  navNodes?: ReadonlyArray<number>;
  /** The arm's spec asks for `knobs.threeOff` (an `acgl2-threeoff` arm): the page must report it on, or the arm measured the hybrid frame under a three-off name. */
  wantThreeOff?: boolean;
}

/**
 * Page task for --nav-waypoint: hands the Nav-to store (`__ac.navStore`, debug builds) a one-step route to (cell, x, y, z) so the waypoint overlay shows. Indicator 1 (a player-pin route: the
 * gray marker draws it; a quest route, indicator 0, draws nothing there). No backtick may appear in this string.
 */
export function navWaypointTaskJs(cell: number, x: number, y: number, z: number): string {
  return `(() => {
  const st = window.__ac && window.__ac.navStore;
  if (!st || typeof st.apply !== 'function') return { ok: false, why: '__ac.navStore is missing (this build predates the nav-store diagnostics handle, or debug globals are off)' };
  const step = { kind: 0, flags: 0, cell: ${cell >>> 0}, x: ${x}, y: ${y}, z: ${z}, realm: 1, distance: 10, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Census waypoint' };
  st.apply({ kind: 'snapshot', indicator: 1, serverNowUnix: 0, current: 0, reason: 0, steps: [step] });
  return { ok: st.state.kind === 'route' };
})()`;
}

/** The cell and local position of a scenario's "@teleloc 0xCELL [x y z] ..." line (null: not that shape). */
export function parseTeleloc(line: string): { cell: number; x: number; y: number; z: number } | null {
  const m = /^@teleloc\s+(0x[0-9a-fA-F]+)\s+\[\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\]/.exec(line.trim());
  return m ? { cell: Number(m[1]) >>> 0, x: Number(m[2]), y: Number(m[3]), z: Number(m[4]) } : null;
}

/** The scene tags of render() calls that are not a hook's own: the post quad and the two named hook carriers the verdict looks for separately. */
const NOT_OTHER_HOOK = new Set(['other:Mesh', 'other:dwWaMirror.carrier', 'other:dwShadow.carrier']);

/**
 * A hook that reports a render in a frame the census saw no matching render() in is a hollow sample. Per measured frame: the mirror reporting
 * rendered needs an other:dwWaMirror.carrier pass entry; the sky capture's faces and the haze probe's refreshes that moved need at least that many
 * other:* pass entries (a lower bound; acgl2's own sky pre-pass, one other:Scene entry a frame, is subtracted first). Where __ac.gfxDebug is not on the page there is
 * nothing to check, and that is a note, not a failure.
 */
export function hookVerdict(ev: Pick<ArmEvidence, 'passes' | 'hooks'>): { failures: string[]; notes: string[] } {
  const failures: string[] = [], notes: string[] = [];
  const h = ev.hooks;
  if (!h || h.frames.length === 0 || h.frames.every((f) => f.snap === null)) {
    notes.push('no hook report reachable from the page (__ac.gfxDebug.info() absent): a clean gate says nothing about hooks that did not render here');
    return { failures, notes };
  }
  let prev = h.before;
  for (const { frame, snap } of h.frames) {
    if (!snap) { notes.push(`frame ${frame}: no hook report`); continue; }
    const ps = ev.passes.filter((p) => p.frame === frame);
    const mirrorPasses = ps.filter((p) => p.scene === 'other:dwWaMirror.carrier').length;
    const otherAll = ps.filter((p) => p.scene.startsWith('other:') && !NOT_OTHER_HOOK.has(p.scene)).length;
    // acgl2's own sky pre-pass is one other:Scene entry per frame; it is not a hook's render, so it is taken off the count.
    const otherPasses = Math.max(0, otherAll - (ps.some((p) => p.scene === 'other:Scene') ? 1 : 0));
    const dFaces = (snap.sky?.faces ?? 0) - (prev?.sky?.faces ?? 0);
    const dHaze = (snap.haze?.probeRefreshes ?? 0) - (prev?.haze?.probeRefreshes ?? 0);
    notes.push(`frame ${frame}: mirror rendered=${snap.mirror?.rendered ?? '-'} reason=${snap.mirror?.reason ?? '-'} (census ${mirrorPasses} carrier renders); sky reason=${snap.sky?.reason ?? '-'} faces +${dFaces} refreshes ${snap.sky?.refreshes ?? '-'}; haze probeRefreshes +${dHaze} (census ${otherPasses} other renders)`);
    if (snap.mirror?.rendered && mirrorPasses === 0) failures.push(`frame ${frame}: the mirror reports it rendered but the census saw no other:dwWaMirror.carrier render`);
    if (dFaces + dHaze > 0 && otherPasses < dFaces + dHaze) failures.push(`frame ${frame}: sky capture +${dFaces} faces and haze probe +${dHaze} refreshes, but the census saw only ${otherPasses} other render() calls`);
    prev = snap;
  }
  return { failures, notes };
}

/**
 * The --expect-zero verdict, fail closed: no acgl2-on arm, an on-arm that measured fewer (or other) frames than asked, a self-test draw the wrapper did not see (an empty census is the goal state, not a failure), a frame with no
 * main pass entry (hybrid mode; under `knobs.threeOff` that requirement becomes zero rows and zero render() calls), a hook that rendered unseen, or any non-overlay draw all fail. A pass means clean in the steady state that was measured.
 */
export function expectZeroVerdict(arms: readonly ArmEvidence[], wantFrames: number, opts: { expectNavWaypoint?: boolean } = {}): { ok: boolean; failures: string[]; notes: string[] } {
  const failures: string[] = [], notes: string[] = [];
  const on = arms.filter((a) => a.on);
  if (on.length === 0) failures.push('no acgl2-on arm was measured (--arms must include one that switches acgl2 on)');
  if (!(wantFrames >= 1)) failures.push(`--frames must be at least 1 (got ${wantFrames})`);
  for (const a of on) {
    if (a.frames < 1) failures.push(`${a.arm}: measured ${a.frames} frames`);
    else if (a.frames !== wantFrames) failures.push(`${a.arm}: measured ${a.frames} frames, asked for ${wantFrames}`);
    if (a.probeSeen !== true) failures.push(`${a.arm}: the instrument's self-test draw was not seen (the renderBufferDirect wrapper is not live, so an empty census proves nothing)`);
    if (a.wantThreeOff === true && a.threeOff !== true) {
      // The arm is named for the three-off frame but the page reported knobs.threeOff false: the numbers below would be the hybrid frame's, and its shadow pass and post chain would read as three-off residue.
      failures.push(`${a.arm}: threeOff not on - the arm asks for knobs.threeOff but the page reported it off, so this measured the hybrid frame, not the three-off one`);
      continue;
    }
    if (a.threeOff === true) {
      // threeOff: three is never asked to render in the world frame, so there is no main pass entry to require. The goal state is the self-test
      // draw seen (above), zero rows (not even an overlay: acgl2 draws those here) and zero three render() calls.
      if (a.rows.length > 0) {
        const by = new Map<string, number>();
        for (const r of a.rows) by.set(sourceOf(r), (by.get(sourceOf(r)) ?? 0) + 1);
        failures.push(`${a.arm}: threeOff is on but three drew ${a.rows.length} draw(s): ${[...by].map(([k, v]) => `${k}=${v}`).join(', ')}`);
      }
      if (a.passes.length > 0) failures.push(`${a.arm}: threeOff is on but three made ${a.passes.length} render() call(s)`);
      // Zero rows is also what a CLEAR frame records (context lost, camera not outdoors or attached, inputs not mirrored): acgl2 must have drawn.
      const d = a.acgl2Draws ?? [];
      if (d.length !== wantFrames) failures.push(`${a.arm}: threeOff is on but acgl2 reported draws for ${d.length} of ${wantFrames} frames`);
      for (let f = 0; f < wantFrames; f++) {
        const n = d[f];
        if (typeof n !== 'number' || !(n > 0)) failures.push(`${a.arm}: threeOff is on but acgl2 drew nothing in frame ${f}`);
      }
      // --nav-waypoint: the waypoint's three nodes are showing (the overlay moved them), so acgl2's marker pass must have queued and drawn items in every frame. Three drew none of them (zero rows above).
      if (opts.expectNavWaypoint === true) {
        const nn = a.navNodes ?? [], mk = a.acgl2Markers ?? [];
        for (let f = 0; f < wantFrames; f++) {
          if (!((nn[f] ?? 0) > 0)) failures.push(`${a.arm}: --nav-waypoint but no nav-beam / nav-ring / nav-label node was visible in frame ${f} (the waypoint is not showing, so the arm proves nothing)`);
          const m = mk[f];
          if (!m) failures.push(`${a.arm}: --nav-waypoint but acgl2 reported no marker stats in frame ${f}`);
          else if (!(m.items > 0 && m.draws > 0)) failures.push(`${a.arm}: --nav-waypoint with the waypoint showing, but acgl2's marker pass queued ${m.items} item(s) and made ${m.draws} draw(s) in frame ${f}`);
        }
      }
    } else {
      for (let f = 0; f < wantFrames; f++) {
        if (!a.passes.some((p) => p.frame === f && p.scene === 'main')) failures.push(`${a.arm}: frame ${f} has no main pass entry`);
        const res = residueOf(a.rows, f);
        if (res.total > 0) failures.push(`${a.arm}: frame ${f} ${formatResidue(res).replace(/\n/g, '; ')}`);
      }
    }
    const hv = hookVerdict(a);
    failures.push(...hv.failures.map((x) => `${a.arm}: ${x}`));
    notes.push(...hv.notes.map((x) => `${a.arm}: ${x}`));
  }
  return { ok: failures.length === 0, failures, notes };
}

/**
 * The census tool honours an arm's `on` switch and, for the three-off arm, `threeOff`. Every other ArmSpec field (stage stops, legacy, sky, shadow, batch switches, ...) is an A/B-tool
 * knob the census never applies, so an arm that sets one would silently measure the plain acgl2 frame under a different name. Returns the names of the fields set that the census
 * would ignore (empty: the arm is honoured as named).
 */
export function ignoredArmFields(spec: Readonly<Record<string, unknown>>): string[] {
  const baseline: Record<string, unknown> = { stopAfter: 'none', noPorted: false, legacy: false, exec: 'default' };
  const honoured = new Set(['name', 'what', 'on', 'threeOff']);
  const out: string[] = [];
  for (const [k, v] of Object.entries(spec)) {
    if (honoured.has(k) || v === undefined) continue;
    if (k in baseline ? v !== baseline[k] : true) out.push(k);
  }
  return out;
}
