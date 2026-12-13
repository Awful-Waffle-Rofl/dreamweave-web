/**
 * Browser half of tools/acgl2-sky-detail-gl-smoke.ts (M6): DreamWeave's `skydetail` moons and sun drawn by acgl2 against the same objects drawn by THREE, on one real WebGL2 context
 * (SwiftShader in headless Chrome). The twin: a moon is a retail-lit additive sky material over a disc quad plus an additive halo quad under one pivot tagged `skyGfxId`; three's installer
 * swaps the disc material's map for the baked texture (named `dw-sky-...`) and scales every sub-mesh of the moon by MOON_SCALE about the disc quad's centroid (`discCentroid`, the installer's own
 * arithmetic), and the sun's disc takes its baked map unscaled. The other side is acgl2's REAL `SkyPass` over a REAL `ModelLib` (a fake portal, a stub texture decoder), driven through the REAL
 * `SkyDetailAdopter` reading three's group. Same camera (CORE.18 mirror, looking at the object), same placement (read from the sky evaluator), same clear colour. Cases: the moon with its baked disc and
 * scale, the sun with its baked disc, the moon retail on both sides (effect off), the hand-back (acgl2's detail released draws retail), and a positive control (each effect changes the frame).
 * Writes JSON into <pre id="glsl-check-result">.
 */
import * as THREE from 'three';
import { Acgl2, ModelLib, SkyPass, particleHostOf } from '../../packages/acgl2/src/index.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { SkyDetailAdopter } from '../../packages/renderer/src/dreamweave/acgl2/skyDetailAdopter.js';
import { MOON_SCALE, SUN_GFX_ID, discCentroid, skyUniformsOf } from '../../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { applyRetailLighting } from '../../packages/renderer/src/models/RetailLighting.js';
import { installMirrorAwareCulling, mirrorCameraX } from '../../packages/renderer/src/scene/WorldMirror.js';
import { SKY_GROUP_EPS_X, SKY_GROUP_EPS_Z, SKY_OBJ_SCALE } from '../../packages/world-geom/src/index.js';

const W = 160;
const H = 120;
const MOON = 0x01001f67;
const S_DISC = 0x08000001, S_HALO = 0x08000002;
const TEX_DISC = 0x06000001, TEX_HALO = 0x06000002;
interface Case { name: string; ok: boolean; note?: string; metrics?: Record<string, number> }

