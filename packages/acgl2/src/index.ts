// @ac/acgl2 - a WebGL2 retail-style Asheron's Call world renderer.
//
// Coordinates are the renderer's world space, Y up: AC (x, y, z) -> (x, z, y), quaternion
// (-x, -z, -y, w), index winding reversed. This package must not import three.js or anything from
// @ac/renderer; tools/check-acgl2-boundary.ts fails CI if either enters the compile graph.

export interface FrameStats {
  draws: number;
  glCalls: number;
  programSwitches: number;
  textureBinds: number;
  triangles: number;
  partsTested: number;
  partsDrawn: number;
  cullMs: number;
  submitMs: number;
}

export interface FrameInput {
  view: Float64Array;
  proj: Float32Array;
  cameraPos: Float64Array;
  env: {
    sunDir: Float32Array;
    sunColor: Float32Array;
    ambient: Float32Array;
    objectAmbientScale: number;
    fog: { color: Float32Array; near: number; far: number } | null;
  };
  degMul: number;
  outputSrgb: boolean;
  frameNo: number;
}

export interface DrawTarget {
  framebuffer: WebGLFramebuffer | null;
  width: number;
  height: number;
}

export interface PlacedObject {
  objId: number;
  /** 16 floats, column-major, world space. */
  m: Float64Array;
}

export type StaticKind = 'static' | 'building' | 'scenery';

export interface Acgl2Init {
  gl: WebGL2RenderingContext;
}

const NOT_IMPLEMENTED = 'acgl2: not implemented';

export class Acgl2 {
  constructor(_init: Acgl2Init) {}

  beginFrame(_f: FrameInput): void {
    throw new Error(NOT_IMPLEMENTED);
  }

  drawOpaque(_t: DrawTarget): void {
    throw new Error(NOT_IMPLEMENTED);
  }

  drawAlpha(_t: DrawTarget): void {
    throw new Error(NOT_IMPLEMENTED);
  }

  invalidateGlState(): void {
    throw new Error(NOT_IMPLEMENTED);
  }

  get stats(): FrameStats {
    return {
      draws: 0,
      glCalls: 0,
      programSwitches: 0,
      textureBinds: 0,
      triangles: 0,
      partsTested: 0,
      partsDrawn: 0,
      cullMs: 0,
      submitMs: 0,
    };
  }

  dispose(): void {}
}
