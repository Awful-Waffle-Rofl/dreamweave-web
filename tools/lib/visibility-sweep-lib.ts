/**
 * Visibility sweep: across many camera poses, which draws contribute ZERO pixels to the FINAL image, and why.
 *
 * It extends the visibility census (tools/lib/visibility-census-lib.ts, PR #270). The census wraps each draw of the game's own frame in a
 * gl.ANY_SAMPLES_PASSED query. That count is taken AT DRAW TIME: three sorts opaque draws by material before distance, so an object drawn
 * before its occluder is counted visible although the occluder later overdraws it, and the census has no depth PRE-PASS (verified by reading
 * CENSUS_CAPTURE_SRC: one query per renderBufferDirect call, in the frame's own order, with the draw's own depth state). The census's zero set is
 * therefore a LOWER bound on the zero-pixel draws; this sweep measures against the final depth buffer instead.
 *
 * Method, per pose (one main render() of the world scene, repeated into a render target of the same size; the game's own frame is untouched
 * apart from the time the extra renders take). All renders replay three's own render list through the wrapped renderBufferDirect, so
 * onBeforeRender, skinning, instancing and the material's program are exactly the frame's:
 *   N   the old census, kept as a comparison: each draw queried at its place in the frame, real depth state. It also issues the c query (below): the draw queried a second
 *       time with the depth test OFF, still in the game's order, so the stencil marks it meets are the ones the frame made against the depth of that moment.
 *   FP  depth PRE-PASS: every opaque depth-writing draw drawn depth-only (colorWrite off, depthWrite on). Stencil-writing draws are replayed as they
 *       are (colour off) so stencil-clipped draws see the stencil the frame had. Transparent, alpha-blended, alpha-to-coverage and alphaTest draws do
 *       not write this depth.
 *   FQ  every draw re-issued inside its own query with depthWrite off: an opaque depth-writer with depthFunc EQUAL (the pre-pass wrote exactly this
 *       draw's depth, same program, so equal is bit-stable), everything else as-is against the opaque depth. (The c query, which says whether the draw
 *       rasterises anything at all (back-facing, degenerate, clipped, all alpha-discarded), is NOT read here: the stencil writers are re-made against the
 *       FINAL depth in this stage, where a nearer draw drawn later erases a portal punch's mark, so a clipped draw under it would read c = 0 although the
 *       frame drew it. c is read in stage N.)
 *   TP/TQ, BP/BQ  the same pair with only TERRAIN as occluders, then TERRAIN + BUILDING SHELLS (buildings pool, env cells, dungeon cells), the queried
 *       draws using LEQUAL against a buffer that does not hold themselves.
 * Reason ladder, first stage at which a draw reads zero (reasonOf): a outside the frustum (CPU), b projected under 1 px (CPU), c rasterises nothing
 * (query with depth test off), d hidden by terrain only, e hidden by terrain + buildings, f hidden by other objects (the final image). A draw with
 * samples in the final stage is visible. Draws that are infrastructure (control meshes, portal punch, stencil writers, pure markers) and draws
 * three issued no call for are counted apart and never as waste.
 *
 * Two phases per pose. Phase 1 runs inside the game's own main render() and only ISSUES queries (the stages above, a LEQUAL + polygon-offset cross-check
 * of every EQUAL query, and a stage of their own for the two pre-pass controls); phase 2 polls QUERY_RESULT_AVAILABLE on later frames and reads a result only once it
 * is available, so a result is never read in the task that issued it and an unanswered query stays -1, never 0. The scene background is taken off for each stage (a Color
 * background makes three clear depth and stencil inside render()). The replay target copies the game's scene target (MSAA samples only; the colour stays 8-bit so the pixel controls can read it back). The pixel controls
 * (determinism, hide a visible mesh, hide the WHOLE zero set) run in a second window, a later main render of the same capture.
 *
 * What it does NOT say: a draw WITH samples is not proof it changes a colour (a transparent draw may add nothing visible); alphaTest and transparent
 * draws never occlude in the pre-pass (so a tree cutout hiding a wall is not credited, which can only UNDER-count zeros); pooled and batched
 * meshes are one draw, so a zero says the whole pool is hidden. Counts, never costs.
 *
 * Two halves like the census lib: page-side JavaScript kept as SOURCE STRINGS (so the unit tests evaluate the text the game page runs, against a
 * real three.js renderer on a stub context with a one-pixel depth model) and Node-side pure analysis.
 */
import { SUBSYSTEM_SRC } from './visibility-census-lib.ts';
export { SUBSYSTEM_SRC };

// ---------------------------------------------------------------------------------------------------------------------------------
// Reason ladder

/** Reason codes of one draw in the final image. */
export const REASON = {
  visible: 0, frustum: 1, subpixel: 2, noRaster: 3, terrain: 4, buildings: 5, objects: 6, infra: 7, noDraw: 8, covered: 9,
} as const;
export type ReasonName = keyof typeof REASON;
export const REASON_NAMES: readonly ReasonName[] = ['visible', 'frustum', 'subpixel', 'noRaster', 'terrain', 'buildings', 'objects', 'infra', 'noDraw', 'covered'];
/** The buckets that are WASTE: a draw submitted that reads zero in the final image, with the stage that first says so. */
export const WASTE_CODES: readonly number[] = [1, 2, 3, 4, 5, 6, 9];
export const REASON_LABEL: Record<ReasonName, string> = {
  visible: 'visible (samples in the final image)',
  frustum: 'a. outside the frustum (CPU test; submitted anyway)',
  subpixel: 'b. projected under 1 px (CPU test)',
  noRaster: 'c. rasterises nothing (back-facing, degenerate, clipped, all discarded)',
  terrain: 'd. hidden by terrain only',
  buildings: 'e. hidden by terrain + buildings',
  objects: 'f. hidden by other objects (the full scene)',
  infra: 'infrastructure (controls, portal punch, stencil writers, markers)',
  noDraw: 'no draw call issued (empty geometry or range)',
  covered: 'g. visible in its own pass, covered by the viewer\'s cells (indoor backdrop pass only)',
};

/**
 * `function reasonOf(i)` -> reason code. `i`: { infra, noDraw, f (final-stage samples 0|1), outside, sub1 (CPU booleans), c (rasterises: samples with the depth test
 * off, 0|1|-2), t, b (terrain-only and terrain+buildings stage samples 0|1|-2 for not applicable) }. Page-side source: no `${`, no backticks.
 */
export const REASON_SRC = String.raw`function reasonOf(i) {
  if (i.infra) return 7;
  if (i.noDraw) return 8;
  if (i.f === 1) return i.k === 0 ? 9 : 0;
  if (i.outside) return 1;
  if (i.sub1) return 2;
  if (i.c === 0) return 3;
  if (i.t === 0) return 4;
  if (i.b === 0) return 5;
  return 6;
}`;

// ---------------------------------------------------------------------------------------------------------------------------------
// Page side

/** Draw-row flag bits (SweepRow[3]). */
export const FLAG = { stencilW: 1, transparent: 2, alphaTest: 4, elig: 8, tagged: 16, casterKept: 32, inconsistent: 64, control: 128, precision: 256, zeroSetRescued: 512 } as const;
/**
 * Any would-cull tag. The page sets `tagged` (16) for every tagged draw and adds `casterKept` (32) for a kept shadow caster, so a current row carries 48 for a caster-kept
 * tag. Sweep files written before 2026-12-08 carry 32 ALONE for those rows (the page computed 16 + 16), so readers test this mask, never `tagged` by itself.
 */
export const TAGGED_ANY = FLAG.tagged | FLAG.casterKept;

/**
 * `async function sweepInstall(renderer, worldScene, nextFrame, subsystemSrc, reasonSrc, options, deps)` -> the session API:
 *   capture(tag)      arm, wait for the world's main render, run the staged census on it, answer the SweepCapture
 *   candidates(spec)  walkable position candidates (town: terrain slope + collision; dungeon: cell floors)
 *   dispose()         put renderBufferDirect and render back, delete the queries
 * options: { naive: true, shadowFrames: 4, pixel: true, poseSeq: 0 }. deps.RenderTarget: the WebGLRenderTarget class (default: the constructor of the game's own scene target).
 * Page-side source: no imports, no TypeScript, no backticks, no `${`.
 */
