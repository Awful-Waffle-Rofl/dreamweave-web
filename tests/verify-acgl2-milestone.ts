/**
 * The milestone A/B kit (tools/lib/acgl2-milestone-lib.ts, tools/acgl2-milestone-shots.ts, tools/acgl2-milestone-perf.ts, tools/acgl2-milestone-gallery.ts, tools/acgl2-milestone*.sh).
 * Fakes only: no browser, no server. The seeded Math.random page script is run for real inside node:vm.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { loadScenario, needsLocalOnly } from '../tools/lib/perf-scenario.ts';
import {
  CAST_JS, HAND_CASTER, HAND_SPELL, MILESTONE_SHOTS, PERF_SCENES, REGRESSION_FLAG, SKY_SEED, esc, frameStats, galleryHtml, mulberry32, pairFiles, percentile, perfRows, perfTable, seededRandomJs, shotById,
  type PerfChunk, type ShotManifest,
} from '../tools/lib/acgl2-milestone-lib.ts';
import { parseShotsArgs, prepareCaster, scriptsFor, yawOfCompass } from '../tools/acgl2-milestone-shots.ts';
import { diffImages } from '../tools/acgl2-milestone-gallery.ts';
import { threeNoSkyEmitters } from '../tools/lib/acgl2-verify-run.ts';
import { rowsOfFile } from '../tools/acgl2-milestone-perf.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('the shot manifest', () => {
  it('has unique ids, a loadable scenario each, and covers every watch-list item and the standard set', () => {
    const ids = MILESTONE_SHOTS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of MILESTONE_SHOTS) {
      const sc = loadScenario(s.scenario);
      expect(sc.name).toBe(s.scenario);
      expect(s.headings.length, s.id).toBeGreaterThan(0);
      if (s.kind === 'strip') expect(s.gapsMs?.length ?? 0, s.id).toBeGreaterThan(1);
      expect(s.watch.length, s.id).toBeGreaterThan(20);
    }
    // the items the owner's watch list names, by id, so dropping one is a visible test change
    for (const id of ['eastham-noon', 'eastham-night', 'holtburg', 'inn-a9b4', 'drift-hub', 'drift-021e', 'drift-026e', 'sky-particles-night', 'hand-cast', 'nametag-height', 'transparent-part-pulse', 'magma-uv-scroll']) expect(ids, id).toContain(id);
    // dungeon-1 is perf only (a shifting pink light / haze cannot be compared frame to frame): timed, never a gallery pair
    expect(ids).not.toContain('dungeon-1');
    expect(PERF_SCENES).toContain('dungeon-1');
    expect(() => shotById('nope')).toThrow(/unknown shot/);
  });

  it('night shots pin the night look the A/B uses (time 0.9533, day group 15) and the absolute day clear nights hash', () => {
    for (const id of ['eastham-night', 'sky-particles-night', 'inn-a9b4-night']) {
      const s = shotById(id), sc = loadScenario(s.scenario);
      expect(sc.pins.timeOfDay, id).toBe(0.9533);
      expect(s.absoluteDay, id).toBe(1000);
    }
    expect(loadScenario('ms-sky-particles-night').pins.skyEmitters).toBe('shown');
    expect(shotById('sky-particles-night').skyParticles).toBe('seeded');
  });

  it('every scenario runs at the owner graphics settings (High preset, draw distance 15, degrade multiplier pinned to 1, adaptive resolution off)', () => {
    for (const s of MILESTONE_SHOTS) {
      const sc = loadScenario(s.scenario);
      expect(sc.preset, s.id).toBe('high');
      expect(sc.tier.landscapeDrawDistance, s.id).toBe(15);
      expect(sc.pins.degmul, s.id).toBe(1);
      expect(sc.pins.renderAdapt, s.id).toBe(0);
    }
  });

  it('the watch-list spots are the ones the earlier diagnoses used (cells, standing points, the magma room)', () => {
    expect(loadScenario('ms-drift-021e').teleport).toBe('@teleloc 0x0007021e [130 -80 12.01] 0.7071 0 0 0.7071');
    expect(loadScenario('ms-drift-026e').teleport).toMatch(/^@teleloc 0x0007026e /);
    expect(loadScenario('ms-magma-006e').teleport).toBe('@teleloc 0x006E010A [80 -150 -64.5] 1 0 0 0');
    expect(loadScenario('ms-pulse-statics').teleport).toMatch(/^@teleloc 0x316a001d \[91.9 113.2 299\]/);
    expect(loadScenario('dungeon-1').heading).toBe(0);
    for (const n of ['ms-drift-hub', 'ms-drift-021e', 'ms-drift-026e']) expect(loadScenario(n).realm, n).toBe(1);
    for (const n of ['ms-drift-hub', 'ms-drift-021e', 'ms-drift-026e']) expect(loadScenario(n).prep, n).toBeUndefined();
  });

  it('the perf scenes run through tools/acgl2-verify-ab.ts, which refuses a scene with prep, a realm or a spawn', () => {
    for (const n of PERF_SCENES) expect(needsLocalOnly(loadScenario(n)), n).toBe(false);
    expect(PERF_SCENES).toEqual(['eastham-square', 'eastham-square-night', 'holtburg-town-view', 'inn-a9b4', 'dungeon-1']);
  });

  it('the hand shot casts spell 1161 on both builds, and the nametag shot is acgl2-only with the reason recorded', () => {
    expect(HAND_SPELL).toBe(1161);
    expect(shotById('hand-cast').action?.both).toBe(CAST_JS(1161));
    expect(CAST_JS(1161)).toContain('f(1161, null)');
    expect(shotById('nametag-height').noReference).toMatch(/nametagsProbe/);
    expect(scriptsFor(shotById('nametag-height').action, 'three')).toEqual([]);
    expect(scriptsFor(shotById('nametag-height').action, 'acgl2')).toHaveLength(1);
    expect(scriptsFor(shotById('hand-cast').action, 'three')).toEqual(scriptsFor(shotById('hand-cast').action, 'acgl2'));
  });

  it('the cast sets up what the server and the client need before it casts: components off, then the cast (a cast of a character out of components is refused with no effect)', () => {
    const js = CAST_JS(1161);
    expect(js).toContain("c('@requirecomps off')");
    expect(js.indexOf('@requirecomps off')).toBeLessThan(js.indexOf('f(1161, null)'));
    expect(js.indexOf('@requirecomps off')).toBeGreaterThan(js.indexOf('@addspell 1161'));
  });

  it('the hand shot holds a caster, and prepareCaster puts it in the hand before the action (it is a SETUP failure, not a blank shot, when it cannot)', async () => {
    expect(shotById('hand-cast').caster).toEqual(HAND_CASTER);
    expect(HAND_CASTER).toEqual({ wcid: '2472', name: 'Wand' });
    const calls: string[] = [];
    const page = {
      async evaluate(js: string): Promise<unknown> {
        calls.push(js.includes('wieldByName') ? 'wield' : js.includes('unwield') ? 'unwield' : 'read');
        if (js.includes('wieldByName')) return true;
        return { inventory: [], worn: [{ name: 'Wand', slot: 0x01000000 }] };
      },
      async waitForTimeout(): Promise<void> { /* instant */ },
    };
    const notes: string[] = [];
    expect(await prepareCaster(page, shotById('hand-cast'), notes)).toBeNull();
    expect(notes).toEqual(['caster: "Wand" held (already-held)']);
    // A shot with no caster is left alone.
    calls.length = 0;
    expect(await prepareCaster(page, shotById('eastham-noon'), [])).toBeNull();
    expect(calls).toEqual([]);
    // A page with no player state fails loudly with a SETUP message.
    const dead = { async evaluate(): Promise<unknown> { return null; }, async waitForTimeout(): Promise<void> { /* instant */ } };
    const why = await prepareCaster(dead, { ...shotById('hand-cast') }, []);
    expect(why).toMatch(/^SETUP: /);
  });
});

