/**
 * `tunnelViewAt(snapshot, now)`: what a drawer without the state machine (a worker while the main thread is blocked) shows. For every pass of three real
 * runs of `TeleportAnimation` - an arrival, an arrival at the 0.3 s floor and a logoff - and for any time after the snapshot, it gives the roll and the
 * view-distance ratio that one `update` at that time would give, without ever moving to another state.
 */
import { describe, expect, it } from 'vitest';
import { resolveLensInto, type ResolvedLens } from '../packages/acgl2/src/world/Viewports.js';
import {
  TELEPORT_ANIM_CONTINUE_FLOOR_TIME, TRANSITION_VIEW_PLANE_DISTANCE, TeleportAnimState as S, TeleportAnimation, tunnelViewAt, type TunnelViewSnapshot,
} from '../packages/renderer/src/effects/PortalSpaceModel.js';

const FRAME = 1 / 60;
/** How long a normal arrival's hold lasts after the server's end (longer than the 0.3 s floor). */
const HOLD_S = 1.2;
const LATER = [0, 0.001, 0.016, 0.1, 0.299999, 0.3, 0.6, 0.999999, 1, 1.000001, 1.8, 2, 5, 12, 29.9, 40];

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}

/** A copy of the machine as it stands, to ask what one pass at a later time would give (its own random source: the run's is not consumed). */
function copyOf(a: TeleportAnimation): TeleportAnimation {
  const c = Object.assign(Object.create(TeleportAnimation.prototype) as TeleportAnimation, a);
  (c as unknown as { rand: () => number }).rand = () => 0.5;
  return c;
}

interface Run { arrival: 'normal' | 'floor' | 'logoff'; fov: number }
interface Seen { states: Set<S>; releaseAfter: number; segments: number; rolls: Set<number>; laterChecks: number }

function run({ arrival, fov }: Run): Seen {
  const anim = new TeleportAnimation(seeded(7));
  const seen: Seen = { states: new Set(), releaseAfter: NaN, segments: 0, rolls: new Set(), laterChecks: 0 };
  let now = 100;
  anim.begin(arrival === 'logoff' ? S.WorldFadeOut : S.Tunnel, now);
  // the server's arrival: before the tunnel's first pass (the floor), or after some seconds of tunnel; a normal arrival then holds for the GPU warm and the ring
  const endAt = arrival === 'floor' ? now : arrival === 'normal' ? now + 2.5 : now + 3.5;
  let ended = false, endedAt = NaN;
  for (let i = 0; i < 60 * 30 && anim.state !== S.Off; i++) {
    if (!ended && now >= endAt) { anim.end(now); ended = true; endedAt = now; }
    const hold = arrival === 'normal' && ended && now < endedAt + HOLD_S;
    const before = anim.snapshot(fov);
    const stateBefore = anim.state;
    seen.states.add(stateBefore);
    const f = anim.update(now, Math.floor(now * 40) % 120, hold, arrival === 'logoff');
    if (f.postNotice) seen.segments++;
    if (stateBefore === S.TunnelContinue && anim.state === S.TunnelFadeOut) seen.releaseAfter = now - endedAt;

    // this pass, from the snapshot taken before it
    const at = tunnelViewAt(before, now);
    expect(at.gameFovDeg).toBe(fov);
    if (stateBefore >= S.TunnelFadeIn && stateBefore <= S.TunnelFadeOut) { expect(at.rollDeg, `roll, state ${stateBefore} at ${now}`).toBe(f.rollDeg); seen.rolls.add(f.rollDeg); }
    if (!f.finished) expect(at.viewDistanceRatio, `ratio, state ${stateBefore} at ${now}`).toBe(f.viewDistanceRatio);

    // any later time, from the snapshot taken after it
    if (anim.state >= S.TunnelFadeIn && anim.state <= S.TunnelFadeOut && i % 7 === 0) {
      const snap = anim.snapshot(fov);
      const frozen = JSON.stringify(snap);
      const times = [...LATER.map((dt) => now + dt), snap.transitionStart + 1, snap.rotStart + snap.rotDuration].filter((t) => t >= now);
      for (const t of times) {
        const later = copyOf(anim).update(t, 0, true, arrival === 'logoff');
        const got = tunnelViewAt(snap, t);
        expect(got.rollDeg, `roll, state ${snap.state} at +${t - now}`).toBe(later.rollDeg);
        expect(got.viewDistanceRatio, `ratio, state ${snap.state} at +${t - now}`).toBe(later.viewDistanceRatio);
        seen.laterChecks++;
      }
      expect(JSON.stringify(snap), 'the snapshot is not changed').toBe(frozen);
      expect(anim.state, 'reading the snapshot moves nothing').toBe(snap.state);
    }
    now += FRAME;
  }
  expect(anim.state).toBe(S.Off);
  return seen;
}

