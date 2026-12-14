import * as THREE from 'three';
import type { FrameInput, SkyFrameInput } from '@ac/acgl2';
import type { OptionSources } from './optionSources.js';
import type { CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import { isMirroredCamera } from '../../scene/WorldMirror.js';

/** What the frame input reads from the world (SkyboxRenderer owns the lights; the scene owns the fog). */
export interface FrameInputSources extends Partial<OptionSources> {
  scene: THREE.Scene;
  camera: THREE.Camera;
  sun: THREE.DirectionalLight;
  ambient: THREE.AmbientLight;
  /** RetailLighting.currentObjectAmbientScale: objects multiply the landscape ambient by it. */
  objectAmbientScale(): number;
  /** The degrade controller's degMul in [-1, 1] (0 when there is none). */
  degMul(): number;
  /** Render::object_distance_2dsq as the degrade controller holds it (A5.4; `FrameInput.objectDistance2dSq`). Absent: acgl2 derives it from `degMul`. */
  objectDistance2dSq?(): number;
  /** Render::particle_distance_2dsq likewise (`FrameInput.particleDistance2dSq`). */
  particleDistance2dSq?(): number;
  /** Render::deg_mul, the controller's value, which the light caps derive from (A5.4; `FrameInput.controllerDegMul`). Absent: acgl2 derives them from `degMul`. */
  controllerDegMul?(): number;
  /** The host's light pool is the 1999 era's, so the light caps use that era's rule (`FrameInput.ac1999LightCaps`). Absent: false. */
  ac1999LightCaps?(): boolean;
  /** Render.DegradeDistance in metres, as the pools select degrade levels with it (DegradeLod.effectiveDegradeDistance). */
  degradeDistance(): number;
  /**
   * Terrain texture coordinates per 24 m cell: TextureSamplerPrefs.landscapeMergedSize() / 512 (2 at the default Landscape Texture Detail).
   * ASSUMES what that call assumes: the EoL region's base_tex_size (1024) and the portal-level terrain image. Three's own path
   * (`TextureSamplerPrefs.applyTo`) uses each registration's `landscape.baseTexSize` and, when the highres level is bound (Very High with the
   * HiFi DAT), draws it at scale 0 with no merged-size crop; a world with another base_tex_size, or highres terrain, would make this differ
   * from three's value. Neither is known to occur on a supported world (the host builds acgl2 only on the ToD / EoL region), but nothing checks it.
   */
  landscapeTexScale(): number;
  /** The anisotropy three samples world textures at: `TextureSamplerPrefs.effectiveAnisotropy()`, the one rule `applyTo` also applies. */
  anisotropy(): number;
  /** The sky clock and draw-state switches (A4.5): a reused object, read each frame acgl2 draws the sky objects. Absent: the input carries no sky. */
  sky?(): SkyFrameInput;
}

const M = new THREE.Matrix4();
const SUN_DIR = new THREE.Vector3();
const RAW = { r: 0, g: 0, b: 0 };

/**
 * The camera arrays of acgl2's contract (see FrameInputBuilder), written in place from a three camera: `view` = the camera's inverse world matrix with row 0 negated (the AC mirror), `proj` = its
 * projection with row 0 negated back, `pos` = the eye. Shared by the builder and by `CellCameraArrays`, so every reader of a frame's camera sees the same numbers.
 */
export function writeCameraArrays(camera: THREE.Camera, view: Float64Array, proj: Float32Array, pos: Float64Array): void {
  if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
  M.copy(camera.matrixWorld).invert();
  M.toArray(view as unknown as number[]);
  proj.set(camera.projectionMatrix.elements);
  // Move the mirror from proj to view (column-major: row 0 is elements 0, 4, 8, 12).
  for (let c = 0; c < 4; c++) { view[c * 4] = -view[c * 4]; proj[c * 4] = -proj[c * 4]; }
  const e = camera.matrixWorld.elements;
  pos[0] = e[12]; pos[1] = e[13]; pos[2] = e[14];
}

/** The camera arrays on their own (no frame input): for the dungeon flood, whose answer the objects and emitters ask for before the cell feed's own frame runs. One instance, reused; valid until the next `write`. */
export class CellCameraArrays {
  private readonly view = new Float64Array(16);
  private readonly proj = new Float32Array(16);
  private readonly pos = new Float64Array(3);
  private readonly cam: CellCamera = { view: this.view, proj: this.proj, cameraPos: this.pos };
  write(camera: THREE.Camera): CellCamera { writeCameraArrays(camera, this.view, this.proj, this.pos); return this.cam; }
}

/**
 * The FrameInput for the world camera. Reused buffers: the object is valid until the next call, which is how acgl2 reads it
 * (beginFrame copies what it keeps). Every colour is RETAIL's raw gamma-space value, as acgl2's Frame block wants:
 *   - sun colour = the sun light's colour * intensity (SkyboxRenderer stores dir_color there verbatim and the level as intensity);
 *   - ambient = the ambient light's colour * intensity (the LANDSCAPE value; `objectAmbientScale` is the object factor);
 *   - fog = scene.fog read back through sRGB (SkyboxRenderer stores the raw bytes as an sRGB colour, setSrgbFromRaw), or null when
 *     the scene has none (the SceneManager stashes it for sealed interiors and with distance fog off).
 * `view` and `cameraPos` come from the camera's world matrix in f64 (a Float32 camera position loses metres far from the origin).
 *
 * THE MIRROR. The renderer draws through the CORE.18 world mirror: `camera.projectionMatrix` carries a clip-x reflection
 * (scene/WorldMirror.ts mirrorCameraX) so Dereth is not its own east-west mirror image. acgl2's contract is the other split: the f64
 * `view` carries the AC -> Y-up mirror (an eye-space x reflection) and `proj` is a plain perspective, and its meshes are wound for
 * that (back faces culled). This builder converts: view = diag(-1,1,1,1) * (camera view) (row 0 negated) and proj = the camera
 * projection with its clip reflection taken back out (row 0 negated again). proj * view is then the same clip transform three draws
 * with (exactly, for a symmetric frustum - the renderer sets no view offset), so placement and winding agree with three's frame.
 * A camera that does NOT carry the mirror has nothing to convert and `mirrored` is false: the host keeps such a frame on three.
 */
export class FrameInputBuilder {
  private readonly view = new Float64Array(16);
  private readonly proj = new Float32Array(16);
  private readonly cameraPos = new Float64Array(3);
  private readonly sunDir = new Float32Array(3);
  private readonly sunColor = new Float32Array(3);
  private readonly ambient = new Float32Array(3);
  private readonly fogColor = new Float32Array(3);
  private readonly cam: CellCamera = { view: this.view, proj: this.proj, cameraPos: this.cameraPos };
  private readonly out: FrameInput;
  private frameNo = 0;

  constructor(private readonly src: FrameInputSources) {
    this.out = {
      view: this.view, proj: this.proj, cameraPos: this.cameraPos,
      env: {
        sunDir: this.sunDir, sunColor: this.sunColor, ambient: this.ambient, objectAmbientScale: 1,
        fog: null,
      },
      degMul: 0, outputSrgb: true, frameNo: 0,
    };
  }

  /** True when the camera carries the CORE.18 mirror, i.e. `build` yields a frame that matches three's handedness. */
  get mirrored(): boolean { return isMirroredCamera(this.src.camera); }

  /**
   * The camera half of `build`, on its own: writes `view`, `proj` and `cameraPos` (the buffers `build` fills, so they are the same arrays) from the world camera and returns them.
   * The cell feed reads them before `build` runs in the frame (the cell sources need the camera arrays first); a second call in one frame writes the same values.
   */
  cameraArrays(): CellCamera { this.writeCamera(); return this.cam; }

  private writeCamera(): void { writeCameraArrays(this.src.camera, this.view, this.proj, this.cameraPos); }

  /** `sky`: acgl2 draws the sky objects this frame, so the input carries the sky state (the host's `sky` source). */
  build(outputSrgb: boolean, sky = false): FrameInput {
    const { scene, sun, ambient } = this.src;
    this.writeCamera();

    SUN_DIR.copy(sun.position).sub(sun.target.position);
    if (SUN_DIR.lengthSq() > 0) SUN_DIR.normalize(); else SUN_DIR.set(0, 1, 0);
    this.sunDir[0] = SUN_DIR.x; this.sunDir[1] = SUN_DIR.y; this.sunDir[2] = SUN_DIR.z;
    this.sunColor[0] = sun.color.r * sun.intensity; this.sunColor[1] = sun.color.g * sun.intensity; this.sunColor[2] = sun.color.b * sun.intensity;
    this.ambient[0] = ambient.color.r * ambient.intensity; this.ambient[1] = ambient.color.g * ambient.intensity; this.ambient[2] = ambient.color.b * ambient.intensity;

    const env = this.out.env;
    env.objectAmbientScale = this.src.objectAmbientScale();
    const fog = scene.fog as THREE.Fog | null;
    if (fog && (fog as THREE.Fog).isFog) {
      fog.color.getRGB(RAW, THREE.SRGBColorSpace);
      this.fogColor[0] = RAW.r; this.fogColor[1] = RAW.g; this.fogColor[2] = RAW.b;
      env.fog = { color: this.fogColor, near: fog.near, far: fog.far };
    } else env.fog = null;

    this.out.degMul = this.src.degMul();
    this.out.degradeDistance = this.src.degradeDistance();
    this.out.objectDistance2dSq = this.src.objectDistance2dSq ? this.src.objectDistance2dSq() : undefined;
    this.out.particleDistance2dSq = this.src.particleDistance2dSq ? this.src.particleDistance2dSq() : undefined;
    this.out.controllerDegMul = this.src.controllerDegMul ? this.src.controllerDegMul() : undefined;
    this.out.ac1999LightCaps = this.src.ac1999LightCaps ? this.src.ac1999LightCaps() : undefined;
    this.out.landscapeTexScale = this.src.landscapeTexScale();
    this.out.anisotropy = this.src.anisotropy();
    // The retail graphics option rows beyond the four above (optionSources.ts owns what each means); a source the host did not give is the field's default.
    const src = this.src;
    this.out.mipFilter = src.mipFilter ? src.mipFilter() : 'linear';
    this.out.mipBias = src.mipBias ? src.mipBias() : 0;
    this.out.environmentTextureShift = src.environmentTextureShift ? src.environmentTextureShift() : 0;
    this.out.farLodScheme = src.farLodScheme ? src.farLodScheme() : 'retail';
    this.out.detailTexturing = src.detailTexturing ? src.detailTexturing() : false;
    this.out.landscapeDetailTextures = src.landscapeDetailTextures ? src.landscapeDetailTextures() : true;
    this.out.multiPassAlpha = src.multiPassAlpha ? src.multiPassAlpha() : false;
    this.out.sky = sky && src.sky ? src.sky() : undefined;
    this.out.outputSrgb = outputSrgb;
    this.out.frameNo = ++this.frameNo;
    return this.out;
  }
}