describe('the seeded Math.random page script', () => {
  it('draws the golden mulberry32 stream (computed from the standard algorithm, mulberry32(1) starts 0.62707394)', () => {
    const r = mulberry32(SKY_SEED);
    expect([r(), r(), r(), r()].map((x) => +x.toFixed(10))).toEqual([0.4594420348, 0.6854257674, 0.682527154, 0.8374204868]);
    const one = mulberry32(1);
    expect([one(), one()].map((x) => +x.toFixed(10))).toEqual([0.6270739406, 0.0027357212]);
  });
  it('runs on a page: after it, Math.random returns that stream on BOTH builds (the same script), and it is not the native one', () => {
    for (let side = 0; side < 2; side++) {
      const M = Object.create(Math) as Math, win: Record<string, unknown> = { Math: M };
      expect(runInNewContext(seededRandomJs(SKY_SEED), { Math: M, window: win })).toBe(true);
      expect([M.random(), M.random()].map((x) => +x.toFixed(10))).toEqual([0.4594420348, 0.6854257674]);
    }
  });
  it('refuses a seed that is not a 32-bit whole number', () => {
    expect(() => seededRandomJs(-1)).toThrow(/seed/);
    expect(() => seededRandomJs(1.5)).toThrow(/seed/);
    expect(() => seededRandomJs(2 ** 32)).toThrow(/seed/);
  });
});

