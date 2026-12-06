/**
 * Visibility census: which of the draws a frame submits reach at least one pixel.
 *
 * Why: the material audit (tools/material-audit.ts) found 834 world draws in the town, 253 of them env-cell interiors drawn while the player is outdoors
 * and 110 server-object parts. Culling those is only safe for draws that reach no pixel, so this probe measures that directly: every
 * `renderBufferDirect` call is wrapped in a `gl.ANY_SAMPLES_PASSED` occlusion query and drawn with its real material (so the stencil test, the alpha
 * test, sidedness and the depth state are exactly the frame's own). A draw whose query reports no sample changed nothing on screen at the time it was drawn.
 *
 * What a sample count does and does not say, because the numbers are used as a safety oracle:
 *  - ZERO samples is a statement about THAT draw at ITS place in the frame: nothing passed the depth and stencil tests. It is the safe direction for
 *    culling: removing the draw (and nothing else) cannot change a pixel, except that a zero-sample draw whose material WRITES STENCIL or depth still
 *    changes the state later draws test against only through fragments that passed, and a draw that passes no fragment writes nothing. The one thing
 *    zero samples do not exclude is a stencil FAIL or Z-FAIL operation (those run on fragments that failed a test), which is why a zero-sample draw with
 *    a non-Keep stencil op is flagged apart (`stencilZero`).
 *  - A draw WITH samples is "may be visible": an occluder drawn after it (the sky, a wall, the terrain overwrite) can still cover every sample, so the
 *    sampled counts are an upper bound on what the player can see, never an exact count.
 *  - A zero seen in one frame is a sample of the scene at one moment. The oracle set is `zeroAlways`: the draws that had no sample in EVERY recorded
 *    frame they were submitted in.
 * Draws that never reach renderBufferDirect (frustum-culled, hidden, `visible = false`) are not in the census at all; `serverRoots` lists the server
 * objects the scene holds so the tool can tell "culled by the game before submission" from "submitted and covered".
 *
 * Two halves, like tools/lib/material-audit-lib.ts: page-side JavaScript kept as a SOURCE STRING (CENSUS_CAPTURE_SRC) so the game page runs exactly the
 * text the unit tests evaluate, and Node-side pure analysis (analyzeCensus, formatCensusSummary) over the record the page returns. It reuses the
 * material audit's subsystem classifier (SUBSYSTEM_SRC).
 */
export { SUBSYSTEM_SRC } from './material-audit-lib.ts';

// ---------------------------------------------------------------------------------------------------------------------------------
// Page side

/**
 * `async function (renderer, worldScene, frames, nextFrame, subsystemSrc, resolveMs)` -> the raw record (see CensusRecord).
 *
 * Sequence: add the two control meshes, wait one frame (warm: their programs compile there), wrap renderer.renderBufferDirect and renderer.render, record
 * `frames` frames (nextFrame() resolves at the next animation frame), UNWRAP, then poll the queries without blocking until every one has answered or
 * `resolveMs` has passed (unanswered draws stay state -1 and are counted, never guessed). The wrappers, the control meshes and the queries are
 * released in a finally. No special build is needed: it only wraps a public method and uses the WebGL2 context three already holds.
 *
 * Page-side source: no imports, no TypeScript, no backticks, no `${`.
 */
