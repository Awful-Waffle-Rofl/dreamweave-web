/**
 * DreamWeave game files: the slow-mega policy (files/mirrorPolicy.ts) on a fake clock. Pure: numbers in, a decision out.
 * Rule under test: probe after mega is below half of the nominal archive.org rate at three checks in a row; switch when
 * the probe is at least twice mega's rate AND archive.org is predicted to finish in under 0.8x mega's time.
 */
import { describe, expect, it } from 'vitest';
import { MIB, MirrorPolicy, type MirrorDecision, type MirrorPolicyInput } from '../packages/renderer/src/dreamweave/files/mirrorPolicy.js';
import type { AcquisitionStatus } from '../packages/renderer/src/dreamweave/files/types.js';

interface Sim {
  /** mega's rate in bytes/s at second t. */
  rate: (t: number) => number;
  seconds?: number;
  status?: (t: number) => AcquisitionStatus;
  throttled?: (t: number) => boolean;
  remaining?: number;
  archiveBytes?: number;
}

/** Feed once a second; returns every decision with its second, plus the policy and the byte count when it stopped. */
function simulate(policy: MirrorPolicy, s: Sim, stopAtProbe = false) {
  const out: Array<{ t: number; d: MirrorDecision }> = [];
  let bytes = 0;
  for (let t = 0; t <= (s.seconds ?? 120); t++) {
    const status = s.status?.(t) ?? 'downloading';
    if (status === 'downloading') bytes += s.rate(t);
    const input: MirrorPolicyInput = {
      t: t * 1000, megaNetworkBytes: bytes, status, remainingMegaBytes: s.remaining ?? 400 * MIB, archiveBytesToStream: s.archiveBytes ?? 400 * MIB,
      throttled: s.throttled?.(t) ?? false,
    };
    const d = policy.feed(input);
    out.push({ t, d });
    if (stopAtProbe && d === 'probe') return { out, bytes, t, input };
  }
  return { out, bytes, t: s.seconds ?? 120, input: null };
}
const probes = (out: Array<{ d: MirrorDecision }>) => out.filter((o) => o.d === 'probe').length;

describe('MirrorPolicy: when to probe', () => {
  it('never probes while mega runs at a healthy rate', () => {
    expect(probes(simulate(new MirrorPolicy(), { rate: () => 26 * MIB }).out)).toBe(0);
  });

  it('a 20 s dip then recovery does not probe (the slow checks must be three in a row)', () => {
    const r = simulate(new MirrorPolicy(), { rate: (t) => (t >= 20 && t < 40 ? 1 * MIB : 30 * MIB) });
    expect(probes(r.out)).toBe(0);
  });

  it('60 s below the threshold probes exactly once, about 45 s after the first byte, and never again', () => {
    const r = simulate(new MirrorPolicy(), { rate: () => 2 * MIB, seconds: 200 });
    expect(probes(r.out)).toBe(1);
    const at = r.out.find((o) => o.d === 'probe')!.t;
    expect(at).toBeGreaterThanOrEqual(40);
    expect(at).toBeLessThanOrEqual(60);
  });

  it('a mega rate just above half of nominal never probes', () => {
    expect(probes(simulate(new MirrorPolicy(), { rate: () => 9 * MIB, seconds: 300 }).out)).toBe(0);
  });

  it('nothing to stream or nothing left to fetch: no probe (there is nothing to gain)', () => {
    expect(probes(simulate(new MirrorPolicy(), { rate: () => 1 * MIB, seconds: 200, archiveBytes: 0 }).out)).toBe(0);
    expect(probes(simulate(new MirrorPolicy(), { rate: () => 1 * MIB, seconds: 200, remaining: 0 }).out)).toBe(0);
  });

  it('a player throttle disables it, however slow mega looks', () => {
    expect(probes(simulate(new MirrorPolicy(), { rate: () => 1 * MIB, seconds: 300, throttled: () => true }).out)).toBe(0);
  });

  it('a pause does not count as slowness, and paused time does not add up toward a probe', () => {
    const allPaused = simulate(new MirrorPolicy(), { rate: () => 1 * MIB, seconds: 300, status: (t) => (t > 0 ? 'paused' : 'downloading') });
    expect(probes(allPaused.out)).toBe(0);
    // 60 s of slow downloading broken by long pauses still needs 45 s of DOWNLOADING time: a 30 s pause moves the probe later by 30 s.
    const plain = simulate(new MirrorPolicy(), { rate: () => 2 * MIB, seconds: 300 }, true);
    const paused = simulate(new MirrorPolicy(), { rate: () => 2 * MIB, seconds: 300, status: (t) => (t >= 20 && t < 50 ? 'paused' : 'downloading') }, true);
    expect(paused.t - plain.t).toBeGreaterThanOrEqual(29);
  });

  it('a throttle that starts mid-way clears the slow streak', () => {
    const r = simulate(new MirrorPolicy(), { rate: () => 2 * MIB, seconds: 120, throttled: (t) => t >= 30 && t < 40 }, true);
    // the streak restarted at second 40, so no probe before 40 + 15 + 3 * 10
    expect(r.t).toBeGreaterThanOrEqual(80);
  });
});

describe('MirrorPolicy: after the probe', () => {
  /** Slow mega until the probe, then feed the measured archive.org rate. */
  function afterProbe(probeBps: number, o: { megaBps?: number; remaining?: number; archiveBytes?: number } = {}) {
    const policy = new MirrorPolicy();
    const r = simulate(policy, { rate: () => o.megaBps ?? 2 * MIB, seconds: 200, remaining: o.remaining, archiveBytes: o.archiveBytes }, true);
    expect(r.input).not.toBeNull();
    policy.resumeClock(r.t * 1000 + 8000);
    const decision = policy.feed({ ...r.input!, t: r.t * 1000 + 8000, probeBps });
    const later = policy.feed({ ...r.input!, t: r.t * 1000 + 9000 });
    return { decision, later };
  }

  it('a probe under twice mega stays, and stays for good (no second probe)', () => {
    const { decision, later } = afterProbe(3 * MIB);
    expect(decision).toBe('stay');
    expect(later).toBe('stay');
  });

  it('a failed probe (rate 0) stays', () => {
    expect(afterProbe(0).decision).toBe('stay');
  });

  it('at least twice mega but not predicted to finish in under 0.8x the time: stays (the cost guard)', () => {
    // mega 2 MiB/s with 100 MiB left = 50 s; archive 8 MiB/s but must re-read 2000 MiB = 250 s.
    expect(afterProbe(8 * MIB, { remaining: 100 * MIB, archiveBytes: 2000 * MIB }).decision).toBe('stay');
  });

  it('twice mega and clearly sooner: switches', () => {
    // mega 2 MiB/s with 300 MiB left = 150 s; archive 20 MiB/s over 400 MiB = 20 s.
    expect(afterProbe(20 * MIB, { remaining: 300 * MIB, archiveBytes: 400 * MIB }).decision).toBe('switch');
  });

  it('exactly the cost-guard edge does not switch (strictly under 0.8x)', () => {
    // mega 2 MiB/s, remaining 100 MiB = 50 s; 0.8 x 50 = 40 s; archive 10 MiB/s over 400 MiB = 40 s exactly.
    expect(afterProbe(10 * MIB, { remaining: 100 * MIB, archiveBytes: 400 * MIB }).decision).toBe('stay');
  });
});