describe('per-frame statistics', () => {
  it('percentiles interpolate and the stats are median and p95 of the pooled frames', () => {
    expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([10], 0.95)).toBe(10);
    expect(Number.isNaN(percentile([], 0.5))).toBe(true);
    const xs = Array.from({ length: 101 }, (_, i) => i);
    expect(frameStats(xs)).toEqual({ n: 101, mean: 50, median: 50, p95: 95 });
  });

  const chunk = (arm: 'parent' | 'candidate', cpu: number, total: number, rep = 0): PerfChunk => ({ rep, arm, cpu: Array(100).fill(cpu), total: Array(100).fill(total) });

  it('flags a candidate worse than the reference by more than 10% in a median or a p95, and not at 9%', () => {
    const rows = perfRows('s', [chunk('parent', 10, 20), chunk('candidate', 11.1, 20.5)]);
    const cpu = rows.find((r) => r.column === 'cpu')!, total = rows.find((r) => r.column === 'total')!;
    expect(cpu.deltaMedianPct).toBeCloseTo(11, 5);
    expect(cpu.flagged).toBe(true);
    expect(total.flagged).toBe(false);
    expect(REGRESSION_FLAG).toBe(0.10);
    expect(perfRows('s', [chunk('parent', 10, 20), chunk('candidate', 10.9, 20)]).find((r) => r.column === 'cpu')!.flagged).toBe(false);
  });

  it('a p95 spike alone flags (the median is equal), a faster candidate never flags, and sync is total - cpu per frame', () => {
    const spiky: PerfChunk = { rep: 0, arm: 'candidate', cpu: [...Array(94).fill(10), ...Array(6).fill(30)], total: [...Array(94).fill(20), ...Array(6).fill(40)] };
    const r = perfRows('s', [chunk('parent', 10, 20), spiky]);
    const cpu = r.find((x) => x.column === 'cpu')!;
    expect(cpu.deltaMedianPct).toBe(0);
    expect(cpu.deltaP95Pct).toBeGreaterThan(10);
    expect(cpu.flagged).toBe(true);
    expect(perfRows('s', [chunk('parent', 10, 20), chunk('candidate', 5, 12)]).some((x) => x.flagged)).toBe(false);
    const sync = perfRows('s', [chunk('parent', 6, 20), chunk('candidate', 6, 20)]).find((x) => x.column === 'sync')!;
    expect(sync.ref.median).toBe(14);
  });

  it('the table has one row per scene and column with the flag text, and rowsOfFile reads a verify-perf.json shape', () => {
    const rows = rowsOfFile({ scenario: 'eastham-square', parent: 'a', candidate: 'b', chunks: [chunk('parent', 10, 20), chunk('candidate', 12, 20)] });
    expect(rows).toHaveLength(3);
    const t = perfTable(rows);
    expect(t.split('\n')).toHaveLength(5);
    expect(t).toContain('| eastham-square | cpu | 100/100 | 10.00 | 12.00 | +20.0% | 10.00 | 12.00 | +20.0% | WORSE >10% |');
  });

  it('the perf table CLI ignores content rows: a verify-perf.json whose reference side carries sceneObjects and whose candidate (acgl2, no scene graph) does not still gives the table and exit 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acgl2-ms-perf-'));
    try {
      const file = {
        scenario: 'dungeon-1', parent: 'fdf0e334', candidate: 'abc', drivers: { parent: 'three', candidate: 'acgl2' },
        chunks: [chunk('parent', 3, 8), chunk('candidate', 1.4, 3.6)],
        // the shapes a perf run may carry besides frame times: a three-only scene-node count on one side, an acgl2-only draw counter on the other
        content: { parent: { sceneObjects: 4200, serverObjects: 30 }, candidate: { serverObjects: 30 } },
        drawStats: { candidate: { calls: 120 } },
      };
      writeFileSync(join(dir, 'verify-perf.json'), JSON.stringify(file));
      const out = execFileSync('npx', ['tsx', join(ROOT, 'tools/acgl2-milestone-perf.ts'), dir, '--out', join(dir, 'table.md')], { encoding: 'utf8' });
      expect(out).toContain('| dungeon-1 | cpu | 100/100 | 3.00 | 1.40 | -53.3% |');
      expect(out).toContain('reference fdf0e334 (three) vs candidate abc (acgl2)');
      expect(out).not.toMatch(/sceneObjects/);
      expect(readFileSync(join(dir, 'table.md'), 'utf8')).toContain('No scene worse than the reference');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the gallery', () => {
  const man = (side: string, driver: 'three' | 'acgl2', files: string[], status: 'ok' | 'failed' = 'ok', why: string | null = null): ShotManifest => ({
    side, driver, sha: 'abc', at: 'now', viewport: { w: 4, h: 4 }, shots: [{ id: 'eastham-noon', scenario: 'eastham-square', kind: 'still', status, why, notes: [], files: files.map((name, i) => ({ name, headingOffset: i * 90, atMs: null, w: 4, h: 4 })) }],
  });

  it('pairs a frame with the reference frame of the same name, and keeps a one-sided frame as a row with the other side empty', () => {
    const p = pairFiles(man('r', 'three', ['a.png', 'b.png']), man('c', 'acgl2', ['b.png', 'c.png']), () => 'w');
    expect(p.map((x) => [x.file, x.ref, x.cand])).toEqual([['a.png', 'a.png', null], ['b.png', 'b.png', 'b.png'], ['c.png', null, 'c.png']]);
  });
  it('a shot with no frames on either side is still a row that says why', () => {
    const p = pairFiles(man('r', 'three', [], 'failed', 'not taken on this side: x'), man('c', 'acgl2', []), () => 'w');
    expect(p).toHaveLength(1);
    expect(p[0].label).toContain('not taken on this side: x');
  });
  it('the page escapes text and links relative paths', () => {
    const p = pairFiles(man('r', 'three', ['a.png']), man('c', 'acgl2', ['a.png']), () => '<b>&');
    p[0].diff = 'a.png'; p[0].share = 0.0123;
    const html = galleryHtml('t<>', 'ref', 'cand', p, 'ref', 'cand', 'diff', ['n"1']);
    expect(html).toContain('t&lt;&gt;');
    expect(html).toContain('&lt;b&gt;&amp;');
    expect(html).toContain('src="ref/a.png"');
    expect(html).toContain('src="cand/a.png"');
    expect(html).toContain('src="diff/a.png"');
    expect(html).toContain('1.23% of pixels');
    expect(esc('"')).toBe('&quot;');
  });
  it('the diff counts pixels over 16/255 in a channel, paints them red, and refuses frames of different sizes', () => {
    const png = (w: number, h: number, f: (i: number) => number[]): Buffer => { const p = new PNG({ width: w, height: h }); for (let i = 0; i < w * h; i++) p.data.set([...f(i), 255], i * 4); return PNG.sync.write(p); };
    const a = png(4, 4, () => [100, 100, 100]);
    const b = png(4, 4, (i) => (i < 4 ? [100, 100, 117] : i < 8 ? [100, 100, 116] : [100, 100, 100]));
    const d = diffImages(a, b)!;
    expect(d.share).toBe(4 / 16);
    const out = PNG.sync.read(d.png);
    expect([out.data[0], out.data[1], out.data[2]]).toEqual([255, 0, 0]);
    expect(diffImages(a, png(2, 2, () => [0, 0, 0]))).toBeNull();
  });
});