export const SWEEP_PAGE_SRC = String.raw`async function sweepInstall(renderer, worldScene, nextFrame, subsystemSrc, reasonSrc, options, deps) {
  const o = Object.assign({ naive: true, shadowFrames: 4, pixel: true, tolN: 16, tolD: 10, tolN2: 4, tolD2: 32, tolN3: 64, bisectBudget: 64, posTries: 12, darkLuma: 12, why: true }, options || {});
  const subsystemOf = (new Function('return (' + subsystemSrc + ')'))();
  const reasonOf = (new Function('return (' + reasonSrc + ')'))();
  const gl = renderer.getContext();
  if (!gl || typeof gl.createQuery !== 'function' || typeof gl.beginQuery !== 'function') throw new Error('NO_QUERIES: the renderer has no WebGL2 query support');
  const ANY = gl.ANY_SAMPLES_PASSED;
  const RESULT = gl.QUERY_RESULT;
  const AVAILABLE = gl.QUERY_RESULT_AVAILABLE;
  const EQUAL = 4, LEQUAL = 3, STENCIL_KEEP = 7680;
  const TERRAIN = { 'terrain-base': 1, 'terrain-overlay': 1 };
  const BUILDING = { buildings: 1, 'env-cell': 1, dungeon: 1 };
  const ANIMATED = { water: 1, particles: 1, 'nav-lines': 1, nametags: 1 };
  // Hidden in the whole-zero-set control: every subsystem but the time-driven ones (hidden for the whole pixel window anyway), the sky and the control meshes. Terrain, horizon and portal-punch zero
  // draws ARE in the set: a terrain chunk wrongly read as zero is exactly the false verdict this control exists to catch.
  // animated things the subsystem table does not know: the World Pins beam sprite (pin-beam-warmup) pulses between two renders of one frame (found with the moved diagnostic: 3 to 25 px at 53/255 in dungeon-1)
  const ANIMATED_NAME = /^pin-beam/;
  const ZERO_SKIP = { water: 1, particles: 1, nametags: 1, 'nav-lines': 1, sky: 1, control: 1 };
  const NOT_VISUAL = { 'terrain-base': 1, 'terrain-overlay': 1, sky: 1, horizon: 1, water: 1, particles: 1, nametags: 1, 'nav-lines': 1, 'portal-punch': 1, control: 1 };
  const objIndex = new Map();
  const objects = [];
  const matIndex = new Map();
  const mats = [];
  const subIndex = new Map();
  const subs = [];
  let objEmitted = 0;
  let matEmitted = 0;
  const freeQ = [];
  const allQ = new Set();
  const stencilBuf = renderer.state && renderer.state.buffers && renderer.state.buffers.stencil ? renderer.state.buffers.stencil : null;
  const origSetClear = stencilBuf && typeof stencilBuf.setClear === 'function' ? stencilBuf.setClear : null;
  const ownSetClear = !!stencilBuf && Object.prototype.hasOwnProperty.call(stencilBuf, 'setClear');
  let tmExt = null;
  try { tmExt = gl.getExtension('EXT_disjoint_timer_query_webgl2') || null; } catch (e) { tmExt = null; }
  const own = Object.prototype.hasOwnProperty.call(renderer, 'renderBufferDirect');
  const orig = renderer.renderBufferDirect;
  const ownRender = Object.prototype.hasOwnProperty.call(renderer, 'render');
  const origRender = renderer.render;
  const S = { mode: 'off', armed: false, mainRenders: 0, mainThisFrame: 0, perFrame: [], window: false, inExtras: false, job: null, pixelJob: null, ppMap: new Map(), indoor: false, seq: [], idx: 0, mismatch: 0, shadow: new Map(), shadowDraws: 0, realMain: 0, realCtl: 0, pass: null, frame: null, frames: 0, stencilCur: 0, hooked: false, jobs: null, curPass: null, timers: [], timerOpen: false, mismatchCover: 0, hide: null, hideDraws: 0, rt: null, pending: [], errors: [], done: false, disposed: false, poseSeq: 0 };
  const err = (e) => { S.errors.push(String(e && e.message ? e.message : e).slice(0, 200)); };
  const r1 = (v) => Math.round(v * 10) / 10;
  const nameChain = (n0) => { const out = []; for (let n = n0; n && out.length < 4; n = n.parent) if (n.name) out.push(String(n.name).slice(0, 80)); return out; };
  const cellOf = (n0) => {
    for (let n = n0; n; n = n.parent) { const u = n.userData; if (u && u.envCellId !== undefined) return [u.envCellId >>> 0, 'e']; }
    for (let n = n0; n; n = n.parent) { const u = n.userData; if (u && u.objCellId !== undefined) return [u.objCellId >>> 0, 'o']; }
    return [0, ''];
  };
  const drawPosOf = (ob) => {
    const e = ob.matrixWorld && ob.matrixWorld.elements;
    const g = ob.geometry;
    if (!e) return [0, 0, 0];
    const c = g && g.boundingSphere ? g.boundingSphere.center : null;
    if (!c) return [r1(e[12]), r1(e[13]), r1(e[14])];
    return [r1(e[0] * c.x + e[4] * c.y + e[8] * c.z + e[12]), r1(e[1] * c.x + e[5] * c.y + e[9] * c.z + e[13]), r1(e[2] * c.x + e[6] * c.y + e[10] * c.z + e[14])];
  };
  const kindOf = (ob) => (ob.isBatchedMesh ? 'batched' : ob.isInstancedMesh ? 'instanced' : ob.isSkinnedMesh ? 'skinned' : 'mesh');
  const objIdOf = (ob) => {
    let oi = objIndex.get(ob);
    if (oi !== undefined) return oi;
    oi = objects.length; objIndex.set(ob, oi);
    const cell = cellOf(ob);
    const s = ob.userData && ob.userData.vcControl ? 'control' : subsystemOf(ob);
    let si = subIndex.get(s);
    if (si === undefined) { si = subs.length; subIndex.set(s, si); subs.push(s); }
    objects.push({ n: String(ob.name || '').slice(0, 80), p: nameChain(ob), c: cell[0], ck: cell[1], k: kindOf(ob), i: ob.count !== undefined ? ob.count : 1, s: si, pos: drawPosOf(ob) });
    return oi;
  };
  const stencilWriter = (m) => m.stencilWrite === true && m.stencilWriteMask !== 0 && (m.stencilFail !== STENCIL_KEEP || m.stencilZFail !== STENCIL_KEEP || m.stencilZPass !== STENCIL_KEEP);
  const matIdOf = (m) => {
    let mi = matIndex.get(m);
    if (mi !== undefined) return mi;
    mi = mats.length; matIndex.set(m, mi); mats.push(m);
    return mi;
  };
  const wouldCull = (ob) => {
    let tagged = 0, kept = 0;
    for (let n = ob; n; n = n.parent) { const u = n.userData; if (!u) continue; if (u.dwWouldCull === true) tagged = 1; if (u.dwWouldCullCasterKept === true) kept = 1; }
    return tagged ? 1 + kept : 0;
  };
  const chainVisible = (ob) => { for (let n = ob; n; n = n.parent) if (n.visible === false) return false; return true; };

  // ---- the CPU stages: frustum and projected size
  const planesOf = (camera) => {
    const v = camera.matrixWorldInverse.elements;
    const p = camera.projectionMatrix.elements;
    const m = new Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let sum = 0; for (let k = 0; k < 4; k++) sum += p[k * 4 + r] * v[c * 4 + k]; m[c * 4 + r] = sum; }
    const row = (r) => [m[r], m[4 + r], m[8 + r], m[12 + r]];
    const r0 = row(0), r1b = row(1), r2 = row(2), r3 = row(3);
    const mk = (a, sign, b) => { const q = [a[0] + sign * b[0], a[1] + sign * b[1], a[2] + sign * b[2], a[3] + sign * b[3]]; const l = Math.hypot(q[0], q[1], q[2]) || 1; return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]; };
    return [mk(r3, 1, r0), mk(r3, -1, r0), mk(r3, 1, r1b), mk(r3, -1, r1b), mk(r3, 1, r2), mk(r3, -1, r2)];
  };
  /** The bounding sphere of an object in world space, or null when it has none computed (a pool whose instance bounds were never built). */
  const sphereOf = (ob) => {
    const e = ob.matrixWorld && ob.matrixWorld.elements;
    if (!e) return null;
    let sph = ob.boundingSphere || null;
    if (!sph && !ob.isInstancedMesh && !ob.isBatchedMesh && ob.geometry) {
      if (!ob.geometry.boundingSphere && typeof ob.geometry.computeBoundingSphere === 'function') ob.geometry.computeBoundingSphere();
      sph = ob.geometry.boundingSphere || null;
    }
    if (!sph) return null;
    const c = sph.center;
    const sc = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
    return { x: e[0] * c.x + e[4] * c.y + e[8] * c.z + e[12], y: e[1] * c.x + e[5] * c.y + e[9] * c.z + e[13], z: e[2] * c.x + e[6] * c.y + e[10] * c.z + e[14], r: sph.radius * sc };
  };
  const cpuOf = (ob, planes, camera, heightPx) => {
    const s = sphereOf(ob);
    if (!s) return { outside: false, sub1: false, rad: -1 };
    let outside = false;
    for (let i = 0; i < 6; i++) if (planes[i][0] * s.x + planes[i][1] * s.y + planes[i][2] * s.z + planes[i][3] < -s.r) { outside = true; break; }
    const v = camera.matrixWorldInverse.elements;
    const depth = -(v[2] * s.x + v[6] * s.y + v[10] * s.z + v[14]);
    const p5 = camera.projectionMatrix.elements[5];
    const rad = depth > 1e-6 && camera.isPerspectiveCamera !== false ? (s.r / depth) * p5 * (heightPx / 2) : (camera.projectionMatrix.elements[5] * s.r * heightPx / 2);
    return { outside: outside, sub1: !outside && rad * 2 < 1, rad: rad };
  };

  /**
   * Why a draw our CPU test puts outside the frustum was submitted anyway: 11 frustumCulled=false and the geometry box is wholly outside the frustum (a bounds cull would remove it),
   * 15 frustumCulled=false and the box reaches into the frustum (a region-wide mesh whose zero draws lie in the parts out of view), 16 frustumCulled=false on an instanced, batched or
   * skinned object (instance bounds never tested), 14 the box is inside the frustum while the bounding sphere says outside (bad bounds), 12 an instanced, batched or skinned object
   * (three tests it by another volume), 13 an ordinary mesh three should have culled (suspect: a discrepancy between the game's frame and this test).
   */
  const frustumWhy = (ob, planes) => {
    try {
      const forced = ob.frustumCulled === false;
      const g = ob.geometry;
      if (g && !ob.isInstancedMesh && !ob.isBatchedMesh && !ob.isSkinnedMesh) {
        if (!g.boundingBox && typeof g.computeBoundingBox === 'function') g.computeBoundingBox();
        const bb = g.boundingBox, e = ob.matrixWorld && ob.matrixWorld.elements;
        if (bb && e) {
          // the box's eight corners in world space against the six planes: a box outside one plane entirely is outside
          let inside = true;
          for (let i = 0; i < 6 && inside; i++) {
            let anyIn = false;
            for (let k = 0; k < 8 && !anyIn; k++) {
              const x = k & 1 ? bb.max.x : bb.min.x, y = k & 2 ? bb.max.y : bb.min.y, z = k & 4 ? bb.max.z : bb.min.z;
              const wx = e[0] * x + e[4] * y + e[8] * z + e[12], wy = e[1] * x + e[5] * y + e[9] * z + e[13], wz = e[2] * x + e[6] * y + e[10] * z + e[14];
              if (planes[i][0] * wx + planes[i][1] * wy + planes[i][2] * wz + planes[i][3] >= 0) anyIn = true;
            }
            if (!anyIn) inside = false;
          }
          return inside ? (forced ? 15 : 14) : (forced ? 11 : 13);
        }
      }
      if (ob.isInstancedMesh || ob.isBatchedMesh || ob.isSkinnedMesh) return forced ? 16 : 12;
      return forced ? 11 : 13;
    } catch (e) { return 13; }
  };

  // ---- controls: meshes with a known answer in every stage
  let controls = [];
  const makeControls = () => {
    if (controls.length) return;
    let plainMesh = null; let bgeo = null; let basicMat = null;
    worldScene.traverse((ob) => {
      if (!plainMesh && ob.type === 'Mesh') plainMesh = ob;
      if (!bgeo && ob.geometry && ob.geometry.type === 'BufferGeometry' && ob.geometry.attributes && ob.geometry.attributes.position) bgeo = ob.geometry;
      if (!basicMat && ob.material && !Array.isArray(ob.material) && ob.material.type === 'MeshBasicMaterial') basicMat = ob.material;
    });
    if (!plainMesh || !bgeo || !basicMat) throw new Error('NO_CONTROL_CLASSES: no plain Mesh, BufferGeometry and MeshBasicMaterial in the scene to build the control meshes from');
    const make = (name, glPos, setup) => {
      const g = new bgeo.constructor();
      g.setAttribute('position', new bgeo.attributes.position.constructor(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
      const m = new basicMat.constructor({ colorWrite: false, depthTest: false, depthWrite: false, side: 2, fog: false });
      m.onBeforeCompile = (shader) => { shader.vertexShader = shader.vertexShader.replace('#include <project_vertex>', '#include <project_vertex>\n' + glPos); };
      m.customProgramCacheKey = () => 'vs-control-' + name;
      const mesh = new plainMesh.constructor(g, m);
      mesh.name = name; mesh.frustumCulled = false; mesh.userData.vcControl = 1; mesh.raycast = () => {};
      if (setup) setup(m, mesh);
      worldScene.add(mesh);
      controls.push(mesh);
    };
    const hx = 4 / Math.max(1, gl.drawingBufferWidth);
    const hy = 4 / Math.max(1, gl.drawingBufferHeight);
    const at = (cx, cy, mirror, z) => 'gl_Position = vec4(vec2(' + cx.toFixed(6) + ', ' + cy.toFixed(6) + ') + vec2(' + (mirror ? '-' : '') + 'position.x, position.y) * vec2(' + hx.toFixed(6) + ', ' + hy.toFixed(6) + '), ' + z + ', 1.0);';
    // plumbing: off screen reads 0, full screen with no tests samples
    make('vc_control_offscreen', 'gl_Position = vec4(position.xy * 0.5 + vec2(4.0), 0.0, 1.0);');
    make('vc_control_fullscreen', 'gl_Position = vec4(position.xy, 0.0, 1.0);');
    make('vc_control_depthpass', 'gl_Position = vec4(position.xy, -0.999, 1.0);', (m) => { m.depthTest = true; m.depthFunc = 3; });
    // the census's own pair, meaningful in the naive stage N only (a transparent draw writes no pre-pass depth)
    make('vc_control_depthoccluder', at(1 - hx, 1 - hy, false, '-0.9995'), (m, mesh) => { m.depthTest = true; m.depthFunc = 3; m.depthWrite = true; m.transparent = true; m.forceSinglePass = true; mesh.renderOrder = 1000000000; });
    make('vc_control_depthoccluded', at(1 - hx, 1 - hy, false, '-0.99'), (m, mesh) => { m.depthTest = true; m.depthFunc = 3; m.transparent = true; m.forceSinglePass = true; mesh.renderOrder = 1000000001; });
    make('vc_control_stencilfail', 'gl_Position = vec4(position.xy, 0.0, 1.0);', (m) => { m.stencilWrite = true; m.stencilFunc = 512; m.stencilWriteMask = 0; m.stencilRef = 0; });
    // the pre-pass control: two OPAQUE depth writers over the same pixels, the far one drawn FIRST (renderOrder). Naive: both sample. Pre-pass: the far one reads 0.
    make('vc_control_pp_far', at(1 - hx, -1 + hy, false, '-0.99'), (m, mesh) => { m.depthTest = true; m.depthFunc = 3; m.depthWrite = true; mesh.renderOrder = 1000000000; });
    make('vc_control_pp_near', at(1 - hx, -1 + hy, false, '-0.9995'), (m, mesh) => { m.depthTest = true; m.depthFunc = 3; m.depthWrite = true; mesh.renderOrder = 1000000001; });
    // the back-face pair: one quad each way, FrontSide, depth test off. Exactly one of them rasterises, whichever way the scene root's handedness falls.
    make('vc_control_face_a', at(-1 + hx, -1 + hy, false, '0.0'), (m) => { m.side = 0; });
    make('vc_control_face_b', at(-1 + hx, -1 + hy, true, '0.0'), (m) => { m.side = 0; });
    // MSAA parity (recorded, never judged: the sample pattern is the driver's): a sliver 0.15 px wide whose centre sits 0.375 px right of a pixel centre, so it covers the
    // standard 4x pattern's right sample of that pixel and no pixel centre. It reads 1 on a 4x target and 0 on a 1x one.
    const pxw = 2 / Math.max(1, gl.drawingBufferWidth);
    const pxh = 2 / Math.max(1, gl.drawingBufferHeight);
    const col = 2;
    const tcx = -1 + (col + 0.5) * pxw + 0.375 * pxw;
    make('vc_control_thin', 'gl_Position = vec4(vec2(' + tcx.toFixed(8) + ', ' + (1 - 3 * pxh).toFixed(8) + ') + vec2(position.x * ' + (0.075 * pxw).toFixed(9) + ', position.y * ' + (2 * pxh).toFixed(8) + '), 0.0, 1.0);');
  };
  const removeControls = () => {
    for (const m of controls) { worldScene.remove(m); if (m.geometry) m.geometry.dispose(); if (m.material) m.material.dispose(); }
    controls = [];
  };

  // ---- drawing helpers
  const run = (m, color, depthW, depthF, depthT, camera, scene, geometry, ob, group, po) => {
    const c0 = m.colorWrite, w0 = m.depthWrite, f0 = m.depthFunc, t0 = m.depthTest, po0 = m.polygonOffset, pf0 = m.polygonOffsetFactor, pu0 = m.polygonOffsetUnits;
    m.colorWrite = color; m.depthWrite = depthW;
    if (depthF !== undefined) m.depthFunc = depthF;
    if (depthT !== undefined) m.depthTest = depthT;
    if (po) { m.polygonOffset = true; m.polygonOffsetFactor = -1; m.polygonOffsetUnits = -1; }
    try { orig.call(renderer, camera, scene, geometry, m, ob, group); }
    finally { m.colorWrite = c0; m.depthWrite = w0; m.depthFunc = f0; m.depthTest = t0; m.polygonOffset = po0; m.polygonOffsetFactor = pf0; m.polygonOffsetUnits = pu0; }
  };
  /** Draw with every fragment at depth 0 (gl.depthRange(0, 0)), the depth test always passing, colour off, no stencil test: the cover mark of the viewer's cells. */
  const runNear = (m, camera, scene, geometry, ob, group) => {
    const c0 = m.colorWrite, w0 = m.depthWrite, f0 = m.depthFunc, t0 = m.depthTest, sw0 = m.stencilWrite;
    m.colorWrite = false; m.depthWrite = true; m.depthFunc = 7; m.depthTest = true; m.stencilWrite = false;
    try { gl.depthRange(0, 0); orig.call(renderer, camera, scene, geometry, m, ob, group); }
    finally { gl.depthRange(0, 1); m.colorWrite = c0; m.depthWrite = w0; m.depthFunc = f0; m.depthTest = t0; m.stencilWrite = sw0; }
  };
  const queried = (d, field, depthW, depthF, depthT, camera, scene, geometry, group, po) => {
    let q = null;
    let began = false;
    const calls0 = renderer.info.render.calls;
    try {
      q = freeQ.pop() || gl.createQuery(); allQ.add(q);
      gl.beginQuery(ANY, q); began = true;
      run(d.material, false, depthW, depthF, depthT, camera, scene, geometry, d.object, group, po);
    } catch (e) { err(e); }
    finally { if (began) { try { gl.endQuery(ANY); } catch (e2) { err(e2); } } }
    if (q && began) S.pending.push({ q: q, d: d, field: field, issued: renderer.info.render.calls > calls0 });
    else d[field] = -3;
  };
  /**
   * The why-stage query: the c query (no depth test, no colour) with one more piece of the draw's own state taken away. Cascade, each step adds to the last: w1 both faces,
   * w2 + no alpha discard, w3 + no stencil test. The first that samples says what kept the draw from rasterising; none = no fragments with all three relaxed.
   * These run in stage WQ under the stencil the REPLAY rebuilds (writers replayed against the final depth), not the game-order stencil c reads: a draw whose punch mark the replay
   * lost behind a nearer draw can read w1 and w2 as 0 and be labelled "stencil rejected" (3) although it is back-facing (1). The waste bucket (c) is right, only the sub-label is not.
   */
  const whyQ = (d, field, step, camera, scene, geometry, group) => {
    const m = d.material;
    const side0 = m.side, at0 = m.alphaTest, a2c0 = m.alphaToCoverage, sw0 = m.stencilWrite;
    let progChange = false;
    try {
      m.side = 2;
      if (step >= 2 && (m.alphaTest > 0 || m.alphaToCoverage)) { m.alphaTest = 0; m.alphaToCoverage = false; m.needsUpdate = true; progChange = true; }
      if (step >= 3 && m.stencilWrite) { m.stencilWrite = false; m.needsUpdate = true; progChange = true; }
      queried(d, field, false, undefined, false, camera, scene, geometry, group);
    } finally {
      m.side = side0; m.alphaTest = at0; m.alphaToCoverage = a2c0; m.stencilWrite = sw0;
      if (progChange) m.needsUpdate = true;
    }
  };
  const describe = (ob, m, group) => {
    const oi = objIdOf(ob);
    const mi = matIdOf(m);
    const sub = subs[objects[oi].s];
    const sw = stencilWriter(m);
    const control = !!(ob.userData && ob.userData.vcControl);
    const pp = control && /^vc_control_pp_/.test(ob.name);
    const elig = !m.transparent && !(m.alphaTest > 0) && !m.alphaToCoverage && m.depthWrite !== false && m.depthTest !== false && !sw && !(m.transmission > 0);
    const cls = TERRAIN[sub] ? 'T' : BUILDING[sub] ? 'B' : 'O';
    const infra = control || sw || sub === 'portal-punch' || (m.colorWrite === false && m.depthWrite === false);
    return { object: ob, material: m, gs: group ? group.start : -1, o: oi, m: mi, sub: sub, cls: cls, elig: elig, sw: sw, infra: infra, control: control, pp: pp, name: control ? ob.name : '', tag: wouldCull(ob), n: -2, f: -2, c: -2, w1: -2, w2: -2, w3: -2, fwhy: 0, t: -2, b: -2, fb: -2, k: -2, precision: false, issued: true, code: 0 };
  };

  const extraDraw = (mode, camera, scene, geometry, m, ob, group) => {
    if (mode === 'IMG') { if (ob === S.hide) S.hideDraws++; return orig.call(renderer, camera, scene, geometry, m, ob, group); }
    // The two pre-pass controls get a stage of their own, so their depth never shares a buffer with the real draws (a 4x4 px corner would otherwise hide a real draw's only pixels).
    if (mode === 'PPP' || mode === 'PPQ') {
      const dp = S.ppMap.get(ob);
      if (!dp || dp.material !== m) return undefined;
      if (mode === 'PPP') run(m, false, true, undefined, undefined, camera, scene, geometry, ob, group);
      else { queried(dp, 'f', false, EQUAL, undefined, camera, scene, geometry, group); queried(dp, 'c', false, undefined, false, camera, scene, geometry, group); }
      return undefined;
    }
    let d;
    if (mode === 'N') { d = describe(ob, m, group); S.seq.push(d); }
    else {
      d = S.seq[S.idx++];
      if (!d || d.object !== ob || d.material !== m || d.gs !== (group ? group.start : -1)) { S.mismatch++; return undefined; }
    }
    if (mode === 'N') {
      if (o.naive) queried(d, 'n', m.depthWrite, undefined, undefined, camera, scene, geometry, group);
      else run(m, false, m.depthWrite, undefined, undefined, camera, scene, geometry, ob, group);
      // c (rasterises anything, depth test off) is read HERE, in the game's own order: the stencil marks it meets are the ones the frame made against the depth buffer of that moment. The final stage
      // re-makes the writers' marks against the FINAL depth, where a nearer draw drawn later erases them, so a clipped draw under such a draw read c = 0 there while the naive stage sampled it (why 5).
      // c ignores depth, so only the stencil matters, and a draw has to be queried after the writers that precede it and before the ones that follow: the order of this stage. Writers are not queried
      // (a depth-test-off draw would re-mark the whole footprint); the pre-pass control pair gets c from its own stage.
      if (!d.sw && !d.pp) queried(d, 'c', false, undefined, false, camera, scene, geometry, group);
    } else if (mode === 'FP') {
      if (d.pp) return undefined;
      if (d.elig) run(m, false, true, undefined, undefined, camera, scene, geometry, ob, group);
      else if (d.sw) run(m, false, m.depthWrite, undefined, undefined, camera, scene, geometry, ob, group);
    } else if (mode === 'FQ') {
      if (d.pp) return undefined;
      // a stencil writer is replayed with its OWN depth state (depthWrite off so the final depth stays final), so the clip the frame had is rebuilt the way the frame built it
      if (d.sw) run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group);
      else {
        queried(d, 'f', false, d.elig ? EQUAL : undefined, undefined, camera, scene, geometry, group);
      }
    } else if (mode === 'WQ') {
      // why a draw that rasterises nothing rasterises nothing: only meaningful for draws the c query answered 0, but the answer is not known while issuing, so every real draw gets the three
      if (!o.why || d.pp || d.control) return undefined;
      // the stencil writers are replayed (as FQ does) so a stencil-tested draw meets the marks the frame made: otherwise every one of them reads stencil-rejected whatever its real cause
      if (d.sw) { run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group); return undefined; }
      if (d.infra) return undefined;
      whyQ(d, 'w1', 1, camera, scene, geometry, group);
      whyQ(d, 'w2', 2, camera, scene, geometry, group);
      whyQ(d, 'w3', 3, camera, scene, geometry, group);
    } else if (mode === 'FB') {
      // the precision cross-check: an opaque depth-writer again, LEQUAL with a small pull toward the camera; a draw that reads 0 under EQUAL and samples here is a depth mismatch, not an occluded draw
      if (d.elig && !d.control) queried(d, 'fb', false, LEQUAL, undefined, camera, scene, geometry, group, true);
    } else if (mode === 'KP') {
      // the backdrop pass's depth, as FP builds it, for the cover test
      if (d.pp || d.control) return undefined;
      if (d.elig) run(m, false, true, undefined, undefined, camera, scene, geometry, ob, group);
      else if (d.sw) run(m, false, m.depthWrite, undefined, undefined, camera, scene, geometry, ob, group);
    } else if (mode === 'KC') {
      // a cell pass's opaque draws, every fragment written at the nearest depth: whatever the backdrop drew under them is covered in the final image
      // a draw that writes no colour (an invisible occluder) covers nothing the viewer sees: the backdrop shows through it in the game's frame, so it is not cover (elig is left alone: the pre-pass uses it)
      if (d.pp || d.control || !d.elig || m.colorWrite === false) return undefined;
      runNear(m, camera, scene, geometry, ob, group);
    } else if (mode === 'KQ') {
      if (d.pp || d.control) return undefined;
      if (d.sw) run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group);
      else if (!d.infra) queried(d, 'k', false, d.elig ? EQUAL : undefined, undefined, camera, scene, geometry, group);
    } else if (mode === 'TP' || mode === 'BP') {
      const inSet = d.cls === 'T' || (mode === 'BP' && d.cls === 'B');
      if (d.sw) run(m, false, m.depthWrite, undefined, undefined, camera, scene, geometry, ob, group);
      else if (inSet && d.elig && !d.pp) run(m, false, true, undefined, undefined, camera, scene, geometry, ob, group);
    } else if (mode === 'TQ' || mode === 'BQ') {
      const inSet = d.cls === 'T' || (mode === 'BQ' && d.cls === 'B');
      if (d.sw) run(m, false, false, undefined, undefined, camera, scene, geometry, ob, group);
      else if (!inSet && !d.infra) queried(d, mode === 'TQ' ? 't' : 'b', false, d.elig ? LEQUAL : undefined, undefined, camera, scene, geometry, group);
    }
    return undefined;
  };

  /** Triangles a main draw submits, estimated from the index (or position) count, the draw range or group and the instance count; points and lines submit none. */
  const trisOf = (geometry, ob, group) => {
    if (ob.isPoints || ob.isLine || ob.isSprite) return 0;
    const idx = geometry.index;
    const pos = geometry.attributes && geometry.attributes.position;
    const total = idx ? idx.count : pos ? pos.count : 0;
    let count = total;
    if (group) count = Math.min(group.count, total - group.start);
    else { const dr = geometry.drawRange; count = Math.min(total - dr.start, dr.count); }
    if (ob.isInstancedMesh) count *= ob.count;
    return Math.max(0, Math.floor(count / 3));
  };

  const wrapRbd = function (camera, scene, geometry, material, ob, group) {
    const mode = S.mode;
    if (mode === 'off') {
      if (S.armed && !S.done) {
        try {
          if (scene === null) {
            const oi = objIdOf(ob);
            S.shadow.set(oi, (S.shadow.get(oi) || 0) + 1); S.shadowDraws++;
          } else if (scene === worldScene && isMainTarget(renderer.getRenderTarget())) {
            S.realMain++;
            if (ob.userData && ob.userData.vcControl) S.realCtl++;
            else if (S.pass) {
              const tr = trisOf(geometry, ob, group);
              S.pass.draws++; S.pass.tris += tr;
              const sn = ob.isBatchedMesh ? 'objbatch-proxy' : subsystemOf(ob);
              const e = S.pass.bySub[sn] || (S.pass.bySub[sn] = [0, 0]);
              e[0]++; e[1] += tr;
            }
          }
        } catch (e) { err(e); }
      }
      return orig.call(this, camera, scene, geometry, material, ob, group);
    }
    if (scene === null || renderer.getRenderTarget() !== S.rt) return orig.call(this, camera, scene, geometry, material, ob, group);
    return extraDraw(mode, camera, scene, geometry, material, ob, group);
  };

  // ---- one round: the staged census of one main render, in two phases.
  // Phase 1 runs inside the world's main render() call (every game state of that frame in place): the stages ISSUE their queries and read nothing.
  // Phase 2 runs on later frames: it polls QUERY_RESULT_AVAILABLE and reads QUERY_RESULT only for queries that report available, so a result is never read in the task
  // that issued it, and a query that never answers stays -1 (an unanswered draw makes the pose untrusted) instead of reading as 0.
  const ensureRT = (w, h, target0) => {
    const samples = target0 && typeof target0.samples === 'number' ? target0.samples : (deps && typeof deps.samples === 'number' ? deps.samples : 4);
    if (S.rt && S.rt.width === w && S.rt.height === h && S.rt.samples === samples) return;
    if (S.rt) S.rt.dispose();
    const RT = (deps && deps.RenderTarget) || (target0 && target0.constructor);
    if (!RT) throw new Error('NO_RT_CLASS: the main render goes to the canvas and no WebGLRenderTarget class was given (is the gfx pipeline off?)');
    // The game's MSAA sample count is copied (a thin draw that covers a sample but no pixel centre must count the same way). The colour TYPE and FORMAT are NOT: under the high preset the game's
    // scene target is HalfFloat, and the pixel controls read this target back into a Uint8Array, which three refuses (and WebGL2 rejects) for a HalfFloat target. Type does not change
    // sampling or visibility. The resolve flags stay at three's defaults: storeMultisampledDepthBuffer defaults to true, so the multisampled depth is never invalidated after a render()
    // and the pre-pass depth survives from one render() call to the next either way (resolveDepthBuffer only adds a depth blit to the resolve, a cost and not a correctness matter).
    const opt = { depthBuffer: true, stencilBuffer: true, samples: samples };
    S.rt = new RT(w, h, opt);
  };
  const FRESH = { N: 1, FP: 1, TP: 1, BP: 1, PPP: 1, KP: 1 };
  const STENCIL_ONLY = { FQ: 1, WQ: 1, TQ: 1, BQ: 1, PPQ: 1, KQ: 1 };
  // ---- one pass of an indoor frame as the game had it: the top-level children it showed, its scissor, the stencil clear value in force, the clears that preceded it.
  // The game's renderIndoorView hides and shows top-level children per pass and restores them when the frame ends, so a pass is replayed LATER (at the end of the frame) from this snapshot.
  const applyPass = (sn, withControls) => {
    const kids = sn.kids;
    const prev = new Uint8Array(kids.length);
    for (let i = 0; i < kids.length; i++) { prev[i] = kids[i].visible ? 1 : 0; kids[i].visible = sn.vis[i] === 1; }
    const hid = sn.hid || [];
    const hidPrev = new Uint8Array(hid.length);
    for (let i = 0; i < hid.length; i++) { hidPrev[i] = hid[i].visible ? 1 : 0; hid[i].visible = false; }
    const ctlPrev = controls.map((c) => c.visible);
    for (const c of controls) c.visible = withControls;
    if (S.rt) { S.rt.scissorTest = !!sn.scissor; if (sn.scissor) S.rt.scissor.set(sn.scissor[0], sn.scissor[1], sn.scissor[2], sn.scissor[3]); }
    if (origSetClear) origSetClear.call(stencilBuf, sn.stencil);
    S.curPass = sn;
    return { prev: prev, ctlPrev: ctlPrev, hidPrev: hidPrev };
  };
  const restorePass = (sn, st) => {
    S.curPass = null;
    const kids = sn.kids;
    for (let i = 0; i < kids.length; i++) kids[i].visible = st.prev[i] === 1;
    const hid = sn.hid || [];
    for (let i = 0; i < hid.length; i++) hid[i].visible = st.hidPrev[i] === 1;
    controls.forEach((c, i) => { c.visible = st.ctlPrev[i]; });
    if (S.rt) S.rt.scissorTest = false;
    if (origSetClear) origSetClear.call(stencilBuf, S.stencilCur);
  };
  /** One render of scene into the sweep target. The scene background is taken off for the stage: a Color background makes three clear colour, depth and stencil inside render() whatever autoClear says. */
  const stage = (mode, scene, camera) => {
    S.mode = mode; S.idx = 0;
    const bg0 = scene.background;
    scene.background = null;
    try {
      renderer.setRenderTarget(S.rt);
      renderer.autoClear = false;
      const scissored = !!(S.curPass && S.curPass.scissor);
      if (scissored) renderer.setScissorTest(false); // a clear is whole-target: only the draws are held to the pass's scissor
      if (FRESH[mode]) renderer.clear(true, true, true);
      else if (STENCIL_ONLY[mode]) renderer.clear(false, false, true);
      if (scissored) renderer.setScissorTest(true);
      origRender.call(renderer, scene, camera);
    } finally { S.mode = 'off'; scene.background = bg0; }
    if (mode !== 'N' && mode !== 'PPP' && mode !== 'PPQ' && S.idx !== S.seq.length) S.mismatch++;
  };
  const dropQuery = (q) => { try { gl.deleteQuery(q); } catch (e) { /* gone */ } allQ.delete(q); };
  /** Read what has answered; leave the rest pending. Reads QUERY_RESULT only after QUERY_RESULT_AVAILABLE said true. */
  const readAvailable = () => {
    const rest = [];
    for (const e of S.pending) {
      if (!e.issued) { if (e.field === 'k') e.d.k = -1; else { e.d[e.field] = 0; if (e.field === 'f') e.d.issued = false; } freeQ.push(e.q); continue; }
      let av = false;
      try { av = gl.getQueryParameter(e.q, AVAILABLE) === true; } catch (x) { err(x); e.d[e.field] = -3; dropQuery(e.q); continue; }
      if (!av) { rest.push(e); continue; }
      let v = null;
      try { v = gl.getQueryParameter(e.q, RESULT); } catch (x) { err(x); e.d[e.field] = -3; dropQuery(e.q); continue; }
      e.d[e.field] = v ? 1 : 0;
      freeQ.push(e.q);
    }
    S.pending.length = 0;
    for (const e of rest) S.pending.push(e);
  };
  // ---- GPU time of the world passes (EXT_disjoint_timer_query_webgl2, where the browser has it). One TIME_ELAPSED query is open at a time: a pass is timed right around its own render().
  const timerBegin = () => {
    if (!tmExt || S.timerOpen) return null;
    try { const q = gl.createQuery(); gl.beginQuery(tmExt.TIME_ELAPSED_EXT, q); S.timerOpen = true; allQ.add(q); return q; } catch (e) { return null; }
  };
  const timerEnd = (q, key) => {
    if (!q) return null;
    try { gl.endQuery(tmExt.TIME_ELAPSED_EXT); } catch (e) { err(e); }
    S.timerOpen = false;
    const rec = { q: q, key: key, ms: -2 };
    S.timers.push(rec);
    return rec;
  };
  const timersPending = () => S.timers.some((r) => r.ms === -2);
  const readTimers = () => {
    if (!tmExt) return;
    let disjoint = false;
    try { disjoint = !!gl.getParameter(tmExt.GPU_DISJOINT_EXT); } catch (e) { disjoint = false; }
    for (const r of S.timers) {
      if (r.ms !== -2) continue;
      let av = false;
      try { av = gl.getQueryParameter(r.q, AVAILABLE) === true; } catch (x) { r.ms = -3; continue; }
      if (!av) continue;
      if (disjoint) { r.ms = -4; continue; }
      let v = null;
      try { v = gl.getQueryParameter(r.q, RESULT); } catch (x) { v = null; }
      r.ms = typeof v === 'number' && v >= 0 ? v / 1e6 : -3;
    }
  };
  const timerMs = (rec) => (rec && rec.ms >= 0 ? Math.round(rec.ms * 1000) / 1000 : null);
  const gpuSummary = (captureRecs) => {
    if (!tmExt) return { status: 'unavailable', frameMs: null, medianMs: null, frames: 0 };
    const by = new Map();
    let bad = 0, pend = 0;
    for (const r of S.timers) {
      if (r.ms === -2 || r.ms === -1) { pend++; continue; }
      if (r.ms < 0) { bad++; continue; }
      by.set(r.key, (by.get(r.key) || 0) + r.ms);
    }
    const sums = Array.from(by.values()).sort((a, b) => a - b);
    const med = sums.length ? (sums.length % 2 ? sums[(sums.length - 1) / 2] : (sums[sums.length / 2 - 1] + sums[sums.length / 2]) / 2) : null;
    let frameMs = null;
    if (captureRecs.length && captureRecs.every((r) => r && r.ms >= 0)) frameMs = captureRecs.reduce((a, r) => a + r.ms, 0);
    const status = sums.length ? 'ok' : bad ? 'disjoint' : pend ? 'unanswered' : 'unavailable';
    return { status: status, frameMs: frameMs === null ? null : Math.round(frameMs * 1000) / 1000, medianMs: med === null ? null : Math.round(med * 1000) / 1000, frames: sums.length };
  };
  const dropPending = () => {
    for (const r of S.timers) if (r.ms === -2) r.ms = -1; for (const e of S.pending) { if (e.d && e.d[e.field] === -2) e.d[e.field] = -1; dropQuery(e.q); } S.pending.length = 0; };
  const pollAll = async () => {
    const t0 = performance.now();
    for (let k = 0; k < (o.pollFrames || 90); k++) {
      readAvailable(); readTimers();
      if (!S.pending.length && !timersPending()) return;
      if (performance.now() - t0 > (o.pollMs || 4000)) break;
      await nextFrame();
      S.perFrame.push(S.mainThisFrame); S.mainThisFrame = 0;
    }
    dropPending();
  };
  // the pixels that differ, the largest channel delta among them, and the first few places (x, y from the bottom left, delta)
  // spread (the zero-set read only): up to 32 of the differing pixels, evenly over ALL of them in raster order, so a seed built from them covers every cluster of the change and not only the first rows
  const imageStat = (a, b, w, wantSpread) => {
    let n = 0, max = 0; const at = [];
    for (let i = 0; i < a.length; i += 4) {
      const m = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (m > 0) { n++; if (m > max) max = m; if (at.length < 6) { const px = i >> 2; at.push([px % w, Math.floor(px / w), m]); } }
    }
    const out = { n: n, max: max, at: at };
    if (wantSpread && n > 0) {
      const spread = [];
      const stride = Math.ceil(n / 32);
      let k = 0;
      for (let i = 0; i < a.length; i += 4) {
        const m = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
        if (m > 0) { if (k % stride === 0 && spread.length < 32) { const px = i >> 2; spread.push([px % w, Math.floor(px / w), m]); } k++; }
      }
      out.spread = spread;
    }
    return out;
  };
  const imageDiff = (a, b) => imageStat(a, b, 1).n;

  const phase1 = (scene, camera, target0, sn) => {
    const t0 = performance.now();
    const w = target0 ? target0.width : renderer.domElement.width;
    const h = target0 ? target0.height : renderer.domElement.height;
    ensureRT(w, h, target0);
    const infoR = renderer.info.render;
    const info0 = { calls: infoR.calls, triangles: infoR.triangles, points: infoR.points, lines: infoR.lines, frame: infoR.frame };
    const autoClear0 = renderer.autoClear;
    const shAuto0 = renderer.shadowMap.autoUpdate;
    const shNeeds0 = renderer.shadowMap.needsUpdate;
    const realMain = sn ? sn.real : S.realMain - S.realCtl;
    let ps = null;
    S.inExtras = true;
    renderer.shadowMap.autoUpdate = false; renderer.shadowMap.needsUpdate = false;
    const job = { scene: scene, camera: camera, w: w, h: h, real: realMain, pass: sn || null, stat: sn ? sn.stat : S.pass, hasControls: !sn || !sn.scissor, coverMismatch: 0, ms: 0, cpu: { meshes: 0, outsideNotSubmitted: 0 }, samples: S.rt.samples };
    try {
      S.seq = []; S.mismatch = 0; S.ppMap = new Map();
      if (sn) ps = applyPass(sn, !sn.scissor);
      stage('N', scene, camera);
      for (const d of S.seq) if (d.pp) S.ppMap.set(d.object, d);
      stage('FP', scene, camera); stage('FQ', scene, camera); stage('WQ', scene, camera); stage('FB', scene, camera);
      stage('TP', scene, camera); stage('TQ', scene, camera); stage('BP', scene, camera); stage('BQ', scene, camera);
      stage('PPP', scene, camera); stage('PPQ', scene, camera);
      // the CPU stages are taken now, against this frame's camera
      const planes = planesOf(camera);
      const cpu = new Map();
      for (const d of S.seq) {
        if (d.control) { d.cpuv = { outside: false, sub1: false, rad: -1 }; continue; }
        let c = cpu.get(d.object);
        if (!c) { c = cpuOf(d.object, planes, camera, h); cpu.set(d.object, c); }
        d.cpuv = c;
        if (c.outside && !d.infra) d.fwhy = frustumWhy(d.object, planes);
      }
      job.cpuMap = cpu;
      let meshes = 0, outsideNotSubmitted = 0;
      scene.traverse((ob) => {
        if (!ob.isMesh || ob.frustumCulled === false || !chainVisible(ob)) return;
        meshes++;
        const sp = sphereOf(ob);
        if (!sp) return;
        for (let i = 0; i < 6; i++) if (planes[i][0] * sp.x + planes[i][1] * sp.y + planes[i][2] * sp.z + planes[i][3] < -sp.r) { outsideNotSubmitted++; break; }
      });
      job.cpu = { meshes: meshes, outsideNotSubmitted: outsideNotSubmitted };
      job.seq = S.seq; job.mismatch = S.mismatch;
      job.indoor = !!(deps && typeof deps.indoorView === 'function' && deps.indoorView());
    } finally {
      if (ps) restorePass(sn, ps);
      S.mode = 'off'; S.inExtras = false;
      renderer.shadowMap.autoUpdate = shAuto0; renderer.shadowMap.needsUpdate = shNeeds0;
      renderer.autoClear = autoClear0;
      renderer.setRenderTarget(target0);
      infoR.calls = info0.calls; infoR.triangles = info0.triangles; infoR.points = info0.points; infoR.lines = info0.lines; infoR.frame = info0.frame;
    }
    job.ms = Math.round((performance.now() - t0) * 10) / 10;
    return job;
  };

  /** Phase 2, after every query has answered: the ladder, the rows, the object table the pixel controls use. */
  const finishRound = (job) => {
    const round = { rows: [], codes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], controls: {}, pixel: null, hasControls: job.hasControls, fidelity: { real: job.real, seq: job.seq.filter((x) => !x.control).length, mismatch: job.mismatch + job.coverMismatch }, ms: job.ms, cpu: job.cpu, size: [job.w, job.h], unresolved: 0, suspects: 0, stencilMismatch: 0, why5: [], judged: 0, samples: job.samples };
    const objSeen = new Map();
    for (const d of job.seq) {
      // a draw that read zero under EQUAL but samples under LEQUAL with a pull toward the camera is a depth mismatch, not an occluded draw: counted visible (the conservative direction)
      if (d.elig && !d.control && d.f === 0 && d.fb === 1) { d.f = 1; d.precision = true; round.suspects++; }
      const c = d.cpuv;
      const inconsistent = d.f === 1 && !d.precision && (d.t === 0 || d.b === 0);
      d.code = reasonOf({ infra: d.infra, noDraw: d.issued === false, f: d.f, k: d.precision ? 1 : d.k, outside: c.outside, sub1: c.sub1, c: d.c, t: d.t, b: d.b });
      if (!d.infra && d.issued !== false && (d.n === -1 || d.f < 0 || d.c < 0 || d.fb === -1 || (d.f === 1 && (d.k === -1 || d.k === -3)) || (d.f === 0 && (d.t === -1 || d.b === -1)))) round.unresolved++;
      if (d.control) { round.controls[d.name] = { n: d.n, f: d.f, c: d.c }; continue; }
      if (!d.infra && d.issued !== false) round.judged++;
      // 1 back-facing only, 2 alpha discard, 3 stencil, 5 the c query reads nothing but the naive query of the same draw (same stage, same stencil, c is the superset) sampled it, so it cannot be back-facing, alpha or stencil in the game's frame (a driver fault or a changed query order: counted VISIBLE, the conservative reading, kept out of every waste total and out of the 5% cap), 4 nothing even with all three relaxed, 11-16 see frustumWhy, 0 unknown or not asked
      let why = 0;
      if (d.code === 3) why = d.n > 0 ? 5 : d.w1 > 0 ? 1 : d.w2 > 0 ? 2 : d.w3 > 0 ? 3 : d.w3 === 0 ? 4 : 0;
      else if (d.code === 1) why = d.fwhy || 0;
      if (why === 5) {
        d.code = 0; round.stencilMismatch++;
        // what the draw's own stencil state was, so a run can say WHICH draws the replay and the game read differently (the first few only)
        if (round.why5.length < 8) { const wm = d.material, wo = d.object; round.why5.push({ sub: d.sub, name: String((wo && (wo.name || (wo.parent && wo.parent.name))) || '').slice(0, 60), stencilFunc: wm.stencilFunc, stencilWrite: wm.stencilWrite === true, stencilWriteMask: wm.stencilWriteMask, stencilRef: wm.stencilRef, depthTest: wm.depthTest !== false, depthWrite: wm.depthWrite !== false, n: d.n, f: d.f, c: d.c }); }
      }
      round.codes[d.code]++;
      const fl = (d.sw ? 1 : 0) | (d.material.transparent ? 2 : 0) | (d.material.alphaTest > 0 ? 4 : 0) | (d.elig ? 8 : 0) | (d.tag ? 16 | (d.tag === 2 ? 32 : 0) : 0) | (inconsistent ? 64 : 0) | (d.precision ? 256 : 0);
      round.rows.push([d.o, d.m, d.code, fl, d.n, c.rad < 0 ? -1 : Math.round(c.rad * 10) / 10, why]);
      let sn = objSeen.get(d.object);
      if (!sn) { sn = { vis: 0, zero: 0, infra: 0 }; objSeen.set(d.object, sn); }
      if (d.code === 0) sn.vis++; else if ((d.code >= 1 && d.code <= 6) || d.code === 9) sn.zero++; else sn.infra++;
    }
    job.objSeen = objSeen;
    const ps = job.pass;
    const st = job.stat || { draws: 0, tris: 0, bySub: {} };
    const bySub = [];
    for (const k of Object.keys(st.bySub)) bySub.push([k, st.bySub[k][0], st.bySub[k][1]]);
    round.pass = { index: ps ? ps.index : 0, kind: ps ? ps.kind : 'outdoor', group: ps ? ps.group : 0, scissor: ps ? ps.scissor : null, real: job.real, draws: st.draws, tris: st.tris, bySub: bySub, gpuMs: timerMs(ps ? ps.timer : job.timer) };
    round.cover = job.cover || 'n/a';
    return round;
  };

  // ---- pixel controls, in a second window (a later main render of the same capture, once the verdicts are in):
  //   determinism   two renders of the frame must be pixel-identical (animated subsystems are hidden for every render here, the clock and sky emitters are pinned by the scenario)
  //   positive      hide the largest object the verdicts call visible: the image MUST change (a hidden mesh submits no draw, which is what "its query reads 0" can honestly mean)
  //   negative      hide the WHOLE zero set at once: the image must NOT change. A difference means some zero verdict is false; the set is bisected to name the offenders.
  // the same tiers the node side judges with (see PIXEL_TOL_*): a read passes when it is empty or inside one of them (tiers 2 and 3 only when tier 1 is on)
  const tolOk = (n, m) => n === 0 || (n <= o.tolN && m <= o.tolD) || (o.tolN > 0 && ((n <= o.tolN2 && m <= o.tolD2) || (n <= o.tolN3 && m <= 1)));
  const pixelControls = (jobList, scene, camera, w, h, fr) => {
    const objSeen = new Map();
    for (const j of jobList) for (const [ob, sn0] of j.objSeen) {
      const e = objSeen.get(ob);
      if (!e) objSeen.set(ob, { vis: sn0.vis, zero: sn0.zero, infra: sn0.infra }); else { e.vis += sn0.vis; e.zero += sn0.zero; e.infra += sn0.infra; }
    }
    const cpuFor = (ob) => { for (const j of jobList) { const c0 = j.cpuMap.get(ob); if (c0) return c0; } return null; };
    const bufA = new Uint8Array(w * h * 4);
    const bufB = new Uint8Array(w * h * 4);
    // an indoor frame's final image is every pass in order, colour kept across them, each pass's clears, scissor and shown children as the game had them
    const renderFrame = (hideList) => {
      renderer.setRenderTarget(S.rt); renderer.autoClear = false;
      for (const sn of fr.passes) {
        const ps = applyPass(sn, false);
        const hl = hideList.concat(anim);
        const hp = hl.map((ob) => ob.visible);
        for (const ob of hl) ob.visible = false;
        try {
          renderer.setRenderTarget(S.rt);
          if (sn.scissor) renderer.setScissorTest(false);
          if (sn.clear) renderer.clear((sn.clear & 1) !== 0, (sn.clear & 2) !== 0, (sn.clear & 4) !== 0);
          if (sn.scissor) renderer.setScissorTest(true);
          origRender.call(renderer, scene, camera);
        } finally { hl.forEach((ob, i) => { ob.visible = hp[i]; }); restorePass(sn, ps); }
      }
    };
    const anim = [];
    // Math.random gives the same sequence in every render of the window (anything that draws random numbers while it renders gives the same image twice)
    const reseed = () => {
      let a = 0x9e3779b9;
      Math.random = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    };
    // a cheap signature of everything about an object that a render could change: used to name what moved between two renders of one frame
    const sigOf = (ob) => {
      let h = ob.visible ? 1 : 0;
      const e = ob.matrixWorld && ob.matrixWorld.elements;
      if (e) for (let i = 0; i < 16; i++) h += e[i] * (i + 1);
      if (ob.count !== undefined) h += ob.count * 7;
      if (ob.instanceMatrix) h += ob.instanceMatrix.version * 13;
      if (ob.geometry && ob.geometry.attributes && ob.geometry.attributes.position) h += ob.geometry.attributes.position.version * 17;
      const m = Array.isArray(ob.material) ? ob.material[0] : ob.material;
      if (m) {
        h += (m.opacity || 0) * 19 + (m.version || 0) * 23;
        if (m.uniforms) for (const k in m.uniforms) { const v = m.uniforms[k] && m.uniforms[k].value; if (typeof v === 'number') h += v * 29; }
      }
      return h;
    };
    const img = (hideList, out) => {
      reseed();
      const prev = hideList.map((ob) => ob.visible);
      const bg0 = scene.background;
      for (const ob of hideList) ob.visible = false;
      scene.background = null;
      S.hide = hideList.length === 1 ? hideList[0] : null; S.hideDraws = 0; S.mode = 'IMG';
      try {
        if (fr) renderFrame(hideList);
        else { renderer.setRenderTarget(S.rt); renderer.autoClear = false; renderer.clear(true, true, true); origRender.call(renderer, scene, camera); }
        renderer.readRenderTargetPixels(S.rt, 0, 0, w, h, out);
      } finally { S.mode = 'off'; scene.background = bg0; hideList.forEach((ob, i) => { ob.visible = prev[i]; }); S.hide = null; }
      return S.hideDraws;
    };
    const hideable = (ob) => ob.isMesh && !ob.userData.vcControl && !ob.children.some((c) => c.isMesh);
    // a name for a report: the object's own, else its parent's, else what it is made of (never a bare '?')
    const describeOb = (ob) => {
      const chain = [];
      for (let p = ob, k = 0; p && k < 4; p = p.parent, k++) chain.push((p.name || '') + ':' + (p.type || ''));
      const m = Array.isArray(ob.material) ? ob.material[0] : ob.material;
      const ud = ob.userData ? Object.keys(ob.userData).slice(0, 6).join(',') : '';
      return chain.join('<') + ' sub=' + subsystemOf(ob) + ' mat=' + (m ? m.type + (m.transparent ? ' transparent' : '') + (m.colorWrite === false ? ' noColor' : '') + (m.depthWrite === false ? ' noDepthWrite' : '') : '-') + ' geo=' + (ob.geometry ? ob.geometry.type : '-') + ' ud=' + ud;
    };
    const nameOf = (ob) => ob.name || (ob.parent && ob.parent.name) || ('unnamed ' + describeOb(ob).slice(0, 90));
    // where an object's bounding sphere centre lands on screen (pixels from the bottom left), or null
    const projectPx = (ob) => {
      const sp = sphereOf(ob); if (!sp) return null;
      const v = camera.matrixWorldInverse.elements, P = camera.projectionMatrix.elements;
      const vx = v[0] * sp.x + v[4] * sp.y + v[8] * sp.z + v[12], vy = v[1] * sp.x + v[5] * sp.y + v[9] * sp.z + v[13], vz = v[2] * sp.x + v[6] * sp.y + v[10] * sp.z + v[14];
      const cw = P[3] * vx + P[7] * vy + P[11] * vz + P[15]; if (cw <= 1e-6) return null;
      return { x: ((P[0] * vx + P[4] * vy + P[8] * vz + P[12]) / cw * 0.5 + 0.5) * w, y: ((P[1] * vx + P[5] * vy + P[9] * vz + P[13]) / cw * 0.5 + 0.5) * h };
    };
    // a 64x64 crop around (cx, cy) as a PNG (base64): the frame, the same frame after the hide or second render, and a diff mask (magenta = differs), 4x nearest. null where there is no canvas.
    const cropPng = (a, b, cx, cy) => {
      try {
        if (typeof document === 'undefined') return null;
        const cw = Math.min(64, w), ch = Math.min(64, h), S4 = 4;
        const x0 = Math.max(0, Math.min(w - cw, Math.round(cx) - (cw >> 1))), y0 = Math.max(0, Math.min(h - ch, Math.round(cy) - (ch >> 1)));
        const cv = document.createElement('canvas'); cv.width = cw * S4 * 3 + 8; cv.height = ch * S4;
        const g = cv.getContext('2d'); if (!g) return null;
        g.imageSmoothingEnabled = false; g.fillStyle = '#222'; g.fillRect(0, 0, cv.width, cv.height);
        for (let k = 0; k < 3; k++) {
          const id = g.createImageData(cw, ch);
          for (let yy = 0; yy < ch; yy++) for (let xx = 0; xx < cw; xx++) {
            const si = ((y0 + ch - 1 - yy) * w + (x0 + xx)) * 4, di = (yy * cw + xx) * 4;
            const differs = a[si] !== b[si] || a[si + 1] !== b[si + 1] || a[si + 2] !== b[si + 2];
            const src = k === 1 ? b : a;
            if (k === 2) { id.data[di] = differs ? 255 : a[si] >> 2; id.data[di + 1] = differs ? 0 : a[si + 1] >> 2; id.data[di + 2] = differs ? 255 : a[si + 2] >> 2; }
            else { id.data[di] = src[si]; id.data[di + 1] = src[si + 1]; id.data[di + 2] = src[si + 2]; }
            id.data[di + 3] = 255;
          }
          const tmp = document.createElement('canvas'); tmp.width = cw; tmp.height = ch; tmp.getContext('2d').putImageData(id, 0, 0);
          g.drawImage(tmp, 0, 0, cw, ch, k * (cw * S4 + 4), 0, cw * S4, ch * S4);
        }
        return { x: x0, y: y0, w: cw, h: ch, png: cv.toDataURL('image/png').split(',')[1] };
      } catch (e) { dnotes.push('crop failed: ' + String(e && e.message || e).slice(0, 100)); return null; }
    };
    const crops = [];
    // a failure while building a diagnostic is a note, never a capture error (a broken canvas must not cost the pose)
    const dnotes = [];
    const addCrop = (control, a, b, cx, cy) => { const c = cropPng(a, b, cx, cy); if (c && crops.length < 4) crops.push(Object.assign({ control: control }, c)); };
    // the drawn objects whose projected sphere covers the pixel: the likely owners of a pixel that changed
    const whoCovers = (x, y) => {
      const out = [];
      const v = camera.matrixWorldInverse.elements, P = camera.projectionMatrix.elements;
      for (const [ob, sn] of objSeen) {
        if (sn.vis + sn.zero === 0) continue;
        const sp = sphereOf(ob); if (!sp) continue;
        const vx = v[0] * sp.x + v[4] * sp.y + v[8] * sp.z + v[12], vy = v[1] * sp.x + v[5] * sp.y + v[9] * sp.z + v[13], vz = v[2] * sp.x + v[6] * sp.y + v[10] * sp.z + v[14];
        const cw = P[3] * vx + P[7] * vy + P[11] * vz + P[15]; if (cw <= 1e-6) continue;
        const nx = (P[0] * vx + P[4] * vy + P[8] * vz + P[12]) / cw, ny = (P[1] * vx + P[5] * vy + P[9] * vz + P[13]) / cw;
        const c = cpuFor(ob); const rad = c ? c.rad : 0; if (rad <= 0) continue;
        if (Math.hypot((nx * 0.5 + 0.5) * w - x, (ny * 0.5 + 0.5) * h - y) <= rad + 2) out.push({ rad: rad, d: describeOb(ob).slice(0, 140) + ' vis=' + sn.vis + ' zero=' + sn.zero });
      }
      out.sort((a, b) => a.rad - b.rad);
      return out.slice(0, 4).map((e) => e.d);
    };
    // the objects of list whose projected sphere covers one of the changed pixels (x, y from the bottom left): where a false zero has to be, since it is what changed those pixels
    const coveringAny = (list, at) => {
      const out = [];
      for (const ob of list) {
        const pp = projectPx(ob); if (!pp) continue;
        const c = cpuFor(ob); const rad = c ? c.rad : 0; if (rad <= 0) continue;
        for (let k = 0; k < at.length; k++) if (Math.hypot(pp.x - at[k][0], pp.y - at[k][1]) <= rad + 2) { out.push(ob); break; }
      }
      return out;
    };
    // positive-control candidates: opaque meshes that write colour, every draw visible, largest on screen first. Hiding ONE of them must change the image; a candidate that does not
    // (a coplanar twin drawn over it, an object another draw overpaints exactly) is recorded and the next one is tried, so one such object cannot fail the pose, while a broken pixel
    // pipeline (nothing hidden ever changes the image) fails every candidate.
    const posList = [];
    const zeros = [];
    // why the pool is the size it is (reported with the positive control): objects with a visible draw, those that are candidates (mixed = with zero draws too), and the visible ones left out
    // because they are not hideable meshes, are instanced or batched, are not visual subsystems, or have a material that writes no colour or blends
    const pool = { vis: 0, cand: 0, notHideable: 0, mixed: 0, instanced: 0, material: 0, notVisual: 0 };
    for (const [ob, sn] of objSeen) {
      if (sn.vis > 0) pool.vis++;
      if (!hideable(ob)) { if (sn.vis > 0) pool.notHideable++; continue; }
      const sub = subs[objects[objIdOf(ob)].s];
      if (sn.vis > 0) { if (NOT_VISUAL[sub]) pool.notVisual++; else if (ob.isInstancedMesh || ob.isBatchedMesh) pool.instanced++; }
      // an object with a visible draw is a candidate even when it has zero draws too (a mixed object: an env cell whose other draws are hidden): hiding it removes its visible draws, so the image must change.
      // Pure-visible objects are tried before mixed ones; the pass rule is the same for both
      if (sn.vis > 0 && !NOT_VISUAL[sub] && !ob.isInstancedMesh && !ob.isBatchedMesh) {
        const m0 = Array.isArray(ob.material) ? ob.material[0] : ob.material;
        if (m0 && (m0.transparent || m0.colorWrite === false || m0.depthWrite === false || m0.alphaTest > 0 || m0.alphaToCoverage)) { pool.material++; continue; }
        const c = cpuFor(ob);
        posList.push({ ob: ob, rad: c ? c.rad : 0, mixed: sn.zero > 0 });
        pool.cand++;
        if (sn.zero > 0) pool.mixed++;
      } else if (sn.vis === 0 && sn.zero > 0 && sn.infra === 0 && !ZERO_SKIP[sub]) zeros.push(ob);
    }
    // animated subsystems are hidden for the whole pixel window, so a time-driven shader cannot fail the determinism control
    scene.traverse((ob) => { if ((ob.isMesh || ob.isPoints || ob.isLine || ob.isSprite) && ob.visible && !ob.userData.vcControl && (ANIMATED[subsystemOf(ob)] || ANIMATED_NAME.test(ob.name || (ob.parent && ob.parent.name) || ''))) anim.push(ob); });
    const animPrev = anim.map((ob) => ob.visible);
    for (const ob of anim) ob.visible = false;
    const sigs0 = new Map();
    // after the hide: what changes from here on is the render's doing, not ours
    scene.traverse((ob) => { if (!ob.userData.vcControl) sigs0.set(ob, sigOf(ob)); });
    posList.sort((a, b) => (a.mixed ? 1 : 0) - (b.mixed ? 1 : 0) || b.rad - a.rad);
    const out = { base: 0, positive: null, negative: null, deterministic: null, drift: null, notes: dnotes, crops: crops };
    // time stands still for the window: a shader or light that reads the clock while it is drawn must give the same image twice
    const perf = typeof performance !== 'undefined' ? performance : null;
    const perfOwn = !!(perf && Object.prototype.hasOwnProperty.call(perf, 'now'));
    const perfNow0 = perf ? perf.now : null;
    const random0 = Math.random;
    const dateNow0 = Date.now;
    const frozenT = perf ? perf.now() : 0, frozenD = dateNow0.call(Date);
    if (perf) perf.now = () => frozenT;
    Date.now = () => frozenD;
    try {
      // a warm-up render nobody compares: the FIRST render of a window differs from every later one on some poses (measured: dungeon-1, renders 2 and 3 equal, 1 not; a shared sprite material re-versioned)
      img([], bufB);
      img([], bufA);
      img([], bufB);
      const det = imageStat(bufA, bufB, w);
      out.deterministic = det.n;
      out.deterministicMax = det.max;
      if (det.n > 0) {
        // frame parity: a third render equal to the first and not the second means something toggles on alternate renders
        try { const bufC = new Uint8Array(bufA.length); img([], bufC); out.parity = { acN: imageStat(bufA, bufC, w).n, bcN: imageStat(bufB, bufC, w).n }; } catch (e) { dnotes.push('parity failed: ' + String(e && e.message || e).slice(0, 100)); }
        const moved = [];
        scene.traverse((ob) => { if (moved.length < 8 && sigs0.has(ob) && sigs0.get(ob) !== sigOf(ob)) moved.push(describeOb(ob).slice(0, 150)); });
        out.moved = moved;
      }
      if (det.n > 0) { out.detail = { max: det.max, at: det.at }; try { out.detail.who = det.at.slice(0, 3).map((q) => whoCovers(q[0], q[1])); } catch (e) { dnotes.push('who failed: ' + String(e && e.message || e).slice(0, 100)); } if (det.n > o.tolN || det.max > o.tolD) addCrop('deterministic', bufA, bufB, det.at[0][0], det.at[0][1]); }
      if (posList.length) {
        // a mesh that sits on a nearly black patch of the frame (a dark interior over a black clear) changes nothing when hidden whatever the pipeline does, so those are tried LAST:
        // the mean luminance of a patch of the baseline frame around the object's projected centre decides (the rest keep the largest-on-screen-first order)
        const lumaAt = (cand) => {
          const pp = projectPx(cand.ob);
          if (!pp) return 255;
          const half = Math.max(2, Math.min(16, Math.round(cand.rad / 2)));
          const x0 = Math.max(0, Math.round(pp.x) - half), x1 = Math.min(w - 1, Math.round(pp.x) + half), y0 = Math.max(0, Math.round(pp.y) - half), y1 = Math.min(h - 1, Math.round(pp.y) + half);
          const step = Math.max(1, half >> 2);
          let sum = 0, cnt = 0;
          for (let yy = y0; yy <= y1; yy += step) for (let xx = x0; xx <= x1; xx += step) { const i = (yy * w + xx) * 4; sum += 0.2126 * bufA[i] + 0.7152 * bufA[i + 1] + 0.0722 * bufA[i + 2]; cnt++; }
          return cnt ? sum / cnt : 255;
        };
        for (const c of posList) c.dark = lumaAt(c) < o.darkLuma;
        posList.sort((a, b) => (a.dark ? 1 : 0) - (b.dark ? 1 : 0) || (a.mixed ? 1 : 0) - (b.mixed ? 1 : 0) || b.rad - a.rad);
        let best = null;
        const tried = [];
        for (const cand of posList.slice(0, o.posTries)) {
          const hd = img([cand.ob], bufB);
          const st = imageStat(bufA, bufB, w);
          const rec = { name: nameOf(cand.ob), diff: st.n, max: st.max, draws: hd, detail: describeOb(cand.ob), mixed: cand.mixed };
          tried.push({ name: rec.name, diff: st.n, max: st.max, rad: Math.round(cand.rad), mixed: cand.mixed });
          const good = rec.diff > o.tolN && rec.max > 1;
          if (!best || (good && !(best.diff > o.tolN && best.max > 1)) || (!good && rec.diff > best.diff && !(best.diff > o.tolN && best.max > 1))) best = rec;
          if (good) break;
        }
        out.positive = Object.assign({}, best, { tried: tried, pool: pool });
        if (best.diff <= o.tolN || best.max <= 1) { const bo = posList.find((e) => nameOf(e.ob) === best.name); const pp = bo ? projectPx(bo.ob) : null; if (bo && pp) { img([bo.ob], bufB); addCrop('positive', bufA, bufB, pp.x, pp.y); } }
      } else out.notes.push('no visible mesh to hide: ' + JSON.stringify(pool));
      if (zeros.length) {
        img(zeros, bufB);
        const ng = imageStat(bufA, bufB, w, true);
        const diff = ng.n;
        let negWho = null;
        const failed0 = !tolOk(ng.n, ng.max);
        if (diff > 0) { try { negWho = ng.at.slice(0, 3).map((q) => whoCovers(q[0], q[1])); } catch (e) { dnotes.push('who failed: ' + String(e && e.message || e).slice(0, 100)); } if (failed0) addCrop('negative', bufA, bufB, ng.at[0][0], ng.at[0][1]); }
        out.negative = { name: 'the whole zero set (' + zeros.length + ' objects)', diff: diff, draws: 0, count: zeros.length, offenders: [], max: ng.max, at: ng.at, who: negWho, initialDiff: diff, initialMax: ng.max, rescued: 0, rescuedNames: [], bisectRenders: 0, budgetSpent: false, unexplained: 0 };
        if (failed0) {
          // the zero verdicts are not all true. The draws that change the image are found by bisecting, and those (and, once the budget is spent, every draw not yet cleared) are RESCUED: reclassified visible.
          // The error can only go toward visible. The reduced zero set must then stay inside the tolerance, or the pose fails.
          const neg = out.negative;
          const rescued = [];
          const bis = (list) => {
            if (neg.bisectRenders >= o.bisectBudget) { neg.budgetSpent = true; neg.unexplained += list.length; for (const ob of list) rescued.push(ob); return; }
            neg.bisectRenders++;
            img(list, bufB);
            const bs = imageStat(bufA, bufB, w);
            if (tolOk(bs.n, bs.max)) return;
            if (list.length === 1) { rescued.push(list[0]); return; }
            const mid = list.length >> 1;
            bis(list.slice(0, mid)); bis(list.slice(mid));
          };
          // seeded: the objects covering the changed pixels are the suspects. Hiding every zero object EXCEPT them is one render: when that is clean, the offenders are among the suspects
          // (a typical rescue is a few renders, not 2 * log2 of the zero set), and only the suspects are bisected. When it is not clean the whole set is bisected as before.
          let seeded = false;
          if (zeros.length > 1 && neg.bisectRenders < o.bisectBudget) {
            const sus = coveringAny(zeros, ng.spread);
            if (sus.length > 0 && sus.length < zeros.length) {
              const susSet = new Set(sus);
              neg.bisectRenders++;
              img(zeros.filter((ob) => !susSet.has(ob)), bufB);
              const sd = imageStat(bufA, bufB, w);
              if (tolOk(sd.n, sd.max)) {
                seeded = true;
                neg.seeded = sus.length;
                if (sus.length === 1) rescued.push(sus[0]);
                else { const mid = sus.length >> 1; bis(sus.slice(0, mid)); bis(sus.slice(mid)); }
              }
            }
          }
          if (!seeded) {
            if (zeros.length === 1) rescued.push(zeros[0]);
            else { const mid = zeros.length >> 1; bis(zeros.slice(0, mid)); bis(zeros.slice(mid)); }
          }
          neg.rescued = rescued.length;
          neg.rescuedNames = rescued.slice(0, 20).map(nameOf);
          // what each of the first rescued objects read at every stage (per draw: n naive, f final, c rasterises, t terrain-only, b terrain+buildings, code), so a run can say WHY the verdict was zero
          neg.rescuedDetail = rescued.slice(0, 8).map((ob) => {
            const draws = [];
            for (const j of jobList) for (const d of j.seq) if (d.object === ob && draws.length < 6) draws.push([d.n, d.f, d.c, d.t, d.b, d.code]);
            return { name: nameOf(ob), sub: subsystemOf(ob), draws: draws };
          });
          neg.offenders = neg.rescuedNames.slice(0, 8);
          if (neg.budgetSpent) neg.offenders.push('(bisect budget spent: ' + neg.unexplained + ' objects reclassified unexplained)');
          if (rescued.length) {
            const keep = new Set(rescued);
            const reduced = zeros.filter((ob) => !keep.has(ob));
            img(reduced, bufB);
            const rc = imageStat(bufA, bufB, w);
            neg.recheck = { diff: rc.n, max: rc.max, hidden: reduced.length };
            neg.diff = rc.n; neg.max = rc.max; neg.at = rc.at;
            // only a pose whose reduced zero set is clean keeps its rescue: the rows of the rescued objects become visible (applied where the capture is assembled)
            if (tolOk(rc.n, rc.max)) {
              neg.rescuedIdx = rescued.map(objIdOf);
              // a pose that keeps its rescue is not a failed pose: the crop and the owners of the FIRST read (the rescued objects) are not what a reader should take for its negative control
              for (let k = crops.length - 1; k >= 0; k--) if (crops[k].control === 'negative') crops.splice(k, 1);
              neg.who = null;
              if (rc.n > 0) { try { neg.who = rc.at.slice(0, 3).map((q) => whoCovers(q[0], q[1])); } catch (e) { dnotes.push('who failed: ' + String(e && e.message || e).slice(0, 100)); } }
            }
          }
        }
      } else out.notes.push('no zero-sample mesh to hide');
      // drift: the baseline was render 2 of the window and every control since has rendered again; one more plain render must still equal it, or the controls compared against a moving baseline
      img([], bufB);
      const dr = imageStat(bufA, bufB, w);
      out.drift = { n: dr.n, max: dr.max };
    } finally {
      anim.forEach((ob, i) => { ob.visible = animPrev[i]; });
      if (perf) { if (perfOwn) perf.now = perfNow0; else delete perf.now; }
      Date.now = dateNow0;
      Math.random = random0;
    }
    return out;
  };

  // the draws of the objects the zero-set control rescued become VISIBLE (code 0, flag zeroSetRescued): they never count as waste. Codes are kept in step; the index list is not kept in the result.
  const rescueRows = (rs, px) => {
    const neg = px && px.negative;
    if (!neg || !neg.rescuedIdx) return;
    const idx = new Set(neg.rescuedIdx);
    delete neg.rescuedIdx;
    let draws = 0;
    for (const r of rs) {
      for (const row of r.rows) {
        if (!idx.has(row[0]) || row[2] === 0) continue;
        r.codes[row[2]]--; r.codes[0]++;
        row[2] = 0; row[3] = row[3] | 512;
        draws++;
      }
    }
    neg.rescuedDraws = draws;
  };

  // ---- the window: the extra renders run inside the world's main render() call, after it, with every game state of that frame still in place
  const isMainTarget = (t) => !t || (t.width === renderer.domElement.width && t.height === renderer.domElement.height);
  /** An indoor frame's pass, as the game has it right after its render(): see applyPass. */
  const recordPass = (fr, scene, camera, t, timer) => {
    const kids = scene.children.slice();
    const vis = new Uint8Array(kids.length);
    for (let i = 0; i < kids.length; i++) vis[i] = kids[i].visible ? 1 : 0;
    // objects BELOW the top level that are hidden right now (never below a hidden one): a rule that hides a nested draw for this render only (the backdrop clip, Round 1 H) restores it
    // before the frame ends, and the replay runs after that, so the replay has to hide it again or it draws what the game did not
    const hid = [];
    const walkHidden = (o) => { for (let c = 0; c < o.children.length; c++) { const ch = o.children[c]; if (ch.visible === false) hid.push(ch); else walkHidden(ch); } };
    for (let i = 0; i < kids.length; i++) if (vis[i] === 1) walkHidden(kids[i]);
    let scissor = null;
    try {
      if (renderer.getScissorTest()) {
        const sc = { x: 0, y: 0, z: 0, w: 0, copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; this.w = v.w; return this; } };
        renderer.getScissor(sc);
        const pr = renderer.getPixelRatio();
        scissor = [Math.round(sc.x * pr), Math.round(sc.y * pr), Math.round(sc.z * pr), Math.round(sc.w * pr)];
      }
    } catch (e) { err(e); }
    // a stencil clear value other than 0 is the cell pass (renderIndoorView sets the punch bit before it); 0 is the landscape backdrop
    const kind = S.stencilCur !== 0 ? 'cell' : 'backdrop';
    const prev = fr.passes.length ? fr.passes[fr.passes.length - 1] : null;
    // the clears in front of the pass: all of them for the frame's first pass, depth and stencil between the backdrop and the cells, none between cell groups
    const clear = !prev ? 7 : (kind === 'cell' && prev.kind === 'backdrop') ? 6 : 0;
    fr.passes.push({ index: fr.passes.length, kind: kind, group: fr.passes.filter((x) => x.kind === 'cell').length, kids: kids, vis: vis, hid: hid, scissor: scissor, stencil: S.stencilCur, clear: clear, real: S.realMain - S.realCtl, stat: S.pass, timer: timer });
    fr.t = t; fr.scene = scene; fr.camera = camera;
  };

  const coverStages = (jobs, fr) => {
    const cells = jobs.filter((j) => j.pass.kind === 'cell');
    for (const b of jobs) {
      if (b.pass.kind !== 'backdrop') continue;
      if (!cells.length) { b.cover = 'none'; continue; }
      S.mismatch = 0;
      const go = (job, mode) => {
        S.seq = job.seq;
        const ps = applyPass(job.pass, job.hasControls);
        try { stage(mode, fr.scene, fr.camera); } finally { restorePass(job.pass, ps); }
      };
      go(b, 'KP');
      for (const c of cells) go(c, 'KC');
      go(b, 'KQ');
      b.coverMismatch = S.mismatch;
      b.cover = S.mismatch ? 'mismatch' : 'ok';
    }
  };

  /** The end of a recorded indoor frame: replay every pass from its snapshot (capture), or run the pixel controls over the whole frame (pixel window). */
  const finishIndoorFrame = (fr) => {
    const t = fr.t;
    const w = t ? t.width : renderer.domElement.width, h = t ? t.height : renderer.domElement.height;
    const infoR = renderer.info.render;
    const info0 = { calls: infoR.calls, triangles: infoR.triangles, points: infoR.points, lines: infoR.lines, frame: infoR.frame };
    const autoClear0 = renderer.autoClear;
    const scissorTest0 = renderer.getScissorTest();
    const shAuto0 = renderer.shadowMap.autoUpdate, shNeeds0 = renderer.shadowMap.needsUpdate;
    S.inExtras = true;
    renderer.shadowMap.autoUpdate = false; renderer.shadowMap.needsUpdate = false;
    try {
      ensureRT(w, h, t);
      if (!S.done) {
        const jobs = [];
        for (const sn of fr.passes) jobs.push(phase1(fr.scene, fr.camera, t, sn));
        S.seq = []; S.idx = 0;
        coverStages(jobs, fr);
        S.jobs = jobs; S.job = jobs[0];
        S.cameraAt = { pos: [fr.camera.position.x, fr.camera.position.y, fr.camera.position.z], fov: fr.camera.fov, aspect: fr.camera.aspect, near: fr.camera.near, far: fr.camera.far };
        S.done = true;
      } else if (S.pixelJob && !S.pixelJob.done) {
        const pj = S.pixelJob;
        pj.done = true;
        pj.result = pixelControls(S.jobs, fr.scene, fr.camera, w, h, fr);
      }
    } catch (e) { err(e); S.done = true; }
    finally {
      S.mode = 'off'; S.inExtras = false; S.curPass = null; renderer.autoClear = autoClear0;
      renderer.shadowMap.autoUpdate = shAuto0; renderer.shadowMap.needsUpdate = shNeeds0;
      renderer.setScissorTest(scissorTest0);
      renderer.setRenderTarget(t);
      infoR.calls = info0.calls; infoR.triangles = info0.triangles; infoR.points = info0.points; infoR.lines = info0.lines; infoR.frame = info0.frame;
    }
  };

  const wrapRender = function (scene, camera) {
    const t = renderer.getRenderTarget();
    const main = S.armed && !S.inExtras && scene === worldScene && isMainTarget(t);
    const fr = main ? S.frame : null;
    // only the capture frame's shadow draws and main-pass draws are counted: reset where each main render starts (an indoor frame's shadow draws are counted over the whole frame, reset where the frame starts)
    if (main) {
      S.mainThisFrame++;
      if (!S.done) {
        S.realMain = 0; S.realCtl = 0; S.pass = { draws: 0, tris: 0, bySub: {} };
        if (!(fr && fr.indoor)) { S.shadow = new Map(); S.shadowDraws = 0; }
      }
    }
    const tq = main && !S.done ? timerBegin() : null;
    let res;
    try { res = origRender.apply(this, arguments); }
    catch (re) { if (tq) timerEnd(tq, 'x' + S.mainRenders); throw re; }   // a render that throws must not leave the TIME_ELAPSED query open: every later begin would fail and GPU time would silently turn unavailable
    const trec = tq ? timerEnd(tq, S.frame ? 'f' + S.frames : 'm' + S.mainRenders) : null;
    if (main) {
      S.mainRenders++;
      if (fr && fr.indoor) {
        if (fr.recording) { try { recordPass(fr, scene, camera, t, trec); } catch (e) { err(e); } }
      } else if (S.mainRenders >= o.shadowFrames && !S.done) {
        try {
          if (!S.hooked && deps && typeof deps.indoorView === 'function' && deps.indoorView()) throw new Error('NO_FRAME_HOST: the indoor view draws the world in several passes and the sweep was given no frame host (deps.frameHost.drawWorld) to delimit them');
          S.job = phase1(scene, camera, t, null);
          S.job.timer = trec;
          S.cameraAt = { pos: [camera.position.x, camera.position.y, camera.position.z], fov: camera.fov, aspect: camera.aspect, near: camera.near, far: camera.far };
        } catch (e) { err(e); }
        S.done = true;
      } else if (S.pixelJob && !S.pixelJob.done) {
        const pj = S.pixelJob;
        pj.done = true;
        const infoR = renderer.info.render;
        const info0 = { calls: infoR.calls, triangles: infoR.triangles, points: infoR.points, lines: infoR.lines, frame: infoR.frame };
        const autoClear0 = renderer.autoClear;
        S.inExtras = true;
        try {
          const w = t ? t.width : renderer.domElement.width, h = t ? t.height : renderer.domElement.height;
          ensureRT(w, h, t);
          pj.result = pixelControls([pj.job], scene, camera, w, h, null);
        } catch (e) { err(e); }
        finally {
          S.mode = 'off'; S.inExtras = false; renderer.autoClear = autoClear0; renderer.setRenderTarget(t);
          infoR.calls = info0.calls; infoR.triangles = info0.triangles; infoR.points = info0.points; infoR.lines = info0.lines; infoR.frame = info0.frame;
        }
      }
    }
    return res;
  };
  // the game's world draw (SceneManager.drawWorld): one call per frame, whichever path it takes, so the passes of an indoor frame are delimited without touching the client
  const hostObj = deps && deps.frameHost && typeof deps.frameHost.drawWorld === 'function' ? deps.frameHost : null;
  const ownDraw = !!hostObj && Object.prototype.hasOwnProperty.call(hostObj, 'drawWorld');
  const origDraw = hostObj ? hostObj.drawWorld : null;
  S.hooked = !!hostObj;
  const wrapDraw = function () {
    if (!S.armed || S.inExtras || S.frame) return origDraw.apply(this, arguments);
    S.frames++;
    const indoor = !!(deps && typeof deps.indoorView === 'function' && deps.indoorView());
    const recording = indoor && ((!S.done && S.frames >= o.shadowFrames) || (S.done && !!S.pixelJob && !S.pixelJob.done));
    if (indoor && !S.done) { S.shadow = new Map(); S.shadowDraws = 0; }
    const fr = { indoor: indoor, recording: recording, passes: [], t: null, scene: null, camera: null };
    S.frame = fr;
    let res;
    try { res = origDraw.apply(this, arguments); } finally { S.frame = null; }
    if (recording && fr.passes.length) finishIndoorFrame(fr);
    return res;
  };
  if (hostObj) hostObj.drawWorld = wrapDraw;
  if (origSetClear) stencilBuf.setClear = function (v) { S.stencilCur = v; return origSetClear.apply(this, arguments); };
  renderer.render = wrapRender;
  renderer.renderBufferDirect = wrapRbd;

  const tick = async () => { await nextFrame(); S.perFrame.push(S.mainThisFrame); S.mainThisFrame = 0; };

  const capture = async (poseSeq) => {
    if (S.disposed) throw new Error('DISPOSED');
    S.poseSeq = poseSeq || 0;
    makeControls();
    for (const r of S.timers) dropQuery(r.q);
    S.timers = []; S.timerOpen = false; S.pending.length = 0; S.frames = 0; S.frame = null; S.jobs = null;
    S.job = null; S.pixelJob = null; S.errors.length = 0; S.shadow = new Map(); S.shadowDraws = 0; S.mainRenders = 0; S.mainThisFrame = 0; S.perFrame = []; S.done = false; S.armed = true; S.cameraAt = null;
    let frames = 0;
    let round = null;
    let rounds = [];
    try {
      for (let guard = 0; guard < o.shadowFrames + 60 && !S.done; guard++) { await tick(); frames++; }
      if (!S.done) throw new Error('NO_MAIN_RENDER: the world scene had no main render in ' + frames + ' frames');
      removeControls();
      // phase 2: the queries answer on later frames
      await tick();
      await pollAll();
      if (S.job && !S.errors.length) {
        rounds = (S.jobs || [S.job]).map(finishRound);
        round = rounds[0];
        if (o.pixel) {
          S.pixelJob = { job: S.job, done: false, result: null };
          for (let guard = 0; guard < 60 && !S.pixelJob.done; guard++) await tick();
          if (!S.pixelJob.done) throw new Error('NO_PIXEL_WINDOW: no main render for the pixel controls in 60 frames');
          round.pixel = S.pixelJob.result;
          rescueRows(rounds, round.pixel);
        }
      }
    } finally { S.armed = false; removeControls(); dropPending(); }
    let glErrors = 0;
    try { for (let i = 0; i < 8; i++) if (gl.getError() !== 0) glErrors++; else break; } catch (e) { /* none */ }
    if (!round || S.errors.length) throw new Error('CAPTURE_FAILED: ' + (S.errors[0] || 'no round'));
    const shadow = [];
    for (const [oi, n] of S.shadow) shadow.push([oi, n]);
    const newObjects = objects.slice(objEmitted); objEmitted = objects.length;
    const newMaterials = mats.slice(matEmitted).map((m, k) => ({ i: matEmitted + k, type: m.type, side: m.side, transparent: m.transparent === true, alphaTest: m.alphaTest || 0, depthWrite: m.depthWrite !== false, depthTest: m.depthTest !== false, colorWrite: m.colorWrite !== false, stencilW: stencilWriter(m) }));
    matEmitted = mats.length;
    const maxMain = S.perFrame.reduce((a, b) => Math.max(a, b), 0);
    const capRecs = S.jobs ? S.jobs.map((j) => j.pass.timer) : (S.job && S.job.timer ? [S.job.timer] : []);
    const gpu = gpuSummary(capRecs);
    return { round: round, rounds: rounds, indoorFrame: !!S.jobs, gpu: gpu, shadow: shadow, shadowDraws: S.shadowDraws, newObjects: newObjects, newMaterials: newMaterials, subsystems: subs.slice(), framesAfter: S.perFrame.length, multiPass: maxMain > 1 && !S.jobs, indoorView: S.job ? S.job.indoor === true : false, glErrors: glErrors, errors: S.errors.slice(), camera: S.cameraAt, extraMainRenders: Math.max(0, maxMain - 1) };
  };

  // ---- candidate positions
  const candidates = (spec) => {
    const ac = window.__ac;
    const V3 = worldScene.position.constructor;
    const out = [];
    const n = Math.ceil(spec.radius / spec.step);
    const blocked = (coll, x, y, z) => {
      let b = 0;
      for (const dd of [[1.5, 0], [-1.5, 0], [0, 1.5], [0, -1.5]]) { const a = coll.getAdjustedMovement(new V3(x, y, z), dd[0], dd[1]); if (Math.hypot(a[0] - dd[0], a[1] - dd[1]) > 0.3) b++; }
      return b;
    };
    let tested = 0;
    if (spec.kind === 'indoor') {
      // the centre of every env cell the outdoor collision world holds (its building cells) within the radius, at floor height: the viewer stands in the cell
      const oc = ac.outdoorCollision;
      const cellMap = oc && oc.envCells;
      if (!cellMap || typeof cellMap.forEach !== 'function') return { tested: 0, found: [], errors: ['no envCells map on the outdoor collision world'] };
      const offs = [[0, 0], [1.5, 0], [-1.5, 0], [0, 1.5], [0, -1.5], [3, 0], [-3, 0], [0, 3], [0, -3]];
      cellMap.forEach((cc, id) => {
        try {
          const b = cc && cc.cellBox;
          if (!b) return;
          const mx = (b.minX + b.maxX) / 2, my = (b.minY + b.maxY) / 2;
          if (Math.hypot(mx - spec.cx, my - spec.cz) > spec.radius) return;
          tested++;
          for (const o of offs) {
            const x = mx + o[0], z = my + o[1];
            if (x < b.minX || x > b.maxX || z < b.minY || z > b.maxY) continue;
            const fl = oc.getFloorHeight(x, z, b.minZ + 1.0);
            if (fl == null || fl < b.minZ - 0.5 || fl > b.minZ + 2.5) continue;
            const cid = id >>> 0;
            if (oc.findCellContaining(x, z, fl + 1.0, cid) !== cid) continue;
            const bx = (cid >>> 24) & 255, by = (cid >>> 16) & 255;
            out.push({ x: x, z: z, y: fl, cell: cid, lx: x - bx * 192, ly: z - by * 192, road: 0, slope: 0, indoor: 1 });
            break;
          }
        } catch (e) { err(e); }
      });
      return { tested: tested, found: out, errors: S.errors.slice(0, 3) };
    }
    for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) {
      const x = spec.cx + i * spec.step, z = spec.cz + j * spec.step;
      if (Math.hypot(x - spec.cx, z - spec.cz) > spec.radius) continue;
      tested++;
      try {
        if (spec.kind === 'town') {
          const tc = ac.terrainCollision;
          const h = tc.getHeightAt(x, z);
          const a1 = tc.getHeightAt(x + 2.5, z), a0 = tc.getHeightAt(x - 2.5, z), b1 = tc.getHeightAt(x, z + 2.5), b0 = tc.getHeightAt(x, z - 2.5);
          if (h == null || a1 == null || a0 == null || b1 == null || b0 == null) continue;
          const slope = Math.max(Math.abs(a1 - a0), Math.abs(b1 - b0)) / 5;
          if (slope > spec.maxSlope) continue;
          const fl = ac.outdoorCollision.getFloorHeight(x, z, h + 1.5);
          if (fl != null && Math.abs(fl - h) > 0.35) continue;
          if (blocked(ac.outdoorCollision, x, h, z) > 1) continue;
          const bx = Math.floor(x / 192), by = Math.floor(z / 192), lx = x - bx * 192, ly = z - by * 192;
          const col = Math.min(7, Math.floor(lx / 24)), row = Math.min(7, Math.floor(ly / 24));
          const mesh = ac.terrainManager.getMesh((((bx & 255) << 24) | ((by & 255) << 16) | 0xffff) >>> 0);
          const road = mesh && mesh.cellRoadMasks ? (mesh.cellRoadMasks[col * 8 + row] || 0) : 0;
          out.push({ x: x, z: z, y: h, cell: (((bx & 255) << 8) | (by & 255)) * 65536 + 1 + col * 8 + row, lx: lx, ly: ly, road: road ? 1 : 0, slope: Math.round(slope * 1000) / 1000 });
        } else {
          const dc = ac.dungeonCollision;
          if (!dc) continue;
          const fl = dc.getFloorHeight(x, z, spec.feetY + 0.5);
          if (fl == null || Math.abs(fl - spec.feetY) > 1.5) continue;
          const cell = dc.findCellContaining(x, z, fl + 1.0, spec.cellId);
          if (!cell) continue;
          if (blocked(dc, x, fl, z) > 1) continue;
          out.push({ x: x, z: z, y: fl, cell: cell >>> 0, lx: x - spec.offX, ly: z - spec.offZ, road: 0, slope: 0 });
        }
      } catch (e) { err(e); }
    }
    return { tested: tested, found: out, errors: S.errors.slice(0, 3) };
  };

  const dispose = () => {
    if (S.disposed) return;
    S.disposed = true; S.armed = false;
    if (renderer.renderBufferDirect === wrapRbd) { if (own) renderer.renderBufferDirect = orig; else delete renderer.renderBufferDirect; }
    if (renderer.render === wrapRender) { if (ownRender) renderer.render = origRender; else delete renderer.render; }
    if (hostObj && hostObj.drawWorld === wrapDraw) { if (ownDraw) hostObj.drawWorld = origDraw; else delete hostObj.drawWorld; }
    if (origSetClear && stencilBuf.setClear !== origSetClear) { if (ownSetClear) stencilBuf.setClear = origSetClear; else delete stencilBuf.setClear; }
    removeControls();
    if (S.rt) { S.rt.dispose(); S.rt = null; }
    for (const q of allQ) { try { gl.deleteQuery(q); } catch (e) { /* gone */ } }
  };
  return { capture: capture, candidates: candidates, dispose: dispose, state: S };
}`;

