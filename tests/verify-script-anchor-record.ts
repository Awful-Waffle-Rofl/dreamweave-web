/**
 * C1b-3b: the script player's anchor is the ObjectRecord INSTANCE of the object a script runs on.
 *
 * Pins: two records are two anchors (a script played on one is not on the other); a record handed back to its pool and acquired again by another object starts clean (state kept
 * for the old incarnation never runs on the new one); a held copy's record is its own and never the holder's; ServerObjectManager hands animation hooks the object's record
 * (and the local player's own), so a hook cannot land on another object. No test here builds a three object: the anchors are records with no node, which is what an object
 * whose mesh is not built (or is gone) looks like.
 */
import { describe, it, expect, vi } from 'vitest';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { ObjectRecord, ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';
import { holdCopyRecord } from '../packages/renderer/src/models/HeldRecords.js';
import { scriptAnchor } from '../packages/renderer/src/effects/ScriptAnchors.js';
import { AnimationHookType } from '@ac/dat-parser';
import type { PhysicsScript } from '@ac/dat-parser';

function sound(at: number): PhysicsScript {
  return { id: 0x33000100, steps: [{ startTime: at, hook: { hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A000001 } }] } as never;
}

function rig() {
  const playPositionalSound = vi.fn().mockResolvedValue(undefined);
  const player = new PhysicsScriptPlayer({
    spellEffects: { spawnParticleEffect: () => undefined, removeParticleSystem: () => {} } as never,
    soundPlayer: { playPositionalSound } as never,
    loadEmitterInfo: () => null,
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
  });
  return { player, playPositionalSound };
}

describe('PhysicsScriptPlayer anchors are record instances', () => {
  it('a script queued on one record is not on another, and stopping one leaves the other', () => {
    const { player } = rig();
    const store = new ObjectRecordStore();
    const a = store.acquire(1), b = store.acquire(2);
    player.play(sound(5), a);
    expect(player.queuedScripts(a)).toHaveLength(1);
    expect(player.queuedScripts(b)).toHaveLength(0);
    player.play(sound(5), b);
    player.stopForAnchor(b);
    expect(player.queuedScripts(a)).toHaveLength(1);
    expect(player.queuedScripts(b)).toHaveLength(0);
    player.stopForAnchor(a);
    expect(player.activeCount).toBe(0);
  });

  it('a hook fires on the record it was given, at that record\'s pose when it has no node', () => {
    const { player, playPositionalSound } = rig();
    const store = new ObjectRecordStore();
    const a = store.acquire(1), b = store.acquire(2);
    a.pos[0] = 10; a.pos[1] = 20; a.pos[2] = 30;
    b.pos[0] = -1; b.pos[1] = -2; b.pos[2] = -3;
    player.executeHook({ hookType: AnimationHookType.Sound, direction: 0, soundId: 0x0A000002 } as never, b);
    expect(playPositionalSound).toHaveBeenCalledTimes(1);
    expect(playPositionalSound.mock.calls[0][1]).toEqual({ x: -1, y: -2, z: -3 });
  });

  it('a record handed back to the pool and acquired by another object starts clean', () => {
    const { player } = rig();
    const store = new ObjectRecordStore();
    const first = store.acquire(1);
    player.play(sound(60), first);
    player.setAnchorSuspended(first, true);
    expect(player.queuedScripts(first)).toHaveLength(1);
    store.remove(1);
    const second = store.acquire(2);
    expect(second).toBe(first); // the pool hands the same instance to the next object
    // Whatever read the record first sees an object with no scripts, not guid 1's.
    expect(player.queuedScripts(second)).toHaveLength(0);
    expect(player.isAnchorSuspended(second)).toBe(false);
  });

  it('update() sweeps what a handed-back record left, even if nobody touches it again', () => {
    const { player } = rig();
    const store = new ObjectRecordStore();
    const rec = store.acquire(1);
    player.play(sound(60), rec);
    expect(player.activeCount).toBe(1);
    store.remove(1);
    player.update(1 / 60);
    expect(player.activeCount).toBe(0);
  });

  it('a held copy\'s record is its own: a script on the copy is not on the holder', () => {
    const { player } = rig();
    const store = new ObjectRecordStore();
    const holder = store.acquire(1);
    const copy = new ObjectRecord();
    copy.heldGuid = 2;
    holder.held.push(copy);
    player.play(sound(5), copy);
    expect(player.queuedScripts(copy)).toHaveLength(1);
    expect(player.queuedScripts(holder)).toHaveLength(0);
    player.stopForAnchor(holder);
    expect(player.queuedScripts(copy)).toHaveLength(1);
  });

  it('a record is refused as a three node: at compile time (the type) and at run time (a throw), never a silent loose record', () => {
    const { player } = rig();
    const rec = new ObjectRecordStore().acquire(1);
    // @ts-expect-error a record is the anchor, not a node
    expect(() => scriptAnchor(rec)).toThrow(/not a record/);
    // @ts-expect-error likewise for stopForNode
    expect(() => player.stopForNode(rec)).toThrow(/not a record/);
  });

  it('holdCopyRecord is idempotent: the same copy on the same holder keeps its record instance and epoch', () => {
    const holder = new ObjectRecordStore().acquire(1);
    const copy = {};
    const first = holdCopyRecord(holder, copy, 7, 1, NaN);
    const epoch = first.epoch;
    const again = holdCopyRecord(holder, copy, 7, 1, NaN);
    expect(again).toBe(first);
    expect(first.epoch).toBe(epoch);
    expect(holder.held).toEqual([first]);
  });
});
