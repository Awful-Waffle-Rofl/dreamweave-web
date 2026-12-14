/**
 * The vsync-free acgl2 A/B (tools/acgl2-ab-uncapped.ts, tools/lib/acgl2-ab-lib.ts): the arm table, the rep order, the statistics, and the
 * page task run against a fake page (so what it sets, freezes and restores is asserted, not assumed). No browser.
 */
import { describe, expect, it } from 'vitest';
import {
  ARM_SPECS, DEFAULT_ARMS, LIVE_FRAME_MS, armOrder, budgetForModes, timeModesOf, armSpec, balancedReps, budgetSpent, chunkTaskJs, defaultBudgetMin, cellVerdict, verdictRun, formatTable, formatVerdictTable, parseToleranceMs, mean, pairedDelta, quantile, sampleSd, summarizeArms, tCritical95, validateArms, verdictFor,
  type ChunkOptions, type ChunkRecord,
} from '../tools/lib/acgl2-ab-lib.ts';

describe('arm table', () => {
  it('names every default arm once, with the stage arms stopping where their name says', () => {
    expect(new Set(DEFAULT_ARMS).size).toBe(DEFAULT_ARMS.length);
    for (const n of DEFAULT_ARMS) expect(ARM_SPECS.map((a) => a.name)).toContain(n);
    expect(armSpec('three')).toMatchObject({ on: false, stopAfter: 'none', noPorted: false });
    expect(armSpec('acgl2')).toMatchObject({ on: true, stopAfter: 'none', noPorted: false });
    expect(armSpec('sky')).toMatchObject({ on: true, stopAfter: 'sky' });
    expect(armSpec('opaque')).toMatchObject({ on: true, stopAfter: 'opaque' });
    expect(armSpec('main')).toMatchObject({ on: true, stopAfter: 'main', noPorted: false });
    // nop is `main` with nothing ported: that difference is the whole point of the arm.
    expect(armSpec('nop')).toMatchObject({ on: true, stopAfter: 'main', noPorted: true });
    // only the legacy arm switches the host-tax work back off
    expect(ARM_SPECS.filter((a) => a.legacy).map((a) => a.name)).toEqual(['acgl2-legacy']);
    expect(armSpec('acgl2-legacy')).toMatchObject({ on: true, stopAfter: 'none', noPorted: false });
    // only the no-watch arm turns the object feed's part-state memo off, and it is acgl2 with nothing else changed; every other arm leaves the memo on
    expect(ARM_SPECS.filter((a) => a.noWatch === true).map((a) => a.name)).toEqual(['acgl2-nowatch']);
    expect(armSpec('acgl2-nowatch')).toMatchObject({ on: true, stopAfter: 'none', noPorted: false, legacy: false });
    // only the exec arms change the executor's run-merging switches; every other arm restores what the host built the instance with
    expect(ARM_SPECS.filter((a) => a.exec !== 'default').map((a) => `${a.name}:${a.exec}`)).toEqual(['acgl2-exec:on', 'acgl2-noexec:off']);
    expect(chunkTaskJs('acgl2-exec', 2, 3)).toContain('exec = "on"');
    expect(chunkTaskJs('acgl2-noexec', 2, 3)).toContain('exec = "off"');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('exec = "default"');
    // the chunk puts the host's own executor switches back when it ends, so a later arm or tool never inherits an exec arm's
    expect(chunkTaskJs('acgl2-exec', 2, 3)).toContain('inst.setExecutorOptions(window.__acgl2ExecDefault)');
    expect(chunkTaskJs('acgl2-nowatch', 2, 3)).toContain('noWatch = true');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('noWatch = false');
    // the GPU-bisect arms (H5) are the only ones with a probe, and each sets exactly the probe it names; every other arm leaves it 'none'
    expect(ARM_SPECS.filter((a) => a.gpuProbe !== undefined).map((a) => `${a.name}:${a.gpuProbe}`)).toEqual(['opaque-discard:discard', 'opaque-scissor:scissor', 'acgl2-discard:discard']);
    expect(armSpec('opaque-discard')).toMatchObject({ on: true, stopAfter: 'opaque', noPorted: false, legacy: false });
    expect(chunkTaskJs('opaque-discard', 2, 3)).toContain('probe = "discard"');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('probe = "none"');
    expect(ARM_SPECS.filter((a) => a.dynFeed !== undefined).map((a) => [a.name, a.dynFeed])).toEqual([['acgl2-dynfeed', 1], ['acgl2-dynfeed2', 2]]);
    expect(chunkTaskJs('acgl2-dynfeed', 2, 3)).toContain('dynFeed = 1');
    expect(chunkTaskJs('acgl2-dynfeed2', 2, 3)).toContain('dynFeed = 2');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('dynFeed = 0');
    // H12: only the two listfix arms force the list fix; every other arm leaves the page's value (null) and restores it
    expect(ARM_SPECS.filter((x) => x.listFix !== undefined).map((x) => [x.name, x.listFix])).toEqual([['acgl2-listfix', true], ['acgl2-nolistfix', false]]);
    expect(chunkTaskJs('acgl2-listfix', 2, 3)).toContain('listFix = true');
    expect(chunkTaskJs('acgl2-nolistfix', 2, 3)).toContain('listFix = false');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('listFix = null');
    // M6: only the nofeedfx arm forces the wide-part draw; every other arm leaves the page's value (null) and restores it
    expect(ARM_SPECS.filter((x) => x.feedFx !== undefined).map((x) => [x.name, x.feedFx])).toEqual([['acgl2-nofeedfx', false]]);
    expect(chunkTaskJs('acgl2-nofeedfx', 2, 3)).toContain('feedFx = false');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('feedFx = null');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('__acgl2ListFixDefault');
    // M6: only `acgl2-nohorizon` sends the horizon ring back to three (knobs.horizon false); every other arm restores it on
    expect(ARM_SPECS.filter((a) => a.noHorizon === true).map((a) => a.name)).toEqual(['acgl2-nohorizon']);
    expect(chunkTaskJs('acgl2-nohorizon', 2, 3)).toContain('noHorizon = true');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('noHorizon = false');
    // the sky takeover arm (M6): acgl2 with the gradient and the pre-pass on three, nothing else changed
    expect(ARM_SPECS.filter((a) => a.sky === false).map((a) => a.name).sort()).toEqual(['acgl2-nosky', 'opaque', 'opaque-discard', 'opaque-scissor', 'sky']); // the arms that stop early never take the takeover
    expect(ARM_SPECS.filter((a) => a.sky === true).map((a) => a.name)).toEqual(['acgl2-sky']);
    expect(ARM_SPECS.filter((a) => a.shadow === true).map((a) => a.name)).toEqual(['acgl2-shadow']);
    expect(ARM_SPECS.filter((a) => a.shadow === false).map((a) => a.name)).toEqual(['acgl2-threeoff-noshadow']); // the M6 lightweight sun shadow arm (knobs.shadow)
    expect(chunkTaskJs('acgl2-shadow', 2, 3)).toContain('shadow = true');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('shadow = null'); // every other arm leaves the page's own value
    expect(chunkTaskJs('acgl2-nosky', 2, 3)).toContain('sky = false');
    expect(chunkTaskJs('acgl2-sky', 2, 3)).toContain('sky = true');
    // The sky arm also forces the three Enhanced layer ports on (a High session is taken by acgl2 whole only with all of them); no other arm does, and the page's own values come back.
    expect(ARM_SPECS.filter((a) => a.skyLayers === true).map((a) => a.name)).toEqual(['acgl2-sky']);
    expect(chunkTaskJs('acgl2-sky', 2, 3)).toContain('skyLayers = true');
    expect(chunkTaskJs('acgl2-nosky', 2, 3)).toContain('skyLayers = null'); // no layer opinion: the page's own (default on) values
    // The stage arms keep isolating their stage now that the layers default on: they force the three layer knobs OFF (false, not absent), and the page's values come back after.
    expect(ARM_SPECS.filter((a) => a.skyLayers === false).map((a) => a.name).sort()).toEqual(['opaque', 'opaque-discard', 'opaque-scissor', 'sky']);
    for (const n of ['sky', 'opaque', 'opaque-discard', 'opaque-scissor']) {
      const js = chunkTaskJs(n, 2, 3);
      expect(js).toContain('skyLayers = false');
      expect(js).toContain('kl.skyClouds = skyLayers; kl.skyDetail = skyLayers; kl.skyVeil = skyLayers;');
      expect(js).toContain('__acgl2SkyLayersDefault');
    }
    expect(chunkTaskJs('acgl2-sky', 2, 3)).toContain('__acgl2SkyLayersDefault');
    expect(chunkTaskJs('acgl2-sky', 2, 3)).not.toContain('`');
    // every other arm leaves the page's own value (the shipped default): it must not force the knob
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('sky = null');
    expect(chunkTaskJs('three', 2, 3)).toContain('sky = null');
    // H8/H14: only the no-quantum arm touches the 30 Hz knob (it forces it off); every other arm leaves the page value, which is ON by default
    expect(ARM_SPECS.filter((a) => a.animQuantum !== undefined).map((a) => `${a.name}:${a.animQuantum}`)).toEqual(['acgl2-noaq:false']);
    expect(ARM_SPECS.filter((a) => a.noPoseBlend === true).map((a) => a.name)).toEqual([]);
    expect(chunkTaskJs('acgl2-noaq', 2, 3)).toContain('aq = false, npb = false');
    for (const a of ['three', 'acgl2']) expect(chunkTaskJs(a, 2, 3)).toContain('aq = null, npb = false');
    expect(chunkTaskJs('acgl2', 2, 3, { liveTime: true, sample: true })).toContain('liveTime = true, sample = true');
    // only the no-particles arm keeps the world emitters on three (A4.4c); it is acgl2 with nothing else changed
    expect(ARM_SPECS.filter((x) => x.noParticles === true).map((x) => x.name)).toEqual(['acgl2-noparticles']);
    expect(armSpec('acgl2-noparticles')).toMatchObject({ on: true, stopAfter: 'none', noPorted: false, legacy: false });
    expect(chunkTaskJs('acgl2-noparticles', 2, 3)).toContain('noParticles = true');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('noParticles = false');
  });
  it('refuses an unknown arm', () => {
    expect(() => armSpec('bogus')).toThrow(/unknown arm 'bogus'/);
  });
});