export const CENSUS_CAPTURE_SRC = String.raw`async function censusCapture(renderer, worldScene, frames, nextFrame, subsystemSrc, resolveMs) {
  const subsystemOf = (new Function('return (' + subsystemSrc + ')'))();
  const gl = renderer.getContext();
  if (!gl || typeof gl.createQuery !== 'function' || typeof gl.beginQuery !== 'function') throw new Error('NO_QUERIES: the renderer has no WebGL2 query support');
  const ANY = gl.ANY_SAMPLES_PASSED;
  const objIndex = new Map();
  const objects = [];
  const matIndex = new Map();
  const mats = [];
  const subIndex = new Map();
  const subs = [];
  const draws = [];
  const passes = [];
  const errors = [];
  const pending = [];
  const freeQ = [];
  const allQ = [];
  const sceneIds = new WeakMap();
  let sceneN = 0;
  const idOf = (o) => { if (!o) return 0; let v = sceneIds.get(o); if (v === undefined) { v = ++sceneN; sceneIds.set(o, v); } return v; };
  let frame = -1;
  let passKey = null;
  let pass = -1;
  let renderNo = 0;
  let recording = false;
  let active = false;
  let notQueried = 0;
  const kindOf = (o) => (o.isBatchedMesh ? 'batched' : o.isInstancedMesh ? 'instanced' : o.isSkinnedMesh ? 'skinned' : 'mesh');
  const nameChain = (o) => { const out = []; for (let n = o; n && out.length < 4; n = n.parent) if (n.name) out.push(String(n.name).slice(0, 80)); return out; };
  /** userData.envCellId up the parent chain (EnvCellRenderer.createCellMesh tags the cell group), else userData.objCellId (ServerObjectManager.updateInteriorVisibility tags the mesh root). */
  const cellOf = (o) => {
    for (let n = o; n; n = n.parent) { const u = n.userData; if (u && u.envCellId !== undefined) return [u.envCellId >>> 0, 'e']; }
    for (let n = o; n; n = n.parent) { const u = n.userData; if (u && u.objCellId !== undefined) return [u.objCellId >>> 0, 'o']; }
    return [0, ''];
  };
  const r1 = (v) => Math.round(v * 10) / 10;
  const posOf = (o) => { const e = o.matrixWorld && o.matrixWorld.elements; return e ? [r1(e[12]), r1(e[13]), r1(e[14])] : [0, 0, 0]; };
  /** Where the draw is: the geometry's bounding-sphere centre through the object's world matrix (a portal punch group sits at the origin and carries world-space vertices), else the object's own position. */
  const drawPosOf = (o) => {
    const e = o.matrixWorld && o.matrixWorld.elements;
    const g = o.geometry;
    if (!e || !g) return posOf(o);
    if (!g.boundingSphere && typeof g.computeBoundingSphere === 'function') g.computeBoundingSphere();
    const c = g.boundingSphere && g.boundingSphere.center;
    if (!c) return posOf(o);
    return [r1(e[0] * c.x + e[4] * c.y + e[8] * c.z + e[12]), r1(e[1] * c.x + e[5] * c.y + e[9] * c.z + e[13]), r1(e[2] * c.x + e[6] * c.y + e[10] * c.z + e[14])];
  };
  /** The dry-run tag of a cull candidate: userData.dwWouldCull === true on the object or any ancestor (the candidate marks what it WOULD hide and hides nothing). */
  const wouldCull = (o) => { for (let n = o; n; n = n.parent) if (n.userData && n.userData.dwWouldCull === true) return 1; return 0; };
  const chainVisible = (o) => { for (let n = o; n; n = n.parent) if (n.visible === false) return false; return true; };

  // ---- controls: a mesh that must reach no pixel and a mesh that must reach every pixel, drawn through the same wrapper
  const controls = [];
  const makeControls = () => {
    let plainMesh = null; let bgeo = null; let basicMat = null;
    worldScene.traverse((o) => {
      if (!plainMesh && o.type === 'Mesh') plainMesh = o;
      if (!bgeo && o.geometry && o.geometry.type === 'BufferGeometry' && o.geometry.attributes && o.geometry.attributes.position) bgeo = o.geometry;
      if (!basicMat && o.material && !Array.isArray(o.material) && o.material.type === 'MeshBasicMaterial') basicMat = o.material;
    });
    if (!plainMesh || !bgeo || !basicMat) throw new Error('NO_CONTROL_CLASSES: no plain Mesh, BufferGeometry and MeshBasicMaterial in the scene to build the control meshes from');
    const make = (name, glPos) => {
      const g = new bgeo.constructor();
      g.setAttribute('position', new bgeo.attributes.position.constructor(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
      const m = new basicMat.constructor({ colorWrite: false, depthTest: false, depthWrite: false, side: 2, fog: false });
      m.onBeforeCompile = (shader) => { shader.vertexShader = shader.vertexShader.replace('#include <project_vertex>', '#include <project_vertex>\n' + glPos); };
      m.customProgramCacheKey = () => 'vc-control-' + name;
      const mesh = new plainMesh.constructor(g, m);
      mesh.name = name; mesh.frustumCulled = false; mesh.userData.vcControl = 1; mesh.raycast = () => {};
      worldScene.add(mesh);
      controls.push(mesh);
    };
    make('vc_control_offscreen', 'gl_Position = vec4(position.xy * 0.5 + vec2(4.0), 0.0, 1.0);');
    make('vc_control_fullscreen', 'gl_Position = vec4(position.xy, 0.0, 1.0);');
  };

  const poll = () => {
    let w = 0;
    for (let i = 0; i < pending.length; i++) {
      const e = pending[i];
      if (gl.getQueryParameter(e[0], gl.QUERY_RESULT_AVAILABLE)) { e[1][6] = gl.getQueryParameter(e[0], gl.QUERY_RESULT) ? 1 : 0; freeQ.push(e[0]); }
      else pending[w++] = e;
    }
    pending.length = w;
  };

  const own = Object.prototype.hasOwnProperty.call(renderer, 'renderBufferDirect');
  const orig = renderer.renderBufferDirect;
  const ownRender = Object.prototype.hasOwnProperty.call(renderer, 'render');
  const origRender = renderer.render;
  // The server objects the scene holds (top-level server_ and player_ roots, found by a walk that does not descend into them), with their visibility AS THREE WILL SEE IT:
  // taken when the world's render() starts (the doorway cull and the game's own rules have set visible by then, and some of them put it back after the render).
  let serverRoots = [];
  /** The root's origin in the camera's normalised device coordinates [x, y, w]: w is the view depth (negative or zero: behind the camera). null when the camera has no matrices. */
  const clipOf = (camera, pos) => {
    const v = camera && camera.matrixWorldInverse && camera.matrixWorldInverse.elements;
    const p = camera && camera.projectionMatrix && camera.projectionMatrix.elements;
    if (!v || !p) return null;
    const vx = v[0] * pos[0] + v[4] * pos[1] + v[8] * pos[2] + v[12];
    const vy = v[1] * pos[0] + v[5] * pos[1] + v[9] * pos[2] + v[13];
    const vz = v[2] * pos[0] + v[6] * pos[1] + v[10] * pos[2] + v[14];
    const cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15];
    const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12];
    const cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13];
    return cw > 0 ? [Math.round((cx / cw) * 100) / 100, Math.round((cy / cw) * 100) / 100, Math.round(cw * 10) / 10] : [0, 0, Math.round(cw * 10) / 10];
  };
  /** The camera's six frustum planes (Gribb-Hartmann on projection * view), normalised, or null. */
  const planesOf = (camera) => {
    const v = camera && camera.matrixWorldInverse && camera.matrixWorldInverse.elements;
    const p = camera && camera.projectionMatrix && camera.projectionMatrix.elements;
    if (!v || !p) return null;
    const m = new Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let sum = 0; for (let k = 0; k < 4; k++) sum += p[k * 4 + r] * v[c * 4 + k]; m[c * 4 + r] = sum; }
    const row = (r) => [m[r], m[4 + r], m[8 + r], m[12 + r]];
    const r0 = row(0), r1b = row(1), r2 = row(2), r3 = row(3);
    const mk = (a, sign, b) => { const q = [a[0] + sign * b[0], a[1] + sign * b[1], a[2] + sign * b[2], a[3] + sign * b[3]]; const l = Math.hypot(q[0], q[1], q[2]) || 1; return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]; };
    return [mk(r3, 1, r0), mk(r3, -1, r0), mk(r3, 1, r1b), mk(r3, -1, r1b), mk(r3, 1, r2), mk(r3, -1, r2)];
  };
  /** The mesh parts under a root: how many, how many are visible up to the root's parent, and how many have a bounding sphere inside the frustum (a re-implementation of three's test; approximate for skinned and instanced meshes). */
  const partsOf = (root, planes) => {
    let meshes = 0, vis = 0, inFrustum = 0, drawable = 0;
    const stack = [root];
    while (stack.length && meshes < 256) {
      const n = stack.pop();
      if (n.isMesh) {
        meshes++;
        const visible = chainVisible(n);
        if (visible) vis++;
        let inside = true;
        const g = n.geometry;
        if (planes && g) {
          if (!g.boundingSphere && typeof g.computeBoundingSphere === 'function') g.computeBoundingSphere();
          const sph = g.boundingSphere;
          const e = n.matrixWorld && n.matrixWorld.elements;
          if (sph && e) {
            const cx = e[0] * sph.center.x + e[4] * sph.center.y + e[8] * sph.center.z + e[12];
            const cy = e[1] * sph.center.x + e[5] * sph.center.y + e[9] * sph.center.z + e[13];
            const cz = e[2] * sph.center.x + e[6] * sph.center.y + e[10] * sph.center.z + e[14];
            const sc = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
            const rad = sph.radius * sc;
            for (let i = 0; i < 6; i++) if (planes[i][0] * cx + planes[i][1] * cy + planes[i][2] * cz + planes[i][3] < -rad) { inside = false; break; }
          }
        }
        if (inside) inFrustum++;
        if (inside && visible) drawable++;
      }
      for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
    }
    return { m: meshes, vis: vis, fr: inFrustum, ok: drawable };
  };
  const snapRoots = (camera) => {
    const out = [];
    const planes = planesOf(camera);
    const stack = [worldScene];
    while (stack.length) {
      const n = stack.pop();
      const nm = typeof n.name === 'string' ? n.name : '';
      if (nm.indexOf('server_') === 0 || nm.indexOf('player_') === 0) {
        const cell = cellOf(n);
        const pos = posOf(n);
        out.push({ n: nm.slice(0, 80), v: n.visible !== false, cv: chainVisible(n), c: cell[0], ck: cell[1], pos: pos, clip: clipOf(camera, pos), parts: partsOf(n, planes) });
        continue;
      }
      for (let i = 0; i < n.children.length; i++) stack.push(n.children[i]);
    }
    serverRoots = out;
  };
  let snapFrame = -1;
  // Each render() call is its own pass (three resets its current material id at the end of every render()).
  renderer.render = function (scene, camera) {
    renderNo++;
    if (recording && scene === worldScene && snapFrame !== frame) { snapFrame = frame; try { snapRoots(camera); } catch (e) { errors.push(String(e && e.message ? e.message : e).slice(0, 200)); } }
    return origRender.apply(this, arguments);
  };
  renderer.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
    if (!recording) return orig.call(this, camera, scene, geometry, material, object, group);
    let row = null;
    let q = null;
    let calls0 = 0;
    // The bookkeeping must never reach the game's own render call: a throw here is recorded, the draw goes on unqueried.
    try {
      const target = renderer.getRenderTarget();
      const k = renderNo + '/' + idOf(scene) + '/' + idOf(camera) + '/' + (target ? idOf(target) : 0);
      if (k !== passKey) {
        passKey = k; pass++;
        // With the gfx pipeline on, the world is drawn into a scene target the size of the drawing buffer (GfxPipeline.ts sceneRT), not to the canvas: that is still the main pass.
        const full = !target || (target.width === renderer.domElement.width && target.height === renderer.domElement.height);
        const kind = scene === null ? 'shadow' : scene === worldScene ? (full ? 'main' : 'rt') : 'other';
        passes.push({ frame: frame, pass: pass, kind: kind, renderNo: renderNo, w: target ? target.width : 0, h: target ? target.height : 0 });
      }
      let mi = matIndex.get(material);
      if (mi === undefined) { mi = mats.length; matIndex.set(material, mi); mats.push(material); }
      let oi = objIndex.get(object);
      if (oi === undefined) {
        oi = objects.length; objIndex.set(object, oi);
        const cell = cellOf(object);
        const s = object.userData && object.userData.vcControl ? 'control' : subsystemOf(object);
        let si = subIndex.get(s);
        if (si === undefined) { si = subs.length; subIndex.set(s, si); subs.push(s); }
        objects.push({ n: String(object.name || '').slice(0, 80), p: nameChain(object), c: cell[0], ck: cell[1], k: kindOf(object), i: object.count !== undefined ? object.count : 1, s: si, pos: drawPosOf(object) });
      }
      row = [oi, mi, objects[oi].s, pass, frame, group ? group.start : -1, -2, 0, wouldCull(object)];
      draws.push(row);
      if (!active) { q = freeQ.pop() || gl.createQuery(); if (allQ.indexOf(q) < 0) allQ.push(q); gl.beginQuery(ANY, q); active = true; calls0 = renderer.info.render.calls; }
      else notQueried++;
    } catch (e) {
      errors.push(String(e && e.message ? e.message : e).slice(0, 200));
      if (q && active) { try { gl.endQuery(ANY); } catch (e2) { /* the query is lost with the draw */ } }
      active = false; q = null;
      if (row) notQueried++;
    }
    try {
      return orig.call(this, camera, scene, geometry, material, object, group);
    } finally {
      if (q) {
        try { gl.endQuery(ANY); row[7] = renderer.info.render.calls > calls0 ? 1 : 0; row[6] = -1; pending.push([q, row]); } catch (e) { errors.push(String(e && e.message ? e.message : e).slice(0, 200)); }
        active = false;
      }
    }
  };
  let resolveElapsed = 0;
  try {
    makeControls();
    await nextFrame();
    recording = true;
    for (let i = 0; i < frames; i++) { frame = i; passKey = null; await nextFrame(); poll(); }
    recording = false;
  } finally {
    recording = false;
    if (own) renderer.renderBufferDirect = orig; else delete renderer.renderBufferDirect;
    if (ownRender) renderer.render = origRender; else delete renderer.render;
    for (const m of controls) { worldScene.remove(m); if (m.geometry) m.geometry.dispose(); if (m.material) m.material.dispose(); }
  }
  if (errors.length) { for (const q of allQ) { try { gl.deleteQuery(q); } catch (e) { /* gone */ } } throw new Error('CAPTURE_FAILED: ' + errors[0]); }
  // Poll over the following frames; each wait is bounded (nextFrame rejects after its own timeout, and the whole wait ends at resolveMs).
  const t0 = performance.now();
  try {
    poll();
    while (pending.length > 0 && performance.now() - t0 < resolveMs) { await nextFrame(); poll(); }
  } finally {
    resolveElapsed = Math.round(performance.now() - t0);
    for (const q of allQ) { try { gl.deleteQuery(q); } catch (e) { /* gone */ } }
  }
  const unresolved = pending.length;
  const materials = mats.map((m, i) => ({
    i: i, type: m.type, name: m.name || '', side: m.side, transparent: m.transparent === true, alphaTest: m.alphaTest || 0, colorWrite: m.colorWrite !== false,
    depthTest: m.depthTest !== false, depthWrite: m.depthWrite !== false, stencilWrite: m.stencilWrite === true, stencilWriteMask: m.stencilWriteMask, stencilFunc: m.stencilFunc,
    stencilFail: m.stencilFail, stencilZFail: m.stencilZFail, stencilZPass: m.stencilZPass,
  }));
  return { frames: frames, passes: passes, draws: draws, subsystems: subs, objects: objects, materials: materials, serverRoots: serverRoots, resolve: { ms: resolveElapsed, unresolved: unresolved, notQueried: notQueried, limitMs: resolveMs } };
}`;

