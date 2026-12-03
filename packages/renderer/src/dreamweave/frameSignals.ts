/**
 * DreamWeave fork: the end of a drawn frame's measurements (main.ts frameStep), out of main.ts so a test can hold it.
 *
 * The frame's CPU work (`workMs`, two performance.now() reads frameStep always makes) is BEHAVIOUR, not
 * instrumentation: dynamic resolution sizes the buffer from it and the slow-machine prompt watches the frame rate.
 * The first-minute WorldReporter only reads it. With diagnostics off (dreamweave/diagnostics.ts) the reporter is
 * absent and the phase timer is off, and the two behaviours must still get every frame.
 */

export interface FrameSignalTargets {
  /** The first-minute reporter (null with diagnostics off). */
  world: { frame(now: number, worldDrawn: boolean, workMs?: number, phases?: ArrayLike<number>, routineParts?: ArrayLike<number>): void } | null;
  /** PERF.render-adapt: the dynamic-resolution controller (absent before the renderer has one). */
  dynamicResolution: { frame(now: number, eligible: boolean, workMs?: number): void } | null | undefined;
  /** DreamWeave graphics tiers: the slow-machine prompt (absent outside DreamWeave). */
  slowPrompt: { frameAt(nowMs: number, eligible: boolean): void } | null | undefined;
}

export interface FrameSignal {
  now: number;
  /** This frame's main-thread work, ms. */
  workMs: number;
  /** In the world and no portal space covering it (the reporter's "world drawn"). */
  worldShown: boolean;
  /** As worldShown, and the world not hidden by portal space and the tab visible (what the controllers measure). */
  worldDrawn: boolean;
  /** This frame's phase and routine-part times (FramePhaseTimer; all zero when it is off). */
  phases: ArrayLike<number>;
  routineParts: ArrayLike<number>;
}

/** A drawn frame's measurements to the reporter (when there is one), then to dynamic resolution and the slow prompt. */
export function frameSignals(t: FrameSignalTargets, f: FrameSignal): void {
  t.world?.frame(f.now, f.worldShown, f.workMs, f.phases, f.routineParts);
  // PERF.render-adapt: only frames that drew the world in a visible tab; the CPU work tells a CPU-bound frame apart.
  t.dynamicResolution?.frame(f.now, f.worldDrawn, f.workMs);
  t.slowPrompt?.frameAt(f.now, f.worldDrawn); // after the controller's own frame, so its window median is current
}