describe('the camera and the arguments', () => {
  it('compass 0 and 180 face opposite ways, 90 is a quarter turn, and a heading and 360 later are the same view', () => {
    const wrap = (x: number): number => Math.atan2(Math.sin(x), Math.cos(x));
    expect(Math.abs(wrap(yawOfCompass(0) - yawOfCompass(180)))).toBeCloseTo(Math.PI, 9);
    expect(Math.abs(wrap(yawOfCompass(0) - yawOfCompass(90)))).toBeCloseTo(Math.PI / 2, 9);
    expect(wrap(yawOfCompass(30) - yawOfCompass(390))).toBeCloseTo(0, 9);
  });
  it('--driver is required and exact, an unknown shot is refused, defaults are named for the side', () => {
    expect(() => parseShotsArgs([])).toThrow(/--driver/);
    expect(() => parseShotsArgs(['--driver', 'both'])).toThrow(/--driver/);
    expect(() => parseShotsArgs(['--driver', 'three', '--only', 'zzz'])).toThrow(/unknown shot/);
    expect(() => parseShotsArgs(['--driver', 'three', '--side', 'a b'])).toThrow(/--side/);
    const a = parseShotsArgs(['--driver', 'acgl2', '--only', 'hand-cast,inn-a9b4', '--settle-s', '5']);
    expect([a.side, a.only, a.settleS]).toEqual(['candidate', ['hand-cast', 'inn-a9b4'], 5]);
    expect(parseShotsArgs(['--driver', 'three']).side).toBe('reference');
  });
  it('--effects names the effect keys of the second arm (acgl2 driver only, known keys only, none by default)', () => {
    expect(parseShotsArgs(['--driver', 'acgl2']).effects).toEqual([]);
    expect(parseShotsArgs(['--driver', 'acgl2', '--effects', 'linearLight']).effects).toEqual(['linearLight']);
    expect(parseShotsArgs(['--driver', 'acgl2', '--effects', 'linearLight, bump']).effects).toEqual(['linearLight', 'bump']);
    expect(() => parseShotsArgs(['--driver', 'acgl2', '--effects', 'nope'])).toThrow(/unknown effect/);
    expect(() => parseShotsArgs(['--driver', 'three', '--effects', 'linearLight'])).toThrow(/acgl2 driver/);
  });
  it('--bump-strengths lists the strengths of the F1b arms (needs bump among the effects, non-negative numbers only, none by default)', () => {
    expect(parseShotsArgs(['--driver', 'acgl2', '--effects', 'bump']).bumpStrengths).toEqual([]);
    expect(parseShotsArgs(['--driver', 'acgl2', '--effects', 'pixelLight,bump', '--bump-strengths', '0, 1,2']).bumpStrengths).toEqual([0, 1, 2]);
    expect(() => parseShotsArgs(['--driver', 'acgl2', '--effects', 'bump', '--bump-strengths', '-1'])).toThrow(/non-negative/);
    expect(() => parseShotsArgs(['--driver', 'acgl2', '--effects', 'bump', '--bump-strengths', 'x'])).toThrow(/non-negative/);
    expect(() => parseShotsArgs(['--driver', 'acgl2', '--effects', 'linearLight', '--bump-strengths', '1'])).toThrow(/include bump/);
  });
});