// ---------------------------------------------------------------------------------------------------------------------------------
// Node side

export type PassKind = 'main' | 'shadow' | 'rt' | 'other';
export const PASS_KINDS: readonly PassKind[] = ['main', 'shadow', 'rt', 'other'];

export const PASS_NOTES: Record<PassKind, string> = {
  main: 'the world scene drawn to the canvas, or to the drawing-buffer-sized scene target the gfx pipeline uses',
  shadow: 'shadow-map caster draws (three passes scene null to renderBufferDirect for them)',
  rt: 'the world scene drawn into a smaller render target (water mirror, sky probes)',
  other: 'a scene other than the world scene, drawn to the canvas',
};

/** Draw state in DrawRow[6]: 1 a sample passed, 0 none passed, -1 the query never answered, -2 no query was made (a nested draw or a bookkeeping error). */
export const STATE_SAMPLED = 1;
export const STATE_ZERO = 0;
export const STATE_UNRESOLVED = -1;
export const STATE_NOT_QUERIED = -2;

/**
 * [object index, material index, subsystem index, pass, frame, geometry group start (-1 none), state, issued (1 when three really submitted a draw call),
 * would-cull (1 when the object or an ancestor has userData.dwWouldCull === true at the draw; absent in records made before the tag existed)].
 */
export type CensusDrawRow = [number, number, number, number, number, number, number, number, number?];

