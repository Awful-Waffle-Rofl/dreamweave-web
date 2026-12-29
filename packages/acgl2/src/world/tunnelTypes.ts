/**
 * The signatures of the portal tunnel drawn WITHOUT the game world (`tunnelFiles.ts`, `TunnelCore.ts`) and of the state snapshot that drives it off the main thread
 * (`tunnelViewAt`, renderer effects/PortalSpaceModel.ts). Types only, so that a worker and its page side can be written against them.
 */
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import type { FilterSpace, MipFilter } from '../gl/TextureArrays.js';
import type { PortalTunnelFrame } from './PortalTunnel.js';
import type { ViewportDrawStats, ViewportHost, Viewport } from './Viewports.js';

// ---------------------------------------------------------------------------------------------------------------- files

/** What `tunnelFiles` reads from. */
export interface TunnelFilesDat {
  /** client_portal.dat (whole, ranged or streamed). */
  portal: DatFileSource;
  /**
   * client_highres.dat while the high-resolution setting is on, else null: what the renderer hands the world each frame (`FrameInput.environmentHighRes`).
   * Non-null is what asks for the high-resolution copies.
   */
  highRes: DatFileSource | null;
}

/**
 * The tunnel's files as plain data: structured-cloneable, and every buffer is a private copy the caller may transfer (the map values).
 * A reader over one map answers as the dat it was copied from does, for every id the tunnel asks for.
 */
export interface TunnelFiles {
  /** File id -> raw bytes, read from portal.dat. */
  portal: Map<number, ArrayBuffer>;
  /** File id -> raw bytes, read from client_highres.dat (may be empty: portal.dat can hold a high-resolution copy itself). Null: the setting is off. */
  highRes: Map<number, ArrayBuffer> | null;
}

/**
 * Collect the tunnel's files. NULL means "not yet": a streamed dat answered at least one read with a miss (the file exists and is being fetched). Every file the walk
 * could reach has been asked for by then, so call again when files arrive (`onDatMissResolved`); the walk goes one level deeper each time. A file the dat does not
 * hold is not a miss: it is left out, and the reader over the result answers null for it as the dat does.
 */
export type TunnelFilesFunction = (dat: TunnelFilesDat) => TunnelFiles | null;

// ---------------------------------------------------------------------------------------------------------------- core

export interface TunnelCoreOptions {
  /** The drawing buffer's size in pixels (the caller sizes the canvas; `resize` follows it). */
  width: number;
  height: number;
  /** The texture settings, as the world renderer takes them. Omitted = its defaults. */
  filterSpace?: FilterSpace;
  anisotropy?: number;
  mipFilter?: MipFilter;
  mipBias?: number;
  /** Environment Texture Detail's `size >> shift` (`FrameInput.environmentTextureShift`). */
  environmentTextureShift?: number;
  /** `FrameInput.fullMipChain`: false / omitted = retail's four mip levels. */
  fullMipChain?: boolean;
  /** The context has an alpha channel: set every frame's alpha to 1 after drawing it (the translucent membrane writes less), so the page never shows through. */
  readonly opaqueAlpha?: boolean;
}

export interface TunnelCore {
  /** What the viewport reads of this core: the `mesh` program and the tunnel's own buffers and textures. */
  readonly host: ViewportHost;
  /** The tunnel's viewport (a new object after `restore`). */
  readonly viewport: Viewport;
  /** (Re)start the tunnel's animation at frame 0, `nowMs` on the clock `draw` is given. */
  start(nowMs: number): void;
  /** Draw one frame into the canvas. Null: nothing was drawn (the core is disposed, or not whole: the context is or was lost, or `restore` failed, and no later `restore` succeeded). */
  draw(view: PortalTunnelFrame): ViewportDrawStats | null;
  /** The canvas's drawing buffer is this size now. A non-positive size is refused. */
  resize(width: number, height: number): void;
  /**
   * After `webglcontextrestored`: build everything again from the files; the animation keeps its start time. Throws as `createTunnelCore` does, and may be called again.
   * The browser restores a context only if the owner calls `preventDefault()` on `webglcontextlost`; without that no restore comes.
   */
  restore(): void;
  /** Clear the whole canvas to fully transparent (on a context with an alpha channel). Nothing on a lost or disposed core. */
  clear(): void;
  dispose(): void;
}

/**
 * Build the core on a context of its own (a canvas or an OffscreenCanvas; it needs no DOM), made with `alpha: false` (or `alpha: true` with `opaqueAlpha`), `depth: true` and `antialias` as the game canvas
 * has it (no stencil is used). Throws when the context cannot run it (device under the WebGL2 minimums, no depth buffer, an alpha channel, the program does not
 * link) or when `files` cannot make the tunnel; a build that throws leaves no GL object behind.
 */
export type CreateTunnelCore = (gl: WebGL2RenderingContext, files: TunnelFiles, opts: TunnelCoreOptions) => TunnelCore;

// ---------------------------------------------------------------------------------------------------------------- snapshot

/**
 * What the tunnel's view depends on, as `TeleportAnimation.snapshot()` reports it: enough for `tunnelViewAt` to carry the current roll segment and fade forward
 * between UseTime passes without the state machine. A plain object of numbers, safe to post to a worker. Times are MODEL SECONDS (the clock `update` is given).
 */
export interface TunnelViewSnapshot {
  /** A `TeleportAnimState` value. */
  readonly state: number;
  readonly transitionStart: number;
  readonly gameVDist: number;
  readonly rotStart: number;
  readonly rotDuration: number;
  readonly rotStartAngle: number;
  readonly rotEndAngle: number;
  /** The game's Field of View preference in degrees (undefined: retail's 90). */
  readonly gameFovDeg: number | undefined;
}

/** `tunnelViewAt`'s answer: with `nowMs`, a `PortalTunnelFrame`. */
export interface TunnelView {
  rollDeg: number;
  /** g / v during a fade, else null. */
  viewDistanceRatio: number | null;
  gameFovDeg: number | undefined;
}