// ---------------------------------------------------------------------------------------------------------------------------------
// Node side: records

/** One draw of one pose: [object index, material index, reason code, flag bits, naive samples (1, 0, -2 none), projected radius px (-1 unknown)]. */
/** [object, material, reason code, flags, naive samples, projected radius px, why (noRaster 1-4, frustum 11-14, 0 = none)] */
export type SweepRow = [number, number, number, number, number, number, number?];
export const WHY_NAMES: Readonly<Record<number, string>> = { 1: 'back-facing only (both faces would rasterise)', 2: 'alpha discard (rasterises with the discard off)', 3: 'stencil rejected (rasterises with the stencil test off)', 5: 'the naive query sampled the draw but its own no-depth-test query (a superset of it, same stencil, same stage) read zero: a driver fault or a changed query order, never seen in a healthy run (counted visible, in no waste total, NOT part of the 5% cap)', 4: 'nothing even with faces, alpha and stencil relaxed: degenerate, behind the camera plane or scissor-clipped', 11: 'frustumCulled=false and the geometry box is wholly outside the frustum (a bounds cull would remove it)', 15: 'frustumCulled=false and the box reaches into the frustum (region-wide mesh; its zero draws are in the parts out of view)', 16: 'frustumCulled=false on an instanced or batched object (instance bounds never tested)', 12: 'instanced, batched or skinned (three tests another volume)', 13: 'ordinary mesh three should have culled (suspect: frame/test discrepancy)', 14: 'bounding sphere outside but the geometry box is inside the frustum (bad bounds)' };