export interface CensusObject {
  /** The object's own name. */
  n: string;
  /** Up to four names up the parent chain, nearest first. */
  p: string[];
  /** Cell id: userData.envCellId up the parent chain, else userData.objCellId; 0 when neither is present. */
  c: number;
  /** Where the cell id came from: 'e' envCellId, 'o' objCellId, '' none. */
  ck: string;
  /** mesh | skinned | instanced | batched. */
  k: string;
  /** Instance count of an InstancedMesh or BatchedMesh, else 1. */
  i: number;
  /** Subsystem index. */
  s: number;
  /** World position, 0.1 resolution (three axes: x, up, z). */
  pos: [number, number, number];
}

export interface CensusMaterial {
  i: number; type: string; name: string; side: number; transparent: boolean; alphaTest: number; colorWrite: boolean; depthTest: boolean; depthWrite: boolean;
  stencilWrite: boolean; stencilWriteMask: number; stencilFunc: number; stencilFail: number; stencilZFail: number; stencilZPass: number;
}

export interface CensusPass { frame: number; pass: number; kind: PassKind; renderNo: number; w: number; h: number }

export interface CensusServerRoot {
  n: string; v: boolean; cv: boolean; c: number; ck: string; pos: [number, number, number];
  /** The root's origin in the camera's normalised device coordinates [x, y, view depth] when the world's render began; x and y are 0 when the point is behind the camera (depth <= 0); absent in older records. */
  clip?: [number, number, number] | null;
  /** The mesh parts under the root when the render began: m meshes, vis visible up the chain, fr with a bounding sphere inside the frustum (approximate), ok both. */
  parts?: { m: number; vis: number; fr: number; ok: number };
}

/** Whether a root's origin is in front of the camera and within the screen with a 1.5x margin (a body is wider than its origin): a coarse in-view test for the report, not three's frustum test. */
export function rootInView(r: CensusServerRoot): boolean | null {
  if (!r.clip) return null;
  const [x, y, w] = r.clip;
  return w > 0 && Math.abs(x) <= 1.5 && Math.abs(y) <= 1.5;
}

/** What CENSUS_CAPTURE_SRC answers. */
export interface CensusRecord {
  frames: number;
  passes: CensusPass[];
  draws: CensusDrawRow[];
  subsystems: string[];
  objects: CensusObject[];
  materials: CensusMaterial[];
  serverRoots: CensusServerRoot[];
  resolve: { ms: number; unresolved: number; notQueried: number; limitMs: number };
}

/** three's KeepStencilOp. */
export const STENCIL_KEEP = 7680;
/** three's AlwaysStencilFunc / EqualStencilFunc. */
export const STENCIL_ALWAYS = 519;
export const STENCIL_EQUAL = 514;

/**
 * True when a draw with this material can change the stencil buffer through a path that needs NO passing sample: stencil test on (three enables it only with
 * stencilWrite), a non-zero write mask, and any of fail / z-fail / z-pass not Keep. A zero-sample draw runs no z-pass op, but its fail and z-fail ops still run on
 * the fragments that failed a test, so the flag is raised for any non-Keep op, not only the fail ones: a culling change must look at every flagged row.
 */
export function materialWritesStencil(m: CensusMaterial): boolean {
  return m.stencilWrite === true && m.stencilWriteMask !== 0 && (m.stencilFail !== STENCIL_KEEP || m.stencilZFail !== STENCIL_KEEP || m.stencilZPass !== STENCIL_KEEP);
}

/** Interior cell ids: the low 16 bits are an EnvCell index (0x100 and up; 0xFFFE and 0xFFFF are landblock info ids). */
export function isInteriorCell(cell: number): boolean {
  const low = cell & 0xffff;
  return low >= 0x100 && low < 0xfffe;
}

export function cellHex(cell: number): string { return cell === 0 ? '-' : (cell >>> 0).toString(16).padStart(8, '0'); }

const SERVER_RE = /^server_([0-9a-f]+)_(.*)$/;
/** The guid and the name of a server object's root name (`server_<guid hex>_<name>`), else null. */
export function parseServerName(n: string): { guid: string; name: string } | null {
  const m = SERVER_RE.exec(n);
  return m ? { guid: m[1], name: m[2] } : null;
}
/** The server_ name in an object's parent chain, or null. */
export function serverRootOf(o: CensusObject): string | null {
  for (const n of o.p) if (n.startsWith('server_')) return n;
  return null;
}

/** `room` for the cell's own geometry (the nearest named node is the envcell_ group), `furniture` for everything else under an env cell (batched envfurninst_ pools and per-object stabs). */
export function envCellRole(o: CensusObject): 'room' | 'furniture' {
  return (o.p[0] ?? '').startsWith('envcell_') ? 'room' : 'furniture';
}

/**
 * Whether hiding THIS draw's object can remove the draw. Addressable: an env-cell room mesh, a cell's own furniture InstancedMesh (one per cell: hiding it
 * hides the whole draw), a non-batched, non-pooled server-object part, a per-object static (a plain Mesh). Pooled / merged / batched: the landscape
 * SceneryInstancePool and OverlayMergePool InstancedMeshes (one draw covers every instance in a block, so hiding one instance saves no draw), the terrain pools and the objbatch
 * BatchedMesh proxy. The rule is by object kind and subsystem: an InstancedMesh is addressable only inside an env cell; a BatchedMesh and the terrain pools never are.
 */
export function isAddressable(subsystem: string, o: CensusObject): boolean {
  if (o.k === 'batched' || subsystem === 'objbatch-proxy' || subsystem === 'terrain-base' || subsystem === 'terrain-overlay') return false;
  if (o.k === 'instanced') return subsystem === 'env-cell';
  return true;
}

/** `mark` for the punch's stencil-marking pass (writes the bit), `erase` for the second pass (tests it), by the material's stencil state (PortalPunch.ts). */
export function punchRole(m: CensusMaterial): 'mark' | 'erase' {
  return m.stencilFunc === STENCIL_ALWAYS && m.stencilWriteMask !== 0 ? 'mark' : 'erase';
}

export interface Tally {
  /** Draw rows summed over every recorded frame; divide by `frames` for per-frame means. */
  draws: number;
  sampled: number;
  zero: number;
  /** Zero-sample draws whose material writes stencil (see materialWritesStencil). Included in `zero`. */
  stencilZero: number;
  /** Draws three issued no draw call for (empty geometry, a zero draw range): trivially no samples, kept apart from `zero`. */
  noDraw: number;
  unresolved: number;
  notQueried: number;
  /** Zero-sample draws whose object is addressable (hiding it removes the draw): see isAddressable. Included in `zero`. */
  addrZero: number;
  /** Zero-sample draws of pooled, merged or batched objects (hiding one instance saves no draw). Included in `zero`. */
  pooledZero: number;
  /** Draws carrying the dry-run tag userData.dwWouldCull (on the object or an ancestor). */
  tagged: number;
}

const emptyTally = (): Tally => ({ draws: 0, sampled: 0, zero: 0, stencilZero: 0, noDraw: 0, unresolved: 0, notQueried: 0, addrZero: 0, pooledZero: 0, tagged: 0 });

