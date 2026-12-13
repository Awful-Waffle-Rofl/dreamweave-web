/**
 * Browser half of tools/acgl2-sky-clouds-gl-smoke.ts (M6): the DreamWeave cloud detail (the `clouds` Enhanced layer) drawn by acgl2 against the same cloud layer drawn by THREE, on one
 * real WebGL2 context (SwiftShader in headless Chrome). The twin: a cloud layer is a retail-lit sky material (`applyRetailLighting(..., 'sky')`, a map with a partial-alpha band) that three
 * patches with the REAL `patchCloudFragment`, the real uniform objects (`cloudUniformsOf`) and the real noise texture (`createCloudNoiseTexture`), exactly as the installer's patch does; the
 * other side is acgl2's `SkyPass` fed through the REAL `SkyCloudAdopter` from those same uniform objects. Same camera (CORE.18 mirror), same sun and ambient, same placement (read from the
 * sky evaluator), same clear colour, rendered into the same canvas size. Cases: the sun inside the scatter lobe, the sun away from it, the sun set (strength 0), a lit layer (Emissive 0.3,
 * ambient and sun), and the detail OFF (retail sampling on both sides); the noise control (each side rendered twice, must be identical); a positive control (three with the detail on vs off differs by
 * a wide margin, so the pixels compared are ones the effect changes); the hand-back (acgl2's detail released draws the retail frame). Writes JSON into <pre id="glsl-check-result">.
 */
import * as THREE from 'three';
import { Acgl2, BatchTable, PIPE_MESH_ALPHA, SkyPass, particleHostOf, type ModelLib } from '../../packages/acgl2/src/index.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { SkyCloudAdopter } from '../../packages/renderer/src/dreamweave/acgl2/skyCloudAdopter.js';
import { patchSkyFragment } from '../../packages/renderer/src/dreamweave/gfx/skydetail/shader.js';
import { skyUniformsOf } from '../../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { patchCloudFragment } from '../../packages/renderer/src/dreamweave/gfx/clouds/shader.js';
import { cloudUniformsOf } from '../../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { createCloudNoiseTexture } from '../../packages/renderer/src/dreamweave/gfx/clouds/noise.js';
import { applyRetailLighting } from '../../packages/renderer/src/models/RetailLighting.js';
import { installMirrorAwareCulling, mirrorCameraX } from '../../packages/renderer/src/scene/WorldMirror.js';
import { SKY_GROUP_EPS_X, SKY_GROUP_EPS_Z, SKY_OBJ_SCALE } from '../../packages/world-geom/src/index.js';

const W = 160;
const H = 120;
const TEX = 64;
interface Case { name: string; ok: boolean; note?: string; metrics?: Record<string, number> }

function readCanvas(gl: WebGL2RenderingContext): Uint8Array {
  const buf = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  return buf;
}
const same = (a: Uint8Array, b: Uint8Array): boolean => a.every((v, i) => v === b[i]);
function compare(a: Uint8Array, b: Uint8Array): { differing: number; over3: number; max: number; meanAbs: number; covered: number } {
  let differing = 0, over3 = 0, max = 0, sum = 0, covered = 0;
  for (let i = 0; i < W * H * 4; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d > 0) differing++;
    if (d > 3) over3++;
    if (d > max) max = d;
    sum += d;
    if (a[i] !== 10 || a[i + 1] !== 20 || a[i + 2] !== 30) covered++; // not the clear colour
  }
  return { differing, over3, max, meanAbs: sum / (W * H), covered };
}

