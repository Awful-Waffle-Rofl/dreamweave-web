/**
 * RynthLink client: POSE and SELECTION (design "Position, clock, selection"). The pose is what the client reports to the
 * server (MovementSync.peekFrame and the camera's yaw). Sent on change at up to 20 Hz, once a second when still, and at
 * once on a new cell or a change of ground contact. One feed per link: it remembers what that link has been told.
 */
import { acQuaternionFromYaw } from '../../scene/AcHeading.js';
import type { Pose } from './contracts.js';

const CHANGE_MS = 50;
const STILL_MS = 1000;

export interface PoseDeps {
  /** movementSync.peekFrame(syncPositionNow()); null when there is no body. */
  frame(): { cellId: number; x: number; y: number; z: number } | null;
  yaw(): number;
  onGround(): boolean;
  /** The player's target; 0 or nothing for none. */
  target(): number | null | undefined;
  /** False: not sent (no link). */
  sendPose(p: Pose): boolean | void;
  sendSelection(id: number): boolean | void;
}

export interface PoseFeed {
  tick(nowMs: number): void;
  /** The pose now, whatever the rate limit says (after a FACE). */
  sendNow(): void;
  /** Rynth selected this itself: it is not told back. */
  noteRynthSelect(id: number): void;
}

const same = (a: Pose, b: Pose): boolean => a.cell === b.cell && a.onGround === b.onGround
  && a.x === b.x && a.y === b.y && a.z === b.z && a.qw === b.qw && a.qx === b.qx && a.qy === b.qy && a.qz === b.qz;

export function createPoseFeed(deps: PoseDeps): PoseFeed {
  let now = 0;
  let last: Pose | null = null;
  let lastAt = 0;
  let selected = 0;
  let rynthSelect: number | null = null;

  const read = (): Pose | null => {
    const f = deps.frame();
    if (!f) return null;
    const q = acQuaternionFromYaw(deps.yaw());
    return { cell: f.cellId >>> 0, x: f.x, y: f.y, z: f.z, qw: q.qw, qx: q.qx, qy: q.qy, qz: q.qz, onGround: deps.onGround() };
  };

  const send = (p: Pose): void => {
    if (deps.sendPose(p) === false) return;
    last = p;
    lastAt = now;
  };

  const pose = (): void => {
    const p = read();
    if (!p) return;
    const since = now - lastAt;
    if (!last || last.cell !== p.cell || last.onGround !== p.onGround || since >= STILL_MS || (since >= CHANGE_MS && !same(last, p))) send(p);
  };

  const selection = (): void => {
    const id = (deps.target() ?? 0) >>> 0;
    if (id === selected) return;
    if (id !== rynthSelect && deps.sendSelection(id) === false) return;
    selected = id;
    rynthSelect = null;
  };

  return {
    tick(nowMs) {
      now = nowMs;
      pose();
      selection();
    },
    sendNow() {
      const p = read();
      if (p) send(p);
    },
    noteRynthSelect(id) { rynthSelect = id >>> 0; },
  };
}