export interface SubsystemRow extends Tally {
  pass: PassKind;
  subsystem: string;
  /** Distinct draws (the same object, material, geometry group, pass slot (kind, target size, rank) and repeat in a frame is one draw across frames). */
  distinct: number;
  /** Distinct draws that had no sample in every frame they were submitted in (answered every time) and were submitted in at least two frames when more than one was recorded: the culling oracle set. */
  zeroAlways: number;
  /** The zeroAlways draws whose material writes stencil. */
  zeroAlwaysStencil: number;
  /** The zeroAlways draws that are addressable (see isAddressable) and the ones that are pooled, merged or batched. They sum to zeroAlways. */
  zeroAlwaysAddressable: number;
  zeroAlwaysPooled: number;
  /** Distinct draws with no sample in the one frame they were submitted in, left out of zeroAlways because a single frame is not enough (recorded frames > 1). */
  zeroSingleFrame: number;
}

export interface ControlReport {
  ok: boolean;
  offscreen: { draws: number; sampled: number; notZero: number };
  fullscreen: { draws: number; zero: number; notSampled: number };
  /** Frames in which a main pass drew both controls. */
  framesWithBoth: number;
  problems: string[];
}

export interface FalseCullRow {
  pass: PassKind;
  subsystem: string;
  /** Node names up the parent chain, nearest first. */
  path: string;
  cell: number;
  pos: [number, number, number];
  /** Frames the draw was submitted in, frames it was tagged in, and tagged frames in which a sample passed (the false-cull frames). */
  frames: number;
  taggedFrames: number;
  falseFrames: number;
  addressable: boolean;
}

export interface WouldCullReport {
  /** Tagged draw rows summed over every frame / per frame mean is taggedDraws / frames. */
  taggedDraws: number;
  taggedDistinct: number;
  /** Tagged distinct draws with no sample in any tagged frame (the cull would have been safe). */
  taggedZeroAlways: number;
  /** Tagged distinct draws that had a sample in at least one frame they were tagged in: the FALSE CULLS, any pass. */
  falseCulls: number;
  /** The same, main pass only (what the player sees; shadow-pass samples mean a shadow caster, not a pixel on screen). */
  falseCullsMain: number;
  rows: FalseCullRow[];
}

export interface CellRow { cell: number; room: number; furniture: number; zeroAlwaysRoom: number; zeroAlwaysFurniture: number; draws: number; zeroAlways: number }

export interface PunchRow { path: string; role: 'mark' | 'erase'; pos: [number, number, number]; cell: number; frames: number; sampledFrames: number; zeroAlways: boolean; stencilFlag: boolean }

export interface ServerRootRow {
  /** Root name, `server_<guid>_<name>`. */
  root: string;
  name: string;
  cell: number;
  interior: boolean;
  /** `visible` was true all the way up when the world's render() began (what three saw). */
  chainVisible: boolean;
  /** The root's draws, distinct, in the main pass. */
  parts: number;
  sampledParts: number;
  zeroAlwaysParts: number;
  /** The root's origin was in front of the camera and inside the screen (1.5x margin) when the render began; null when unknown. */
  inView: boolean | null;
  partInfo: { m: number; vis: number; fr: number; ok: number } | null;
  /** submitted-with-samples | submitted-zero | not-submitted. */
  state: 'sampled' | 'zero' | 'not-submitted';
}

export interface CensusAnalysis {
  frames: number;
  controls: ControlReport;
  /** Per pass kind and subsystem, sorted by pass kind then draws. Control draws are left out. */
  rows: SubsystemRow[];
  /** Per pass kind totals. */
  totals: Record<PassKind, SubsystemRow>;
  /** Main-pass env-cell draws by cell, only cells with at least one draw. */
  cells: CellRow[];
  /** The viewer's cell (the player_ root's userData cell), 0 when unknown. */
  viewerCell: number;
  wouldCull: WouldCullReport;
  punch: { distinct: number; markDistinct: number; eraseDistinct: number; markZeroAlways: number; eraseZeroAlways: number; zeroRows: PunchRow[] };
  servers: ServerRootRow[];
  unresolved: number;
  notQueried: number;
}