describe('tunnelViewAt equals update() at every state and boundary, with a changed field of view', () => {
  for (const arrival of ['normal', 'floor', 'logoff'] as const) {
    it(arrival, () => {
      const seen = run({ arrival, fov: 110 });
      const want = arrival === 'logoff' ? [S.WorldFadeOut, S.TunnelFadeIn, S.Tunnel, S.TunnelContinue, S.TunnelFadeOut, S.WorldFadeIn]
        : arrival === 'floor' ? [S.TunnelContinue, S.TunnelFadeOut, S.WorldFadeIn] : [S.Tunnel, S.TunnelContinue, S.TunnelFadeOut, S.WorldFadeIn];
      for (const s of want) expect(seen.states.has(s), `state ${s} seen`).toBe(true);
      // the fixture moves: rolls differ, segments are crossed, later times were asked
      expect(seen.rolls.size).toBeGreaterThan(10);
      expect(seen.laterChecks).toBeGreaterThan(50);
      if (arrival === 'logoff') expect(seen.releaseAfter).toBeGreaterThanOrEqual(2);
      else if (arrival === 'normal') { expect(Math.abs(seen.releaseAfter - HOLD_S)).toBeLessThan(FRAME + 1e-6); expect(seen.segments).toBeGreaterThan(1); }
      else expect(Math.abs(seen.releaseAfter - TELEPORT_ANIM_CONTINUE_FLOOR_TIME)).toBeLessThan(FRAME + 1e-6);
    });
  }
});

describe('the limits of a snapshot carried forward', () => {
  const anim = new TeleportAnimation(seeded(3));
  anim.begin(S.WorldFadeOut, 50);
  const at = (state: S): TunnelViewSnapshot => ({ ...anim.snapshot(), state, transitionStart: 50, rotStart: 50, rotDuration: 1.2, rotStartAngle: 10, rotEndAngle: 250 });

  it('the roll rests at the end of its segment in every state', () => {
    for (const s of [S.TunnelFadeIn, S.Tunnel, S.TunnelContinue, S.TunnelFadeOut]) {
      expect(tunnelViewAt(at(s), 50.6).rollDeg).toBeGreaterThan(10);
      expect(tunnelViewAt(at(s), 50.6).rollDeg).toBeLessThan(250);
      for (const t of [51.2, 52, 500]) expect(tunnelViewAt(at(s), t).rollDeg).toBe(250);
    }
  });

  it('TunnelFadeIn ends at the game\'s own view, Tunnel and TunnelContinue have no fade, TunnelFadeOut stays fully zoomed', () => {
    for (const t of [51, 60, 500]) {
      expect(tunnelViewAt(at(S.TunnelFadeIn), t).viewDistanceRatio).toBeCloseTo(1, 12);
      expect(tunnelViewAt(at(S.Tunnel), t).viewDistanceRatio).toBeNull();
      expect(tunnelViewAt(at(S.TunnelContinue), t).viewDistanceRatio).toBeNull();
      expect(tunnelViewAt(at(S.TunnelFadeOut), t).viewDistanceRatio).toBeCloseTo(1 / TRANSITION_VIEW_PLANE_DISTANCE, 6);
    }
  });

  it('the field of view preference goes with the snapshot, and it changes the lens', () => {
    const lens = (fov: number | undefined): number => {
      const v = tunnelViewAt({ ...at(S.TunnelFadeOut), gameFovDeg: fov }, 50.5);
      return resolveLensInto({ fovDeg: 0, near: 0 } as ResolvedLens, { kind: 'smartbox', gameFovDeg: v.gameFovDeg, viewDistanceRatio: v.viewDistanceRatio }, 16 / 9).fovDeg;
    };
    expect(anim.snapshot().gameFovDeg).toBeUndefined();
    expect(anim.snapshot(120).gameFovDeg).toBe(120);
    expect(lens(undefined)).toBe(lens(90));
    expect(lens(120)).toBeGreaterThan(lens(90) + 1);
  });
});