/** A cloud-like RGBA8 image whose alpha runs across the whole 0..1 range (a wide partial band, so the erosion has something to erode). */
function cloudImage(): Uint8Array {
  const px = new Uint8Array(TEX * TEX * 4);
  for (let y = 0; y < TEX; y++) {
    for (let x = 0; x < TEX; x++) {
      const u = (x + 0.5) / TEX, v = (y + 0.5) / TEX;
      const a = Math.min(1, Math.max(0, 0.5 + 0.75 * Math.sin(2 * Math.PI * 2 * u) * Math.cos(2 * Math.PI * 3 * v) + 0.2 * Math.sin(2 * Math.PI * 5 * (u + v))));
      const i = (y * TEX + x) * 4;
      px[i] = Math.round(190 + 60 * u); px[i + 1] = Math.round(200 + 50 * v); px[i + 2] = Math.round(225 + 25 * a); px[i + 3] = Math.round(a * 255);
    }
  }
  return px;
}
/** The mip chain of an RGBA8 image (2x2 box), level 0 first. */
function mips(base: Uint8Array, size: number): Uint8Array[] {
  const out = [base];
  let cur = base, n = size;
  while (n > 1) {
    const m = n >> 1, nxt = new Uint8Array(m * m * 4);
    for (let y = 0; y < m; y++) for (let x = 0; x < m; x++) for (let c = 0; c < 4; c++) {
      const s = (cur[((2 * y) * n + 2 * x) * 4 + c] + cur[((2 * y) * n + 2 * x + 1) * 4 + c] + cur[((2 * y + 1) * n + 2 * x) * 4 + c] + cur[((2 * y + 1) * n + 2 * x + 1) * 4 + c]) / 4;
      nxt[(y * m + x) * 4 + c] = Math.round(s);
    }
    out.push(nxt); cur = nxt; n = m;
  }
  return out;
}