/** Aggregate a record. Pure. */
export function analyzeCensus(rec: CensusRecord): CensusAnalysis {
  const frames = Math.max(1, rec.frames);
  // A draw's pass slot is the pass's rank among the same frame's passes of its kind and target size (not the global rank: a shadow pass that runs on only some frames would shift every later slot).
  const passSlot: string[] = [];
  const perFrame = new Map<string, number>();
  for (const p of rec.passes) { const k = `${p.frame}|${p.kind}|${p.w}x${p.h}`; const n = perFrame.get(k) ?? 0; passSlot[p.pass] = `${p.kind}${p.w}x${p.h}.${n}`; perFrame.set(k, n + 1); }
  const kindOfPass = (p: number): PassKind => rec.passes[p]?.kind ?? 'other';

  interface Ident { pass: PassKind; sub: string; obj: number; mat: number; sampled: boolean; zero: boolean; unresolved: boolean; noDraw: boolean; frames: number; sampledFrames: number; addressable: boolean; taggedFrames: number; falseFrames: number }
  const idents = new Map<string, Ident>();
  const occ = new Map<string, number>();
  const tallies = new Map<string, Tally>();
  const control: { off: Array<[number, number, number, number]>; full: Array<[number, number, number, number]> } = { off: [], full: [] };
  const bothMain = new Map<number, { off: boolean; full: boolean }>();

  for (const d of rec.draws) {
    const [oi, mi, si, pi, fr, grp, state, issued, tag] = d;
    const kind = kindOfPass(pi);
    const sub = rec.subsystems[si] ?? '?';
    if (sub === 'control') {
      const o = rec.objects[oi];
      if (kind === 'main') {
        const e = bothMain.get(fr) ?? { off: false, full: false };
        if (o.n === 'vc_control_offscreen') { control.off.push([fr, state, issued, 0]); e.off = true; }
        else if (o.n === 'vc_control_fullscreen') { control.full.push([fr, state, issued, 0]); e.full = true; }
        bothMain.set(fr, e);
      }
      continue;
    }
    const mat = rec.materials[mi];
    const tkey = `${kind}|${sub}`;
    let t = tallies.get(tkey);
    if (!t) { t = emptyTally(); tallies.set(tkey, t); }
    t.draws++;
    const addressable = isAddressable(sub, rec.objects[oi]);
    if (tag === 1) t.tagged++;
    const base = `${kind}|${passSlot[pi] ?? '?'}|${oi}|${mi}|${grp}`;
    const okey = `${fr}|${pi}|${base}`;
    const n = occ.get(okey) ?? 0;
    occ.set(okey, n + 1);
    const ikey = `${base}#${n}`;
    let id = idents.get(ikey);
    if (!id) { id = { pass: kind, sub, obj: oi, mat: mi, sampled: false, zero: false, unresolved: false, noDraw: false, frames: 0, sampledFrames: 0, addressable, taggedFrames: 0, falseFrames: 0 }; idents.set(ikey, id); }
    id.frames++;
    if (tag === 1) { id.taggedFrames++; if (state === STATE_SAMPLED && issued === 1) id.falseFrames++; }
    if (state === STATE_NOT_QUERIED) { t.notQueried++; id.unresolved = true; }
    else if (state === STATE_UNRESOLVED) { t.unresolved++; id.unresolved = true; }
    else if (issued === 0) { t.noDraw++; id.noDraw = true; }
    else if (state === STATE_SAMPLED) { t.sampled++; id.sampled = true; id.sampledFrames++; }
    else { t.zero++; id.zero = true; if (materialWritesStencil(mat)) t.stencilZero++; if (addressable) t.addrZero++; else t.pooledZero++; }
  }

  // Identity-level (distinct draws).
  const distinct = new Map<string, { n: number; zeroAlways: number; zeroAlwaysStencil: number; zaAddr: number; zaPooled: number; once: number }>();
  // One frame of zero is a sample of one moment: with more than one frame recorded, a draw seen in a single frame (a far shadow cascade that runs every few frames) is not in the oracle set.
  const minFrames = Math.min(2, frames);
  const zeroNow = (i: Ident): boolean => !i.sampled && !i.unresolved && i.zero;
  const zeroAlwaysOf = (i: Ident): boolean => zeroNow(i) && i.frames >= minFrames;
  for (const i of idents.values()) {
    const k = `${i.pass}|${i.sub}`;
    const e = distinct.get(k) ?? { n: 0, zeroAlways: 0, zeroAlwaysStencil: 0, zaAddr: 0, zaPooled: 0, once: 0 };
    e.n++;
    if (zeroNow(i) && !zeroAlwaysOf(i)) e.once++;
    if (zeroAlwaysOf(i)) { e.zeroAlways++; if (materialWritesStencil(rec.materials[i.mat])) e.zeroAlwaysStencil++; if (i.addressable) e.zaAddr++; else e.zaPooled++; }
    distinct.set(k, e);
  }

  const rows: SubsystemRow[] = [];
  for (const [k, t] of tallies) {
    const [pass, subsystem] = k.split('|') as [PassKind, string];
    const dd = distinct.get(k) ?? { n: 0, zeroAlways: 0, zeroAlwaysStencil: 0, zaAddr: 0, zaPooled: 0, once: 0 };
    rows.push({ ...t, pass, subsystem, distinct: dd.n, zeroAlways: dd.zeroAlways, zeroAlwaysStencil: dd.zeroAlwaysStencil, zeroAlwaysAddressable: dd.zaAddr, zeroAlwaysPooled: dd.zaPooled, zeroSingleFrame: dd.once });
  }
  rows.sort((a, b) => PASS_KINDS.indexOf(a.pass) - PASS_KINDS.indexOf(b.pass) || b.draws - a.draws || a.subsystem.localeCompare(b.subsystem));
  const totals = {} as Record<PassKind, SubsystemRow>;
  for (const pass of PASS_KINDS) {
    const t: SubsystemRow = { ...emptyTally(), pass, subsystem: 'TOTAL', distinct: 0, zeroAlways: 0, zeroAlwaysStencil: 0, zeroAlwaysAddressable: 0, zeroAlwaysPooled: 0, zeroSingleFrame: 0 };
    for (const r of rows) if (r.pass === pass) {
      t.draws += r.draws; t.sampled += r.sampled; t.zero += r.zero; t.stencilZero += r.stencilZero; t.noDraw += r.noDraw; t.unresolved += r.unresolved; t.notQueried += r.notQueried;
      t.distinct += r.distinct; t.zeroAlways += r.zeroAlways; t.zeroAlwaysStencil += r.zeroAlwaysStencil; t.zeroAlwaysAddressable += r.zeroAlwaysAddressable; t.zeroAlwaysPooled += r.zeroAlwaysPooled; t.zeroSingleFrame += r.zeroSingleFrame;
      t.addrZero += r.addrZero; t.pooledZero += r.pooledZero; t.tagged += r.tagged;
    }
    totals[pass] = t;
  }

  // Controls.
  const problems: string[] = [];
  const offBad = control.off.filter((c) => !(c[1] === STATE_ZERO && c[2] === 1));
  const fullBad = control.full.filter((c) => !(c[1] === STATE_SAMPLED && c[2] === 1));
  let framesWithBoth = 0;
  for (const e of bothMain.values()) if (e.off && e.full) framesWithBoth++;
  if (framesWithBoth < frames) problems.push(`the control meshes were drawn in a main pass in ${framesWithBoth} of ${frames} frames`);
  if (offBad.length > 0) problems.push(`the off-screen control did not report 0 samples in ${offBad.length} of ${control.off.length} draws (states ${[...new Set(offBad.map((c) => c[1]))].join(',')})`);
  if (fullBad.length > 0) problems.push(`the full-screen control did not report samples in ${fullBad.length} of ${control.full.length} draws (states ${[...new Set(fullBad.map((c) => c[1]))].join(',')})`);
  const controls: ControlReport = {
    ok: problems.length === 0,
    offscreen: { draws: control.off.length, sampled: control.off.filter((c) => c[1] === STATE_SAMPLED).length, notZero: offBad.length },
    fullscreen: { draws: control.full.length, zero: control.full.filter((c) => c[1] === STATE_ZERO).length, notSampled: fullBad.length },
    framesWithBoth, problems,
  };

  // Main-pass env cells by cell.
  const cellMap = new Map<number, CellRow>();
  for (const i of idents.values()) {
    if (i.pass !== 'main' || i.sub !== 'env-cell') continue;
    const o = rec.objects[i.obj];
    const role = envCellRole(o);
    const row = cellMap.get(o.c) ?? { cell: o.c, room: 0, furniture: 0, zeroAlwaysRoom: 0, zeroAlwaysFurniture: 0, draws: 0, zeroAlways: 0 };
    row.draws++;
    if (role === 'room') row.room++; else row.furniture++;
    if (zeroAlwaysOf(i)) { row.zeroAlways++; if (role === 'room') row.zeroAlwaysRoom++; else row.zeroAlwaysFurniture++; }
    cellMap.set(o.c, row);
  }
  const cells = [...cellMap.values()].sort((a, b) => b.zeroAlways - a.zeroAlways || b.draws - a.draws || a.cell - b.cell);

  // Dry-run cull tags: a tagged draw that had a sample in a frame it was tagged in is a false cull.
  const fcRows: FalseCullRow[] = [];
  let taggedDistinct = 0, taggedZeroAlways = 0, falseMain = 0, taggedDraws = 0;
  for (const r of rows) taggedDraws += r.tagged;
  for (const i of idents.values()) {
    if (i.taggedFrames === 0) continue;
    taggedDistinct++;
    if (i.falseFrames === 0 && !i.unresolved && i.zero) taggedZeroAlways++;
    if (i.falseFrames > 0) {
      if (i.pass === 'main') falseMain++;
      const o = rec.objects[i.obj];
      fcRows.push({ pass: i.pass, subsystem: i.sub, path: o.p.join(' < '), cell: o.c, pos: o.pos, frames: i.frames, taggedFrames: i.taggedFrames, falseFrames: i.falseFrames, addressable: i.addressable });
    }
  }
  fcRows.sort((a, b) => PASS_KINDS.indexOf(a.pass) - PASS_KINDS.indexOf(b.pass) || a.subsystem.localeCompare(b.subsystem) || a.path.localeCompare(b.path));
  const wouldCull: WouldCullReport = { taggedDraws, taggedDistinct, taggedZeroAlways, falseCulls: fcRows.length, falseCullsMain: falseMain, rows: fcRows };

  // Portal punch (main pass).
  let markDistinct = 0, eraseDistinct = 0, markZeroAlways = 0, eraseZeroAlways = 0;
  const zeroRows: PunchRow[] = [];
  for (const i of idents.values()) {
    if (i.pass !== 'main' || i.sub !== 'portal-punch') continue;
    const role = punchRole(rec.materials[i.mat]);
    const za = zeroAlwaysOf(i);
    if (role === 'mark') { markDistinct++; if (za) markZeroAlways++; } else { eraseDistinct++; if (za) eraseZeroAlways++; }
    if (za) {
      const o = rec.objects[i.obj];
      zeroRows.push({ path: o.p.join(' < '), role, pos: o.pos, cell: o.c, frames: i.frames, sampledFrames: i.sampledFrames, zeroAlways: true, stencilFlag: materialWritesStencil(rec.materials[i.mat]) });
    }
  }
  zeroRows.sort((a, b) => a.role.localeCompare(b.role) || a.path.localeCompare(b.path) || a.pos[0] - b.pos[0]);

  // Server objects: every root the scene holds, joined to its main-pass draws.
  const partsOf = new Map<string, { parts: number; sampled: number; zeroAlways: number; cell: number }>();
  for (const i of idents.values()) {
    if (i.pass !== 'main' || i.sub !== 'server-object') continue;
    const o = rec.objects[i.obj];
    const root = serverRootOf(o);
    if (!root) continue;
    const e = partsOf.get(root) ?? { parts: 0, sampled: 0, zeroAlways: 0, cell: o.c };
    e.parts++;
    if (i.sampled) e.sampled++;
    if (zeroAlwaysOf(i)) e.zeroAlways++;
    if (e.cell === 0) e.cell = o.c;
    partsOf.set(root, e);
  }
  const servers: ServerRootRow[] = [];
  const seenRoots = new Set<string>();
  for (const r of rec.serverRoots) {
    if (!r.n.startsWith('server_')) continue;
    seenRoots.add(r.n);
    const e = partsOf.get(r.n);
    const p = parseServerName(r.n);
    const cell = r.c !== 0 ? r.c : e?.cell ?? 0;
    servers.push({
      root: r.n, name: p?.name ?? r.n, cell, interior: isInteriorCell(cell), chainVisible: r.cv, inView: rootInView(r), partInfo: r.parts ?? null,
      parts: e?.parts ?? 0, sampledParts: e?.sampled ?? 0, zeroAlwaysParts: e?.zeroAlways ?? 0,
      state: !e ? 'not-submitted' : e.sampled > 0 ? 'sampled' : 'zero',
    });
  }
  // A server root drawn but absent from the snapshot (it despawned in between).
  for (const [root, e] of partsOf) {
    if (seenRoots.has(root)) continue;
    const p = parseServerName(root);
    servers.push({ root, name: p?.name ?? root, cell: e.cell, interior: isInteriorCell(e.cell), chainVisible: true, inView: null, partInfo: null, parts: e.parts, sampledParts: e.sampled, zeroAlwaysParts: e.zeroAlways, state: e.sampled > 0 ? 'sampled' : 'zero' });
  }
  servers.sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root));
  const viewer = rec.serverRoots.find((r) => r.n.startsWith('player_'));

  return {
    frames, controls, rows, totals, cells, viewerCell: viewer?.c ?? 0, wouldCull,
    punch: { distinct: markDistinct + eraseDistinct, markDistinct, eraseDistinct, markZeroAlways, eraseZeroAlways, zeroRows },
    servers, unresolved: rec.resolve.unresolved, notQueried: rec.resolve.notQueried,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Report

const f1 = (n: number, frames: number): string => { const v = n / frames; return Number.isInteger(v) ? String(v) : v.toFixed(1); };
const pct = (a: number, b: number): string => (b > 0 ? `${((100 * a) / b).toFixed(0)}%` : '-');

/** The per-pass markdown tables (one per pass kind that drew anything). */
export function formatSubsystemTables(a: CensusAnalysis): string[] {
  const out: string[] = [];
  for (const pass of PASS_KINDS) {
    const rows = a.rows.filter((r) => r.pass === pass);
    if (rows.length === 0) continue;
    out.push(`### ${pass} pass: ${PASS_NOTES[pass]} (draws per frame, mean of ${a.frames} frames)`, '');
    out.push('| subsystem | draws | with samples | zero-sample | zero % | zero addressable | zero pooled | zero + stencil | no draw call | unanswered | distinct | zero in every frame | of which addressable | zero, seen in 1 frame only |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const r of [...rows, a.totals[pass]]) {
      const name = r.subsystem === 'TOTAL' ? '**total**' : r.subsystem;
      out.push(`| ${name} | ${f1(r.draws, a.frames)} | ${f1(r.sampled, a.frames)} | ${f1(r.zero, a.frames)} | ${pct(r.zero, r.draws)} | ${f1(r.addrZero, a.frames)} | ${f1(r.pooledZero, a.frames)} | ${f1(r.stencilZero, a.frames)} | ${f1(r.noDraw, a.frames)} | ${f1(r.unresolved + r.notQueried, a.frames)} | ${r.distinct} | ${r.zeroAlways} | ${r.zeroAlwaysAddressable} | ${r.zeroSingleFrame} |`);
    }
    out.push('');
  }
  return out;
}

export interface SummaryOptions { maxCells?: number; maxPunch?: number; maxServers?: number }

/** The whole printed report: control status, per-pass tables, interiors by cell, doorway punch, server objects. */
export function formatCensusSummary(a: CensusAnalysis, opts: SummaryOptions = {}): string[] {
  const maxCells = opts.maxCells ?? 25;
  const maxPunch = opts.maxPunch ?? 20;
  const maxServers = opts.maxServers ?? 60;
  const out: string[] = [];
  out.push(`controls: ${a.controls.ok ? 'OK' : 'FAILED'} (off-screen mesh ${a.controls.offscreen.draws} draws, ${a.controls.offscreen.sampled} with samples; full-screen quad ${a.controls.fullscreen.draws} draws, ${a.controls.fullscreen.zero} with none; both drawn in ${a.controls.framesWithBoth} of ${a.frames} frames)`);
  for (const p of a.controls.problems) out.push(`  CONTROL PROBLEM: ${p}`);
  if (a.unresolved > 0 || a.notQueried > 0) out.push(`queries: ${a.unresolved} never answered, ${a.notQueried} not made`);
  out.push('');
  out.push(...formatSubsystemTables(a));

  const env = a.rows.find((r) => r.pass === 'main' && r.subsystem === 'env-cell');
  out.push(`### interiors: main-pass env-cell draws (viewer cell ${cellHex(a.viewerCell)}${isInteriorCell(a.viewerCell) ? ', inside' : ', outdoors'})`, '');
  if (!env) out.push('no env-cell draw was submitted in a main pass.', '');
  else {
    const room = a.cells.reduce((s, c) => s + c.room, 0), furn = a.cells.reduce((s, c) => s + c.furniture, 0);
    const zRoom = a.cells.reduce((s, c) => s + c.zeroAlwaysRoom, 0), zFurn = a.cells.reduce((s, c) => s + c.zeroAlwaysFurniture, 0);
    out.push(`${env.distinct} distinct draws in ${a.cells.length} cells: ${room} room geometry (${zRoom} zero in every frame), ${furn} furniture (${zFurn} zero in every frame); ${env.zeroAlways} zero in every frame in all (${pct(env.zeroAlways, env.distinct)}).`, '');
    const zc = a.cells.filter((c) => c.zeroAlways > 0);
    if (zc.length > 0) {
      out.push('| cell | draws | room | furniture | zero in every frame | of which room | of which furniture |', '|---|---:|---:|---:|---:|---:|---:|');
      for (const c of zc.slice(0, maxCells)) out.push(`| ${cellHex(c.cell)} | ${c.draws} | ${c.room} | ${c.furniture} | ${c.zeroAlways} | ${c.zeroAlwaysRoom} | ${c.zeroAlwaysFurniture} |`);
      if (zc.length > maxCells) out.push(`| ... ${zc.length - maxCells} more cells | | | | | | |`);
      out.push('');
    }
  }

  const wc = a.wouldCull;
  if (wc.taggedDistinct > 0) {
    out.push('### dry-run culls (userData.dwWouldCull)', '');
    out.push(`${wc.taggedDistinct} distinct tagged draws (${f1(wc.taggedDraws, a.frames)} per frame): ${wc.taggedZeroAlways} had no sample in any tagged frame (safe), ${wc.falseCulls} FALSE CULLS (a sample passed while tagged), ${wc.falseCullsMain} of them in a main pass.`, '');
    if (wc.rows.length > 0) {
      out.push('| pass | subsystem | node path | cell | position | tagged frames | false frames | addressable |', '|---|---|---|---|---|---:|---:|---|');
      for (const r of wc.rows.slice(0, maxServers)) out.push(`| ${r.pass} | ${r.subsystem} | ${r.path} | ${cellHex(r.cell)} | ${r.pos.join(', ')} | ${r.taggedFrames} | ${r.falseFrames} | ${r.addressable ? 'yes' : 'no'} |`);
      if (wc.rows.length > maxServers) out.push(`| ... ${wc.rows.length - maxServers} more | | | | | | | |`);
      out.push('');
    }
  } else out.push('### dry-run culls (userData.dwWouldCull)', '', 'no submitted draw carried the tag.', '');
  out.push('### doorway punch (PortalPunch.ts): main-pass draws', '');
  const pu = a.punch;
  if (pu.distinct === 0) out.push('no portal-punch draw was submitted in a main pass.', '');
  else {
    out.push(`${pu.distinct} distinct draws: ${pu.markDistinct} mark (stencil-writing), ${pu.eraseDistinct} erase. Zero in every frame: ${pu.markZeroAlways} mark, ${pu.eraseZeroAlways} erase. A zero-sample mark pass is a doorway whose polygon is behind terrain (or wholly occluded) at the punch's place in the frame.`, '');
    if (pu.zeroRows.length > 0) {
      out.push('| role | node path | position (x, up, z) | cell | stencil-writing |', '|---|---|---|---|---|');
      for (const r of pu.zeroRows.slice(0, maxPunch)) out.push(`| ${r.role} | ${r.path} | ${r.pos.join(', ')} | ${cellHex(r.cell)} | ${r.stencilFlag ? 'yes' : 'no'} |`);
      if (pu.zeroRows.length > maxPunch) out.push(`| ... ${pu.zeroRows.length - maxPunch} more | | | | |`);
      out.push('');
    }
  }

  out.push('### server objects (NPCs, monsters, items, doors)', '');
  const sv = a.servers;
  const inside = sv.filter((s) => s.interior);
  const count = (xs: ServerRootRow[], st: ServerRootRow['state']): number => xs.filter((s) => s.state === st).length;
  out.push(`${sv.length} server roots in the scene: ${count(sv, 'sampled')} with samples, ${count(sv, 'zero')} submitted with zero samples in every part, ${count(sv, 'not-submitted')} not submitted (hidden by the game before the draw, or frustum-culled).`);
  out.push(`In interior cells: ${inside.length} roots: ${count(inside, 'sampled')} with samples, ${count(inside, 'zero')} submitted with zero samples, ${count(inside, 'not-submitted')} not submitted.`, '');
  const zs = sv.filter((s) => s.state === 'zero');
  if (zs.length > 0) {
    out.push('Submitted with zero samples:', '', '| name | cell | interior | parts | zero in every frame |', '|---|---|---|---:|---:|');
    for (const s of zs.slice(0, maxServers)) out.push(`| ${s.name} | ${cellHex(s.cell)} | ${s.interior ? 'yes' : 'no'} | ${s.parts} | ${s.zeroAlwaysParts} |`);
    if (zs.length > maxServers) out.push(`| ... ${zs.length - maxServers} more | | | | |`);
    out.push('');
  }
  const ns = inside.filter((s) => s.state === 'not-submitted');
  if (ns.length > 0) {
    const cause = (s: ServerRootRow): string => {
      if (!s.chainVisible) return 'hidden by the game or the doorway cull (the root or an ancestor has visible = false)';
      const p = s.partInfo;
      if (p) {
        if (p.m === 0) return 'no mesh parts under the root';
        if (p.vis === 0) return `all ${p.m} parts hidden (part-level visible = false)`;
        if (p.fr === 0) return `all ${p.m} parts' bounding spheres outside the view frustum`;
        if (p.ok === 0) return `${p.vis} of ${p.m} parts visible and ${p.fr} in the frustum, none both`;
        return `${p.ok} of ${p.m} parts visible and in the frustum but none submitted (origin ${s.inView ? 'in' : 'outside'} view)`;
      }
      return s.inView === false ? 'visible, origin outside the view' : s.inView === true ? 'visible and in view but not submitted' : 'visible, view unknown';
    };
    const causeKind = (s: ServerRootRow): string => cause(s).replace(/\b\d+\b/g, 'N').replace(/ of N parts visible and N in the frustum/, ' parts visible and in the frustum');
    out.push(`Interior-cell roots not submitted at all (by cause: ${[...new Set(ns.map(causeKind))].map((c) => `${ns.filter((s) => causeKind(s) === c).length} x ${c}`).join('; ')}):`, '', '| name | cell | why not submitted (as observed when the render began) |', '|---|---|---|');
    for (const s of ns.slice(0, maxServers)) out.push(`| ${s.name} | ${cellHex(s.cell)} | ${cause(s)} |`);
    if (ns.length > maxServers) out.push(`| ... ${ns.length - maxServers} more | | |`);
    out.push('');
  }
  return out;
}