describe('armOrder', () => {
  const arms = ['a', 'b', 'c', 'd', 'e', 'f'];
  it('runs every arm exactly once per rep', () => {
    for (let rep = 0; rep < 14; rep++) expect([...armOrder(rep, arms)].sort()).toEqual([...arms].sort());
  });
  it('is the Williams square (golden)', () => {
    expect(armOrder(0, arms)).toEqual(['a', 'b', 'f', 'c', 'e', 'd']);
    expect(armOrder(1, arms)).toEqual(['b', 'c', 'a', 'd', 'f', 'e']);
    expect(armOrder(5, arms)).toEqual(['f', 'a', 'e', 'b', 'd', 'c']);
    expect(armOrder(6, arms)).toEqual(armOrder(0, arms));
  });
  it('over n reps puts every arm in every position once and every arm after every other arm once (even n)', () => {
    for (const n of [2, 4, 6]) {
      const as = arms.slice(0, n);
      const pos = new Map<string, number[]>(as.map((a) => [a, new Array<number>(n).fill(0)]));
      const follows = new Map<string, number>();
      for (let rep = 0; rep < n; rep++) {
        const o = armOrder(rep, as);
        o.forEach((a, p) => { pos.get(a)![p]++; });
        for (let i = 1; i < n; i++) follows.set(`${o[i - 1]}>${o[i]}`, (follows.get(`${o[i - 1]}>${o[i]}`) ?? 0) + 1);
      }
      for (const c of pos.values()) expect(c).toEqual(new Array<number>(n).fill(1));
      expect(follows.size).toBe(n * (n - 1));
      expect([...follows.values()].every((v) => v === 1)).toBe(true);
    }
  });
  it('balances positions for an odd count over 2n reps and handles one arm', () => {
    const as = ['a', 'b', 'c'];
    const pos = new Map<string, number[]>(as.map((a) => [a, [0, 0, 0]]));
    for (let rep = 0; rep < 6; rep++) armOrder(rep, as).forEach((a, p) => { pos.get(a)![p]++; });
    for (const c of pos.values()) expect(c).toEqual([2, 2, 2]);
    expect(armOrder(3, ['solo'])).toEqual(['solo']);
  });
});

