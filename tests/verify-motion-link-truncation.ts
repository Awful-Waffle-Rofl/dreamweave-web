/**
 * MOVE.link-truncation - a substate asked for again while an earlier ask of the
 * same substate still has link nodes to play collapses onto it, as retail's
 * motion-table manager does:
 *
 *   `MotionTableManager::add_to_queue @ 0051bfe0` appends (motion, num_anims)
 *   to pending_animations and runs `remove_redundant_links @ 0051bf20`, which
 *   hands the earlier same-motion entry to `truncate_animation_list @ 0051bca0`;
 *   that zeroes every later entry and `CSequence::remove_link_animations
 *   @ 00524be0` deletes that many link nodes from before the cyclic tail.
 *
 * Press, release, press again inside the start link therefore leaves
 * `start link -> run cycle` (no stop link, no second start link) and the body
 * never stops. Three layers:
 *  1. the rule on bare pending lists, expected values traced by hand from the
 *     decomp bodies (no dat, no MotionManager);
 *  2. MotionManager on a synthetic table (no dat): node lists, speeds, the
 *     distance walked, and the cases the rule must leave alone;
 *  3. the real human motion table in bow and NonCombat stance at the recorded
 *     run rate, through CharacterAnimController + localSequenceStep, as
 *     main.ts steps the player (needs client_portal.dat; skipped without).
 *
 * The retail A/B fixtures (verify-retail-movement-sweep.ts) release and press
 * again outside the start-link window, so they do not exercise this rule;
 * they must still pass beside it.
 */
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import type { Animation } from '../packages/dat-parser/src/file-types/Animation.js';
import type { MotionTable, MotionData } from '../packages/dat-parser/src/file-types/MotionTable.js';
import { MotionManager } from '../packages/renderer/src/animation/MotionManager.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { MotionCommand, MotionStance } from '../packages/renderer/src/animation/MotionCommands.js';
import { redundantLinkMatch, truncatePending, type PendingEntry } from '../packages/renderer/src/animation/PendingMotions.js';
import { localSequenceStep } from '../packages/renderer/src/player/LocalSequenceStep.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const NC = MotionStance.NonCombat;
const BOW = 0x8000003f;
const READY = MotionCommand.Ready;
const RUN = MotionCommand.RunForward;
const WAVE = MotionCommand.Wave;
const key = MotionManager.compositeKey;
const hex = (n: number) => (n >>> 0).toString(16);

// ---------------------------------------------------------------------------
// 1. The rule on bare lists. Entries are oldest first, the entry just added
//    last; `nodes` is num_anims. Class bits: style 0x8, substate 0x4,
//    modifier 0x2, action 0x1 (top nibble of the command).
// ---------------------------------------------------------------------------
const e = (motion: number, nodes: number): PendingEntry => ({ motion, nodes });
const STYLE = 0x8000003d;
const STYLE2 = 0x8000003f;
const TURN = 0x6500000d; // substate + modifier bit: takes the first branch, is no style, never matches
const SWING = 0x10000058;

