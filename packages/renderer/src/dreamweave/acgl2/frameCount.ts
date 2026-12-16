/**
 * The count of world frames acgl2 drew (or cleared, when it could not draw one), and the draw and triangle counts of the last one. The black-frame watcher
 * (perf/blackFrameInstall.ts) reads these to tell that a frame went out and what it drew (three draws nothing on the world canvas, so it has no counters to read).
 * Written by the acgl2 install (acgl2/install.ts), once per world frame. A leaf module: callbacks and state only.
 */
let frames = 0;
let lastCalls = 0;
let lastTriangles = 0;

/** A world frame went out: acgl2's frame (with its draw and triangle counts), or the clear of a frame it could not draw (no counts). */
export function noteAcgl2Frame(calls = 0, triangles = 0): void { frames++; lastCalls = calls; lastTriangles = triangles; }

/** The last world frame's draw calls. */
export function acgl2LastFrameCalls(): number { return lastCalls; }
/** The last world frame's triangles. */
export function acgl2LastFrameTriangles(): number { return lastTriangles; }

/** How many world frames have gone out (see noteAcgl2Frame). */
export function acgl2FrameCount(): number { return frames; }