const result: { error?: string; renderer?: string; health?: { ok: boolean; reason?: string }; glError?: number; errors?: string[]; results?: Case[]; allOk?: boolean } = {};
try {
  const gl0 = document.createElement('canvas').getContext('webgl2');
  result.renderer = gl0 ? String((gl0.getExtension('WEBGL_debug_renderer_info') ? gl0.getParameter(0x9246) : gl0.getParameter(gl0.RENDERER))) : 'no webgl2';
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, stencil: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1); renderer.setSize(W, H, false);
  renderer.setClearColor(new THREE.Color().setRGB(10 / 255, 20 / 255, 30 / 255, THREE.SRGBColorSpace), 1);
  installMirrorAwareCulling(renderer as unknown as Parameters<typeof installMirrorAwareCulling>[0]);
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const errors: string[] = [];
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };

  // ---- three's cloud layer: a retail-lit sky material over a partial-alpha map, a quad 40 model units wide at z = -40 (scaled 1/4 about the viewer by the sky scale).
  const image = cloudImage();
  const map = new THREE.DataTexture(image, TEX, TEX, THREE.RGBAFormat, THREE.UnsignedByteType);
  map.colorSpace = THREE.SRGBColorSpace; map.wrapS = map.wrapT = THREE.RepeatWrapping; map.magFilter = THREE.LinearFilter; map.minFilter = THREE.LinearMipmapLinearFilter; map.generateMipmaps = true; map.needsUpdate = true;
  const mat = new THREE.MeshLambertMaterial({
    map, transparent: false, side: THREE.DoubleSide, depthWrite: false, depthTest: false, fog: false,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  applyRetailLighting(mat, 'sky');
  // The installer's patch (clouds/index.ts `patch`): the real fragment patch on top of RetailLighting's own, with the material's long-lived uniform objects.
  const uniforms = cloudUniformsOf(mat);
  uniforms.dwCloudTexel.value.set(1 / TEX, 1 / TEX, TEX, TEX);
  const prevCompile = mat.onBeforeCompile, prevKey = mat.customProgramCacheKey;
  mat.onBeforeCompile = function (this: THREE.Material, shader, r) { prevCompile.call(this, shader, r); shader.fragmentShader = patchCloudFragment(shader.fragmentShader); Object.assign(shader.uniforms, uniforms); };
  mat.customProgramCacheKey = function (this: THREE.Material) { return `${prevKey.call(this)}|dwClouds`; };
  mat.needsUpdate = true;
  const noise = createCloudNoiseTexture();
  const HALF = 40, ZQ = -40;
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array([-HALF, -HALF, ZQ, HALF, -HALF, ZQ, HALF, HALF, ZQ, -HALF, HALF, ZQ]);
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.scale.setScalar(SKY_OBJ_SCALE);
  const pivot = new THREE.Group(); pivot.userData.skyCloud = true; pivot.add(mesh);
  const skyGroup = new THREE.Group(); skyGroup.add(pivot);
  const scene = new THREE.Scene();
  scene.add(skyGroup);
  const sun = new THREE.DirectionalLight(0xffffff, 0.8); const ambient = new THREE.AmbientLight(0xffffff, 0.5);
  scene.add(sun, sun.target, ambient);
  const camera = new THREE.PerspectiveCamera(70, W / H, 1, 6000);
  mirrorCameraX(camera);
  camera.position.set(0, 0, 0); camera.lookAt(0, 0, -1); camera.updateMatrixWorld();

  // ---- acgl2's side: the same quad as an arena mesh, one surface slot, and the real SkyPass over a one-object day group (a scrolling, non-weather object: a cloud layer).
  const core = new Acgl2({ gl });
  renderer.resetState();
  result.health = core.health;
  const fail = core.health.ok ? core.finishPrograms() : core.health.reason;
  if (fail) throw new Error(`core unusable: ${fail}`);
  const handle = core.textures!.acquire('twin-cloud', { width: TEX, height: TEX }, mips(image, TEX));
  if (!handle) throw new Error('no texture layer');
  core.surfaces!.set(0, { bucket: handle.bucket, layer: handle.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
  const geom = {
    positions, normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3, 0, 2, 1, 0, 3, 2]), surfaceIndices: [1, 1, 1, 1], // both windings: the layer is double sided in three, acgl2 culls back faces
  };
  const batch = core.arena!.add(geom, () => ({ slot: 0, list: 'opaque' })).batches;
  const batches = new BatchTable();
  for (const b of batch) batches.push(PIPE_MESH_ALPHA, handle.bucket, 0, b.firstIndex, b.count);
  const GFX = 0x01000c00;
  const lib = {
    batches, arcEdgeFadeSurfaces: () => [], slotSurface: () => ({ surfaceId: 0x08000000 }),
    meshes: [{ batchStart: 0, batchEnd: batches.n, ordered: false, cx: 0, cy: 0, cz: ZQ, radius: 80, triangles: 4 }],
    chains: [{ gfxId: GFX, degrades: null, levelMesh: Int32Array.of(0), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 0, key: 0, refs: 0, dead: false }],
    objectFor: () => ({ objId: GFX, parts: [{ gfxId: GFX, chain: 0, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 }),
    retainObject() { /* none */ }, releaseObject() { /* none */ },
  } as unknown as ModelLib;
  let luminosity = 100; // percent: 100 lights the layer fully (the lighting drops out), 30 leaves ambient and sun in play
  const key = (begin: number) => ({ begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [{ objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: 0, luminosity, maxBright: 0 }] });
  const skyInput = { dayGroup: 0, timeOfDay: 0.4, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: true };
  const camArr = new Float64Array([0, 0, 0]);
  const makeSky = (): SkyPass => new SkyPass(particleHostOf(core, lib), [{ chanceOfOccur: 1, dayName: 'twin', skyObjects: [{ beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0.01, texVelocityY: 0.02, defaultGFXObjectId: GFX, defaultPESObjectId: 0, properties: 0 }], skyTime: [key(0), key(0.5)] }] as never);

  const builder = new FrameInputBuilder({ scene, camera, sun, ambient, objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });
  const adopter = new SkyCloudAdopter({ group: () => skyGroup });

  /** Set the shared state (the uniform objects three reads and the adopter mirrors), the sun, and the Emissive of both sides. */
  const setup = (opts: { on: boolean; sunDir: [number, number, number]; strength: number; drift: [number, number]; luminosity: number }): void => {
    uniforms.dwCloudOn.value = opts.on ? 1 : 0; uniforms.dwCloudProbe.value = 0; uniforms.dwCloudNoise.value = noise;
    uniforms.dwCloudDrift.value.set(opts.drift[0], opts.drift[1]);
    const d = new THREE.Vector3(...opts.sunDir).normalize();
    uniforms.dwCloudSunDir.value.copy(d); uniforms.dwCloudSun.value = opts.strength;
    sun.position.copy(d).multiplyScalar(100); sun.target.position.set(0, 0, 0); sun.updateMatrixWorld(); sun.target.updateMatrixWorld();
    luminosity = opts.luminosity;
    mat.emissive.setScalar(opts.luminosity / 100);
  };
  let sky = makeSky();
  /** Three's own texture upload leaves FLIP_Y and PREMULTIPLY_ALPHA set on the shared context (per texture): upload a flipped, premultiplied texture, as a scene's canvas textures do. */
  const dirtyUnpack = (): void => {
    const c = document.createElement('canvas'); c.width = 4; c.height = 4;
    const cx = c.getContext('2d')!; cx.fillStyle = 'rgba(200,100,50,0.5)'; cx.fillRect(0, 0, 4, 4);
    const t = new THREE.CanvasTexture(c); t.flipY = true; t.premultiplyAlpha = true; t.generateMipmaps = false; t.minFilter = THREE.LinearFilter;
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), new THREE.MeshBasicMaterial({ map: t }));
    m.position.z = -1; m.frustumCulled = false;
    const s2 = new THREE.Scene(); s2.add(m);
    renderer.render(s2, camera);
    t.dispose(); m.geometry.dispose(); (m.material as THREE.Material).dispose();
  };
  const threeFrame = (): Uint8Array => { renderer.render(scene, camera); return readCanvas(gl); };
  /** Place the three mesh where the evaluator put the object (so both sides draw one placement), then one acgl2 frame: the clear, then the sky pass with the detail adopted (or not). */
  let dirtied = false;
  const acglFrame = (adoptDetail: boolean): Uint8Array => {
    if (sky.stats.objects === 0 || luminosity !== lastLum) { sky.dispose(); sky = makeSky(); lastLum = luminosity; }
    renderer.resetState(); core.invalidateGlState();
    core.beginFrame(builder.build(true, false));
    sky.update(skyInput, camArr);
    const target = adoptDetail ? sky.cloud : null;
    const verdict = adopter.frame(target as never);
    // Review F1: three's upload leaves FLIP_Y / PREMULTIPLY set, AFTER the frame block's own reset (beginFrame heals it) and before acgl2's first detail frame uploads the noise: the upload must reset the unpack state itself.
    if (!dirtied) { dirtyUnpack(); dirtied = true; renderer.resetState(); core.invalidateGlState(); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); /* the cache heals the unpack state at its next call, so this twin cannot see a missing reset: tests/verify-acgl2-sky-clouds.ts pins it on the raw GL log */ }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(10 / 255, 20 / 255, 30 / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    sky.draw(0);
    renderer.resetState();
    if (adoptDetail && verdict !== 'taken' && uniforms.dwCloudOn.value > 0.5) throw new Error(`adopter verdict ${verdict}`);
    return readCanvas(gl);
  };
  let lastLum = luminosity;
  // The placement: read what the evaluator says for object 0 (follow on: under the viewer, vertical anchor world 0) and give three's mesh the same transform.
  const place = (): void => {
    sky.update(skyInput, camArr);
    const fr = sky.evaluator!;
    mesh.position.set(fr.posX[0] + SKY_GROUP_EPS_X, fr.posY[0], fr.posZ[0] + SKY_GROUP_EPS_Z);
    mesh.rotation.set(0, fr.rotY[0], fr.rotZ[0], 'YZX');
    mesh.updateMatrixWorld(true);
  };
  const frames = (adopt: boolean): { t1: Uint8Array; t2: Uint8Array; a1: Uint8Array; a2: Uint8Array } => {
    const t1 = threeFrame(), t2 = threeFrame();
    const a1 = acglFrame(adopt), a2 = acglFrame(adopt);
    return { t1, t2, a1, a2 };
  };

  const results: Case[] = [];
  const cases: Array<{ name: string; on: boolean; sunDir: [number, number, number]; strength: number; drift: [number, number]; luminosity: number }> = [
    { name: 'detail on, sun inside the scatter lobe', on: true, sunDir: [0.15, 0.2, -1], strength: 1, drift: [0.31, 0.77], luminosity: 100 },
    { name: 'detail on, sun away from the layer (no scatter)', on: true, sunDir: [0, 0.4, 1], strength: 1, drift: [0.62, 0.05], luminosity: 100 },
    { name: 'detail on, sun low (strength 0.3), another drift', on: true, sunDir: [-0.3, 0.1, -1], strength: 0.3, drift: [0.9, 0.4], luminosity: 100 },
    { name: 'detail on, lit layer (Emissive 0.3, ambient and sun)', on: true, sunDir: [0.1, 0.5, -1], strength: 1, drift: [0.2, 0.6], luminosity: 30 },
    { name: 'detail OFF on both sides (retail sampling: u_skyCloud zero, dwCloudOn 0)', on: false, sunDir: [0.15, 0.2, -1], strength: 1, drift: [0.31, 0.77], luminosity: 100 },
  ];
  for (const c of cases) {
    setup(c); place();
    const f = frames(c.on);
    err(c.name);
    const d = compare(f.t1, f.a1);
    const covered = d.covered / (W * H);
    // The match: the quad fills most of the frame; every pixel within 3 levels (measured: max 2 for the clouds, 3 for the dome; float, edge rasterisation and the mip / bias path), the two noise controls byte identical.
    const ok = same(f.t1, f.t2) && same(f.a1, f.a2) && covered > 0.5 && d.over3 === 0 && d.max <= 3;
    // Where the residue sits: the signed mean of (acgl2 - three) and the centroid of the absolute difference (pixels from the frame centre; y down), for reading a direction or gain error.
    let sg = 0, sw = 0, sx = 0, sy = 0;
    for (let i = 0; i < W * H; i++) { const d0 = f.a1[i * 4] - f.t1[i * 4] + f.a1[i * 4 + 1] - f.t1[i * 4 + 1] + f.a1[i * 4 + 2] - f.t1[i * 4 + 2]; sg += d0; const ad = Math.abs(d0); sw += ad; sx += ad * ((i % W) - W / 2); sy += ad * (Math.floor(i / W) - H / 2); }
    results.push({ name: `twin ${c.name}: acgl2 vs three`, ok, note: `signed ${(sg / (W * H * 3)).toFixed(3)} centroid (${(sx / Math.max(sw, 1)).toFixed(1)}, ${(sy / Math.max(sw, 1)).toFixed(1)})`, metrics: { covered: Math.round(covered * 1000) / 1000, differing: d.differing, over3: d.over3, max: d.max, meanAbs: Math.round(d.meanAbs * 1000) / 1000, threeRepeatIdentical: same(f.t1, f.t2) ? 1 : 0, acgl2RepeatIdentical: same(f.a1, f.a2) ? 1 : 0 } });
  }

  // Positive control: three with the detail on differs from three with it off by a wide margin (the compared pixels are ones the effect changes), and so does acgl2.
  const c0 = cases[0];
  setup({ ...c0, on: true }); place();
  const threeOn = threeFrame(), acglOn = acglFrame(true);
  setup({ ...c0, on: false }); place();
  const threeOff = threeFrame(), acglOffAdopted = acglFrame(true); // dwCloudOn 0: the adopter releases, acgl2 draws plain
  const ctlThree = compare(threeOn, threeOff), ctlAcgl = compare(acglOn, acglOffAdopted);
  results.push({ name: 'positive control: three with the detail on differs from three with it off', ok: ctlThree.over3 > 200, metrics: { over3: ctlThree.over3, max: ctlThree.max } });
  results.push({ name: 'positive control: acgl2 with the detail on differs from acgl2 with it released', ok: ctlAcgl.over3 > 200, metrics: { over3: ctlAcgl.over3, max: ctlAcgl.max } });
  // Hand-back: a frame the adopter does not take (target null) draws the retail layer, equal to three's own detail-off frame.
  setup({ ...c0, on: true }); place();
  const released = acglFrame(false);
  setup({ ...c0, on: false }); place();
  const retail = threeFrame();
  results.push({ name: 'with the detail released acgl2 draws the retail layer (equal to three\'s detail-off frame)', ok: compare(retail, released).over3 === 0 && compare(retail, released).max <= 3, metrics: { over3: compare(retail, released).over3, max: compare(retail, released).max } });

  // ---- the sky detail's dome (three's `skydetail` effect on the base sky box): the same twin for the dome's B-spline sampling and the output dither. Not wired to the host yet (the moons and the sun of
  //      that layer are still three's), so this proves the acgl2 shader path only: three's real dome patch (`patchSkyFragment(fs, 'dome')`) and `material.dithering` against `SkyPass.dome`.
  {
    const DT = 32; // a low-resolution (power of two, as the dat sky textures are) sky texture, magnified across the frame, so the sampling difference shows
    const dpx = new Uint8Array(DT * DT * 4);
    for (let y = 0; y < DT; y++) for (let x = 0; x < DT; x++) { const i = (y * DT + x) * 4; dpx[i] = 110 + Math.round(60 * Math.sin(2 * Math.PI * (x / 16 + y / 24))); dpx[i + 1] = 90 + Math.round(100 * (y / DT)); dpx[i + 2] = 200 - Math.round(60 * (x / DT)); dpx[i + 3] = 255; }
    const dmap = new THREE.DataTexture(dpx, DT, DT, THREE.RGBAFormat, THREE.UnsignedByteType);
    dmap.colorSpace = THREE.SRGBColorSpace; dmap.wrapS = dmap.wrapT = THREE.ClampToEdgeWrapping; dmap.magFilter = THREE.LinearFilter; dmap.minFilter = THREE.LinearMipmapLinearFilter; dmap.generateMipmaps = true; dmap.needsUpdate = true;
    const dmat = new THREE.MeshLambertMaterial({ map: dmap, transparent: false, side: THREE.DoubleSide, depthWrite: false, depthTest: false, fog: false, blending: THREE.NormalBlending });
    applyRetailLighting(dmat, 'sky');
    dmat.emissive.setScalar(1);
    const du = skyUniformsOf(dmat);
    du.dwSkyTexel.value.set(1 / DT, 1 / DT, DT, DT);
    const dPrevCompile = dmat.onBeforeCompile, dPrevKey = dmat.customProgramCacheKey;
    dmat.onBeforeCompile = function (this: THREE.Material, shader, r) { dPrevCompile.call(this, shader, r); shader.fragmentShader = patchSkyFragment(shader.fragmentShader, 'dome'); Object.assign(shader.uniforms, du); };
    dmat.customProgramCacheKey = function (this: THREE.Material) { return `${dPrevKey.call(this)}|dwSkyDome`; };
    const dmesh = new THREE.Mesh(geo, dmat);
    dmesh.frustumCulled = false; dmesh.scale.setScalar(SKY_OBJ_SCALE);
    skyGroup.add(dmesh);
    mesh.visible = false;
    const dh = core.textures!.acquire('twin-dome', { width: DT, height: DT }, mips(dpx, DT));
    if (!dh) throw new Error('no dome texture layer');
    core.surfaces!.set(1, { bucket: dh.bucket, layer: dh.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const dgeom = { ...geom, surfaceIndices: [1, 1, 1, 1] };
    const dbatch = core.arena!.add(dgeom, () => ({ slot: 1, list: 'opaque' })).batches;
    const dBatches = new BatchTable();
    for (const b of dbatch) dBatches.push(PIPE_MESH_ALPHA, dh.bucket, 1, b.firstIndex, b.count);
    const DG = 0x01000c01;
    const dlib = {
      batches: dBatches, arcEdgeFadeSurfaces: () => [], slotSurface: () => ({ surfaceId: 0x08000001 }),
      meshes: [{ batchStart: 0, batchEnd: dBatches.n, ordered: false, cx: 0, cy: 0, cz: ZQ, radius: 80, triangles: 4 }],
      chains: [{ gfxId: DG, degrades: null, levelMesh: Int32Array.of(0), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 0, key: 0, refs: 0, dead: false }],
      objectFor: () => ({ objId: DG, parts: [{ gfxId: DG, chain: 0, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 }),
      retainObject() { /* none */ }, releaseObject() { /* none */ },
    } as unknown as ModelLib;
    // The base sky box: an object whose replace carries transparent -1 (`isBaseSky`), Emissive 1 so the lighting drops out.
    const dkey = (begin: number) => ({ begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [{ objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: 100, maxBright: 0 }] });
    const dsky = new SkyPass(particleHostOf(core, dlib), [{ chanceOfOccur: 1, dayName: 'dome', skyObjects: [{ beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: DG, defaultPESObjectId: 0, properties: 0 }], skyTime: [dkey(0), dkey(0.5)] }] as never);
    const domeFrame = (on: boolean): { t: Uint8Array; a: Uint8Array } => {
      du.dwSkyOn.value = on ? 1 : 0; du.dwSkyProbe.value = 0; dmat.dithering = on; dmat.needsUpdate = true;
      dsky.update(skyInput, camArr);
      const fr = dsky.evaluator!;
      dmesh.position.set(fr.posX[0] + SKY_GROUP_EPS_X, fr.posY[0], fr.posZ[0] + SKY_GROUP_EPS_Z); dmesh.rotation.set(0, fr.rotY[0], fr.rotZ[0], 'YZX'); dmesh.updateMatrixWorld(true);
      const t = threeFrame();
      renderer.resetState(); core.invalidateGlState();
      core.beginFrame(builder.build(true, false));
      dsky.update(skyInput, camArr);
      dsky.dome.active = on;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(10 / 255, 20 / 255, 30 / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      dsky.draw(0);
      renderer.resetState();
      return { t, a: readCanvas(gl) };
    };
    setup({ ...cases[0], on: false });
    const dOn1 = domeFrame(true), dOn2 = domeFrame(true), dOff = domeFrame(false);
    err('dome');
    const dd = compare(dOn1.t, dOn1.a), cov = dd.covered / (W * H);
    results.push({ name: 'twin sky detail dome (B-spline sampling and output dither): acgl2 vs three', ok: same(dOn1.t, dOn2.t) && same(dOn1.a, dOn2.a) && cov > 0.5 && dd.over3 === 0 && dd.max <= 3, metrics: { covered: Math.round(cov * 1000) / 1000, differing: dd.differing, over3: dd.over3, max: dd.max, meanAbs: Math.round(dd.meanAbs * 1000) / 1000, threeRepeatIdentical: same(dOn1.t, dOn2.t) ? 1 : 0, acgl2RepeatIdentical: same(dOn1.a, dOn2.a) ? 1 : 0 } });
    const dOffD = compare(dOff.t, dOff.a);
    const px = (b: Uint8Array, x: number, y: number): string => { const i = (y * W + x) * 4; return `${b[i]},${b[i + 1]},${b[i + 2]}`; };
    results.push({ name: 'twin sky detail dome OFF on both sides (retail sampling, no dither): acgl2 vs three', note: `centre three ${px(dOff.t, 80, 60)} acgl2 ${px(dOff.a, 80, 60)}; (40,30) three ${px(dOff.t, 40, 30)} acgl2 ${px(dOff.a, 40, 30)}`, ok: dOffD.over3 === 0 && dOffD.max <= 3, metrics: { over3: dOffD.over3, max: dOffD.max, differing: dOffD.differing } });
    const dCtl = compare(dOn1.t, dOff.t), dCtlA = compare(dOn1.a, dOff.a);
    results.push({ name: 'positive control: the dome detail on differs from off (three, and acgl2)', ok: dCtl.differing > 2000 && dCtlA.differing > 2000, metrics: { threeDiffering: dCtl.differing, threeMax: dCtl.max, acgl2Differing: dCtlA.differing, acgl2Max: dCtlA.max } });
    dsky.dispose();
  }

  result.results = results;
  result.errors = errors;
  result.glError = gl.getError();
  result.allOk = results.every((r) => r.ok) && errors.length === 0 && result.glError === 0 && core.health.ok;
} catch (e) {
  result.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
}
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