describe('remove_redundant_links @ 0051bf20 on a pending list', () => {
  it('Run, Ready, Run with the first Run still outstanding: the first Run is kept, the stop and the second start are zeroed', () => {
    const list = [e(RUN, 2), e(READY, 1), e(RUN, 3)];
    expect(redundantLinkMatch(list)).toBe(0);
    // truncate_animation_list @ 0051bca0 sums the zeroed entries: 1 + 3.
    expect(truncatePending(list, 0)).toBe(4);
    expect(list.map((x) => x.nodes)).toEqual([2, 0, 0]);
  });

  it('the earlier Run already finished its nodes: no match, the stop and the second start both play', () => {
    expect(redundantLinkMatch([e(RUN, 0), e(READY, 1), e(RUN, 3)])).toBe(-1);
    expect(redundantLinkMatch([e(READY, 1), e(RUN, 3)])).toBe(-1);
  });

  it('a substate between two Runs does not block, however many', () => {
    expect(redundantLinkMatch([e(RUN, 2), e(READY, 1), e(MotionCommand.WalkForward, 2), e(READY, 1), e(RUN, 3)])).toBe(0);
  });

  it('an action, a style or a modifier WITH nodes between blocks the match; one without nodes does not', () => {
    expect(redundantLinkMatch([e(RUN, 2), e(SWING, 2), e(READY, 1), e(RUN, 3)])).toBe(-1);
    expect(redundantLinkMatch([e(RUN, 2), e(STYLE, 2), e(RUN, 3)])).toBe(-1);
    expect(redundantLinkMatch([e(RUN, 2), e(TURN, 2), e(RUN, 3)])).toBe(-1);
    expect(redundantLinkMatch([e(RUN, 2), e(SWING, 0), e(READY, 1), e(RUN, 3)])).toBe(0);
  });

  it('the walk starts at the newest entry that has nodes: a same-substate speed change (0 nodes) looks through itself', () => {
    // Run (2), Ready (1), then Run again with no nodes: the walk starts at Ready, and no earlier Ready exists.
    expect(redundantLinkMatch([e(RUN, 2), e(READY, 1), e(RUN, 0)])).toBe(-1);
    // Ready, Run, Ready again with nodes: the second Ready matches the first only if it still has nodes.
    expect(redundantLinkMatch([e(READY, 2), e(RUN, 2), e(READY, 1)])).toBe(0);
    expect(redundantLinkMatch([e(READY, 0), e(RUN, 2), e(READY, 1)])).toBe(-1);
    expect(redundantLinkMatch([])).toBe(-1);
    expect(redundantLinkMatch([e(RUN, 0)])).toBe(-1);
  });

  it('a turn or sidestep (substate with the modifier bit) and an action never match, even with an identical earlier entry', () => {
    expect(redundantLinkMatch([e(TURN, 2), e(READY, 1), e(TURN, 2)])).toBe(-1);
    expect(redundantLinkMatch([e(SWING, 2), e(SWING, 2)])).toBe(-1);
  });

  it('a style matches an earlier entry of the same style whatever its node count, unless a substate/modifier/action with nodes lies between', () => {
    expect(redundantLinkMatch([e(STYLE, 0), e(STYLE, 3)])).toBe(0);
    expect(redundantLinkMatch([e(STYLE, 2), e(STYLE2, 1), e(STYLE, 3)])).toBe(0); // another style between does not block
    expect(redundantLinkMatch([e(STYLE, 2), e(READY, 1), e(STYLE, 3)])).toBe(-1);
    expect(redundantLinkMatch([e(STYLE, 2), e(READY, 0), e(STYLE, 3)])).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. MotionManager on a synthetic table.
// ---------------------------------------------------------------------------
const A = {
  READY: 0x03002001, RUN: 0x03002002, START_A: 0x03002003, START_B: 0x03002004, STOP: 0x03002005, WAVE: 0x03002006,
};
/** Frames per animation; every node moves the body 0.05 m forward per frame by its root pos-frames. */
function anim(id: number, frames: number): Animation {
  return {
    id, flags: 1, numParts: 1, numFrames: frames,
    posFrames: Array.from({ length: frames }, () => ({ origin: { x: 0, y: id === A.READY ? 0 : 0.05, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } })),
    partFrames: Array.from({ length: frames }, (_, i) => ({ frames: [{ origin: { x: i, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }], hooks: [] })),
  } as unknown as Animation;
}
const md = (...anims: [number, number][]): MotionData =>
  ({ numAnims: anims.length, bitfield: 0, flags: 0, anims: anims.map(([animId, framerate]) => ({ animId, lowFrame: 0, highFrame: -1, framerate })) }) as unknown as MotionData;
const FRAMES: Record<number, number> = { [A.READY]: 4, [A.RUN]: 8, [A.START_A]: 10, [A.START_B]: 4, [A.STOP]: 6, [A.WAVE]: 6 };

/**
 * Ready / Run in NonCombat. Ready -> Run is a TWO-node link (10 frames at 30 fps,
 * then 4 at 40: 0.433 s at speed 1), Run -> Ready one node (6 frames at 30:
 * 0.2 s), Ready -> Wave an action link.
 */
function syntheticTable(): MotionTable {
  return {
    defaultStyle: NC,
    styleDefaults: new Map<number, number>([[NC, READY]]),
    cycles: new Map<number, MotionData>([[key(NC, READY), md([A.READY, 30])], [key(NC, RUN), md([A.RUN, 30])]]),
    modifiers: new Map(),
    links: new Map<number, Map<number, MotionData>>([
      [key(NC, READY), new Map<number, MotionData>([[RUN, md([A.START_A, 30], [A.START_B, 40])], [WAVE, md([A.WAVE, 30])]])],
      [key(NC, RUN), new Map<number, MotionData>([[READY, md([A.STOP, 30])]])],
    ]),
  } as unknown as MotionTable;
}
function makeMM(): MotionManager {
  const mm = new MotionManager({ getFileData: () => null } as never);
  mm.setMotionTable(syntheticTable());
  const cache = (mm as unknown as { animationCache: Map<number, Animation> }).animationCache;
  for (const id of Object.values(A)) cache.set(id, anim(id, FRAMES[id]));
  expect(mm.setStanceFromId(NC)).toBe(true);
  return mm;
}

const inputOf = (o: Partial<Record<string, boolean>> = {}) => ({
  isJumpHeld: false, isMovingForward: false, isMovingBackward: false, isStrafingLeft: false,
  isStrafingRight: false, isTurningLeft: false, isTurningRight: false, isRunning: true, ...o,
}) as never;

/** What a keyboard-driven run through the real controller and the local step produced. */
interface Run { nodes: string[]; y: number; playbackSpeed: number; at: Map<number, number> }
type KeyEvent = { ms: number; down: boolean };

/**
 * The player stepped as main.ts steps it, at 120 Hz: CharacterAnimController.update from the held
 * key, then localSequenceStep through the manager. `nodes` is the distinct animation ids the player
 * plays from the first key on; `at` the distance walked at each requested time (ms).
 */
function drive(mm: MotionManager, runRate: number, events: KeyEvent[], endMs: number, sampleMs: number[] = []): Run {
  const ctl = new CharacterAnimController(mm);
  ctl.runRate = runRate;
  const body = { motionManager: mm, update: (dt: number, m?: never) => mm.update(dt, m) };
  const dt = 1 / 120;
  let forward = false, y = 0, t = 0, ei = 0;
  const nodes: string[] = [];
  const at = new Map<number, number>();
  const sorted = [...events].sort((a, b) => a.ms - b.ms);
  const samples = [...sampleMs].sort((a, b) => a - b);
  let si = 0;
  const step = () => {
    ctl.update(dt, inputOf({ isMovingForward: forward }), t);
    const r = localSequenceStep(body as never, dt, {} as never, 1);
    y += r ? r.y : 0;
  };
  // Settled in Ready first (3 s), as the audit harness did.
  for (; t < 3; t += dt) step();
  t = 0;
  let prev = '';
  const note = () => {
    const a = mm.animationPlayer.currentAnimation;
    const id = a ? hex(a.id) : 'none';
    if (id !== prev) { if (t > 0 || ei > 0) nodes.push(id); prev = id; }
  };
  prev = mm.animationPlayer.currentAnimation ? hex(mm.animationPlayer.currentAnimation.id) : 'none';
  y = 0;
  while (t * 1000 < endMs - 1e-6) {
    const ms = t * 1000;
    while (ei < sorted.length && ms >= sorted[ei].ms - 1e-6) { forward = sorted[ei].down; ei++; }
    while (si < samples.length && ms >= samples[si] - 1e-6) { at.set(samples[si], y); si++; }
    step();
    t += dt;
    note();
  }
  for (; si < samples.length; si++) at.set(samples[si], y);
  return { nodes, y, playbackSpeed: mm.animationPlayer.playbackSpeed, at };
}

/** `drive` notes an animation id when it changes, so two equal ids in a row are one entry: the expected lists are collapsed the same way. */
const seq = (...ids: string[]): string[] => ids.filter((id, i) => id !== ids[i - 1]);
const press = (ms: number): KeyEvent => ({ ms, down: true });
const release = (ms: number): KeyEvent => ({ ms, down: false });
const RR = 1.63;

describe('MOVE.link-truncation - MotionManager, synthetic table', () => {
  // Start link = 0.433 s at speed 1, 0.266 s at the 1.63 run rate; the stop link 0.2 s, 0.123 s.
  it('press 0 / release 100 / press 180 ms (inside the start link): start link then the run cycle, no stop, no second start', () => {
    const r = drive(makeMM(), RR, [press(0), release(100), press(180)], 1500);
    expect(r.nodes).toEqual([hex(A.START_A), hex(A.START_B), hex(A.RUN)]);
  });

  it('the body keeps moving: the distance walked equals a continuous hold from the first press', () => {
    const tapped = drive(makeMM(), RR, [press(0), release(100), press(180)], 1500, [500, 1000, 1500]);
    const held = drive(makeMM(), RR, [press(0)], 1500, [500, 1000, 1500]);
    expect(held.nodes).toEqual([hex(A.START_A), hex(A.START_B), hex(A.RUN)]);
    for (const ms of [500, 1000, 1500]) expect(tapped.at.get(ms)!, `y at ${ms} ms`).toBeCloseTo(held.at.get(ms)!, 2);
    expect(held.y).toBeGreaterThan(1);
  });

  it('control: the second press after the start link ended (during the stop link) still plays stop + start', () => {
    // Start link ends at 266 ms; the release at 100 ms queued the stop behind it (266..389); press at 300.
    const r = drive(makeMM(), RR, [press(0), release(100), press(300)], 2000);
    expect(r.nodes).toEqual([hex(A.START_A), hex(A.START_B), hex(A.STOP), hex(A.START_A), hex(A.START_B), hex(A.RUN)]);
  });

  it('control: pressed again only after the stop link finished, a plain new start (the stop has played)', () => {
    const r = drive(makeMM(), RR, [press(0), release(100), press(500)], 2000);
    expect(r.nodes).toEqual([hex(A.START_A), hex(A.START_B), hex(A.STOP), hex(A.READY), hex(A.START_A), hex(A.START_B), hex(A.RUN)]);
  });

  it('several taps inside the start link still collapse to one start link', () => {
    const r = drive(makeMM(), RR, [press(0), release(40), press(80), release(120), press(160)], 1500);
    expect(r.nodes).toEqual([hex(A.START_A), hex(A.START_B), hex(A.RUN)]);
  });

  it('a release alone (no second press) still plays its stop link after the start link', () => {
    const r = drive(makeMM(), RR, [press(0), release(100)], 1500);
    expect(r.nodes).toEqual([hex(A.START_A), hex(A.START_B), hex(A.STOP), hex(A.READY)]);
  });

  it('retail keeps the first press\'s links and the last press\'s cycle: the run cycle plays at the new speed', () => {
    const mm = makeMM();
    mm.setForwardMotion(key(NC, RUN), 1.0);
    expect(mm.animationPlayer.currentAnimation?.id).toBe(A.START_A);
    mm.update(0.05);
    mm.setForwardMotion(key(NC, READY), 1.0);
    mm.setForwardMotion(key(NC, RUN), 2.0);
    expect(mm.motionsPending).toBe(true);
    // The links played at the first press's speed 1.0 ...
    expect(mm.animationPlayer.playbackSpeed).toBe(1.0);
    const seen: string[] = [];
    let speedAtCycle = 0;
    for (let i = 0; i < 240; i++) {
      mm.update(1 / 120);
      const id = hex(mm.animationPlayer.currentAnimation?.id ?? 0);
      if (seen[seen.length - 1] !== id) seen.push(id);
      if (mm.animationPlayer.currentAnimation?.id === A.RUN) speedAtCycle = mm.animationPlayer.playbackSpeed;
    }
    expect(seen).toEqual([hex(A.START_A), hex(A.START_B), hex(A.RUN)]);
    // ... and the cycle at the last press's 2.0 (substate_mod).
    expect(speedAtCycle).toBe(2.0);
    expect(mm.stance).toBe(key(NC, RUN));
  });

  it('an action between the presses blocks the collapse: nothing is dropped, every link plays', () => {
    const mm = makeMM();
    mm.setForwardMotion(key(NC, RUN), 1.0);
    mm.update(0.05);
    mm.queueAction(key(NC, WAVE), 1.0);
    mm.setForwardMotion(key(NC, READY), 1.0);
    mm.setForwardMotion(key(NC, RUN), 1.0);
    const seen: string[] = [];
    for (let i = 0; i < 600; i++) {
      mm.update(1 / 120);
      const id = hex(mm.animationPlayer.currentAnimation?.id ?? 0);
      if (seen[seen.length - 1] !== id) seen.push(id);
    }
    // remove_redundant_links @ 0051bf20 stops at the action (nodes outstanding, class bit 0x10000000) and drops
    // nothing. The chain, in order: Run's start link; the wave from Run goes through the style default (Run -> Ready
    // stop, Ready -> Wave, Ready -> Run start); then the queued Ready (stop) and the second Run (start), then the cycle.
    expect(seen).toEqual(seq(
      hex(A.START_A), hex(A.START_B), hex(A.STOP), hex(A.WAVE), hex(A.START_A), hex(A.START_B),
      hex(A.STOP), hex(A.START_A), hex(A.START_B), hex(A.RUN),
    ));
  });

  it('the first press queued behind an action: the collapse keeps that queued entry and drops the rest of the queue', () => {
    const mm = makeMM();
    mm.queueAction(key(NC, WAVE), 1.0);
    mm.setForwardMotion(key(NC, RUN), 1.0);
    mm.setForwardMotion(key(NC, READY), 1.0);
    mm.setForwardMotion(key(NC, RUN), 2.0);
    // Run kept behind the wave (cycle speed 2.0); Ready and the second Run dropped.
    const seen: string[] = [];
    let speedAtCycle = 0;
    for (let i = 0; i < 600; i++) {
      mm.update(1 / 120);
      const id = hex(mm.animationPlayer.currentAnimation?.id ?? 0);
      if (seen[seen.length - 1] !== id) seen.push(id);
      if (mm.animationPlayer.currentAnimation?.id === A.RUN) speedAtCycle = mm.animationPlayer.playbackSpeed;
    }
    expect(seen.slice(-3)).toEqual([hex(A.START_A), hex(A.START_B), hex(A.RUN)]);
    expect(seen).not.toContain(hex(A.STOP));
    expect(speedAtCycle).toBe(2.0);
  });

  it('a same-substate speed change inside the start link is not a collapse and keeps changing the cycle speed (no regression)', () => {
    const mm = makeMM();
    mm.setForwardMotion(key(NC, RUN), 1.0);
    mm.update(0.05);
    mm.setForwardMotion(key(NC, RUN), 1.5);
    const seen: string[] = [];
    let speedAtCycle = 0;
    for (let i = 0; i < 240; i++) {
      mm.update(1 / 120);
      const id = hex(mm.animationPlayer.currentAnimation?.id ?? 0);
      if (seen[seen.length - 1] !== id) seen.push(id);
      if (mm.animationPlayer.currentAnimation?.id === A.RUN) speedAtCycle = mm.animationPlayer.playbackSpeed;
    }
    expect(seen).toEqual([hex(A.START_A), hex(A.START_B), hex(A.RUN)]);
    expect(speedAtCycle).toBe(1.5);
  });
});

// ---------------------------------------------------------------------------
// 3. The real human motion table (needs client_portal.dat).
// ---------------------------------------------------------------------------
const haveDat = existsSync(DAT_PATHS.portal);
const HUMAN_MOTION_TABLE = 0x09000001;

describe.skipIf(!haveDat)('MOVE.link-truncation - the human motion table, bow and NonCombat at run rate 1.63', () => {
  function realMM(style: number): { mm: MotionManager; table: MotionTable } {
    const mm = new MotionManager(openDat(DAT_PATHS.portal) as never);
    const table = mm.loadMotionTable(HUMAN_MOTION_TABLE)!;
    mm.setDefaultStance(1.0);
    const c = new CharacterAnimController(mm);
    c.setStance(NC);
    c.setStance(style);
    return { mm, table };
  }
  /** The animation ids of Ready -> RunForward in `style`, from the table (the start link), and the Run cycle's. */
  function startLinkIds(table: MotionTable, style: number): { start: string[]; stop: string[]; cycle: string } {
    const find = (from: number, to: number) => {
      const bucket = table.links.get(key(style, from));
      for (const [k, v] of bucket ?? []) if ((k & 0xffff) === (to & 0xffff)) return v;
      return undefined;
    };
    const ids = (m?: MotionData) => (m ? m.anims.map((a) => hex(a.animId)) : []);
    return { start: ids(find(READY, RUN)), stop: ids(find(RUN, READY)), cycle: hex(table.cycles.get(key(style, RUN))!.anims[0].animId) };
  }
  /** name, style, the ms the start link lasts at run rate 1.63 (the audit's table: bow 300, NonCombat 225). */
  const cases: [string, number, number][] = [['bow', BOW, 300], ['NonCombat', NC, 225]];

  for (const [name, style, startMs] of cases) {
    it(`${name}: press 0 / release 100 / press 180 ms collapses to start link -> run cycle and covers the continuous-hold distance`, () => {
      const { mm, table } = realMM(style);
      const ids = startLinkIds(table, style);
      // The start link must outlast the 180 ms re-press for the case to be the one under test.
      expect(startMs).toBeGreaterThan(180);
      const tapped = drive(mm, RR, [press(0), release(100), press(180)], 2000, [1000, 2000]);
      const held = drive(realMM(style).mm, RR, [press(0)], 2000, [1000, 2000]);
      expect(tapped.nodes).toEqual([...ids.start, ids.cycle]);
      expect(held.nodes).toEqual([...ids.start, ids.cycle]);
      expect(ids.stop.length).toBeGreaterThan(0);
      for (const ms of [1000, 2000]) expect(tapped.at.get(ms)!, `${name} y at ${ms} ms`).toBeCloseTo(held.at.get(ms)!, 1);
      // Measured here at 120 Hz without the collapse: 9.01 m (bow) / 10.05 m (NonCombat) at 2 s; held, 12.00 / 12.37.
      // (The movement audit's own harness quoted 9.01 / 10.18 and 12.13 / 12.50: a different driver, a few cm to 0.13 m apart.)
      expect(tapped.at.get(2000)!).toBeGreaterThan(name === 'bow' ? 11.5 : 12.0);
    });

    it(`${name}: control - the second press after the start link ended (press at ${startMs + 60} ms) still plays stop + start`, () => {
      const { mm, table } = realMM(style);
      const ids = startLinkIds(table, style);
      const r = drive(mm, RR, [press(0), release(100), press(startMs + 60)], 2500);
      // start link (both nodes), the stop link, the start link again, then the run cycle.
      expect(r.nodes).toEqual(seq(...ids.start, ...ids.stop, ...ids.start, ids.cycle));
    });
  }

  it('bow: the start link is the table\'s two nodes, 0x300045e then 0x3000005 (the audit\'s dat dump), and the collapse keeps both', () => {
    const { mm, table } = realMM(BOW);
    const ids = startLinkIds(table, BOW);
    expect(ids.start).toEqual(['300045e', '3000005']);
    expect(ids.cycle).toBe('3000002');
    const r = drive(mm, RR, [press(0), release(100), press(180)], 1500);
    expect(r.nodes).toEqual(['300045e', '3000005', '3000002']);
  });
});