export interface SweepObject { n: string; p: string[]; c: number; ck: string; k: string; i: number; s: number; pos: [number, number, number] }
export interface SweepMaterial { i: number; type: string; side: number; transparent: boolean; alphaTest: number; depthWrite: boolean; depthTest: boolean; colorWrite: boolean; stencilW: boolean }
export interface ControlRead { n: number; f: number; c: number }
export interface PixelControls {
  /** Pixels that differ between two renders of the same frame, and the largest channel delta among them. */
  deterministic: number | null;
  deterministicMax?: number;
  /** One more plain render at the END of the window against the baseline: the pixels that moved while the controls ran (absent in older results). */
  drift?: { n: number; max: number } | null;
  /** Objects whose state (transform, instance count and matrices, geometry, material, uniforms) changed between the first render of the window and the end: what animates. */
  moved?: string[];
  /** When two renders differed: pixels differing between render 1 and 3 (acN) and 2 and 3 (bcN). acN 0 with bcN > 0 = something toggles on alternate renders. */
  parity?: { acN: number; bcN: number };
  /** Where they were, and which drawn objects cover those pixels (only when it differed). */
  detail?: { max: number; at: number[][]; who?: string[][] };
  /** Hiding one visible mesh: the best of the candidates tried (largest on screen first); `tried` lists each one with the pixels it changed. */
  positive: { name: string; diff: number; draws: number; max?: number; detail?: string; mixed?: boolean; tried?: Array<{ name: string; diff: number; max: number; rad: number; mixed?: boolean }>; pool?: { vis: number; cand: number /* mixed of them also have zero draws */; notHideable: number; mixed: number; instanced: number; material: number; notVisual: number } } | null;
  /** Hiding the WHOLE zero set: the diff must stay within the tolerance. count = objects hidden, offenders = names found by bisecting when it was not. */
  negative: {
    name: string; diff: number; draws: number; count?: number; offenders?: string[]; max?: number; at?: number[][]; who?: string[][] | null;
    /** The FIRST read (the whole zero set hidden) before any rescue; diff/max above are the final read (the reduced zero set after a rescue). */
    initialDiff?: number; initialMax?: number;
    /** Objects reclassified visible, the first 20 by name, the draws that became visible, the bisect renders spent, whether the budget ran out, and how many objects were rescued only because it did. */
    rescued?: number; rescuedNames?: string[]; rescuedDraws?: number; bisectRenders?: number; budgetSpent?: boolean; unexplained?: number;
    /** How many zero objects covered the changed pixels and were bisected instead of the whole zero set (absent when the whole set was bisected). */
    seeded?: number;
    /** The first 8 rescued objects with what each of their draws read at every stage: [n naive, f final, c rasterises, t terrain only, b terrain + buildings, reason code]. */
    rescuedDetail?: Array<{ name: string; sub: string; draws: number[][] }>;
    /** The read with the rescued objects left visible and the rest hidden. */
    recheck?: { diff: number; max: number; hidden: number };
  } | null;
  notes: string[];
  /** Crops of the pixels behind a failed control (frame | after | diff mask): the page sends base64 PNG, the CLI writes the file and keeps only `file`. */
  crops?: Array<{ control: string; x: number; y: number; w: number; h: number; png?: string; file?: string }>;
}