describe('balancedReps', () => {
  it('rounds the reps up to a whole Williams square: a multiple of the arm count (twice that for an odd count)', () => {
    expect(balancedReps(20, 6)).toBe(24);
    expect(balancedReps(24, 6)).toBe(24);
    expect(balancedReps(1, 6)).toBe(6);
    expect(balancedReps(5, 5)).toBe(10);
    expect(balancedReps(10, 5)).toBe(10);
    expect(balancedReps(11, 5)).toBe(20);
    expect(balancedReps(7, 1)).toBe(7);
    expect(balancedReps(0, 6)).toBe(6);
  });
  it('over the rounded count every arm sits in every position, and follows every other arm, equally often (the 20-rep default of the six arms did not)', () => {
    const tally = (as: string[], reps: number) => {
      const n = as.length;
      const pos = new Map<string, number[]>(as.map((a) => [a, new Array<number>(n).fill(0)]));
      const follows = new Map<string, number>();
      for (let rep = 0; rep < reps; rep++) {
        const o = armOrder(rep, as);
        o.forEach((a, p) => { pos.get(a)![p]++; });
        for (let i = 1; i < n; i++) follows.set(`${o[i - 1]}>${o[i]}`, (follows.get(`${o[i - 1]}>${o[i]}`) ?? 0) + 1);
      }
      return { pos: [...pos.values()].flat(), follows: [...follows.values()], pairs: follows.size };
    };
    for (const [n, asked] of [[6, 20], [6, 7], [4, 9], [5, 7], [3, 4]] as const) {
      const as = ['a', 'b', 'c', 'd', 'e', 'f'].slice(0, n);
      const t = tally(as, balancedReps(asked, n));
      expect(new Set(t.pos).size).toBe(1);
      expect(t.pairs).toBe(n * (n - 1));
      expect(new Set(t.follows).size).toBe(1);
    }
    // the unrounded 20 reps is NOT balanced: the check above can fail
    const bad = tally(['a', 'b', 'c', 'd', 'e', 'f'], 20);
    expect(new Set(bad.pos).size).toBeGreaterThan(1);
  });
});

describe('validateArms and the wall-clock budget', () => {
  it('accepts the known arms and refuses an unknown, repeated or empty list before any timed run', () => {
    expect(() => validateArms(DEFAULT_ARMS)).not.toThrow();
    expect(() => validateArms(['three', 'acgl2-legacy'])).not.toThrow();
    expect(() => validateArms(['three', 'acgl'])).toThrow(/unknown arm 'acgl'/);
    expect(() => validateArms(['three', 'three'])).toThrow(/named twice/);
    expect(() => validateArms([])).toThrow(/no arms/);
  });
  it('the default budget is 15 s per chunk, and the budget is spent exactly at its minute count', () => {
    expect(defaultBudgetMin(24, 6)).toBe(36);
    expect(budgetSpent(0, 36)).toBe(false);
    expect(budgetSpent(36 * 60_000 - 1, 36)).toBe(false);
    expect(budgetSpent(36 * 60_000, 36)).toBe(true);
  });
});

