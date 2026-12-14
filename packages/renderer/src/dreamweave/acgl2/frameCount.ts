/**
 * The count of world frames acgl2 drew (or cleared, when it could not draw one). A world frame acgl2 draws never bumps three's own `info.render.frame`, so the black-frame watcher
 * (perf/blackFrameInstall.ts) reads this count to tell that a frame went out. Written by the acgl2 install (acgl2/install.ts), once per world frame. A leaf module: callbacks and state only.
 */
let frames = 0;

/** A world frame went out: acgl2's frame, or the clear of a frame it could not draw. */
export function noteAcgl2Frame(): void { frames++; }

/** How many world frames have gone out (see noteAcgl2Frame). */
export function acgl2FrameCount(): number { return frames; }