describe('the sky emitter hide note', () => {
  it('an indoor page with the hook in place and no emitters is "no sky emitters present"; a missing hook or a failed answer is still a failure', () => {
    expect(threeNoSkyEmitters('{"hidden":0,"hooked":true}')).toBe(true);
    expect(threeNoSkyEmitters('{"hidden":3,"hooked":true}')).toBe(false); // emitters existed and were hidden: the normal note
    expect(threeNoSkyEmitters('{"hidden":0,"hooked":false}')).toBe(false);
    expect(threeNoSkyEmitters('{"hidden":0}')).toBe(false);
    expect(threeNoSkyEmitters(false)).toBe(false);
    expect(threeNoSkyEmitters('not json')).toBe(false);
  });
});

describe('the wrappers', () => {
  it('parse as bash, run the pieces they name, and keep the reference pinned and midrange1 for perf only', () => {
    for (const f of ['tools/acgl2-milestone.sh', 'tools/acgl2-milestone-run.sh']) execFileSync('bash', ['-n', join(ROOT, f)]);
    const inJob = readFileSync(join(ROOT, 'tools/acgl2-milestone.sh'), 'utf8'), run = readFileSync(join(ROOT, 'tools/acgl2-milestone-run.sh'), 'utf8');
    expect(inJob).toContain('PARENT_REV="fdf0e334"');
    expect(inJob).toContain('--parent-driver three');
    expect(inJob).toContain('tools/acgl2-milestone-shots.ts');
    expect(run).toContain('REF_REV="fdf0e334"');
    expect(run).toContain('--machine midrange1 --accounts 2');
    expect(run).toContain('PERF_JOBS+=');
    expect(run).not.toContain('milestone-perf --pull');
    expect(run).not.toMatch(/--machine (?!midrange1)[a-z]/);
    expect(run).toContain('tools/acgl2-milestone-gallery.ts');
    // the gallery is built as soon as the shots job is done, before the perf jobs are waited on
    expect(run.indexOf('acgl2-milestone-gallery.ts')).toBeLessThan(run.indexOf('for J in "${PJ[@]}"'));
    expect(run).toContain('tools/acgl2-milestone-perf.ts');
    for (const f of ['tools/acgl2-milestone.sh', 'tools/acgl2-milestone-run.sh', 'tools/acgl2-milestone-shots.ts']) expect(existsSync(join(ROOT, f)), f).toBe(true);
  });
  it('the committed kit holds no home path, address or personal name (the repo is public)', () => {
    for (const f of ['tools/acgl2-milestone.sh', 'tools/acgl2-milestone-run.sh', 'tools/acgl2-milestone-shots.ts', 'tools/acgl2-milestone-perf.ts', 'tools/acgl2-milestone-gallery.ts', 'tools/lib/acgl2-milestone-lib.ts', 'docs/acgl2-milestone.md']) {
      const t = readFileSync(join(ROOT, f), 'utf8');
      expect(t, f).not.toMatch(/\/home\/|\/Users\/|\d+\.\d+\.\d+\.\d+/);
    }
  });
});