describe('statistics', () => {
  it('mean, quantile and sd on known values', () => {
    expect(mean([1, 2, 3, 4])).toBe(2.5);
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([10, 20], 0.95)).toBeCloseTo(19.5, 10);
    expect(sampleSd([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.138089935, 8);
    expect(Number.isNaN(mean([]))).toBe(true);
  });
  const chunks: ChunkRecord[] = [
    { rep: 0, arm: 'three', cpu: [4, 4], total: [8, 8] },
    { rep: 0, arm: 'acgl2', cpu: [5, 5], total: [9, 9] },
    { rep: 1, arm: 'acgl2', cpu: [1, 1], total: [5, 5] },
    { rep: 1, arm: 'three', cpu: [4, 4], total: [8, 8] },
    { rep: 2, arm: 'three', cpu: [6, 6], total: [10, 10] }, // no acgl2 chunk in this rep: skipped by the pairing
  ];
  it('pairs per rep, skips a rep missing an arm, and counts the reps the candidate won', () => {
    const p = pairedDelta(chunks, 'three', 'acgl2', 'total');
    expect(p.reps).toBe(2);
    expect(p.mean).toBe(-1); // +1 and -3: asymmetric on purpose, so a flipped sign cannot pass
    expect(p.bFaster).toBe(1);
    expect(p.sd).toBeCloseTo(Math.sqrt(8), 10);
    expect(pairedDelta(chunks, 'three', 'acgl2', 'cpu').mean).toBe(-1);
    expect(pairedDelta(chunks, 'acgl2', 'three', 'total').mean).toBe(1); // the other direction
  });
  it('pools frames per arm', () => {
    const s = summarizeArms(chunks);
    expect(s.find((r) => r.arm === 'three')).toMatchObject({ frames: 6, cpuMean: (4 + 4 + 4 + 4 + 6 + 6) / 6 });
    expect(s.find((r) => r.arm === 'acgl2')).toMatchObject({ frames: 4, totalMean: 7, cpuMean: 3 });
  });
  it('formats the table with the paired lines', () => {
    const t = formatTable(chunks);
    expect(t).toContain('| three | 6 |');
    expect(t).toContain('paired per rep (acgl2 - three) CPU+sync: mean -1.00 ms, sd 2.83, acgl2 faster in 1/2 reps');
  });
});

/** A fake page that records what the chunk task sets and sees on it. */
function fakePage(opts: { loopThrows?: boolean } = {}) {
  let t = 1000;
  const calls: string[] = [];
  const seenKnobs: Array<{ stop: string; nop: boolean; on: boolean; legacy: boolean; threeSky: boolean; threeOff: boolean }> = [];
  const seenTimes: number[] = [];
  const loopArgs: Array<number | undefined> = [];
  const seenRandoms: number[] = [];
  const perf: { now: () => number } = { now: () => (t += 3) };
  const knobs = { stopAfter: 'none', noPorted: false, keepShadowCasters: false, legacyPrepass: false, threeSky: false, threeOff: false, gpuProbe: 'none', particles: true };
  const anim = { quantum: true, blend: true };
  const seenQuantum: boolean[] = [];
  const acgl2 = { enabled: false, knobs, stats: { draws: 7 } };
  // the gfx effect api the shadow arms use: `shadows` is the page's value (on at High), `setCalls` records every write and its options
  const gfxState = { effects: { shadows: true, hemi: true }, setCalls: [] as Array<{ patch: Record<string, boolean>; opts: unknown }>, seenShadows: [] as boolean[] };
  const gfx = { get: () => ({ effects: { ...gfxState.effects } }), setEffects: (patch: Record<string, boolean>, opts: unknown) => { gfxState.setCalls.push({ patch: { ...patch }, opts }); Object.assign(gfxState.effects, patch); } };
  const cam = { position: { toArray: () => [1, 2, 3], fromArray: () => undefined }, quaternion: { toArray: () => [0, 0, 0, 1], fromArray: () => undefined }, scale: { toArray: () => [1, 1, 1], fromArray: () => undefined }, updateMatrixWorld: () => undefined };
  const sm: { camera: typeof cam; renderer: unknown; render?: () => void } = {
    camera: cam,
    render: () => { calls.push('render'); },
    renderer: {
      getContext: () => ({ finish: () => { calls.push('finish'); }, readPixels: () => { calls.push('readPixels'); }, RGBA: 1, UNSIGNED_BYTE: 2 }),
      info: { render: { calls: 5, triangles: 9 }, programs: [1, 2] },
    },
  };
  const win = {
    performance: perf,
    requestAnimationFrame: () => 99,
    __twin: {
      loop: (t?: number) => {
        calls.push('loop');
        loopArgs.push(t);
        seenKnobs.push({ stop: knobs.stopAfter, nop: knobs.noPorted, on: acgl2.enabled, legacy: knobs.keepShadowCasters && knobs.legacyPrepass, threeSky: knobs.threeSky, threeOff: knobs.threeOff });
        seenTimes.push(perf.now() - perf.now()); // a frozen clock reads the same twice
        seenRandoms.push(Math.random());
        seenQuantum.push(anim.quantum);
        gfxState.seenShadows.push(gfxState.effects.shadows);
        if (opts.loopThrows) throw new Error('loop boom');
      },
    },
    __ac: { sceneManager: sm, acgl2, gfx },
    acDebug: {
      setAcgl2: (on: boolean) => { acgl2.enabled = on; calls.push(`setAcgl2(${on})`); },
      setAnimQuantum: (on?: boolean) => { if (on !== undefined) anim.quantum = on; return anim.quantum; },
      setPoseBlend: (on?: boolean) => { if (on !== undefined) anim.blend = on; return anim.blend; },
    },
  };
  const origRandom = Math.random;
  const origNow = Date.now;
  const origPerfNow = perf.now;
  const run = (arm: string, warm: number, n: number, o: ChunkOptions = {}): { out: Record<string, unknown> | null; error: unknown } => {
    const js = chunkTaskJs(arm, warm, n, o);
    try {
      return { out: new Function('window', `return ${js}`)(win) as Record<string, unknown>, error: null };
    } catch (error) { return { out: null, error }; }
  };
  return { win, run, gfxState, anim, seenQuantum, loopArgs, perf, knobs, acgl2, calls, seenKnobs, seenTimes, seenRandoms, restored: () => Math.random === origRandom && Date.now === origNow && perf.now === origPerfNow };
}

describe('time modes', () => {
  it('--time names the rep sets to run, and the wall-clock ceiling scales with how many', () => {
    expect(timeModesOf('frozen')).toEqual([false]);
    expect(timeModesOf('live')).toEqual([true]);
    expect(timeModesOf('both')).toEqual([false, true]);
    expect(timeModesOf('')).toBeNull();
    expect(timeModesOf('Live')).toBeNull();
    expect(budgetForModes(35, 1)).toBe(35);
    expect(budgetForModes(35, 2)).toBe(70);
    expect(budgetForModes(defaultBudgetMin(24, 4), 2)).toBe(2 * defaultBudgetMin(24, 4));
  });
});

describe('chunk page task (against a fake page)', () => {
  it('timedOnly (the CPU profile arm) returns after the timed frames: no pixel hash, no extra full-buffer reads, state restored; the default chunk still runs the proofs', () => {
    const plain = fakePage();
    const full = plain.run('acgl2', 1, 2);
    expect(full.error).toBeNull();
    expect(full.out).toHaveProperty('hash');
    const only = fakePage();
    const r = only.run('acgl2', 1, 2, { timedOnly: true });
    expect(r.error).toBeNull();
    expect(r.out).not.toHaveProperty('hash');
    expect(r.out).toHaveProperty('enabledSeen');
    expect((r.out as { cpu: number[] }).cpu).toHaveLength(2);
    // three frames' GPU syncs (1 warm + 2 timed), and none of the two full-buffer reads the pixel hash adds
    expect(only.calls.filter((c) => c === 'readPixels').length).toBe(3);
    expect(plain.calls.filter((c) => c === 'readPixels').length).toBeGreaterThan(3);
    expect(only.restored()).toBe(true);
  });
  it('frozen time hands the loop frame time 0 every frame and holds the clock; live time hands it a nonzero frame time that rises by one step per frame, across chunks, and moves the clock with it', () => {
    const f = fakePage();
    f.run('acgl2', 2, 3);
    expect(f.loopArgs).toEqual([0, 0, 0, 0, 0]);
    expect(f.seenTimes.every((x) => x === 0)).toBe(true);
    f.loopArgs.length = 0;
    const live = f.run('acgl2', 2, 3, { liveTime: true });
    expect(live.out).toMatchObject({ ok: true });
    const a = [...f.loopArgs] as number[]; // a copy: the array is emptied for the next chunk
    expect(a.length).toBe(5);
    expect(a.every((x) => x > 0)).toBe(true);
    for (let k = 1; k < a.length; k++) expect(a[k] - a[k - 1]).toBeCloseTo(LIVE_FRAME_MS, 9);
    // the next live chunk carries on from where this one ended (FrameClock never goes back), whatever the real clock says
    f.loopArgs.length = 0;
    f.run('acgl2', 1, 2, { liveTime: true });
    const b = [...f.loopArgs] as number[];
    expect(b[0]).toBeCloseTo(a[a.length - 1] + LIVE_FRAME_MS, 9);
    // a frozen chunk after a live one is frozen again, and the page clock and Date.now are the page's own once the chunk ends
    f.loopArgs.length = 0;
    f.run('acgl2', 1, 1);
    expect(f.loopArgs).toEqual([0, 0]);
    expect(f.restored()).toBe(true);
  });
  it('in live time the page clock the loop reads is the frame time it was handed', () => {
    const f = fakePage();
    const seen: number[] = [];
    const inner = f.win.__twin.loop;
    f.win.__twin.loop = (t?: number) => { inner(t); seen.push(f.perf.now() - (t as number)); };
    f.run('acgl2', 1, 3, { liveTime: true });
    expect(seen.length).toBe(4);
    expect(seen.every((d) => Math.abs(d) < 1e-9)).toBe(true);
  });
  it('is valid JS for every arm', () => {
    for (const a of ARM_SPECS) expect(() => new Function('window', `return ${chunkTaskJs(a.name, 2, 3)}`)).not.toThrow();
  });
  it('no chunk task carries a backtick, comments included (the task is a template literal)', () => {
    for (const a of ARM_SPECS) expect(chunkTaskJs(a.name, 2, 3)).not.toContain('`');
  });
  it('the threeoff arm: only it forces knobs.threeOff on for the loop, and the page value (off or on) is saved and put back; no other arm writes the knob', () => {
    expect(ARM_SPECS.filter((a) => a.threeOff === true).map((a) => a.name)).toEqual(['acgl2-threeoff', 'acgl2-threeoff-noshadow']);
    expect(armSpec('acgl2-threeoff-noshadow')).toMatchObject({ on: true, shadow: false, threeOff: true });
    expect(chunkTaskJs('acgl2-threeoff-noshadow', 2, 3)).toMatch(/\bshadow = false[^;]*\bthreeOff = true/);
    expect(armSpec('acgl2-threeoff')).toMatchObject({ on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default' });
    for (const pageValue of [false, true]) {
      const f = fakePage();
      f.knobs.threeOff = pageValue;
      const { out } = f.run('acgl2-threeoff', 2, 3);
      expect(out).toMatchObject({ ok: true, arm: 'acgl2-threeoff' });
      expect(f.seenKnobs.length).toBe(5);
      expect(f.seenKnobs.every((k) => k.threeOff === true && k.on)).toBe(true);
      expect(f.knobs.threeOff).toBe(pageValue);
      expect((f.win as unknown as { __acgl2ThreeOffDefault?: boolean }).__acgl2ThreeOffDefault).toBeUndefined();
      for (const arm of ['three', 'acgl2', 'acgl2-legacy']) {
        f.seenKnobs.length = 0;
        f.run(arm, 1, 1);
        expect(f.seenKnobs.every((k) => k.threeOff === pageValue)).toBe(true);
        expect(f.knobs.threeOff).toBe(pageValue);
      }
    }
  });
  it('a forced shadow knob (true or false) is put back to the page value null, not to false', () => {
    for (const arm of ['acgl2-shadow', 'acgl2-threeoff-noshadow']) {
      const f = fakePage();
      (f.knobs as { shadow?: boolean | null }).shadow = null; // the page's own value (the real handle carries null)
      f.run(arm, 1, 1);
      expect((f.knobs as { shadow?: boolean | null }).shadow, arm).toBeNull();
      expect((f.win as unknown as { __acgl2ShadowDefault?: unknown }).__acgl2ShadowDefault, arm).toBeUndefined();
    }
  });
  it('the shadow arms: only the two noshadow arms force the shadows effect off (persist false) for the loop and put the page value back; every other arm never writes it', () => {
    expect(ARM_SPECS.filter((a) => a.noShadow === true).map((a) => a.name)).toEqual(['three-noshadow', 'acgl2-noshadow']);
    expect(ARM_SPECS.filter((a) => a.keepCasters === true).map((a) => a.name)).toEqual(['acgl2-keepcasters']);
    expect(armSpec('three-noshadow')).toMatchObject({ on: false, stopAfter: 'none', noPorted: false, legacy: false });
    expect(armSpec('acgl2-noshadow')).toMatchObject({ on: true, stopAfter: 'none', noPorted: false, legacy: false });
    expect(armSpec('acgl2-keepcasters')).toMatchObject({ on: true, stopAfter: 'none', noPorted: false, legacy: false });
    for (const arm of ['three-noshadow', 'acgl2-noshadow']) {
      const f = fakePage();
      const { out } = f.run(arm, 2, 3);
      expect(out).toMatchObject({ ok: true, arm });
      expect(f.gfxState.seenShadows.every((v) => v === false)).toBe(true);
      expect(f.gfxState.seenShadows.length).toBe(5);
      expect(f.gfxState.setCalls).toEqual([{ patch: { shadows: false }, opts: { persist: false } }, { patch: { shadows: true }, opts: { persist: false } }]);
      expect(f.gfxState.effects).toEqual({ shadows: true, hemi: true });
    }
    // a page that had shadows off keeps them off
    const g = fakePage();
    g.gfxState.effects.shadows = false;
    g.run('acgl2-noshadow', 1, 1);
    expect(g.gfxState.effects.shadows).toBe(false);
    // and they are restored when the loop throws
    const t = fakePage({ loopThrows: true });
    expect(String(t.run('three-noshadow', 1, 1).error)).toContain('loop boom');
    expect(t.gfxState.effects.shadows).toBe(true);
    for (const arm of ['three', 'acgl2', 'acgl2-keepcasters', 'acgl2-legacy']) {
      const f = fakePage();
      f.run(arm, 1, 1);
      expect(f.gfxState.setCalls).toEqual([]);
      expect(f.gfxState.seenShadows.every((v) => v === true)).toBe(true);
    }
  });
  it('a throw while the chunk sets up (a failing setExecutorOptions) leaves the page shadows as they were', () => {
    const f = fakePage();
    (f.win.__ac.acgl2 as Record<string, unknown>).debugInstance = () => ({ executor: { options: { coalesce: false, multidraw: false } }, setExecutorOptions: () => { throw new Error('exec boom'); }, finishPrograms: () => undefined });
    const r = f.run('acgl2-noshadow', 1, 1);
    expect(String(r.error)).toContain('exec boom');
    expect(f.gfxState.effects.shadows).toBe(true);
    expect(f.gfxState.seenShadows).toEqual([]);
  });
  it('acgl2-keepcasters sets keepShadowCasters alone (not the legacy prepass or three sky), and the host knob is back at its default after', () => {
    const f = fakePage();
    const seen: Array<{ keep: boolean; prepass: boolean; sky: boolean }> = [];
    const inner = f.win.__twin.loop;
    f.win.__twin.loop = (t?: number) => { inner(t); seen.push({ keep: f.knobs.keepShadowCasters, prepass: f.knobs.legacyPrepass, sky: f.knobs.threeSky }); };
    const { out } = f.run('acgl2-keepcasters', 1, 2);
    expect(out).toMatchObject({ ok: true, on: true });
    expect(seen.length).toBe(3);
    expect(seen.every((k) => k.keep && !k.prepass && !k.sky)).toBe(true);
    expect(f.knobs).toEqual({ stopAfter: 'none', noPorted: false, keepShadowCasters: false, legacyPrepass: false, threeSky: false, gpuProbe: 'none', particles: true, horizon: true, threeOff: false });
    // the other acgl2 arms leave the casters out of three's maps
    const g = fakePage();
    const seen2: boolean[] = [];
    const inner2 = g.win.__twin.loop;
    g.win.__twin.loop = (t?: number) => { inner2(t); seen2.push(g.knobs.keepShadowCasters); };
    g.run('acgl2', 1, 2);
    expect(seen2.every((k) => k === false)).toBe(true);
  });
  it('runs warm + n frames, measures only n, sets the arm knobs for the loop and clears them after', () => {
    const f = fakePage();
    const { out } = f.run('nop', 4, 6);
    expect(out).toMatchObject({ ok: true, arm: 'nop', on: true, enabledSeen: true });
    expect((out!.cpu as number[]).length).toBe(6);
    expect((out!.total as number[]).length).toBe(6);
    expect(f.calls.filter((c) => c === 'loop').length).toBe(10);
    expect(f.calls.filter((c) => c === 'readPixels').length).toBe(13); // the GPU sync is real on every frame, plus two full-buffer reads (same, same2) of the frozen-state pixel hash
    expect(f.calls.filter((c) => c === 'render').length).toBe(3); // the hash re-renders without running the game loop again
    expect(out!.hash).toMatchObject({ skipOn: null, skipOff: null }); // no object knobs on this fake page: no skip comparison
    expect(f.seenKnobs.every((k) => k.stop === 'main' && k.nop && k.on && !k.legacy)).toBe(true);
    expect(f.knobs).toEqual({ stopAfter: 'none', noPorted: false, keepShadowCasters: false, legacyPrepass: false, threeSky: false, gpuProbe: 'none', particles: true, horizon: true, threeOff: false });
    expect(out!.stats).toEqual({ draws: 7 });
    expect(out!.info).toMatchObject({ calls: 5, triangles: 9, programs: 2 });
  });
  it('the no-quantum arm forces the 30 Hz pose off for the loop and puts the page value back after; every other arm leaves it alone', () => {
    const f = fakePage();
    f.anim.blend = true; f.anim.quantum = true; // the shipped default
    f.run('acgl2-noaq', 1, 2);
    expect(f.seenQuantum.every((q) => q === false) && f.seenQuantum.length > 0).toBe(true);
    expect(f.anim).toEqual({ quantum: true, blend: true });
    for (const arm of ['acgl2', 'three']) {
      const g = fakePage();
      g.anim.quantum = true;
      g.run(arm, 1, 2);
      expect(g.seenQuantum.every((q) => q === true) && g.seenQuantum.length > 0).toBe(true);
      const h = fakePage();
      h.anim.quantum = false; // a page loaded with ?animquantum=0: the plain arms run with it off, not forced on
      h.run(arm, 1, 2);
      expect(h.seenQuantum.every((q) => q === false) && h.seenQuantum.length > 0).toBe(true);
      expect(h.anim.quantum).toBe(false);
    }
  });
  it('the legacy arm sets both legacy knobs and the three-sky knob for the loop (the frame as it was before A4.5) and clears them after', () => {
    const f = fakePage();
    f.run('acgl2-legacy', 1, 2);
    expect(f.seenKnobs.every((k) => k.legacy && k.on && k.threeSky)).toBe(true);
    expect(f.knobs).toEqual({ stopAfter: 'none', noPorted: false, keepShadowCasters: false, legacyPrepass: false, threeSky: false, gpuProbe: 'none', particles: true, horizon: true, threeOff: false });
  });
  it('the three arm turns acgl2 off', () => {
    const f = fakePage();
    f.acgl2.enabled = true;
    const { out } = f.run('three', 1, 2);
    expect(out).toMatchObject({ on: false, enabledSeen: false });
    expect(f.calls).toContain('setAcgl2(false)');
  });
  it('freezes the clock and Math.random inside the loop, identically on every frame, and restores them', () => {
    const f = fakePage();
    f.run('acgl2', 1, 3);
    expect(f.seenTimes.every((d) => d === 0)).toBe(true);
    // the seeded stream restarts each frame: every frame's first draw is the same number
    expect(new Set(f.seenRandoms).size).toBe(1);
    expect(f.restored()).toBe(true);
    // the page clock is the real (advancing) one again
    expect(f.perf.now() - f.perf.now()).not.toBe(0);
  });
  it('restores everything when the loop throws', () => {
    const f = fakePage({ loopThrows: true });
    const r = f.run('main', 1, 1);
    expect(String(r.error)).toContain('loop boom');
    expect(f.knobs).toEqual({ stopAfter: 'none', noPorted: false, keepShadowCasters: false, legacyPrepass: false, threeSky: false, gpuProbe: 'none', particles: true, horizon: true, threeOff: false });
    expect(f.restored()).toBe(true);
    expect(String(f.win.__ac.sceneManager.render)).toContain('calls.push("render")'); // the page's own render is back
    expect(f.perf.now() - f.perf.now()).not.toBe(0);
  });
  it('reports a page without the game loop hook instead of throwing', () => {
    const f = fakePage();
    (f.win as unknown as { __twin: unknown }).__twin = undefined;
    expect(f.run('three', 1, 1).out).toEqual({ ok: false, why: 'no game loop hook' });
  });
});

/** Records for `three` and `acgl2` from per-rep deltas (acgl2 - three): the three arm sits at 5 ms CPU and 9 ms CPU+sync. */
function paired(cpuDeltas: number[], totalDeltas: number[]): ChunkRecord[] {
  const out: ChunkRecord[] = [];
  cpuDeltas.forEach((dc, rep) => {
    out.push({ rep, arm: 'three', cpu: [5, 5], total: [9, 9] });
    out.push({ rep, arm: 'acgl2', cpu: [5 + dc, 5 + dc], total: [9 + totalDeltas[rep], 9 + totalDeltas[rep]] });
  });
  return out;
}

describe('tCritical95', () => {
  it('is the one-sided 95% t table up to 30 df and the Cornish-Fisher expansion above, and NaN below 1', () => {
    expect(tCritical95(1)).toBe(6.3138);
    expect(tCritical95(7)).toBe(1.8946);
    expect(tCritical95(23)).toBe(1.7139);
    expect(tCritical95(30)).toBe(1.6973);
    expect(tCritical95(40)).toBeCloseTo(1.6839, 3); // published table value
    expect(tCritical95(120)).toBeCloseTo(1.6577, 3);
    expect(tCritical95(1e6)).toBeCloseTo(1.6449, 3);
    expect(Number.isNaN(tCritical95(0))).toBe(true);
  });
});

describe('verdictFor', () => {
  // 8 reps: deltas -1.0 -0.9 -1.1 -1.0 -0.8 -1.2 -1.0 -1.0 => mean -1, sd ~0.1195, upper95 = -1 + 1.8946 * sd / sqrt(8)
  const D = [-1.0, -0.9, -1.1, -1.0, -0.8, -1.2, -1.0, -1.0];
  const G = [-0.5, -0.4, -0.6, -0.5, -0.3, -0.7, -0.5, -0.5];
  it('computes the paired delta, sd, the t upper bound and k of n for both columns (golden values from the formula by hand)', () => {
    const v = verdictFor(paired(D, G), 'three', 'acgl2');
    const sd = Math.sqrt((0 + 0.01 + 0.01 + 0 + 0.04 + 0.04 + 0 + 0) / 7);
    expect(v.cpu.reps).toBe(8);
    expect(v.cpu.mean).toBeCloseTo(-1, 10);
    expect(v.cpu.sd).toBeCloseTo(sd, 10);
    expect(v.cpu.upper95).toBeCloseTo(-1 + 1.8946 * sd / Math.sqrt(8), 10);
    expect(v.cpu.bFaster).toBe(8);
    expect(v.cpu.needFaster).toBe(6); // ceil(0.75 * 8)
    expect(v.cpuGpu.mean).toBeCloseTo(-0.5, 10);
    expect(v.cpuGpu.upper95).toBeCloseTo(-0.5 + 1.8946 * sd / Math.sqrt(8), 10);
    expect(v.rule).toBe('cpu');
    expect(v.gpuToleranceMs).toBe(0.2);
  });
  it('passes a clearly faster candidate under both rules', () => {
    expect(verdictFor(paired(D, G), 'three', 'acgl2').pass).toBe(true);
    const both = verdictFor(paired(D, G), 'three', 'acgl2', { rule: 'cpuGpu' });
    expect(both.pass).toBe(true);
    expect(both.cpu.pass && both.cpuGpu.pass).toBe(true);
  });
  it('fails on the mean: a candidate that is slower on average (upper bound above 0) fails even when k passes', () => {
    // 6 of 8 reps faster by 0.1, 2 reps slower by 2: k = 6 meets ceil(0.75 * 8), but the mean is +0.425
    const c = [-0.1, -0.1, -0.1, -0.1, -0.1, -0.1, 2, 2];
    const v = verdictFor(paired(c, c), 'three', 'acgl2');
    expect(v.cpu.bFaster).toBe(6);
    expect(v.cpu.bFaster).toBeGreaterThanOrEqual(v.cpu.needFaster);
    expect(v.cpu.upper95).toBeGreaterThan(0);
    expect(v.cpu.pass).toBe(false);
    expect(v.pass).toBe(false);
  });
  it('fails on k of n: a faster mean with too few winning reps fails, and 6 of 8 is the line', () => {
    // 5 of 8 faster by 1, 3 slower by 0.05: mean about -0.6 and the upper bound below 0, but k = 5 < 6
    const c = [-1, -1, -1, -1, -1, 0.05, 0.05, 0.05];
    const v = verdictFor(paired(c, c), 'three', 'acgl2');
    expect(v.cpu.upper95).toBeLessThan(0);
    expect(v.cpu.bFaster).toBe(5);
    expect(v.cpu.pass).toBe(false);
    expect(v.pass).toBe(false);
    // one more winning rep (6 of 8) passes
    const c6 = [-1, -1, -1, -1, -1, -1, 0.05, 0.05];
    expect(verdictFor(paired(c6, c6), 'three', 'acgl2').cpu.pass).toBe(true);
  });
  it('k needed is exact where 0.75 * n is an integer (n = 20 needs 15, not 16)', () => {
    const c = Array.from({ length: 20 }, (_, i) => (i < 15 ? -1 : 0.01));
    const v = verdictFor(paired(c, c), 'three', 'acgl2');
    expect(v.cpu.needFaster).toBe(15);
    expect(v.cpu.pass).toBe(true);
  });
  it('fails on the GPU column only when the GPU rule is on: CPU faster, CPU+sync slower than the tolerance', () => {
    const slowGpu = D.map((d) => -d * 0.9); // +0.9 ms every rep on the CPU+sync column (sd 0.1 scale)
    const recs = paired(D, slowGpu);
    const cpuOnly = verdictFor(recs, 'three', 'acgl2');
    expect(cpuOnly.cpu.pass).toBe(true);
    expect(cpuOnly.cpuGpu.pass).toBe(false); // reported either way
    expect(cpuOnly.pass).toBe(true); // but not counted by default
    const withGpu = verdictFor(recs, 'three', 'acgl2', { rule: 'cpuGpu' });
    expect(withGpu.cpu.pass).toBe(true);
    expect(withGpu.cpuGpu.upper95).toBeGreaterThan(0.2);
    expect(withGpu.pass).toBe(false);
  });
  it('the GPU tolerance is a parameter and the bound is inclusive (exactly representable values: 8, 8.25, tolerance 0.25)', () => {
    const exact = (cpu: number, total: number): ChunkRecord[] => {
      const out: ChunkRecord[] = [];
      for (let rep = 0; rep < 4; rep++) { out.push({ rep, arm: 'three', cpu: [8, 8], total: [8, 8] }, { rep, arm: 'acgl2', cpu: [8 + cpu, 8 + cpu], total: [8 + total, 8 + total] }); }
      return out;
    };
    const at = verdictFor(exact(-1, 0.25), 'three', 'acgl2', { rule: 'cpuGpu', gpuToleranceMs: 0.25 });
    expect(at.cpuGpu.mean).toBe(0.25);
    expect(at.cpuGpu.sd).toBe(0);
    expect(at.cpuGpu.upper95).toBe(0.25); // exactly on the bound: passes only under <=
    expect(at.cpuGpu.pass).toBe(true);
    expect(verdictFor(exact(-1, 0.5), 'three', 'acgl2', { rule: 'cpuGpu', gpuToleranceMs: 0.25 }).cpuGpu.pass).toBe(false);
    expect(verdictFor(exact(-1, 0.25), 'three', 'acgl2', { rule: 'cpuGpu' }).cpuGpu.pass).toBe(false); // default 0.2 < 0.25
    expect(verdictFor(exact(-1, 0.125), 'three', 'acgl2', { rule: 'cpuGpu' }).cpuGpu.pass).toBe(true);
    // an upper bound of exactly 0 does not pass the CPU rule (here also because no rep is faster; a strict-vs-nonstrict `< 0` cannot be told apart by data, since a bound of exactly 0 with k met needs mean = -t*sd/sqrt(n))
    const zero = verdictFor(exact(0, 0), 'three', 'acgl2');
    expect(zero.cpu.upper95).toBe(0);
    expect(zero.cpu.pass).toBe(false);
  });
  it('needs ceil(fraction * n) winning reps, also where the float product lands just above an integer (0.55 * 100)', () => {
    expect(0.55 * 100).toBeGreaterThan(55); // the trap: 55.00000000000001
    const c = Array.from({ length: 100 }, (_, i) => (i < 55 ? -1 : 0.01));
    const v = verdictFor(paired(c, c), 'three', 'acgl2', { minFasterFraction: 0.55 });
    expect(v.cpu.needFaster).toBe(55);
    expect(v.cpu.bFaster).toBe(55);
    expect(v.cpu.pass).toBe(true);
  });
  it('refuses records that repeat a (rep, arm), as joined runs would (reps restart at 0 in each run)', () => {
    const run = paired(D, G);
    expect(() => pairedDelta([...run, ...run], 'three', 'acgl2', 'cpu')).toThrow(/duplicate chunk for rep 0 arm 'three'/);
    expect(() => verdictFor([...run, ...run], 'three', 'acgl2')).toThrow(/duplicate chunk/);
  });
  it('never passes with fewer than two paired reps', () => {
    const one = verdictFor(paired([-5], [-5]), 'three', 'acgl2');
    expect(one.cpu.reps).toBe(1);
    expect(Number.isNaN(one.cpu.upper95)).toBe(true);
    expect(one.pass).toBe(false);
    expect(verdictFor([], 'three', 'acgl2').pass).toBe(false);
  });
  it('the direction is B - A: swapping the arms flips a pass into a fail', () => {
    expect(verdictFor(paired(D, G), 'acgl2', 'three').pass).toBe(false);
  });
  it('prints one row per cell with each column and the overall verdict, and says which columns count', () => {
    const ok = verdictFor(paired(D, G), 'three', 'acgl2');
    const slow = verdictFor(paired(D, D.map((d) => -d)), 'three', 'acgl2', { rule: 'cpuGpu' });
    const t1 = formatVerdictTable([{ cell: 'a9b4-census (high)', verdict: ok }]);
    expect(t1).toContain('| a9b4-census (high) | 8 | -1.00, ');
    expect(t1).toContain('| 8/8 (6) |');
    expect(t1).toContain('(not counted)');
    expect(t1.split('\n').find((l) => l.startsWith('| a9b4'))!.endsWith('| PASS |')).toBe(true);
    const t2 = formatVerdictTable([{ cell: 'inn (low)', verdict: slow }]);
    expect(t2.split('\n').find((l) => l.startsWith('| inn'))!.endsWith('| FAIL |')).toBe(true);
    expect(t2).not.toContain('(not counted)');
    expect(t2).toContain('CPU+sync passes when upper95 <= 0.2 ms');
  });
});

describe('cellVerdict (the tool\'s whole decision) and parseToleranceMs', () => {
  const D = [-1.0, -0.9, -1.1, -1.0, -0.8, -1.2, -1.0, -1.0];
  const faster = paired(D, D.map((d) => d / 2));
  const slower = paired(D.map((d) => -d), D.map((d) => -d / 2)); // acgl2 slower in every rep
  it('exits 0 for a faster acgl2 and 4 for a slower one, and takes acgl2 as B and three as A', () => {
    const f = cellVerdict(faster, { gpu: false, gpuToleranceMs: 0.2 });
    expect(f.exitCode).toBe(0);
    expect(f.verdict).toMatchObject({ a: 'three', b: 'acgl2', rule: 'cpu', pass: true });
    const s = cellVerdict(slower, { gpu: false, gpuToleranceMs: 0.2 });
    expect(s.exitCode).toBe(4);
    expect(s.verdict.cpu.mean).toBeGreaterThan(0);
    expect(s.verdict.pass).toBe(false);
  });
  it('--verdict-gpu (gpu: true) makes the GPU column count and passes the tolerance through', () => {
    const cpuWinsGpuLoses = paired(D, D.map((d) => -d * 0.9));
    expect(cellVerdict(cpuWinsGpuLoses, { gpu: false, gpuToleranceMs: 0.2 }).exitCode).toBe(0);
    const g = cellVerdict(cpuWinsGpuLoses, { gpu: true, gpuToleranceMs: 0.2 });
    expect(g.exitCode).toBe(4);
    expect(g.verdict.rule).toBe('cpuGpu');
    expect(cellVerdict(cpuWinsGpuLoses, { gpu: true, gpuToleranceMs: 5 }).exitCode).toBe(0); // the tolerance reaches the rule
  });
  it('verdictRun: a three-off stand-in is judged as acgl2 against three and its failure reaches the exit code (a slower stand-in is 4, a faster one 0)', () => {
    const as = (recs: ChunkRecord[], name: string): ChunkRecord[] => recs.map((r) => (r.arm === 'acgl2' ? { ...r, arm: name } : r));
    const o = { gpu: true, gpuToleranceMs: 0.2 };
    const fast = verdictRun(as(faster, 'acgl2-threeoff-noshadow'), ['three', 'acgl2-threeoff-noshadow'], o);
    expect(fast).toMatchObject({ exitCode: 0, missing: [] });
    expect(fast.rows.map((r) => r.arm)).toEqual(['acgl2-threeoff-noshadow']);
    const slow = verdictRun(as(slower, 'acgl2-threeoff-noshadow'), ['three', 'acgl2-threeoff-noshadow'], o);
    expect(slow.exitCode).toBe(4);
    expect(slow.rows[0].verdict.pass).toBe(false);
    // One failing stand-in among passing arms still fails the run (the worst exit wins).
    const mixed = [...faster, ...as(slower, 'acgl2-threeoff').filter((r) => r.arm !== 'three')];
    expect(verdictRun(mixed, ['three', 'acgl2', 'acgl2-threeoff'], o).exitCode).toBe(4);
    expect(verdictRun(faster, ['three', 'acgl2'], o)).toMatchObject({ exitCode: 0, rows: [{ arm: 'acgl2' }] });
  });
  it('verdictRun: a requested stand-in (or three) with no chunk records has nothing to judge and is a hard failure, never 0', () => {
    const o = { gpu: false, gpuToleranceMs: 0.2 };
    const none = verdictRun(faster, ['three', 'acgl2', 'acgl2-threeoff-noshadow'], o);
    expect(none.missing).toEqual(['acgl2-threeoff-noshadow']);
    expect(none.exitCode).toBe(3);
    const noThree = verdictRun(faster.filter((r) => r.arm !== 'three').map((r) => ({ ...r, arm: 'acgl2-threeoff' })), ['three', 'acgl2-threeoff'], o);
    expect(noThree).toMatchObject({ exitCode: 3, missing: ['acgl2-threeoff'] });
  });
  it('parses the tolerance: a number >= 0, anything else throws with the flag name', () => {
    expect(parseToleranceMs('0.2')).toBe(0.2);
    expect(parseToleranceMs('0')).toBe(0);
    for (const bad of ['abc', '', ' ', '-0.1', 'NaN', 'Infinity']) expect(() => parseToleranceMs(bad), bad).toThrow(/--gpu-tolerance-ms must be a number >= 0/);
  });
});