function readCanvas(gl: WebGL2RenderingContext): Uint8Array {
  const buf = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  return buf;
}
const same = (a: Uint8Array, b: Uint8Array): boolean => a.every((v, i) => v === b[i]);
function compare(a: Uint8Array, b: Uint8Array): { differing: number; over3: number; max: number; lit: number } {
  let differing = 0, over3 = 0, max = 0, lit = 0;
  for (let i = 0; i < W * H * 4; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d > 0) differing++;
    if (d > 3) over3++;
    if (d > max) max = d;
    if (a[i] !== 10 || a[i + 1] !== 20 || a[i + 2] !== 30) lit++;
  }
  return { differing, over3, max, lit };
}
/** A smooth RGBA8 disc image (alpha a radial falloff, colour a gentle ramp), `n` x `n`. */
function discImage(n: number, seed: number): Uint8Array {
  const px = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const u = (x + 0.5) / n - 0.5, v = (y + 0.5) / n - 0.5, r = Math.sqrt(u * u + v * v) * 2;
    const a = Math.max(0, Math.min(1, 1.15 - r * 1.1));
    const i = (y * n + x) * 4;
    px[i] = Math.round(150 + 90 * Math.sin(seed + 3 * u)); px[i + 1] = Math.round(140 + 80 * Math.cos(seed + 2 * v)); px[i + 2] = Math.round(120 + 100 * (u + 0.5)); px[i + 3] = Math.round(a * 255);
  }
  return px;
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
  const core = new Acgl2({ gl });
  renderer.resetState();
  result.health = core.health;
  const fail = core.health.ok ? core.finishPrograms() : core.health.reason;
  if (fail) throw new Error(`core unusable: ${fail}`);

  const retailDisc = discImage(32, 0.5), retailHalo = discImage(32, 2.0), bakedMoon = discImage(64, 1.3), bakedSun = discImage(64, 2.7);
  const HALF_DISC = 14, HALF_HALO = 30; // model units (the sky scale 1/4 shrinks them)
  const quad = (cx: number, cy: number, h: number): number[] => [cx - h, cy - h, 0, cx + h, cy - h, 0, cx + h, cy + h, 0, cx - h, cy + h, 0];
  const DISC_AT: [number, number] = [3, 2];
  const discPos = quad(DISC_AT[0], DISC_AT[1], HALF_DISC), haloPos = quad(0, 0, HALF_HALO);
  const uvq = [0, 0, 1, 0, 1, 1, 0, 1], nrm = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];

  // ---- acgl2's real ModelLib over a fake portal: surfaces are bytes, the decoder hands back the smooth images.
  const surfaceBytes = (type: number, tex: number): ArrayBuffer => {
    const d = new DataView(new ArrayBuffer(24));
    d.setUint32(0, type, true); d.setUint32(4, tex, true); d.setUint32(8, 0, true); d.setFloat32(12, 0, true); d.setFloat32(16, 0, true); d.setFloat32(20, 1, true);
    return d.buffer;
  };
  const files = new Map<number, ArrayBuffer>([[S_DISC, surfaceBytes(0x2, TEX_DISC)], [S_HALO, surfaceBytes(0x2 | 0x10000, TEX_HALO)]]);
  const lib = new ModelLib({ portal: { getFileData: (id: number) => files.get(id) ?? null, hasFile: (id: number) => files.has(id) } as never }, core.arena!, core.textures!, core.surfaces!);
  (lib.decoder as unknown as Record<string, unknown>).getRGBA = (tex: number) => (tex === TEX_DISC ? { data: retailDisc, width: 32, height: 32 } : { data: retailHalo, width: 32, height: 32 });
  // The moon: disc quad (vertices 0..3, surface ordinal 0) and halo quad (4..7, ordinal 1), each in both windings.
  const mIdx: number[] = [];
  for (const base of [0, 4]) { mIdx.push(base, base + 1, base + 2, base, base + 2, base + 3, base, base + 2, base + 1, base, base + 3, base + 2); }
  const moonSurf = [0, 0, 0, 0, 2, 2, 2, 2];
  const moonChain = lib.addCellObject({
    positions: new Float32Array([...discPos, ...haloPos]), normals: new Float32Array(24).map((_, i) => (i % 3 === 2 ? 1 : 0)), uvs: new Float32Array([...uvq, ...uvq]),
    indices: Uint16Array.from(mIdx), surfaceIndices: moonSurf,
  }, [S_DISC, S_HALO]);
  const sunChain = lib.addCellObject({
    positions: new Float32Array(discPos), normals: new Float32Array(12).map((_, i) => (i % 3 === 2 ? 1 : 0)), uvs: new Float32Array(uvq),
    indices: Uint16Array.from([0, 1, 2, 0, 2, 3, 0, 2, 1, 0, 3, 2]), surfaceIndices: [0, 0, 0, 0],
  }, [S_DISC]);
  const recOf = (gfxId: number, chain: number) => ({ objId: gfxId, parts: [{ gfxId, chain, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 });
  const recs = new Map<number, ReturnType<typeof recOf>>([[MOON, recOf(MOON, moonChain.chain)], [SUN_GFX_ID, recOf(SUN_GFX_ID, sunChain.chain)]]);
  const hostLib = lib as unknown as Record<string, unknown>;
  hostLib.objectFor = (id: number) => recs.get(id) ?? null;
  hostLib.retainObject = () => undefined; hostLib.releaseObject = () => undefined; hostLib.arcEdgeFadeSurfaces = () => [];

  const sunDirKey = (begin: number) => ({ begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [{ objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: 0, luminosity: 100, maxBright: 0 }] });
  const skyInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: true };
  const camArr = new Float64Array([0, 0, 0]);
  const makeSky = (gfxId: number): SkyPass => new SkyPass(particleHostOf(core, lib), [{ chanceOfOccur: 1, dayName: 'twin', skyObjects: [{ beginTime: 0.25, endTime: 0.75, beginAngle: 10, endAngle: 170, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfxId, defaultPESObjectId: 0, properties: 0 }], skyTime: [sunDirKey(0), sunDirKey(1)] }] as never);

  // ---- three's side: a retail-lit additive sky material per sub-mesh under a pivot tagged skyGfxId, in a group the real adopter reads.
  const mkMat = (img: Uint8Array, n: number, additive: boolean): THREE.MeshLambertMaterial => {
    const map = new THREE.DataTexture(img, n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
    map.colorSpace = THREE.SRGBColorSpace; map.wrapS = map.wrapT = THREE.ClampToEdgeWrapping; map.magFilter = THREE.LinearFilter; map.minFilter = THREE.LinearMipmapLinearFilter; map.generateMipmaps = true; map.needsUpdate = true;
    const m = new THREE.MeshLambertMaterial({ map, transparent: false, side: THREE.DoubleSide, depthWrite: false, depthTest: false, fog: false, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.SrcAlphaFactor, blendDst: THREE.OneFactor });
    applyRetailLighting(m, 'sky');
    m.emissive.setScalar(1);
    m.userData.skyDatAdditive = additive;
    return m;
  };
  const mkGeo = (positions: number[]): THREE.BufferGeometry => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nrm), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uvq), 2));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    return g;
  };
  const scene = new THREE.Scene();
  const sun = new THREE.DirectionalLight(0xffffff, 0.8); const ambient = new THREE.AmbientLight(0xffffff, 0.5);
  scene.add(sun, sun.target, ambient);
  const camera = new THREE.PerspectiveCamera(70, W / H, 1, 6000);
  mirrorCameraX(camera);
  const builder = new FrameInputBuilder({ scene, camera, sun, ambient, objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });

  interface Set3 { root: THREE.Group; pivot: THREE.Group; disc: THREE.Mesh; halo: THREE.Mesh | null; discMat: THREE.MeshLambertMaterial }
  const build3 = (gfxId: number, withHalo: boolean): Set3 => {
    const root = new THREE.Group(); const pivot = new THREE.Group(); pivot.userData.skyGfxId = gfxId;
    const discMat = mkMat(retailDisc, 32, false);
    const disc = new THREE.Mesh(mkGeo(discPos), discMat); disc.frustumCulled = false; disc.scale.setScalar(SKY_OBJ_SCALE);
    // The moon pivot's meshes live in the pivot's frame: the scale SKY_OBJ_SCALE belongs to the pivot, as the sky object scale does; the sub-meshes start at scale 1.
    disc.scale.setScalar(1);
    pivot.add(disc);
    let halo: THREE.Mesh | null = null;
    if (withHalo) { halo = new THREE.Mesh(mkGeo(haloPos), mkMat(retailHalo, 32, true)); halo.frustumCulled = false; pivot.add(halo); }
    pivot.scale.setScalar(SKY_OBJ_SCALE);
    root.add(pivot); scene.add(root);
    return { root, pivot, disc, halo, discMat };
  };
  // three's installer, applied by hand with its own helpers: the baked map swapped in and the sub-meshes scaled about the disc centroid.
  const scaleLikeInstaller = (s: Set3): void => {
    const centre = new THREE.Vector3();
    s.disc.updateMatrix();
    discCentroid(s.disc, centre).applyMatrix4(s.disc.matrix);
    for (const mesh of [s.disc, ...(s.halo ? [s.halo] : [])]) {
      const p = mesh.position.clone();
      mesh.position.copy(p).multiplyScalar(MOON_SCALE).addScaledVector(centre, 1 - MOON_SCALE);
      mesh.scale.multiplyScalar(MOON_SCALE);
      mesh.updateMatrix();
    }
  };
  const bakeTexture = (img: Uint8Array, name: string): THREE.DataTexture => {
    const t = new THREE.DataTexture(img, 64, 64, THREE.RGBAFormat);
    t.name = name; t.colorSpace = THREE.SRGBColorSpace; t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping; t.needsUpdate = true;
    return t;
  };

  // Gate: at most 3 pixels more than 3 levels off and none more than 6 (measured: max 1 to 5 and over3 0 to 2, on the quad's edge pixels, also with the effect off on both sides).
  const results: Case[] = [];
  const runCase = (name: string, gfxId: number, effect: boolean, adopt: boolean, expectLit: boolean): { t: Uint8Array; a: Uint8Array } => {
    const s = build3(gfxId, gfxId === MOON);
    if (effect) {
      s.discMat.map = bakeTexture(gfxId === MOON ? bakedMoon : bakedSun, `dw-sky-${gfxId.toString(16)}`);
      if (gfxId === MOON) scaleLikeInstaller(s);
    }
    const sky = makeSky(gfxId);
    sky.update(skyInput, camArr);
    const fr = sky.evaluator!;
    s.pivot.position.set(fr.posX[0] + SKY_GROUP_EPS_X, fr.posY[0], fr.posZ[0] + SKY_GROUP_EPS_Z);
    s.pivot.rotation.set(0, fr.rotY[0], fr.rotZ[0], 'YZX');
    s.pivot.updateMatrixWorld(true);
    // Look at the disc centroid as three's sky draws it.
    const look = new THREE.Vector3(DISC_AT[0], DISC_AT[1], 0).applyMatrix4(s.pivot.matrixWorld);
    camera.position.set(0, 0, 0); camera.lookAt(look); camera.updateMatrixWorld();
    const adopter = new SkyDetailAdopter({ group: () => s.root });
    // The adopter's "effect on" marks: a scaled moon, or a patched dome (the sun has none, so a hidden stub dome marks the effect on through its dithering flag, as the installer's patch does).
    const markDome = new THREE.Group(); markDome.userData.skyBase = true;
    const dm = new THREE.MeshBasicMaterial({ map: new THREE.Texture() }); dm.dithering = effect; skyUniformsOf(dm).dwSkyOn.value = 0;
    markDome.add(new THREE.Mesh(new THREE.BufferGeometry(), dm)); markDome.visible = false; s.root.add(markDome);
    const threeFrame = (): Uint8Array => { renderer.render(scene, camera); return readCanvas(gl); };
    const t1 = threeFrame(), t2 = threeFrame();
    const acglFrame = (): Uint8Array => {
      renderer.resetState(); core.invalidateGlState();
      core.beginFrame(builder.build(true, false));
      sky.update(skyInput, camArr);
      const verdict = adopter.frame((adopt ? sky : null) as never);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(10 / 255, 20 / 255, 30 / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      sky.draw(0);
      renderer.resetState();
      if (adopt && effect && verdict !== 'taken') throw new Error(`${name}: adopter verdict ${verdict}`);
      return readCanvas(gl);
    };
    const a1 = acglFrame(), a2 = acglFrame();
    const d = compare(t1, a1);
    results.push({ name: `${name}: acgl2 vs three`, ok: same(t1, t2) && same(a1, a2) && (!expectLit || d.lit > 400) && d.over3 <= 3 && d.max <= 6, metrics: { lit: d.lit, differing: d.differing, over3: d.over3, max: d.max, threeRepeatIdentical: same(t1, t2) ? 1 : 0, acgl2RepeatIdentical: same(a1, a2) ? 1 : 0 } });
    sky.dispose();
    scene.remove(s.root);
    return { t: t1, a: a1 };
  };

  const moonOn = runCase('twin moon: baked disc and 1.5x scale about the disc centroid', MOON, true, true, true);
  const moonOff = runCase('twin moon, effect off on both sides (retail disc, unscaled)', MOON, false, false, true);
  const sunOn = runCase('twin sun: baked disc', SUN_GFX_ID, true, true, true);
  const sunOff = runCase('twin sun, effect off on both sides (retail disc)', SUN_GFX_ID, false, false, true);
  const ctlMoon = compare(moonOn.t, moonOff.t), ctlMoonA = compare(moonOn.a, moonOff.a);
  results.push({ name: 'positive control: the moon effect (baked disc + scale) changes the frame on both sides', ok: ctlMoon.over3 > 150 && ctlMoonA.over3 > 150, metrics: { three: ctlMoon.over3, acgl2: ctlMoonA.over3 } });
  const ctlSun = compare(sunOn.t, sunOff.t), ctlSunA = compare(sunOn.a, sunOff.a);
  results.push({ name: 'positive control: the sun\'s baked disc changes the frame on both sides', ok: ctlSun.over3 > 100 && ctlSunA.over3 > 100, metrics: { three: ctlSun.over3, acgl2: ctlSunA.over3 } });
  err('end');
  result.results = results;
  result.errors = errors;
  result.glError = gl.getError();
  result.allOk = results.every((r) => r.ok) && errors.length === 0 && result.glError === 0 && core.health.ok;
} catch (e) {
  result.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
}
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