/**
 * The pixel controls tolerate a few sub-perceptual differences (owner ruling: a few pixels at a delta of 10/255 or less are fine). A difference passes when it covers at most
 * PIXEL_TOL_N pixels AND no channel differs by more than PIXEL_TOL_D. 16 px is 0.001% of a 1568x775 frame, above what MSAA edge coverage of a hidden sub-pixel draw or a flickering
 * light produced in the night runs (1 to 12 px) and far below any real false zero (an object that is wrongly read as zero covers hundreds of pixels at full contrast); 10/255 is the
 * owner's own figure. A tolerated difference is never silent: every one is listed in the report. The POSITIVE control is never tolerated: hiding a visible mesh must change MORE than
 * PIXEL_TOL_N pixels.
 */
export const PIXEL_TOL_N = 16;
/** Second tier: at most 4 isolated pixels may differ by up to 32/255. Seen live in an indoor town pose: 2 px at 19/255 in both of two renders of the same frame (so not a false zero). */
export const PIXEL_TOL_SPECKLE_N = 4;
export const PIXEL_TOL_SPECKLE_D = 32;
/** Third tier: a difference of one level in one channel (1/255, an 8-bit rounding flip, never visible) may touch up to 64 pixels (18 were seen live in a town pose). */
export const PIXEL_TOL_LSB_N = 64;
export const PIXEL_TOL_D = 10;
export interface ToleratedDiff { control: 'deterministic' | 'negative'; n: number; max: number }
export interface PixelTol { n: number; d: number }
const DEFAULT_TOL: PixelTol = { n: PIXEL_TOL_N, d: PIXEL_TOL_D };
const tolerated = (n: number, max: number | undefined, tol: PixelTol): boolean => n > 0 && max !== undefined && ((n <= tol.n && max <= tol.d) || (tol.n > 0 && ((n <= PIXEL_TOL_SPECKLE_N && max <= PIXEL_TOL_SPECKLE_D) || (n <= PIXEL_TOL_LSB_N && max <= 1))));
/** The differences the pixel controls let through (within the tolerance but not zero). */
export function pixelTolerated(p: PixelControls | null, tol: PixelTol = DEFAULT_TOL): ToleratedDiff[] {
  if (!p) return [];
  const out: ToleratedDiff[] = [];
  if (p.deterministic !== null && tolerated(p.deterministic, p.deterministicMax, tol)) out.push({ control: 'deterministic', n: p.deterministic, max: p.deterministicMax as number });
  if (p.negative && tolerated(p.negative.diff, p.negative.max, tol)) out.push({ control: 'negative', n: p.negative.diff, max: p.negative.max as number });
  return out;
}
export interface Why5Sample { sub: string; name: string; stencilFunc: number; stencilWrite: boolean; stencilWriteMask: number; stencilRef: number; depthTest: boolean; depthWrite: boolean; n: number; f: number; c: number }
export interface SweepRound {
  rows: SweepRow[];
  /** Draw counts per reason code (controls excluded). */
  codes: number[];
  controls: Record<string, ControlRead>;
  pixel: PixelControls | null;
  fidelity: { real: number; seq: number; mismatch: number };
  ms: number;
  cpu: { meshes: number; outsideNotSubmitted: number };
  size: [number, number];
  /** Draws (not infrastructure) whose final-stage or no-raster query never answered or failed; a pose with any is not trusted. */
  unresolved: number;
  /** Draws that read zero under EQUAL but sampled under LEQUAL with a pull toward the camera: counted visible, reported here. */
  suspects: number;
  /** Draws whose naive query sampled but whose no-depth-test c query (same stage, same stencil, a superset) read zero (why 5): a driver fault or a changed query order. Counted visible, kept out of every waste total, a diagnostic only: NOT part of the 5% replay cap (it used to compare the game-order stencil with the replay-rebuilt one; c is read in game order now, so it cannot do that any more). */
  stencilMismatch?: number;
  /** The first few of those draws with their own stencil state (func is three's StencilFunc constant, Equal 514, NotEqual 517), so a run can name the mechanism. Absent in older files. */
  why5?: Why5Sample[];
  /** Draws judged by the ladder (not infrastructure, not a control, not unissued): the denominator of the suspect share. */
  judged: number;
  /** MSAA samples of the sweep's render target (the game's scene target's). */
  samples: number;
  /** The pass this round replays (an outdoor frame is one pass, kind 'outdoor'): what the GAME drew in it, counted from its own draw calls, and the pass's GPU time. */
  pass?: PassInfo;
  /** False for a pass held to a scissor rectangle: the control meshes sit in the screen corners, so only full-view passes carry them. */
  hasControls?: boolean;
  /** The cover test of a backdrop pass against the viewer's cells: ok, none (no cell pass), mismatch (the replay did not line up), n/a. */
  cover?: 'ok' | 'none' | 'mismatch' | 'n/a';
}
/** One pass of a frame: what the game drew in it. */
export interface PassInfo {
  index: number;
  kind: 'outdoor' | 'backdrop' | 'cell';
  /** The cell group (0 is the full view). */
  group: number;
  /** Pixel scissor [x, y, w, h] the pass was held to, null = the whole target. */
  scissor: [number, number, number, number] | null;
  /** The game's own draw calls in the pass (the control meshes excluded), and its triangles (estimated from index counts). */
  real: number;
  draws: number;
  tris: number;
  /** Draws and triangles by subsystem: [subsystem, draws, triangles]. */
  bySub: Array<[string, number, number]>;
  /** GPU time of the pass in ms (EXT_disjoint_timer_query_webgl2), null when unavailable, disjoint or unanswered. */
  gpuMs: number | null;
}
/** The GPU timing of the frames around a capture: status ok, or why not. */
export interface GpuInfo { status: 'ok' | 'unavailable' | 'disjoint' | 'unanswered'; frameMs: number | null; medianMs: number | null; frames: number }
/** What the page's capture() answers. */
export interface SweepCapture {
  round: SweepRound;
  /** Every pass of the frame, in drawing order (round is rounds[0]); one for an outdoor frame. */
  rounds: SweepRound[];
  /** The frame was an indoor frame (renderIndoorView): its passes are in `rounds`. */
  indoorFrame: boolean;
  gpu: GpuInfo;
  shadow: Array<[number, number]>;
  shadowDraws: number;
  newObjects: SweepObject[];
  newMaterials: SweepMaterial[];
  subsystems: string[];
  framesAfter: number;
  multiPass: boolean;
  /** The game's indoor-view multi-pass was active at the window. */
  indoorView: boolean;
  glErrors: number;
  errors: string[];
  camera: { pos: [number, number, number]; fov: number; aspect: number; near: number; far: number } | null;
  extraMainRenders: number;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Controls

export type ControlStage = 'n' | 'f' | 'c';
/** What each control must read in each stage (1 samples, 0 none); a missing entry is not asserted. face_a and face_b are judged as a pair. */
export const SWEEP_CONTROL_EXPECT: Record<string, Partial<Record<ControlStage, 0 | 1>>> = {
  vc_control_offscreen: { n: 0, f: 0, c: 0 },
  vc_control_fullscreen: { n: 1, f: 1, c: 1 },
  vc_control_depthpass: { n: 1, f: 1 },
  vc_control_depthoccluder: { n: 1 },
  vc_control_depthoccluded: { n: 0 },
  vc_control_stencilfail: { n: 0, f: 0, c: 0 },
  // two opaque depth writers over the same pixels, the far one drawn first: naive samples both, the pre-pass reads the far one 0; with the depth test off both rasterise
  vc_control_pp_far: { n: 1, f: 0, c: 1 },
  vc_control_pp_near: { n: 1, f: 1, c: 1 },
};
export const FACE_PAIR = ['vc_control_face_a', 'vc_control_face_b'] as const;

/** Every problem with one round's control reads (empty = all controls behaved). */
export function judgeControls(controls: Record<string, ControlRead>): string[] {
  const problems: string[] = [];
  for (const [name, exp] of Object.entries(SWEEP_CONTROL_EXPECT)) {
    const got = controls[name];
    if (!got) { problems.push(`${name}: not drawn`); continue; }
    for (const st of ['n', 'f', 'c'] as const) {
      const want = exp[st];
      if (want === undefined) continue;
      if (got[st] !== want) problems.push(`${name} stage ${st}: wanted ${want} got ${got[st]}`);
    }
  }
  const a = controls[FACE_PAIR[0]], b = controls[FACE_PAIR[1]];
  if (!a || !b) problems.push('face pair: not drawn');
  else {
    // C (depth test off): exactly one of the two quads rasterises. The naive stage keeps the depth test off too for them, so it must agree.
    const ca = a.c === 1 ? 1 : 0, cb = b.c === 1 ? 1 : 0;
    if (ca + cb !== 1 || a.c < 0 || b.c < 0) problems.push(`face pair stage c: exactly one of the two back-facing controls must rasterise (a ${a.c}, b ${b.c})`);
  }
  return problems;
}

/** A pose is untrusted when more than this share of its zero-set objects had to be rescued (reclassified visible): a pose with that many false zeros has a verdict error, not a few outliers, and rescuing them would shrink the waste number of exactly the poses with the most zero draws. */
export const RESCUE_CAP = 0.10;

/** Problems with one round's pixel controls (empty = fine or not run). */
export function judgePixel(p: PixelControls | null, tol: PixelTol = DEFAULT_TOL): string[] {
  if (!p) return [];
  const out: string[] = [];
  const detOk = p.deterministic === 0 || (p.deterministic !== null && tolerated(p.deterministic, p.deterministicMax, tol));
  if (!detOk) out.push(`two renders of the same frame differed in ${p.deterministic} pixels${p.deterministicMax !== undefined ? ` (largest channel delta ${p.deterministicMax}/255; tolerated: at most ${tol.n} pixels and ${tol.d}/255)` : ''} (the pixel controls are unreliable)`);
  if (p.positive && p.positive.diff <= tol.n) out.push(`hiding a visible object (${p.positive.name}${p.positive.tried && p.positive.tried.length > 1 ? `, best of ${p.positive.tried.length} tried` : ''}${p.positive.pool ? `; pool: ${p.positive.pool.cand} candidates of ${p.positive.pool.vis} objects with a visible draw (${p.positive.pool.mixed} of them with zero draws too), ${p.positive.pool.instanced} instanced, ${p.positive.pool.material} blended or colourless` : ''}) changed ${p.positive.diff} pixels, not more than the ${tol.n} that are tolerated elsewhere`);
  // a positive that changed only by one 8-bit level could be the same noise the determinism tolerance lets through: it must also change a pixel by more than 1/255
  if (p.positive && p.positive.diff > tol.n && p.positive.max !== undefined && p.positive.max <= 1) out.push(`hiding a visible object (${p.positive.name}) changed ${p.positive.diff} pixels but by at most 1/255: that is noise, not the object`);
  if (p.positive && p.positive.draws !== 0) out.push(`the hidden visible object (${p.positive.name}) still submitted ${p.positive.draws} draws`);
  const negOk = p.negative !== null && (p.negative.diff === 0 || tolerated(p.negative.diff, p.negative.max, tol));
  if (p.negative && !negOk) out.push(`hiding ${p.negative.name} changed ${p.negative.diff} pixels: false zero verdicts${p.negative.offenders && p.negative.offenders.length ? ' (' + p.negative.offenders.slice(0, 5).join(', ') + ')' : ''}`);
  const neg = p.negative;
  // a spent bisect budget means objects were declared visible with no pixel test at all: the pose stays untrusted
  if (neg && neg.budgetSpent) out.push(`the zero-set bisect ran out of its budget (${neg.bisectRenders ?? '?'} renders): ${neg.unexplained ?? '?'} objects were reclassified visible without a pixel test`);
  if (neg && neg.count && neg.rescued !== undefined && neg.rescued / neg.count > RESCUE_CAP) out.push(`${neg.rescued} of ${neg.count} zero objects (${(neg.rescued / neg.count * 100).toFixed(1)}%) had to be rescued as false zeros: over the ${RESCUE_CAP * 100}% cap, the zero verdicts of this pose are not trusted`);
  // the baseline must still be the image after every extra render of the window
  if (p.drift && p.drift.n > 0 && !tolerated(p.drift.n, p.drift.max, tol)) out.push(`the baseline image drifted over the window: one more plain render differed in ${p.drift.n} pixels (largest channel delta ${p.drift.max}/255) (the pixel controls are unreliable)`);
  return out;
}

/** Problems of one pass's replay: lined up with the game's draws, every query answered, a sane precision share, the control meshes (when the pass carries them) behaving. */
export function judgePass(r: SweepRound): string[] {
  const out: string[] = [];
  if (r.fidelity.mismatch > 0) out.push(`replay mismatch: ${r.fidelity.mismatch} draws did not line up with the first replay`);
  if (r.fidelity.real !== r.fidelity.seq) out.push(`replay draw count ${r.fidelity.seq} != the frame's own ${r.fidelity.real}`);
  if (r.unresolved > 0) out.push(`${r.unresolved} draws had no answer`);
  out.push(...judgeSuspects(r));
  if (r.cover === 'mismatch') out.push('the cover stage did not line up with the cell passes');
  if (r.hasControls !== false) out.push(...judgeControls(r.controls));
  return out;
}

/** The passes of an indoor frame split into judged and unjudged (a pass with any judgePass problem is unjudged: counted, reported, kept out of the waste numbers). */
export function splitPasses(cap: SweepCapture): { judged: SweepRound[]; unjudged: UnjudgedPass[]; passes: PassRecord[] } {
  const judged: SweepRound[] = [];
  const unjudged: UnjudgedPass[] = [];
  const passes: PassRecord[] = [];
  for (const r of cap.rounds) {
    const pi = r.pass ?? { index: 0, kind: 'outdoor' as const, group: 0, scissor: null, real: r.fidelity.real, draws: 0, tris: 0, bySub: [], gpuMs: null };
    const problems = judgePass(r);
    if (problems.length) {
      const reason = problems.slice(0, 3).join('; ');
      unjudged.push({ index: pi.index, kind: pi.kind, reason, draws: pi.draws, tris: pi.tris, bySub: pi.bySub });
      passes.push({ ...pi, judged: false, reason, codes: null });
    } else { judged.push(r); passes.push({ ...pi, judged: true, reason: null, codes: r.codes.slice() }); }
  }
  return { judged, unjudged, passes };
}

/** A pose of an indoor frame is untrusted when more than this share of the frame's draws are in unjudged passes. */
export const UNJUDGED_CAP = 0.5;

/** A pose is untrusted when more than this share of its judged draws needed the LEQUAL precision rescue (a systematic EQUAL failure would otherwise shrink the waste number unseen). */
export const SUSPECT_CAP = 0.05;
/**
 * The precision suspects (zero under EQUAL, sampled under the LEQUAL cross-check) as a share of the judged draws. They are counted visible, so a replay that fails systematically
 * would otherwise shrink the waste number without failing the pose. This is the replay-fidelity check for the stencil writers too: the cross-check stage inherits the marks the why
 * stage rebuilt, so a broken writer replay in the final stage turns every clipped draw into a suspect (pinned in the lib tests). The why-5 count (stencilMismatch) is NOT in this
 * share any more: c is read in the game-order stage, so n and c of one draw cannot disagree. A replay that loses the writers in the why stage as well is caught by the pixel negative
 * control, not here.
 */
export function judgeSuspects(r: Pick<SweepRound, 'judged' | 'suspects'>): string[] {
  const n = r.suspects;
  const share = r.judged > 0 ? n / r.judged : 0;
  if (share <= SUSPECT_CAP) return [];
  return [`${n} of ${r.judged} draws (${(share * 100).toFixed(1)}%) read zero under EQUAL but were sampled by the LEQUAL cross-check: the replay is not trusted (cap ${SUSPECT_CAP * 100}%)`];
}

/** Problems with the replay itself: it must be the game's one frame, drawn the way the game drew it (empty = fine). */
export function judgeCapture(cap: SweepCapture): string[] {
  const out: string[] = [];
  if (cap.indoorFrame) {
    // an indoor frame is several passes by design: each is judged on its own and an unjudged pass is reported, not fatal; the pose fails only when most of the frame is unjudged
    const { unjudged, passes } = splitPasses(cap);
    const total = passes.reduce((a, p) => a + p.draws, 0);
    const lost = unjudged.reduce((a, p) => a + p.draws, 0);
    if (passes.length === 0) out.push('the indoor frame had no pass to replay');
    else if (unjudged.length === passes.length || (total > 0 && lost / total > UNJUDGED_CAP)) out.push(`${lost} of ${total} draws of the frame are in unjudged passes (${unjudged.map((u) => `pass ${u.index} ${u.kind}: ${u.reason}`).join(' | ')})`);
  } else {
    const f = cap.round.fidelity;
    if (f.mismatch > 0) out.push(`replay mismatch: ${f.mismatch} draws did not line up with the first replay`);
    if (f.real !== f.seq) out.push(`replay draw count ${f.seq} != the frame's own ${f.real}`);
    if (cap.multiPass) out.push('the world drew more than once in a frame (multi-pass) outside the indoor view: one replayed render is not the final image');
    if (cap.round.unresolved > 0) out.push(`${cap.round.unresolved} draws had no answer`);
    out.push(...judgeSuspects(cap.round));
  }
  if (cap.glErrors > 0) out.push(`${cap.glErrors} GL errors after the capture`);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Poses

export interface Candidate { x: number; z: number; y: number; cell: number; lx: number; ly: number; road: number; slope: number; /** 1 = the centre of an env cell (a position inside a building) */ indoor?: number }

/** A small deterministic generator (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Choose `n` positions from the candidates: road cells first (up to `roadShare` of n, "near streets"), the rest from off-road cells, each group thinned by an
 * even stride over a seeded shuffle's SPATIAL order (candidates are generated on a grid, so a stride over the grid order spreads the picks), so the result is
 * deterministic and covers the area instead of clustering. Returns fewer than n when there are not enough candidates.
 */
export function selectPositions(cands: Candidate[], n: number, seed = 1, roadShare = 0.7): Candidate[] {
  if (n <= 0 || cands.length === 0) return [];
  const road = cands.filter((c) => c.road === 1);
  const off = cands.filter((c) => c.road !== 1);
  const take = (list: Candidate[], k: number): Candidate[] => {
    if (k <= 0 || list.length === 0) return [];
    if (k >= list.length) return list.slice();
    const r = rng(seed);
    const offset = r();
    const out: Candidate[] = [];
    for (let i = 0; i < k; i++) out.push(list[Math.min(list.length - 1, Math.floor(((i + offset) * list.length) / k))]);
    return out;
  };
  const wantRoad = Math.min(road.length, Math.round(n * roadShare));
  const a = take(road, wantRoad);
  const b = take(off, n - a.length);
  const out = [...a, ...b];
  if (out.length < n) { const seen = new Set(out); for (const c of road) { if (out.length >= n) break; if (!seen.has(c)) out.push(c); } }
  return out.slice(0, n);
}

/** Compass headings (degrees, clockwise from north) of `k` evenly spaced yaws, starting at `phase`. */
export function yawHeadings(k: number, phase = 0): number[] {
  const out: number[] = [];
  for (let i = 0; i < k; i++) out.push(Math.round(((phase + (360 * i) / k) % 360) * 100) / 100);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Aggregation

/** Linear-interpolated percentile (p in 0..100) of a list; NaN for an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const v = values.slice().sort((a, b) => a - b);
  if (v.length === 1) return v[0];
  const pos = (Math.min(100, Math.max(0, p)) / 100) * (v.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}
export const mean = (v: number[]): number => (v.length === 0 ? NaN : v.reduce((a, b) => a + b, 0) / v.length);

/** The measured draw-to-time rate: -0.60 ms for 92 fewer draws (767 -> 675) in the night-doorquery town-40fps ablation [obs /home/danie/perf-lab/runs/night-doorquery-town-40fps-65e8e2fd/ablate.json]. A labelled estimate, not a model. */
export const MS_PER_90_DRAWS = 0.5;
export const MS_PER_DRAW = MS_PER_90_DRAWS / 90;
export function drawsToMs(draws: number): number { return draws * MS_PER_DRAW; }

/** One pose, as the aggregation consumes it. */
export interface PoseRecord {
  /** The world drew more than once in a frame, or the indoor view was active (set from the capture; judgeCapture names it). */
  multiPass?: boolean;
  location: string;
  index: number;
  /** Position id within the location (several yaws share one). */
  posIndex: number;
  yawDeg: number;
  x: number; z: number;
  ok: boolean;
  /** Problems found with this pose's controls (empty = trusted). */
  problems: string[];
  /** The rounds that were judged (an indoor frame's judged passes, in drawing order); unjudged passes are in `unjudged`. */
  rounds: SweepRound[];
  /** Passes that could not be replayed faithfully: reported with their game-side counts, never silently dropped, and left out of every waste number. */
  unjudged?: UnjudgedPass[];
  /** Every pass of the frame, judged or not, with what the game drew in it. */
  passes?: PassRecord[];
  /** The frame was an indoor frame (renderIndoorView); cell is the player's env cell id (0 outdoors). */
  indoor?: boolean;
  cellId?: number;
  gpu?: GpuInfo;
  /** The whole-frame pixel controls' read (they run once per capture, on the first round). */
  pixel?: SweepRound['pixel'];
  shadow: Array<[number, number]>;
  shadowDraws: number;
  doorway: unknown;
  ms: number;
}
/** A pass the replay could not judge, with the game's own counts for it. */
export interface UnjudgedPass { index: number; kind: PassInfo['kind']; reason: string; draws: number; tris: number; bySub: PassInfo['bySub'] }
/** One pass of one pose for the report: the game's counts, its GPU time, and (when judged) its draws by reason. */
export interface PassRecord extends PassInfo { judged: boolean; reason: string | null; codes: number[] | null }

export interface BucketStat { code: number; name: ReasonName; label: string; mean: number; p50: number; p90: number; max: number; msMean: number; taggedMean: number; /** mean draws per pose NOT tagged by a doorway rule (the rule's own targets removed) */ untaggedMean: number; poses: number }
export interface ObjectStat { key: string; subsystem: string; kind: string; submitted: number; visible: number; freq: number; /** zero draws by reason, doorway-tagged draws NOT included */ zeroByCode: number[]; /** zero draws a doorway rule already culls (dry mode tags them): counted here, never in the rankings */ taggedZero: number; instances: number }
export interface SetupStat { key: string; meanPerPose: number; poses: number; code: number }
export interface TopRow { key: string; poses: number; extra: string }

export interface NaiveVsFinal { naiveZeroMean: number; finalZeroMean: number; extraMean: number; extraPct: number; naiveOnlyZeroMean: number; posesMeasured: number }

export interface SweepAggregate {
  poses: number;
  posesOk: number;
  drawsMean: number;
  wastedMean: number;
  wastedP50: number;
  wastedP90: number;
  wastedMsMean: number;
  /** wasted draws per pose with the doorway-tagged draws removed: the number to rank from in a dry pass */
  wastedUntaggedMean: number;
  buckets: BucketStat[];
  infraMean: number;
  noDrawMean: number;
  naive: NaiveVsFinal;
  objects: ObjectStat[];
  neverVisible: ObjectStat[];
  topObjects: Record<string, TopRow[]>;
  topSetups: Record<string, SetupStat[]>;
  /** For the noRaster and frustum buckets: mean draws per pose by why, and the top setups with their why (draws that carry no why are left out of `byWhy`). */
  /** Mean draws per pose by subsystem and reason code (infra and no-draw rows excluded; a draw a doorway rule already culls is left out as in the rankings), largest total first. */
  subsystemMatrix: Array<{ subsystem: string; total: number; byCode: number[] }>;
  whyBreakdown: Record<'noRaster' | 'frustum', { byWhy: Array<{ why: number; label: string; meanPerPose: number }>; top: Array<{ key: string; why: number; meanPerPose: number; poses: number }> }>;
  shadow: { posesWithShadow: number; drawsMean: number; casterObjectsMean: number; invisibleCasterDrawsMean: number; notSubmittedMainMean: number; invisibleShareMean: number };
  frustum: { meshesMean: number; outsideNotSubmittedMean: number };
  inconsistentMean: number;
  precision: { suspectMean: number; posesWithSuspects: number };
  /** Mean draws per pose the replay read stencil-rejected while the naive stage sampled them: counted visible, in no waste total. */
  stencilMismatchMean: number;
  /** The zero-set control's rescues: draws reclassified visible because hiding their object changed the image. Never counted as waste. */
  rescued: RescueStat;
  controls: { posesJudged: number; posesFailed: number; problems: Record<string, number> };
  pixel: { posesRun: number; positiveOk: number; negativeOk: number; deterministicOk: number; falseZeros: number };
  fidelity: { posesMismatched: number; realVsSeqMeanDelta: number };
  timing: { msPerPoseMean: number; extraRenderMsMean: number };
  /** What the frame drew, apart from anything a backdrop switch can change: lets two arms be checked for the same scene population (F6). */
  population: PopulationStat;
}

/**
 * The scene a run saw, in numbers no backdrop switch changes. `serverObjectDrawsMean`: server-object draws per pose in every pass that is NOT a backdrop pass (a
 * backdrop clip hides only backdrop draws). `objectTrisMean`: triangles per pose that server objects and batched server objects (subsystem `objbatch-proxy`, which
 * the default objbatch path records instead of `server-object`) drew in those same passes: a batched crowd is a few proxy draws whose triangle count is the only
 * thing that shows its size. `noBackdropDrawsMean`: all draws per pose over the poses that had no backdrop pass at all, where the clip has nothing to do.
 * Two arms whose numbers differ were not looking at the same crowd, and their draw and GPU numbers must not be compared (a scissor arm once read 224 more server-object
 * draws than its off arm, from a crowd that came and went between runs).
 *
 * LIMIT, pinned by a test: a crowd that appears or disappears and is visible ONLY through a backdrop pass (a tent looking out of its doorway at the town) changes none
 * of these numbers, because the backdrop pass is excluded so a backdrop clip does not read as a different crowd. A clip and a backdrop-only crowd change cannot be told
 * apart by this stat; a match means "the same population outside the backdrop pass", not "the same crowd everywhere".
 */
export interface PopulationStat { poses: number; serverObjectDrawsMean: number; /** Absent in a file written before this field existed. */ objectTrisMean?: number; noBackdropPoses: number; noBackdropDrawsMean: number }

/** Every pose's passes: the frame's own list when the pose has one, else the judged rounds' pass records. */
const passesOf = (p: PoseRecord): PassInfo[] => (p.passes && p.passes.length ? p.passes : p.rounds.map((r) => r.pass).filter((x): x is PassInfo => !!x));

/** The subsystems whose triangles are the crowd: plain server objects and the batched ones the default objbatch path records under a proxy name. */
const OBJECT_SUBSYSTEMS = ['server-object', 'objbatch-proxy'];

export function populationOf(poses: PoseRecord[]): PopulationStat {
  const withPasses = poses.filter((p) => passesOf(p).length > 0);
  const serverObj = withPasses.map((p) => passesOf(p).filter((q) => q.kind !== 'backdrop').reduce((a, q) => a + (q.bySub.find((e) => e[0] === 'server-object')?.[1] ?? 0), 0));
  const objTris = withPasses.map((p) => passesOf(p).filter((q) => q.kind !== 'backdrop').reduce((a, q) => a + q.bySub.reduce((x, e) => x + (OBJECT_SUBSYSTEMS.includes(e[0]) ? e[2] : 0), 0), 0));
  const noBackdrop = withPasses.filter((p) => !passesOf(p).some((q) => q.kind === 'backdrop'));
  return {
    poses: withPasses.length, serverObjectDrawsMean: mean(serverObj), objectTrisMean: mean(objTris),
    noBackdropPoses: noBackdrop.length, noBackdropDrawsMean: mean(noBackdrop.map((p) => passesOf(p).reduce((a, q) => a + q.draws, 0))),
  };
}

/**
 * Notes naming every population number that differs between a baseline and a candidate by more than `tol` (a fraction of the baseline, with a floor of 3 draws so a
 * quiet scene does not trip it). An empty list means the arms looked at the same scene. A baseline written before this stat existed cannot be checked, and says so.
 */
export function comparePopulation(base: PopulationStat | undefined, cand: PopulationStat | undefined, tol = 0.05): string[] {
  if (!base) return ['the baseline has no population data (written before the check existed): the arms cannot be checked for the same crowd'];
  if (!cand) return ['this run has no population data'];
  const out: string[] = [];
  // a mean over no poses is NaN, which JSON stores as null
  const none = (x: number | null | undefined): boolean => x === null || x === undefined || Number.isNaN(x);
  const chk = (label: string, a: number, b: number): void => {
    if (none(a) && none(b)) return;
    if (none(a) || none(b)) { out.push(`${label}: ${none(a) ? 'none' : a.toFixed(1)} in the baseline, ${none(b) ? 'none' : b.toFixed(1)} here`); return; }
    if (Math.abs(a - b) > Math.max(3, tol * Math.abs(a))) out.push(`${label}: ${a.toFixed(1)} in the baseline, ${b.toFixed(1)} here`);
  };
  chk('server-object draws per pose outside the backdrop pass', base.serverObjectDrawsMean, cand.serverObjectDrawsMean);
  if (base.objectTrisMean === undefined) out.push('the baseline has no object triangle count (written before the check counted batched crowds): batched crowd size cannot be compared');
  else chk('object (server-object and batched) triangles per pose outside the backdrop pass', base.objectTrisMean, cand.objectTrisMean as number);
  chk('draws per pose on poses with no backdrop pass', base.noBackdropDrawsMean, cand.noBackdropDrawsMean);
  return out;
}

export interface RescueStat {
  /** Draws per pose that were rescued (mean over the poses of this aggregate), and how many poses had any. */
  drawsMean: number;
  posesWith: number;
  /** Bisect renders spent per pose (mean over the poses that bisected), the most any pose spent, and the poses whose budget ran out (every draw left unexplained was rescued). */
  bisectRendersMean: number;
  bisectRendersMax: number;
  budgetSpentPoses: number;
  /** Objects rescued most: rescued draws per pose (over all poses of the aggregate) and the poses in which each was rescued. */
  top: Array<{ key: string; subsystem: string; drawsPerPose: number; poses: number }>;
}

/** The object table the rows index into (grown from each capture's newObjects), with each object's subsystem name. */
export interface ObjectTable { objects: SweepObject[]; subsystems: string[]; materials: SweepMaterial[] }

function rescueStat(used: PoseRecord[], table: ObjectTable, topN: number): RescueStat {
  const byObj = new Map<string, { key: string; subsystem: string; draws: number; poses: Set<number> }>();
  const per: number[] = [];
  const renders: number[] = [];
  let withAny = 0, spent = 0, rmax = 0;
  used.forEach((p, pi) => {
    let n = 0;
    for (const r of p.rounds) for (const row of r.rows) {
      if (!(row[3] & FLAG.zeroSetRescued)) continue;
      n++;
      const o = table.objects[row[0]]; if (!o) continue;
      const key = objectKey(o, table.subsystems);
      let e = byObj.get(key); if (!e) { e = { key, subsystem: table.subsystems[o.s] ?? '?', draws: 0, poses: new Set() }; byObj.set(key, e); }
      e.draws++; e.poses.add(pi);
    }
    per.push(n); if (n > 0) withAny++;
    const neg = p.pixel?.negative;
    if (neg && (neg.bisectRenders ?? 0) > 0) { renders.push(neg.bisectRenders as number); rmax = Math.max(rmax, neg.bisectRenders as number); }
    if (neg?.budgetSpent) spent++;
  });
  const top = [...byObj.values()].map((e) => ({ key: e.key, subsystem: e.subsystem, drawsPerPose: used.length ? e.draws / used.length : 0, poses: e.poses.size })).sort((a, b) => b.drawsPerPose - a.drawsPerPose || b.poses - a.poses || (a.key < b.key ? -1 : 1)).slice(0, topN);
  return { drawsMean: mean(per), posesWith: withAny, bisectRendersMean: mean(renders), bisectRendersMax: rmax, budgetSpentPoses: spent, top };
}

export function objectKey(o: SweepObject, subsystems: string[]): string {
  return `${subsystems[o.s] ?? '?'}|${o.p.slice(0, 3).join('<')}|${o.k}|${o.pos.join(',')}`;
}

function topN<T>(items: T[], n: number, cmp: (a: T, b: T) => number): T[] { return items.slice().sort(cmp).slice(0, n); }

/** Fold the poses into the report's numbers. Pure. */
/** all: keep the poses that failed a control too (every captured pose with rounds), for the side-by-side with the trusted-only numbers. */
export function aggregateSweep(poses: PoseRecord[], table: ObjectTable, opts: { topN?: number; all?: boolean } = {}): SweepAggregate {
  const top = opts.topN ?? 20;
  // a draw with why 5 (the replay read nothing, the game-order naive stage sampled it) is counted visible: files written before that rule still carry it as noRaster, so it is re-labelled here
  const asVisible = (r: SweepRound): SweepRound => {
    // the rule is the page's: a noRaster draw the naive stage sampled (naive > 0) is why 5 whatever the why queries answered; a rescued row is visible whatever its code says
    const is5 = (row: SweepRow): boolean => row[2] === REASON.noRaster && (row[6] === 5 || row[4] > 0);
    const isRescued = (row: SweepRow): boolean => (row[3] & FLAG.zeroSetRescued) !== 0 && row[2] !== REASON.visible;
    if (!r.rows.some((row) => is5(row) || isRescued(row))) return r;
    const codes = r.codes.slice();
    let mismatch = r.stencilMismatch ?? 0;
    const rows = r.rows.map((row) => {
      if (is5(row)) { codes[REASON.noRaster]--; codes[REASON.visible]++; if (row[6] !== 5) mismatch++; return [row[0], row[1], REASON.visible, row[3], row[4], row[5], 5] as SweepRow; }
      if (isRescued(row)) { codes[row[2]]--; codes[REASON.visible]++; return [row[0], row[1], REASON.visible, ...row.slice(3)] as SweepRow; }
      return row;
    });
    return { ...r, rows, codes, stencilMismatch: mismatch };
  };
  const used = poses.filter((p) => (opts.all || p.ok) && p.rounds.length > 0).map((p) => ({ ...p, rounds: p.rounds.map(asVisible) }));
  const perPoseCodes: number[][] = used.map((p) => {
    const c = new Array(REASON_NAMES.length).fill(0) as number[];
    for (const r of p.rounds) for (let i = 0; i < REASON_NAMES.length; i++) c[i] += r.codes[i] ?? 0;
    return c;
  });
  const perPoseTagged = used.map((p) => {
    const t = new Array(REASON_NAMES.length).fill(0) as number[];
    for (const r of p.rounds) for (const row of r.rows) if (row[3] & TAGGED_ANY) t[row[2]]++;
    return t;
  });
  const waste = (c: number[]): number => WASTE_CODES.reduce((s, k) => s + c[k], 0);
  const wasteByPose = perPoseCodes.map(waste);
  const total = (c: number[]): number => c.reduce((s, v) => s + v, 0);
  const buckets: BucketStat[] = REASON_NAMES.map((name, code) => {
    const vals = perPoseCodes.map((c) => c[code]);
    return {
      code, name, label: REASON_LABEL[name], mean: mean(vals), p50: percentile(vals, 50), p90: percentile(vals, 90), max: vals.length ? Math.max(...vals) : NaN,
      msMean: WASTE_CODES.includes(code) ? drawsToMs(mean(vals)) : 0, taggedMean: mean(perPoseTagged.map((t) => t[code])), untaggedMean: mean(perPoseCodes.map((c, i) => c[code] - perPoseTagged[i][code])), poses: vals.filter((v) => v > 0).length,
    };
  });

  // naive vs final: per pose, the zero draws the old census would have counted vs the pre-pass count (waste buckets only, controls and infra excluded)
  const nvf = { naiveZero: [] as number[], finalZero: [] as number[], naiveOnly: [] as number[] };
  for (const p of used) {
    let nz = 0, fz = 0, no = 0, measured = false;
    for (const r of p.rounds) for (const row of r.rows) {
      if (row[2] === REASON.infra || row[2] === REASON.noDraw) continue;
      if (row[4] === -2) continue;
      measured = true;
      const finalZero = WASTE_CODES.includes(row[2]);
      if (row[4] === 0) nz++;
      if (finalZero) fz++;
      if (row[4] === 0 && !finalZero) no++;
    }
    if (measured) { nvf.naiveZero.push(nz); nvf.finalZero.push(fz); nvf.naiveOnly.push(no); }
  }
  const nm = mean(nvf.naiveZero), fm = mean(nvf.finalZero);
  const naive: NaiveVsFinal = { naiveZeroMean: nm, finalZeroMean: fm, extraMean: fm - nm, extraPct: nm > 0 ? ((fm - nm) / nm) * 100 : NaN, naiveOnlyZeroMean: mean(nvf.naiveOnly), posesMeasured: nvf.naiveZero.length };

  // per object
  const stats = new Map<string, ObjectStat & { poseSeen: Set<number> }>();
  const setupAcc = new Map<string, { code: number; perPose: Map<number, number> }>();
  const setupTop: Record<string, SetupStat[]> = {};
  const key = (oi: number): string => objectKey(table.objects[oi], table.subsystems);
  used.forEach((p, pi) => {
    for (const r of p.rounds) {
      const seenHere = new Set<string>();
      for (const row of r.rows) {
        const o = table.objects[row[0]];
        if (!o) continue;
        const k = key(row[0]);
        let s = stats.get(k);
        if (!s) { s = { key: k, subsystem: table.subsystems[o.s] ?? '?', kind: o.k, submitted: 0, visible: 0, freq: 0, zeroByCode: new Array(REASON_NAMES.length).fill(0) as number[], taggedZero: 0, instances: o.i, poseSeen: new Set<number>() }; stats.set(k, s); }
        if (row[2] === REASON.infra || row[2] === REASON.noDraw) continue;
        // a zero draw that a doorway rule already culls is the rule's, not a new finding: out of the rankings
        if ((row[3] & TAGGED_ANY) && WASTE_CODES.includes(row[2])) { s.taggedZero++; continue; }
        if (!seenHere.has(k)) { seenHere.add(k); s.submitted++; }
        s.zeroByCode[row[2]]++;
        if (row[2] === 0) s.poseSeen.add(pi);
        if (WASTE_CODES.includes(row[2])) {
          const m = table.materials[row[1]];
          const sk = `${s.subsystem}|${o.k}|${m ? `${m.type}${m.transparent ? ' transparent' : ''}${m.alphaTest > 0 ? ' alphaTest' : ''}${m.side === 2 ? ' double' : ''}` : '?'}`;
          const sc = `${sk}#${row[2]}`;
          let a = setupAcc.get(sc);
          if (!a) { a = { code: row[2], perPose: new Map<number, number>() }; setupAcc.set(sc, a); }
          a.perPose.set(pi, (a.perPose.get(pi) ?? 0) + 1);
        }
      }
    }
  });
  const whyOf = (bucket: number) => {
    const tot = new Map<number, number>();
    const acc = new Map<string, { why: number; perPose: Map<number, number> }>();
    used.forEach((p, pi) => {
      for (const r of p.rounds) for (const row of r.rows) {
        if (row[2] !== bucket || (row[3] & TAGGED_ANY)) continue;
        const why = row[6] ?? 0;
        tot.set(why, (tot.get(why) ?? 0) + 1);
        const o = table.objects[row[0]]; const m = table.materials[row[1]];
        const sk = o ? `${table.subsystems[o.s] ?? '?'}|${o.k}|${m ? `${m.type}${m.transparent ? ' transparent' : ''}${m.alphaTest > 0 ? ' alphaTest' : ''}${m.side === 2 ? ' double' : ''}` : '?'}` : '?';
        const k = `${sk}#${why}`;
        let a = acc.get(k); if (!a) { a = { why, perPose: new Map() }; acc.set(k, a); }
        a.perPose.set(pi, (a.perPose.get(pi) ?? 0) + 1);
      }
    });
    const n = Math.max(1, used.length);
    return {
      byWhy: [...tot.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]).map(([why, c]) => ({ why, label: why === 0 ? 'not asked or unresolved' : (WHY_NAMES[why] ?? String(why)), meanPerPose: c / n })),
      top: [...acc.entries()].map(([k, a]) => ({ key: k.slice(0, k.lastIndexOf('#')), why: a.why, meanPerPose: [...a.perPose.values()].reduce((x, y) => x + y, 0) / n, poses: a.perPose.size })).sort((x, y) => y.meanPerPose - x.meanPerPose || x.key.localeCompare(y.key)).slice(0, 20),
    };
  };
  const matrix = new Map<string, number[]>();
  for (const p of used) for (const r of p.rounds) for (const row of r.rows) {
    if (row[2] === REASON.infra || row[2] === REASON.noDraw) continue;
    if ((row[3] & TAGGED_ANY) && WASTE_CODES.includes(row[2])) continue;
    const o = table.objects[row[0]]; if (!o) continue;
    const sub = table.subsystems[o.s] ?? '?';
    let v = matrix.get(sub); if (!v) { v = new Array(REASON_NAMES.length).fill(0) as number[]; matrix.set(sub, v); }
    v[row[2]]++;
  }
  const nUsed = Math.max(1, used.length);
  const subsystemMatrix = [...matrix.entries()].map(([subsystem, v]) => ({ subsystem, total: v.reduce((x, y) => x + y, 0) / nUsed, byCode: v.map((x) => x / nUsed) })).sort((x, y) => y.total - x.total || x.subsystem.localeCompare(y.subsystem));
  const whyBreakdown = { noRaster: whyOf(REASON.noRaster), frustum: whyOf(REASON.frustum) };
  const objects: ObjectStat[] = [];
  for (const s of stats.values()) { s.visible = s.poseSeen.size; s.freq = s.submitted > 0 ? s.visible / s.submitted : 0; objects.push({ key: s.key, subsystem: s.subsystem, kind: s.kind, submitted: s.submitted, visible: s.visible, freq: s.freq, zeroByCode: s.zeroByCode, taggedZero: s.taggedZero, instances: s.instances }); }
  const neverVisible = objects.filter((o) => o.submitted > 0 && o.visible === 0).sort((a, b) => b.submitted - a.submitted).slice(0, top);
  const topObjects: Record<string, TopRow[]> = {};
  for (const code of WASTE_CODES) {
    const name = REASON_NAMES[code];
    topObjects[name] = topN(objects.filter((o) => o.zeroByCode[code] > 0), top, (a, b) => b.zeroByCode[code] - a.zeroByCode[code] || a.key.localeCompare(b.key))
      .map((o) => ({ key: o.key, poses: o.zeroByCode[code], extra: `${o.kind}${o.instances > 1 ? ` x${o.instances}` : ''}, visible in ${o.visible} of ${o.submitted} poses` }));
    const rows: SetupStat[] = [];
    for (const [sc, a] of setupAcc) if (a.code === code) rows.push({ key: sc.slice(0, sc.lastIndexOf('#')), meanPerPose: [...a.perPose.values()].reduce((x, y) => x + y, 0) / used.length, poses: a.perPose.size, code });
    setupTop[name] = topN(rows, top, (a, b) => b.meanPerPose - a.meanPerPose || a.key.localeCompare(b.key));
  }

  // shadow: casters (objects with shadow-pass draws) against the main-pass answer for the same object
  const shadowAcc = { withShadow: 0, draws: [] as number[], casters: [] as number[], invisibleDraws: [] as number[], notSubmitted: [] as number[], share: [] as number[] };
  for (const p of used) {
    if (p.shadowDraws === 0) continue;
    shadowAcc.withShadow++;
    const status = new Map<number, 'visible' | 'zero'>();
    for (const r of p.rounds) for (const row of r.rows) {
      if (row[2] === REASON.infra || row[2] === REASON.noDraw) continue;
      const cur = status.get(row[0]);
      if (row[2] === 0) status.set(row[0], 'visible'); else if (!cur) status.set(row[0], 'zero');
    }
    let inv = 0, notSub = 0;
    for (const [oi, n] of p.shadow) {
      const st = status.get(oi);
      if (st === undefined) { inv += n; notSub += n; } else if (st === 'zero') inv += n;
    }
    shadowAcc.draws.push(p.shadowDraws); shadowAcc.casters.push(p.shadow.length); shadowAcc.invisibleDraws.push(inv); shadowAcc.notSubmitted.push(notSub); shadowAcc.share.push(p.shadowDraws ? inv / p.shadowDraws : 0);
  }

  // controls and pixel
  const ctl = { judged: 0, failed: 0, problems: {} as Record<string, number> };
  const pix = { run: 0, positiveOk: 0, negativeOk: 0, deterministicOk: 0, falseZeros: 0 };
  let mismatched = 0;
  const realVsSeq: number[] = [];
  for (const p of poses) {
    for (const r of p.rounds) {
      // a scissored cell pass of an indoor frame carries no control meshes (they would be clipped away): nothing to judge there
      if (r.hasControls !== false) {
        ctl.judged++;
        const probs = judgeControls(r.controls);
        if (probs.length) { ctl.failed++; for (const pr of probs) ctl.problems[pr] = (ctl.problems[pr] ?? 0) + 1; }
      }
      if (r.pixel) {
        pix.run++;
        if (r.pixel.deterministic === 0) pix.deterministicOk++;
        if (r.pixel.positive && r.pixel.positive.diff > 0) pix.positiveOk++;
        if (r.pixel.negative) { if (r.pixel.negative.diff === 0) pix.negativeOk++; else pix.falseZeros++; }
      }
      if (r.fidelity.mismatch > 0) mismatched++;
      realVsSeq.push(r.fidelity.seq - r.fidelity.real);
    }
  }
  let inconsistent = 0;
  for (const p of used) for (const r of p.rounds) for (const row of r.rows) if (row[3] & FLAG.inconsistent) inconsistent++;
  const frustum = { meshes: used.flatMap((p) => p.rounds.map((r) => r.cpu.meshes)), out: used.flatMap((p) => p.rounds.map((r) => r.cpu.outsideNotSubmitted)) };
  return {
    poses: poses.length, posesOk: used.length,
    drawsMean: mean(perPoseCodes.map((c) => total(c) - c[REASON.infra])),
    wastedMean: mean(wasteByPose), wastedUntaggedMean: mean(perPoseCodes.map((c, i) => waste(c) - WASTE_CODES.reduce((x, k) => x + perPoseTagged[i][k], 0))), wastedP50: percentile(wasteByPose, 50), wastedP90: percentile(wasteByPose, 90), wastedMsMean: drawsToMs(mean(wasteByPose)),
    buckets, infraMean: mean(perPoseCodes.map((c) => c[REASON.infra])), noDrawMean: mean(perPoseCodes.map((c) => c[REASON.noDraw])),
    naive, objects, neverVisible, topObjects, topSetups: setupTop, whyBreakdown, subsystemMatrix,
    shadow: { posesWithShadow: shadowAcc.withShadow, drawsMean: mean(shadowAcc.draws), casterObjectsMean: mean(shadowAcc.casters), invisibleCasterDrawsMean: mean(shadowAcc.invisibleDraws), notSubmittedMainMean: mean(shadowAcc.notSubmitted), invisibleShareMean: mean(shadowAcc.share) },
    frustum: { meshesMean: mean(frustum.meshes), outsideNotSubmittedMean: mean(frustum.out) },
    inconsistentMean: used.length ? inconsistent / used.length : 0,
    rescued: rescueStat(used, table, top),
    stencilMismatchMean: mean(used.map((p) => p.rounds.reduce((x, r) => x + r.rows.filter((row) => row[6] === 5).length, 0))),
    precision: { suspectMean: mean(used.map((p) => p.rounds.reduce((x, r) => x + (r.suspects ?? 0), 0))), posesWithSuspects: used.filter((p) => p.rounds.some((r) => (r.suspects ?? 0) > 0)).length },
    controls: { posesJudged: ctl.judged, posesFailed: ctl.failed, problems: ctl.problems },
    pixel: { posesRun: pix.run, positiveOk: pix.positiveOk, negativeOk: pix.negativeOk, deterministicOk: pix.deterministicOk, falseZeros: pix.falseZeros },
    fidelity: { posesMismatched: mismatched, realVsSeqMeanDelta: mean(realVsSeq) },
    timing: { msPerPoseMean: mean(used.map((p) => p.ms)), extraRenderMsMean: mean(used.flatMap((p) => p.rounds.map((r) => r.ms))) },
    population: populationOf(used), // the poses the rest of the aggregate is over (trusted ones unless opts.all): a pose whose controls failed does not speak for the crowd
  };
}
