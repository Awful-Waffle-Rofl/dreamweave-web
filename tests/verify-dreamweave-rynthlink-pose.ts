/**
 * RynthLink client P5: POSE and SELECTION (dreamweave/rynthlink/pose.ts). The frame comes from the real
 * MovementSync.peekFrame; the clock is the one passed to tick().
 */
import { describe, expect, it } from 'vitest';
import { MovementSync, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';
import { compassToYaw } from '../packages/renderer/src/agent/AgentApi.js';
import { createPoseFeed } from '../packages/renderer/src/dreamweave/rynthlink/pose.js';
import type { Pose } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';

function rig() {
  const sync = new MovementSync({ sendMessage: () => {} }, () => 1);
  const w = {
    inWorld: true, x: 100, y: 50, z: 10, yaw: Math.PI, onGround: true, landblock: 0xa9b4ffff, target: 0,
    poses: [] as Pose[], selections: [] as number[], linked: true,
  };
  const position = (): PlayerPosition => ({
    worldX: w.x, worldZ: w.y, groundY: w.z, playerYaw: w.yaw, landblock: w.landblock,
    localX: 0, localY: 0, localZ: 0, inDungeon: false, onGround: w.onGround,
  });
  const feed = createPoseFeed({
    frame: () => (w.inWorld ? sync.peekFrame(position()) : null),
    yaw: () => w.yaw,
    onGround: () => w.onGround,
    target: () => w.target,
    sendPose: (p) => { w.poses.push(p); return w.linked; },
    sendSelection: (id) => { if (w.linked) w.selections.push(id); return w.linked; },
  });
  return { w, feed, sync, position };
}

describe('the pose', () => {
  it('is the frame the client reports, with the heading as AC quaternion', () => {
    const { w, feed, sync, position } = rig();
    feed.tick(0);
    const f = sync.peekFrame(position());
    expect(w.poses).toHaveLength(1);
    expect(w.poses[0]).toMatchObject({ cell: f.cellId, x: f.x, y: f.y, z: 10, onGround: true });
  });

  it('turns a compass heading into a Z rotation that grows counter-clockwise from north', () => {
    const { w, feed } = rig();
    const at = (deg: number, now: number): Pose => { w.yaw = compassToYaw(deg); feed.tick(now); return w.poses.at(-1)!; };
    const north = at(0, 0);
    expect([north.qw, north.qx, north.qy, north.qz].map((n) => +n.toFixed(4))).toEqual([1, 0, 0, 0]);
    // East is 90 degrees clockwise: theta = -90, so (cos -45, 0, 0, sin -45).
    const east = at(90, 100);
    expect([east.qw, east.qx, east.qy, east.qz].map((n) => +n.toFixed(4))).toEqual([0.7071, 0, 0, -0.7071]);
  });

  it('sends a change at most every 50 ms, and a still character once a second', () => {
    const { w, feed } = rig();
    feed.tick(0);
    w.x += 1;
    feed.tick(49);
    expect(w.poses).toHaveLength(1);
    feed.tick(50);
    expect(w.poses).toHaveLength(2);
    feed.tick(1049);
    expect(w.poses).toHaveLength(2);
    feed.tick(1050);
    expect(w.poses).toHaveLength(3);
  });

  it('sends a turn alone as a change', () => {
    const { w, feed } = rig();
    feed.tick(0);
    w.yaw += 0.1;
    feed.tick(50);
    expect(w.poses).toHaveLength(2);
  });

  it('sends at once on a new cell and on leaving or touching the ground', () => {
    const { w, feed } = rig();
    feed.tick(0);
    w.x += 30;
    feed.tick(1);
    expect(w.poses).toHaveLength(2);
    expect(w.poses[1].cell).not.toBe(w.poses[0].cell);
    w.onGround = false;
    feed.tick(2);
    w.onGround = true;
    feed.tick(3);
    expect(w.poses.map((p) => p.onGround)).toEqual([true, true, false, true]);
  });

  it('sends nothing without a frame, and sendNow sends an unchanged pose at once', () => {
    const { w, feed } = rig();
    w.inWorld = false;
    feed.tick(0);
    feed.sendNow();
    expect(w.poses).toHaveLength(0);
    w.inWorld = true;
    feed.tick(10);
    feed.sendNow();
    expect(w.poses).toHaveLength(2);
    // sendNow restarts the one second.
    feed.tick(1009);
    expect(w.poses).toHaveLength(2);
  });
});

describe('the selection', () => {
  it('is sent when it changes, 0 for none', () => {
    const { w, feed } = rig();
    feed.tick(0);
    expect(w.selections).toEqual([]);
    w.target = 0x80000001;
    feed.tick(10);
    feed.tick(20);
    w.target = 0;
    feed.tick(30);
    expect(w.selections).toEqual([0x80000001, 0]);
  });

  it('is not sent back when Rynth made it, and is sent when the player picks it again later', () => {
    const { w, feed } = rig();
    feed.noteRynthSelect(7);
    w.target = 7;
    feed.tick(0);
    expect(w.selections).toEqual([]);
    w.target = 8;
    feed.tick(10);
    w.target = 7;
    feed.tick(20);
    expect(w.selections).toEqual([8, 7]);
  });

  it('forgets a Rynth select that did not take once the selection moves elsewhere', () => {
    const { w, feed } = rig();
    feed.noteRynthSelect(7);
    w.target = 9;
    feed.tick(0);
    w.target = 7;
    feed.tick(10);
    expect(w.selections).toEqual([9, 7]);
  });

  it('is sent again when the send was refused', () => {
    const { w, feed } = rig();
    w.target = 5;
    w.linked = false;
    feed.tick(0);
    w.linked = true;
    feed.tick(10);
    expect(w.selections).toEqual([5]);
  });
});
