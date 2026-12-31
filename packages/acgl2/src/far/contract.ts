/** Far scenery (FarScenery.ts): what a frame asks for. Import-free, so the host can take it without loading the renderer. */
export interface FarInput {
  /** The smallest height on screen, pixels: an instance under it is not drawn, and it fades in over the next 60 percent. */
  minPx: number;
  /** Blend the two nearest baked views instead of switching at the half angle. */
  blendViews: boolean;
  /** Metres from the camera past which nothing is drawn (Infinity: the loaded landscape's edge). */
  maxDist: number;
  /** Milliseconds of building allowed per frame. */
  budgetMs: number;
  /** Milliseconds a block's scenery takes to dissolve in once its pictures are ready (0: it is just there). */
  fadeMs: number;
}
export const FAR_DEFAULTS: Readonly<FarInput> = Object.freeze({ minPx: 3, blendViews: true, maxDist: Infinity, budgetMs: 1.5, fadeMs: 1000 });
