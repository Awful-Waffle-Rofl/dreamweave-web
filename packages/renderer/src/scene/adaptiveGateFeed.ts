/**
 * Distance rule P10: the host's side of the adaptive gates (world-geom/adaptiveGate.ts), out of main.ts so a test can hold it. `attachAdaptiveGates` makes the gate
 * Adaptive Degrade's `DegMulController` routes its steps through and returns the list the host feeds: that gate and the one dynamic resolution's draw-distance steps
 * use (`SceneManager.distanceStepGate`). `feedAdaptiveGates` is the once-per-frame feed: the clock, the camera heading, and whether the distance anchor is in use with
 * its block. A gate left out of the list is never observed, and an unobserved gate lets every step through.
 */
import { AdaptiveGate } from '@ac/world-geom/adaptiveGate.js';
import type { DistanceAnchorView } from '@ac/world-geom/distanceAnchor.js';

/** Give the controller its gate and return every gate the host must feed each frame. */
export function attachAdaptiveGates(degMul: { gate: AdaptiveGate | null }, distanceStepGate: AdaptiveGate): readonly AdaptiveGate[] {
  const degMulGate = new AdaptiveGate();
  degMul.gate = degMulGate;
  return [degMulGate, distanceStepGate];
}

/**
 * Once per frame, the camera being final: every gate sees the clock `now` (ms), the camera orientation `quat` ([x, y, z, w]) and the shared distance anchor. The anchor
 * counts as in use when it is placed and not suspended by Map View; otherwise the gates let every step through (the systems as they were).
 */
export function feedAdaptiveGates(gates: readonly AdaptiveGate[], now: number, quat: ArrayLike<number>, anchor: DistanceAnchorView): void {
  const active = anchor.placed && !anchor.suspended;
  for (let i = 0; i < gates.length; i++) {
    const gate = gates[i];
    gate.input[0] = now;
    gate.setCameraQuat(quat);
    gate.observe(active, anchor.epoch, anchor.bx, anchor.by);
  }
}
