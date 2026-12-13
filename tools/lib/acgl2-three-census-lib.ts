/**
 * The three.js residue census (tools/acgl2-three-census.ts): what three.js still draws in a frame while acgl2 is on, draw by draw.
 *
 * The page task wraps WebGLRenderer.renderBufferDirect (every three draw, shadow depth draws included, goes through it) for a few frozen
 * frames and records, per draw: the object, its ancestor names, the owning server object (guid, wcid, player or wielded), the material and
 * the program it ran, the layer masks, the triangles, and whether acgl2 drew the same ROOT this frame (the `acgl2DrawnFrame` stamp the object
 * feed writes on every root it posed; the newest stamp value is this frame's). A BatchedMesh draw stands for many parts: its row lists the
 * roots whose parts it shows, and how many of those roots acgl2 drew (a part shown under a root acgl2 drew is a double draw).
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
  /** Instances an InstancedMesh draws (count), else 1. */
  instances: number;
  /** acgl2 stamped the root as drawn this frame (null: the root is not a server object, so the stamp does not apply). */
  acgl2Drew: boolean | null;
  /** Why acgl2 may have declined a server-object root (null for a drawn root or a non-object): what the feed's part-state test reads. */
  diag: { kids: string[]; rootUd: string[]; partUd: string[]; parts: number; translucency: number | null; physicsState: number | null; stamp: boolean } | null;
  /** A BatchedMesh (the object batch): the roots whose parts it shows. */
  batch: { shown: number; roots: number; rootsDrawnByAcgl2: number; partsUnderDrawnRoots: number; sample: string[] } | null;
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
  /** One entry per renderer.render() call (the sky pre-pass, the main pass, an overlay): the info it left. */
  passes?: CensusPass[];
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
export function censusTaskJs(on: boolean, arm: string, warm: number, frames: number): string {
  return `(() => {
  const on = ${JSON.stringify(on)}, armName = ${JSON.stringify(arm)};
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'no game loop hook' };
  const sm = ac.sceneManager, r = sm.renderer;
  const perf = window.performance, realNow = perf.now.bind(perf);
  const ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  const t0 = realNow(), d0 = Date.now();
  let seed = 0;
  const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  const cam0 = sm.camera; let pin = null;
  const hadOwnRbd = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'), prevRbd = r.renderBufferDirect;
  const hadOwnR = Object.prototype.hasOwnProperty.call(r, 'render'), prevR = r.render;
  const out = { ok: true, arm: armName, on, enabledSeen: null, frames: ${frames}, rows: [], passes: [], stats: null, world: null, info: null };
  dbg.setAcgl2(on);
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true }); Date.now = () => d0;
  Math.random = seeded;
  const fold = (s) => String(s || '').replace(/[0-9a-fx]{6,}/g, '#');
  const rootOf = (o) => { let n = o; while (n.parent && !n.parent.isScene) n = n.parent; return n; };
  const stampOf = (root) => { for (const sym of Object.getOwnPropertySymbols(root)) if (sym.description === 'acgl2DrawnFrame') return root[sym]; return undefined; };
  let frameNo = 0, measuring = false;
  const pending = [];
  try {
    sm.render = function () {
      const c = sm.camera;
      if (c === cam0 && c.position && c.quaternion) {
        if (!pin) pin = { p: c.position.toArray(), q: c.quaternion.toArray(), s: c.scale.toArray() };
        else { c.position.fromArray(pin.p); c.quaternion.fromArray(pin.q); c.scale.fromArray(pin.s); c.updateMatrixWorld(true); }
      }
      return prevRender.apply(this, arguments);
    };
    const one = () => {
      reseed();
      window.requestAnimationFrame = () => 0;
      try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; }
    };
    for (let i = 0; i < ${warm}; i++) one();
    const tagOf = (scene) => (scene === null || scene === undefined) ? 'shadow' : scene === sm.scene ? 'main' : 'other:' + fold(scene.name || scene.type);
    r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
      const c0 = r.info.render.calls, t0c = r.info.render.triangles;
      const res = prevRbd.apply(this, arguments);
      if (measuring) pending.push({ frame: frameNo, pass: tagOf(scene), object, material, camera, calls: r.info.render.calls - c0, tris: r.info.render.triangles - t0c });
      return res;
    };
    r.render = function (scene, camera) {
      const res = prevR.apply(this, arguments);
      if (measuring) out.passes.push({ frame: frameNo, scene: tagOf(scene), calls: r.info.render.calls, triangles: r.info.render.triangles });
      return res;
    };
    measuring = true;
    for (let i = 0; i < ${frames}; i++) { frameNo = i; one(); }
    measuring = false;
    out.enabledSeen = ac.acgl2 ? ac.acgl2.enabled === true : null;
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
        triangles: p.tris, calls: p.calls, instances: o.isInstancedMesh ? o.count : 1,
        acgl2Drew: guid !== null ? drew(root) : null, diag, batch,
      });
    }
    out.stats = ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null;
    const bs = reg ? reg.stats() : null;
    out.world = { serverObjects: all ? all.size : null, drawnRoots, batchShown: bs ? bs.batchedVisible : null, batched: bs ? bs.batched : null };
    out.info = { calls: r.info.render.calls, triangles: r.info.render.triangles, programs: r.info.programs ? r.info.programs.length : null };
  } finally {
    measuring = false;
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
  ['ui-overlay', /overlay|hud|label|nameplate|marker|healthbar|selection|ring|billboard|ui_/i],
];

/** The owner of a row, from what the page recorded (rules are checked on the chain names, nearest ancestor first). */
export function ownerOf(row: Pick<CensusRow, 'guid' | 'player' | 'wielded' | 'name' | 'rootName' | 'chain' | 'batch' | 'pass' | 'material'>): Owner {
  // three's FullScreenQuad passes (bloom, AO, copy: renderer.render(mesh, camera)) are the Enhanced post chain, not the world.
  if (row.pass.startsWith('other:Mesh')) return 'post-process';
  // The one unnamed ShaderMaterial mesh in the sky pre-pass scene is the sky dome (SkyboxRenderer): acgl2 does not draw it.
  if (row.pass.startsWith('other:Scene') && row.material === 'ShaderMaterial' && row.rootName === '') return 'sky-dome';
  if (row.batch) return 'object-batch';
  if (row.player) return row.wielded ? 'wielded' : 'player';
  if (row.guid !== null) return row.wielded ? 'wielded' : 'server-object';
  const names = [row.name, ...row.chain, row.rootName];
  for (const [owner, re] of RULES) if (names.some((n) => re.test(n))) return owner;
  return 'other';
}

/**
 * The verdict of a row. A: a server-object (or batch) draw whose root acgl2 also drew. C: a UI / overlay draw (stays three). Everything else is
 * B, not yet ported - a shadow-pass draw is B too unless its caster root was drawn by acgl2 (three then draws the caster only for the depth map,
 * which is not a double draw of pixels; see the report, it is listed separately).
 */
export function verdictOf(row: CensusRow): Verdict {
  const owner = ownerOf(row);
  if (owner === 'ui-overlay' || owner === 'post-process') return 'C';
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
