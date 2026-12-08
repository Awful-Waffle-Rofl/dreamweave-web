/**
 * The alt-PC one-command run: tools/lib/perf-alt.ts (arguments, flag mapping, environment, exit words), tools/perf-lab-alt.ts (the step runner, the
 * synthetic sha, the process-group kill), tools/perf-alt.ts (the main-PC wrapper) and tools/perf-alt-prep.ts (its pure parts). No live run: the steps
 * are fakes, except where the point is the real thing (git for the sha, real process groups for the kill, perf-ab's own argument parser for the
 * argv we hand it). The alt PC itself is never contacted.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALT_USAGE, AB_CEILING_SLACK_MIN, DEFAULT_ACCOUNT, DEFAULT_CHARACTER, DEFAULT_DATS_DIR, EXIT_USAGE, LEASE_SLACK_MIN, OUT_DIR, SERVER_HOST_ENV, WRAPPER_USAGE,
  altArgv, altEnv, altpcArgv, defaultAltOptions, describeExit, finalLines, parseAltArgs, parseWrapperArgs, perfAbArgv, windowsPathOf, type AltOptions,
} from '../tools/lib/perf-alt.ts';
import { SYNTHETIC_MARKER, killProcessGroup, lineSplitter, main as altMain, planLines, realDeps, runAlt, stepArgvs, syntheticSha, type AltDeps, type StepSpec } from '../tools/perf-lab-alt.ts';
import { ALTPC_MISSING, main as wrapperMain, type WrapperDeps } from '../tools/perf-alt.ts';
import { LOOM_EXIT_NAMES, inLoom, parsePrepArgs } from '../tools/perf-alt-prep.ts';
import { parseArgs as perfAbParseArgs } from '../tools/perf-ab.ts';
import { IDLE_MIN_ENV } from '../tools/lib/perf-preflight.ts';

const ROOT = resolve(__dirname, '..');
const HOST = 'ace.example.test';
const PW = 'not-a-real-password';
const ENV: NodeJS.ProcessEnv = { AC_PASSWORD: PW };
const A = (more: string[] = []): string[] => ['--server-host', HOST, ...more];
const tmps: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'perf-alt-')); tmps.push(d); return d; };
afterEach(() => { for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('parseAltArgs', () => {
  it('uses the documented defaults (the values the manual run used) and needs only the ACE host', () => {
    const o = parseAltArgs(A(), {});
    expect(o).toEqual({
      scenario: 'dungeon-1', label: 'alt-aa-dungeon-1', pool: 20, budgetMin: 70, timeoutMin: 80, floorsDir: 'floors', idleMin: null,
      account: 'perfbench', character: 'Perf Bench Alt', town: 'Shoushi', serverHost: HOST, serverPort: 9000, bridgePort: 9090, edgePort: 9345, edgeProfile: 'dw-perf',
      datsDir: "/mnt/c/Turbine/Asheron's Call", prepOnly: false, dryRun: false, help: false,
    });
  });
  it('builds in no ACE address: without --server-host or the env var it refuses, and the env var fills it', () => {
    expect(() => parseAltArgs([], {})).toThrow(/--server-host.*required/);
    expect(parseAltArgs([], { [SERVER_HOST_ENV]: 'lan.example.test' }).serverHost).toBe('lan.example.test');
    expect(parseAltArgs(A(), { [SERVER_HOST_ENV]: 'other.example.test' }).serverHost).toBe(HOST);
  });
  it('maps every explicit flag', () => {
    const o = parseAltArgs(A(['--scenario', 'dungeon-1,holtburg-away', '--label', 'mine', '--pool', '24', '--budget-min', '80', '--timeout-min', '95', '--floors-dir', 'floors2',
      '--idle-min', '0', '--account', 'acct1', '--character', "O'Brien-Smith Jr", '--town', 'Holtburg', '--server-port', '9100', '--bridge-port', '9190', '--edge-port', '9445',
      '--edge-profile', 'p2', '--dats-dir', '/mnt/d/Games/AC', '--prep-only', '--dry-run']), {});
    expect(o).toMatchObject({
      scenario: 'dungeon-1,holtburg-away', label: 'mine', pool: 24, budgetMin: 80, timeoutMin: 95, floorsDir: 'floors2', idleMin: 0, account: 'acct1', character: "O'Brien-Smith Jr",
      town: 'Holtburg', serverPort: 9100, bridgePort: 9190, edgePort: 9445, edgeProfile: 'p2', datsDir: '/mnt/d/Games/AC', prepOnly: true, dryRun: true,
    });
  });
  it('does NOT refuse a scenario in the other perf session\'s areas (it is documented, not enforced)', () => {
    for (const s of ['a9b4-census', 'town-noon', 'holtburg-town-view', 'town-40fps', 'crowd-npcs']) expect(parseAltArgs(A(['--scenario', s]), {}).scenario).toBe(s);
  });
  it('derives the label from the mode and scenarios', () => {
    expect(parseAltArgs(A(['--scenario', 'a,b']), {}).label).toBe('alt-aa-a_b');
  });
  it('refuses what cannot work, with the reason', () => {
    const bad: [string[], RegExp][] = [
      [['--pool', '19'], /--pool must be an integer >= 20/],
      [['--pool', 'x'], /--pool must be an integer/],
      [['--label', '../x'], /--label/],
      [['--label', 'a/b'], /--label/],
      [['--floors-dir', 'a/b'], /--floors-dir/],
      [['--floors-dir', '..'], /--floors-dir/],
      [['--scenario', 'a b'], /--scenario/],
      [['--scenario', ''], /needs a value|--scenario/],
      [['--base', 'v1'], /A\/B on the alt PC is not supported yet: the synced tree has no git history/],
      [['--cand', 'v2'], /A\/B on the alt PC is not supported yet: the synced tree has no git history/],
      [['--base', 'v1', '--cand', 'v2'], /not supported yet/],
      [['--timeout-min', '70'], /must exceed --budget-min/],
      [['--budget-min', '0'], /--budget-min must be an integer >= 1/],
      [['--idle-min', '-1'], /--idle-min/],
      [['--idle-min', 'soon'], /--idle-min/],
      [['--server-port', '80'], /--server-port/],
      [['--server-port', '70000'], /--server-port/],
      [['--account', 'a b'], /--account/],
      [['--character', '1bad'], /--character/],
      [['--dats-dir', 'relative/path'], /--dats-dir/],
      [['--edge-profile', '../x'], /--edge-profile/],
      [['--bogus'], /unknown argument/],
      [['--scenario'], /needs a value/],
    ];
    for (const [extra, re] of bad) expect(() => parseAltArgs(A(extra), {}), extra.join(' ')).toThrow(re);
    expect(() => parseAltArgs(['--server-host', 'a b'], {})).toThrow(/--server-host/);
  });
  it('--base and --cand are refused whatever else is given, with the reason and what to do instead', () => {
    for (const extra of [['--base', 'x'], ['--cand', 'y'], ['--cand', 'y', '--base', 'x']]) expect(() => parseAltArgs(A(extra), {})).toThrow(/A\/B on the alt PC is not supported yet: the synced tree has no git history/);
    expect(() => parseWrapperArgs(A(['--base', 'x', '--cand', 'y']), {})).toThrow(/not supported yet/);
  });
  it('the defaults are neutral stand-ins, not a real account', () => {
    expect([DEFAULT_ACCOUNT, DEFAULT_CHARACTER]).toEqual(['perfbench', 'Perf Bench Alt']);
  });
  it('--help needs nothing else', () => { expect(parseAltArgs(['--help'], {}).help).toBe(true); });
  it('altArgv is a faithful round trip (every value explicit)', () => {
    for (const extra of [[], ['--scenario', 'a,b', '--idle-min', '0', '--prep-only'], ['--budget-min', '30', '--floors-dir', 'f2'], ['--character', "O'Brien Smith", '--dats-dir', '/mnt/d/AC']]) {
      const o = parseAltArgs(A(extra), {});
      expect(parseAltArgs(altArgv(o), {}), extra.join(' ')).toEqual(o);
    }
  });
  it('altArgv keeps awkward values as ONE argv element (the apostrophe and the space in the dats path and character name)', () => {
    const argv = altArgv(parseAltArgs(A(['--character', "Perf O'Bench"]), {}));
    expect(argv[argv.indexOf('--character') + 1]).toBe("Perf O'Bench");
    expect(argv[argv.indexOf('--dats-dir') + 1]).toBe(DEFAULT_DATS_DIR);
  });
});

describe('parseWrapperArgs / altpcArgv', () => {
  it('maps the default run to exactly the altpc command the manual run used (golden, taken from the hand-typed command)', () => {
    const w = parseWrapperArgs(A(), {});
    const args = altpcArgv(w, PW);
    expect(args.slice(0, 17)).toEqual(['run', '--kind', 'perf', '--budget', '110m', '--wait', '5m', '--label', 'alt-aa-dungeon-1', '--own-procs', 'msedge', '--env', `AC_PASSWORD=${PW}`, '--pull', 'perf-out', '--', 'npx']);
    expect(args.slice(17, 20)).toEqual(['tsx', 'tools/perf-lab-alt.ts', '--server-host']);
    expect(args.filter((x) => x === '--env').length).toBe(1);
  });
  it('the lease slack is 30 minutes', () => { expect(LEASE_SLACK_MIN).toBe(30); });
  it('the lease budget is the perf-ab ceiling plus the setup slack, so a longer budget lengthens both', () => {
    const w = parseWrapperArgs(A(['--budget-min', '80']), {});
    expect(w.alt.timeoutMin).toBe(80 + AB_CEILING_SLACK_MIN);
    expect(altpcArgv(w, PW)[altpcArgv(w, PW).indexOf('--budget') + 1]).toBe(`${80 + AB_CEILING_SLACK_MIN + LEASE_SLACK_MIN}m`);
  });
  it('--owner-present becomes an idle minimum of 0 for the alt command, and changes nothing else', () => {
    const base = altpcArgv(parseWrapperArgs(A(), {}), PW);
    const own = altpcArgv(parseWrapperArgs(A(['--owner-present']), {}), PW);
    expect(own[own.indexOf('--idle-min') + 1]).toBe('0');
    expect(base.includes('--idle-min')).toBe(false);
    expect(own.filter((x) => x !== '--idle-min' && x !== '0').length).toBe(base.length);
  });
  it('--owner-present conflicts with a non-zero --idle-min and accepts an explicit 0', () => {
    expect(() => parseWrapperArgs(A(['--owner-present', '--idle-min', '600']), {})).toThrow(/conflicts/);
    expect(parseWrapperArgs(A(['--owner-present', '--idle-min', '0']), {}).alt.idleMin).toBe(0);
  });
  it('--wait is a duration; it reaches altpc', () => {
    expect(() => parseWrapperArgs(A(['--wait', '5']), {})).toThrow(/--wait/);
    expect(() => parseWrapperArgs(A(['--wait', '0m']), {})).toThrow(/--wait/);
    const a = altpcArgv(parseWrapperArgs(A(['--wait', '90s']), {}), PW);
    expect(a[a.indexOf('--wait') + 1]).toBe('90s');
  });
  it('validates the alt flags up front, so a typo costs nothing (no sync, no lease)', () => {
    expect(() => parseWrapperArgs(A(['--pool', '3']), {})).toThrow(/--pool/);
    expect(() => parseWrapperArgs(A(['--nope']), {})).toThrow(/unknown argument/);
  });
  it('the command handed to altpc re-parses to the same alt options', () => {
    const w = parseWrapperArgs(A(['--scenario', 'dungeon-1', '--owner-present', '--budget-min', '45']), {});
    const args = altpcArgv(w, PW);
    const alt = parseAltArgs(args.slice(args.indexOf('tools/perf-lab-alt.ts') + 1), {});
    expect(alt).toEqual(w.alt);
  });
});

describe('environment and perf-ab argv', () => {
  it('altEnv sets the alt-host switches, the bridge and Edge endpoints and the dats in both spellings', () => {
    const e = altEnv(parseAltArgs(A(), {}), { PATH: '/usr/bin' });
    expect(e).toMatchObject({
      PERF_HOST: 'alt', NODE_OPTIONS: '--max-old-space-size=4096', AC_ACCOUNT: 'perfbench', AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ATTACH: 'http://127.0.0.1:9345', AC_ACCOUNT_WAIT: '600',
      AC_DW_FILES_DIR: "/mnt/c/Turbine/Asheron's Call", AC_DW_FILES_DIR_BROWSER: "C:\\Turbine\\Asheron's Call", PATH: '/usr/bin',
    });
    expect(e[IDLE_MIN_ENV]).toBeUndefined();
  });
  it('altEnv carries the idle override only when asked', () => { expect(altEnv(parseAltArgs(A(['--idle-min', '0']), {}), {})[IDLE_MIN_ENV]).toBe('0'); });
  it('altEnv never sets a password: none of its own, and the caller\'s AC_PASSWORD passes through untouched', () => {
    expect(altEnv(parseAltArgs(A(), {}), {}).AC_PASSWORD).toBeUndefined();
    expect(altEnv(parseAltArgs(A(), {}), { AC_PASSWORD: 'from-the-callers-env' }).AC_PASSWORD).toBe('from-the-callers-env');
  });
  it('windowsPathOf spells /mnt/<drive>/... for the browser, and says null for a path not on a mounted drive', () => {
    expect(windowsPathOf("/mnt/c/Turbine/Asheron's Call")).toBe("C:\\Turbine\\Asheron's Call");
    expect(windowsPathOf('/mnt/d')).toBe('D:\\');
    expect(windowsPathOf('/srv/x/dats')).toBeNull();
    expect(altEnv(parseAltArgs(A(['--dats-dir', '/srv/x/dats']), {}), {}).AC_DW_FILES_DIR_BROWSER).toBeUndefined();
  });
  it('perfAbArgv for the A/A floor build equals the argv the manual run passed (golden)', () => {
    const o = parseAltArgs(A(['--budget-min', '80', '--label', 'alt-aa-dungeon-1']), {});
    expect(perfAbArgv(o, 'abc1234', '/w/perf-out')).toEqual(['--aa', '--base', 'abc1234', '--pool', '20', '--scenarios', 'dungeon-1', '--runs-dir', '/w/perf-out/runs', '--label', 'alt-aa-dungeon-1', '--budget-min', '80', '--floors-dir', '/w/perf-out/floors']);
  });
  it('perf-ab\'s own parser accepts what we hand it and reads the values back', () => {
    const aa = perfAbParseArgs(perfAbArgv(parseAltArgs(A(['--budget-min', '33', '--pool', '22']), {}), 'abc1234', '/w/perf-out'));
    expect(aa).toMatchObject({ aa: true, base: 'abc1234', cand: null, scenarios: ['dungeon-1'], pool: 22, budgetMin: 33, label: 'alt-aa-dungeon-1', runsDir: '/w/perf-out/runs', floorsDir: '/w/perf-out/floors' });
  });
});

describe('exit words', () => {
  it('perf-ab exit 3 in an A/A is "floor not complete yet" and says it is NOT a failure and what to do', () => {
    const r = describeExit('perf-ab', 3);
    expect(r.kind).toBe('not-complete');
    expect(r.text).toMatch(/NOT a failure/);
    expect(r.text).toMatch(/floor is not complete yet/);
    expect(r.text).toMatch(/run again/);
  });
  it('exit 3 from any other step is a plain failure', () => { expect(describeExit('prep', 3).kind).toBe('failed'); });
  it('names the other codes', () => {
    expect(describeExit('perf-ab', 0).kind).toBe('ok');
    expect(describeExit('preflight', 10)).toMatchObject({ kind: 'skipped' });
    expect(describeExit('preflight', 2).text).toMatch(/error/);
    expect(describeExit('perf-ab', 75).text).toMatch(/holds the perf account/);
    expect(describeExit('prep', 78).text).toMatch(/staff access level/);
    expect(describeExit('perf-ab', 124).text).toMatch(/time ceiling/);
    expect(describeExit('perf-ab', 143).text).toMatch(/signal/);
    expect(describeExit('perf-ab', 9).kind).toBe('failed');
  });
  it('finalLines ends with one RESULT line carrying the exit code and the right word', () => {
    const rec = [{ step: 'preflight', code: 0, seconds: 3 }, { step: 'perf-ab', code: 3, seconds: 193 }];
    const L = finalLines(rec, 3);
    expect(L[0]).toBe('[perf-lab-alt] step preflight: exit 0 after 3 s');
    expect(L[1]).toBe('[perf-lab-alt] step perf-ab: exit 3 after 193 s');
    expect(L[L.length - 1]).toMatch(/^\[perf-lab-alt\] RESULT: NOT COMPLETE \(not a failure\) \(exit 3\): /);
    expect(finalLines([{ step: 'perf-ab', code: 0, seconds: 1 }], 0).pop()).toMatch(/RESULT: OK \(exit 0\)/);
    expect(finalLines([{ step: 'preflight', code: 10, seconds: 1 }], 10).pop()).toMatch(/RESULT: SKIPPED \(exit 10\)/);
    expect(finalLines([{ step: 'prep', code: 2, seconds: 1 }], 2).pop()).toMatch(/RESULT: FAILED \(exit 2\)/);
  });
});

/** A recording fake of every side effect of runAlt. `codes` maps a step name to its exit code (default 0). */
function fake(codes: Record<string, number> = {}, bridgeUp = true): { deps: AltDeps; events: string[]; specs: StepSpec[]; logs: string[] } {
  const events: string[] = [];
  const specs: StepSpec[] = [];
  const logs: string[] = [];
  let t = 0;
  const deps: AltDeps = {
    log: (l) => { logs.push(l); },
    now: () => (t += 1000),
    mkdirs: (d) => { events.push(`mkdirs ${d.length}`); },
    treeSha: () => { events.push('sha'); return 'a'.repeat(40); },
    startBridge: async () => { events.push('bridge-start'); return bridgeUp ? 4242 : null; },
    killGroup: async (pid) => { events.push(`bridge-kill ${pid}`); },
    runStep: async (s) => { events.push(`step ${s.name}`); specs.push(s); return codes[s.name] ?? 0; },
  };
  return { deps, events, specs, logs };
}
const opts = (extra: string[] = []): AltOptions => parseAltArgs(A(extra), {});

describe('runAlt', () => {
  it('runs sha, bridge, preflight, edge, prep, perf-ab in that order, then stops Edge before it kills the bridge', async () => {
    const f = fake();
    expect(await runAlt(opts(), f.deps, {}, '/w')).toBe(0);
    expect(f.events).toEqual(['mkdirs 2', 'sha', 'bridge-start', 'step preflight', 'step edge', 'step prep', 'step perf-ab', 'step edge-stop', 'bridge-kill 4242']);
    expect(f.logs[f.logs.length - 1]).toMatch(/RESULT: OK \(exit 0\)/);
  });
  it('hands each step its argv, ceiling and the alt environment', async () => {
    const f = fake();
    await runAlt(opts(['--budget-min', '80']), f.deps, {}, '/w');
    const by = Object.fromEntries(f.specs.map((s) => [s.name, s]));
    const sha = 'a'.repeat(40);
    expect(by.preflight).toMatchObject({ argv: ['npx', 'tsx', 'tools/perf-preflight.ts'], timeoutS: 120 });
    expect(by.edge!.argv).toEqual(['npx', 'tsx', 'tools/perf-edge.ts', '--machine', 'alt', '--port', '9345', '--profile', 'dw-perf']);
    expect(by.edge!.timeoutS).toBe(400);
    expect(by.prep!.argv).toEqual(['npx', 'tsx', 'tools/perf-alt-prep.ts', '--sha', sha, '--character', 'Perf Bench Alt', '--town', 'Shoushi']);
    expect(by['perf-ab']!.argv.slice(0, 3)).toEqual(['npx', 'tsx', 'tools/perf-ab.ts']);
    expect(by['perf-ab']!.argv).toContain('--aa');
    expect(by['perf-ab']!.argv[by['perf-ab']!.argv.indexOf('--floors-dir') + 1]).toBe('/w/perf-out/floors');
    expect(by['perf-ab']!.timeoutS).toBe(90 * 60);
    expect(by['edge-stop']!.argv).toEqual(['npx', 'tsx', 'tools/perf-edge.ts', 'stop', '--port', '9345', '--profile', 'dw-perf']);
    expect(by['edge-stop']!.timeoutS).toBe(90);
    for (const s of f.specs) expect(s.env).toMatchObject({ PERF_HOST: 'alt', AC_ACCOUNT: 'perfbench' });
  });
  it('perf-ab exit 3 passes through as 3, is reported as not a failure, and the cleanup still runs', async () => {
    const f = fake({ 'perf-ab': 3 });
    expect(await runAlt(opts(), f.deps, {}, '/w')).toBe(3);
    expect(f.events.slice(-2)).toEqual(['step edge-stop', 'bridge-kill 4242']);
    const out = f.logs.join('\n');
    expect(out).toMatch(/perf-ab exit 3 after \d+ s: perf-ab exit 3: NOT a failure/);
    expect(out).toMatch(/RESULT: NOT COMPLETE \(not a failure\) \(exit 3\)/);
    expect(out).toMatch(/floor is not complete yet/);
  });
  it('a preflight skip (10) stops before Edge starts: no edge, no edge-stop, but the bridge is killed', async () => {
    const f = fake({ preflight: 10 });
    expect(await runAlt(opts(), f.deps, {}, '/w')).toBe(10);
    expect(f.events).toEqual(['mkdirs 2', 'sha', 'bridge-start', 'step preflight', 'bridge-kill 4242']);
    expect(f.logs[f.logs.length - 1]).toMatch(/RESULT: SKIPPED \(exit 10\)/);
  });
  it('an Edge start failure exits 2 and does not run edge-stop (nothing is known to be up); the bridge is still killed', async () => {
    const f = fake({ edge: 9 });
    expect(await runAlt(opts(), f.deps, {}, '/w')).toBe(2);
    expect(f.events).toEqual(['mkdirs 2', 'sha', 'bridge-start', 'step preflight', 'step edge', 'bridge-kill 4242']);
  });
  it('a prep failure returns its code, stops Edge and kills the bridge, and never starts perf-ab', async () => {
    const f = fake({ prep: 78 });
    expect(await runAlt(opts(), f.deps, {}, '/w')).toBe(78);
    expect(f.events).not.toContain('step perf-ab');
    expect(f.events.slice(-2)).toEqual(['step edge-stop', 'bridge-kill 4242']);
    expect(f.logs.join('\n')).toMatch(/staff access level/);
  });
  it('a bridge that never listens exits 2 before the preflight, with nothing to stop', async () => {
    const f = fake({}, false);
    expect(await runAlt(opts(), f.deps, {}, '/w')).toBe(2);
    expect(f.events).toEqual(['mkdirs 2', 'sha', 'bridge-start']);
  });
  it('--prep-only stops after prep with exit 0 (cleanup still runs)', async () => {
    const f = fake();
    expect(await runAlt(opts(['--prep-only']), f.deps, {}, '/w')).toBe(0);
    expect(f.events).not.toContain('step perf-ab');
    expect(f.events.slice(-2)).toEqual(['step edge-stop', 'bridge-kill 4242']);
  });
  it('a step that throws is a FAILED run: cleanup runs, the last line is RESULT: FAILED (exit 2), and runAlt returns 2 instead of rethrowing', async () => {
    const f = fake();
    const orig = f.deps.runStep;
    f.deps.runStep = async (s) => { if (s.name === 'prep') throw new Error('prep blew up'); return orig(s); };
    expect(await runAlt(opts(), f.deps, {}, '/w')).toBe(2);
    expect(f.events.slice(-2)).toEqual(['step edge-stop', 'bridge-kill 4242']);
    expect(f.logs.join('\n')).toMatch(/error: prep blew up/);
    expect(f.logs[f.logs.length - 1]).toMatch(/^\[perf-lab-alt\] RESULT: FAILED \(exit 2\)/);
    expect(f.logs.join('\n')).not.toMatch(/RESULT: OK/);
  });
  it('a throw before anything started (the sha step) also ends on RESULT: FAILED (exit 2), never OK', async () => {
    const f = fake();
    f.deps.treeSha = () => { throw new Error('git failed'); };
    expect(await runAlt(opts(), f.deps, {}, '/w')).toBe(2);
    expect(f.events).toEqual(['mkdirs 2']);
    expect(f.logs[f.logs.length - 1]).toMatch(/RESULT: FAILED \(exit 2\)/);
  });
  it('a failing edge-stop does not change the code or skip the bridge kill', async () => {
    const f = fake();
    const orig = f.deps.runStep;
    f.deps.runStep = async (s) => { if (s.name === 'edge-stop') throw new Error('boom'); return orig(s); };
    expect(await runAlt(opts(), f.deps, {}, '/w')).toBe(0);
    expect(f.events.slice(-1)).toEqual(['bridge-kill 4242']);
  });
  it('the Edge stop is a forced cleanup step; on the signal path its ceiling is short enough for altpc\'s 30 s kill window, and normally it is 90 s', async () => {
    const normal = fake();
    await runAlt(opts(), normal.deps, {}, '/w');
    const n = normal.specs.find((x) => x.name === 'edge-stop')!;
    expect(n).toMatchObject({ force: true, timeoutS: 90, killAfterS: 30 });
    const sig = fake();
    sig.deps.cancelled = () => true;
    await runAlt(opts(), sig.deps, {}, '/w');
    const c = sig.specs.find((x) => x.name === 'edge-stop')!;
    expect(c.force).toBe(true);
    expect(c.timeoutS + (c.killAfterS ?? 30)).toBeLessThanOrEqual(25);
  });
});

describe('perf-lab-alt main', () => {
  it('bad arguments exit 64 with the usage and start nothing', async () => {
    const f = fake();
    expect(await altMain(['--pool', '3'], f.deps)).toBe(EXIT_USAGE);
    expect(f.events).toEqual([]);
  });
  it('a real run without AC_PASSWORD exits 64 before any step; with it the steps run', async () => {
    const f = fake();
    expect(await altMain(A(), f.deps, {})).toBe(64);
    expect(f.events).toEqual([]);
    expect(await altMain(A(['--dry-run']), f.deps, {})).toBe(0);
    expect(await altMain(A(), f.deps, { AC_PASSWORD: 'x' })).toBe(0);
    expect(f.events).toContain('step perf-ab');
  });
  it('--dry-run prints the plan and exits 0 without a single step', async () => {
    const f = fake();
    expect(await altMain(A(['--dry-run']), f.deps)).toBe(0);
    expect(f.events).toEqual([]);
    const plan = planLines(opts());
    expect(plan.join('\n')).toMatch(/bridge .*bridge\.ts 9090 ace\.example\.test 9000/);
    expect(plan.join('\n')).toMatch(/perf-ab .*--aa/);
  });
  it('stepArgvs addresses the bridge with the flags, not a built-in address', () => {
    expect(stepArgvs(opts(['--server-port', '9100', '--bridge-port', '9190']), 'abc', '/w/perf-out').bridge).toEqual(['npx', 'tsx', 'services/ws-tcp-bridge/src/bridge.ts', '9190', HOST, '9100']);
  });
});

describe('syntheticSha (real git in a temp dir)', () => {
  const git = (cwd: string, ...a: string[]): string => spawnSync('git', a, { cwd, encoding: 'utf8' }).stdout.trim();
  it('gives the same sha for the same tree and a different one when a file changes; perf-out is not part of the tree', () => {
    const d = tmp();
    writeFileSync(join(d, 'a.txt'), 'one\n');
    const s1 = syntheticSha(d);
    expect(s1).toMatch(/^[0-9a-f]{40}$/);
    mkdirSync(join(d, 'perf-out'), { recursive: true });
    writeFileSync(join(d, 'perf-out', 'x.json'), '{}');
    expect(syntheticSha(d)).toBe(s1);
    writeFileSync(join(d, 'a.txt'), 'two\n');
    expect(syntheticSha(d)).not.toBe(s1);
    expect(git(d, 'rev-parse', 'HEAD')).toBe(syntheticSha(d));
    expect(existsSync(join(d, '.git', SYNTHETIC_MARKER))).toBe(true);
  });
  it('is stable across a fresh directory with identical content (floors keyed by the sha survive a re-sync)', () => {
    const a = tmp(), b = tmp();
    for (const d of [a, b]) { writeFileSync(join(d, 'a.txt'), 'same\n'); mkdirSync(join(d, 'sub')); writeFileSync(join(d, 'sub', 'b.txt'), 'x\n'); }
    expect(syntheticSha(a)).toBe(syntheticSha(b));
  });
  it('never moves HEAD of a real checkout: it returns that HEAD and leaves the repo alone', () => {
    const d = tmp();
    spawnSync('git', ['init', '-q'], { cwd: d });
    writeFileSync(join(d, 'a.txt'), 'real\n');
    spawnSync('git', ['add', '-A'], { cwd: d });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'real'], { cwd: d });
    const head = git(d, 'rev-parse', 'HEAD');
    writeFileSync(join(d, 'a.txt'), 'dirty\n');
    expect(syntheticSha(d)).toBe(head);
    expect(git(d, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(d, 'status', '--porcelain')).toBe('M a.txt');
    expect(existsSync(join(d, '.git', SYNTHETIC_MARKER))).toBe(false);
  });
});

describe('killProcessGroup (real processes)', () => {
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  it('stops the group leader AND a grandchild it spawned', async () => {
    const child = spawn('sh', ['-c', 'sleep 60 & echo $!; wait'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const grand = await new Promise<number>((res) => child.stdout!.once('data', (d: Buffer) => res(Number(d.toString().trim()))));
    expect(alive(child.pid!)).toBe(true);
    expect(alive(grand)).toBe(true);
    await killProcessGroup(child.pid!, 100);
    await new Promise((r) => setTimeout(r, 200));
    expect(alive(grand)).toBe(false);
    expect(spawnSync('ps', ['-o', 'stat=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout.trim()).toMatch(/^(Z|)$/);
  });
  it('escalates to KILL for a leader that ignores TERM, and tolerates a group that is already gone', async () => {
    const child = spawn('sh', ['-c', "trap '' TERM; sleep 60 & wait"], { detached: true, stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 200));
    await killProcessGroup(child.pid!, 100);
    await new Promise((r) => setTimeout(r, 200));
    expect(spawnSync('ps', ['-o', 'stat=', '-p', String(child.pid)], { encoding: 'utf8' }).stdout.trim()).toMatch(/^(Z|)$/);
    await expect(killProcessGroup(child.pid!, 10)).resolves.toBeUndefined();
  });
  it('sends TERM first, then KILL, to the NEGATIVE pid', async () => {
    const sent: [number, string][] = [];
    await killProcessGroup(77, 1, (pid, sig) => { sent.push([pid, sig]); });
    expect(sent).toEqual([[-77, 'SIGTERM'], [-77, 'SIGKILL']]);
  });
});

describe('perf-alt wrapper', () => {
  function wfake(onPath = true, code = 0): { deps: WrapperDeps; ran: string[][]; logs: string[] } {
    const ran: string[][] = [], logs: string[] = [];
    return { ran, logs, deps: { altpcOnPath: () => onPath, runAltpc: async (a) => { ran.push(a); return code; }, log: (l) => { logs.push(l); } } };
  }
  it('refuses to run when altpc is not on PATH, with exit 75 and nothing run', async () => {
    const w = wfake(false);
    expect(await wrapperMain(A(), w.deps, ENV)).toBe(75);
    expect(w.ran).toEqual([]);
    expect(ALTPC_MISSING).toMatch(/not on PATH/);
  });
  it('runs altpc with the mapped argv and passes its exit code through', async () => {
    const w = wfake(true, 0);
    expect(await wrapperMain(A(['--owner-present']), w.deps, ENV)).toBe(0);
    expect(w.ran.length).toBe(1);
    expect(w.ran[0]!.slice(0, 15)).toEqual(['run', '--kind', 'perf', '--budget', '110m', '--wait', '5m', '--label', 'alt-aa-dungeon-1', '--own-procs', 'msedge', '--env', `AC_PASSWORD=${PW}`, '--pull', 'perf-out']);
    expect(w.ran[0]).toContain('--idle-min');
  });
  it('says exit 3 is not a failure and passes it through', async () => {
    const w = wfake(true, 3);
    expect(await wrapperMain(A(), w.deps, ENV)).toBe(3);
    expect(w.logs.join('\n')).toMatch(/exit 3 is NOT a failure/);
  });
  it('explains exit 10 and 75 and still passes the code through', async () => {
    const a = wfake(true, 10); expect(await wrapperMain(A(), a.deps, ENV)).toBe(10); expect(a.logs.join('\n')).toMatch(/preflight skipped/);
    const b = wfake(true, 75); expect(await wrapperMain(A(), b.deps, ENV)).toBe(75); expect(b.logs.join('\n')).toMatch(/could not run it/);
  });
  it('--dry-run prints the shell-quoted altpc command (apostrophes survive) and does not need altpc', async () => {
    const w = wfake(false);
    expect(await wrapperMain(A(['--dry-run']), w.deps, {})).toBe(0);
    expect(w.ran).toEqual([]);
    expect(w.logs[0]).toMatch(/^altpc run --kind perf --budget 110m /);
    expect(w.logs[0]).toContain("'/mnt/c/Turbine/Asheron'\\''s Call'");
  });
  it('a dry run never prints the password, even when the environment has one, and does not need one', async () => {
    const w = wfake(false);
    expect(await wrapperMain(A(['--dry-run']), w.deps, { AC_PASSWORD: 'sekrit-value' })).toBe(0);
    expect(await wrapperMain(A(['--dry-run']), w.deps, {})).toBe(0);
    for (const l of w.logs) { expect(l).not.toContain('sekrit-value'); expect(l).toContain('AC_PASSWORD=<redacted>'); }
  });
  it('with no AC_PASSWORD a real run is a clear error (exit 64) and altpc is never run; the account name is not a fallback', async () => {
    const w = wfake(true);
    expect(await wrapperMain(A(), w.deps, {})).toBe(64);
    expect(await wrapperMain(A(['--account', 'someacct']), w.deps, { AC_PASSWORD: '' })).toBe(64);
    expect(w.ran).toEqual([]);
  });
  it('the password reaches altpc as one --env pair and nowhere else in the argv', async () => {
    const w = wfake(true);
    await wrapperMain(A(), w.deps, { AC_PASSWORD: 'p w' });
    const a = w.ran[0]!;
    expect(a[a.indexOf('--env') + 1]).toBe('AC_PASSWORD=p w');
    expect(a.filter((x) => x.includes('p w')).length).toBe(1);
  });
  it('bad arguments exit 64 before altpc is even looked for', async () => {
    const w = wfake(false);
    expect(await wrapperMain(['--pool', '3'], w.deps, {})).toBe(64);
    expect(await wrapperMain([], w.deps, {})).toBe(64);
    expect(w.ran).toEqual([]);
  });
  it('--help exits 0', async () => { const w = wfake(false); expect(await wrapperMain(['--help'], w.deps, {})).toBe(0); expect(w.logs[0]).toBe(WRAPPER_USAGE); });
});

describe('perf-alt-prep pure parts', () => {
  it('parsePrepArgs reads the three flags and refuses the rest', () => {
    expect(parsePrepArgs(['--sha', 'abcdef1234', '--character', 'Perf Bench Alt', '--town', 'Shoushi'])).toEqual({ sha: 'abcdef1234', character: 'Perf Bench Alt', town: 'Shoushi' });
    expect(() => parsePrepArgs(['--sha', 'zz', '--character', 'a', '--town', 'b'])).toThrow(/--sha/);
    expect(() => parsePrepArgs(['--sha', 'abcdef1234', '--town', 'b'])).toThrow(/--character/);
    expect(() => parsePrepArgs(['--sha', 'abcdef1234', '--character', 'a', '--town'])).toThrow(/needs a value/);
    expect(() => parsePrepArgs(['--x', 'y'])).toThrow(/unknown argument/);
  });
  it('knows The Loom by its landblock (cell 0x526A0293 is in, the training hall 0x7F0301AD is out) and exits it via the Figure of Light then DreamWeave', () => {
    expect(inLoom(0x526a0293)).toBe(true);
    expect(inLoom(0x7f0301ad)).toBe(false);
    expect([...LOOM_EXIT_NAMES]).toEqual(['figure of light', '^dreamweave$']);
  });
});

describe('syntheticSha never initialises inside a real checkout', () => {
  const git = (cwd: string, ...a: string[]): string => spawnSync('git', a, { cwd, encoding: 'utf8' }).stdout.trim();
  it('a subdirectory of a real repository returns that repository\'s HEAD and plants no nested .git', () => {
    const d = tmp();
    spawnSync('git', ['init', '-q'], { cwd: d });
    mkdirSync(join(d, 'sub'));
    writeFileSync(join(d, 'sub', 'a.txt'), 'x\n');
    spawnSync('git', ['add', '-A'], { cwd: d });
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'real'], { cwd: d });
    const head = git(d, 'rev-parse', 'HEAD');
    expect(syntheticSha(join(d, 'sub'))).toBe(head);
    expect(existsSync(join(d, 'sub', '.git'))).toBe(false);
    expect(git(d, 'rev-parse', 'HEAD')).toBe(head);
  });
  it('GIT_* variables in the caller\'s environment do not redirect it: a plain directory still gets its own synthetic repo', () => {
    const d = tmp(), other = tmp();
    writeFileSync(join(d, 'a.txt'), 'x\n');
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = other; process.env.GIT_WORK_TREE = other;
    try { syntheticSha(d); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    expect(existsSync(join(d, '.git', SYNTHETIC_MARKER))).toBe(true);
    expect(existsSync(join(other, 'HEAD'))).toBe(false);
  });
});

describe('killProcessGroup guards', () => {
  it('sends nothing for a pid that is not a real group leader id: 0, 1, negative, NaN, a fraction, or this process', async () => {
    const sent: [number, string][] = [];
    for (const pid of [0, 1, -5, NaN, 1.5, process.pid]) await killProcessGroup(pid, 1, (p, sig) => { sent.push([p, sig]); });
    expect(sent).toEqual([]);
  });
});

describe('lineSplitter', () => {
  it('joins a line cut by a chunk boundary, drops blank lines and CRs, and flushes an unterminated tail', () => {
    const l = lineSplitter();
    expect(l.push('first li')).toEqual([]);
    expect(l.push('ne\r\nsecond\n\nthi')).toEqual(['first line', 'second']);
    expect(l.flush()).toEqual(['thi']);
    expect(l.flush()).toEqual([]);
  });
});

describe('altEnv PATH', () => {
  it('puts $HOME/.local/bin first (the hand-run script did), once, and leaves PATH alone without HOME', () => {
    const o = parseAltArgs(A(), {});
    expect(altEnv(o, { HOME: '/hometest', PATH: '/usr/bin:/bin' }).PATH).toBe('/hometest/.local/bin:/usr/bin:/bin');
    expect(altEnv(o, { HOME: '/hometest', PATH: '/x:/hometest/.local/bin:/usr/bin' }).PATH).toBe('/x:/hometest/.local/bin:/usr/bin');
    expect(altEnv(o, { PATH: '/usr/bin' }).PATH).toBe('/usr/bin');
  });
});

describe('realDeps (real processes, a temp cwd)', () => {
  const quiet = (): { log: (l: string) => void; lines: string[] } => { const lines: string[] = []; return { lines, log: (l) => { lines.push(l); } }; };
  const spec = (name: string, argv: string[], extra: Partial<StepSpec> = {}): StepSpec => ({ name, argv, timeoutS: 20, env: { PATH: process.env.PATH }, ...extra });
  it('after a cancel an ordinary step is not started (143), but a forced cleanup step still runs (the Edge stop after SIGTERM)', async () => {
    const d = tmp(), q = quiet();
    const deps = realDeps(d, { log: q.log });
    deps.cancel();
    expect(deps.cancelled?.()).toBe(true);
    expect(await deps.runStep(spec('ordinary', ['touch', join(d, 'ordinary')]))).toBe(143);
    expect(existsSync(join(d, 'ordinary'))).toBe(false);
    expect(await deps.runStep(spec('edge-stop', ['touch', join(d, 'forced')], { force: true }))).toBe(0);
    expect(existsSync(join(d, 'forced'))).toBe(true);
  });
  it('cancel stops the running step by signalling its process group', async () => {
    const d = tmp(), q = quiet();
    const deps = realDeps(d, { log: q.log });
    const running = deps.runStep(spec('sleeper', ['sleep', '30']));
    await new Promise((r) => setTimeout(r, 300));
    deps.cancel();
    expect(await running).toBe(143);
  });
  it('step output is logged line by line, a line split across chunks stays one line, and an unterminated last line is not lost', async () => {
    const d = tmp(), q = quiet();
    const deps = realDeps(d, { log: q.log });
    const code = await deps.runStep(spec('talk', ['sh', '-c', 'printf "alpha be"; sleep 0.3; printf "ta\\ngamma"']));
    expect(code).toBe(0);
    expect(q.lines).toEqual(['  talk: alpha beta', '  talk: gamma']);
  });
  const hasSs = spawnSync('ss', ['-ltn']).status === 0;
  const bridgeOpts = (port: number): AltOptions => ({ ...parseAltArgs(A(), {}), bridgePort: port });
  it.skipIf(!hasSs)('refuses to start a bridge when something already listens on the port, and spawns nothing', async () => {
    const d = tmp(), q = quiet();
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;
    try {
      expect(await realDeps(d, { log: q.log, bridgeWaitS: 2 }).startBridge(bridgeOpts(port), { PATH: process.env.PATH })).toBeNull();
    } finally { await new Promise((r) => srv.close(r)); }
    expect(q.lines.join('\n')).toMatch(/already has a listener/);
    expect(existsSync(join(d, 'perf-out', 'bridge.log'))).toBe(false);
  });
  it.skipIf(!hasSs)('a bridge that fails to spawn (no npx) returns null without crashing on an unhandled error event', async () => {
    const d = tmp(), q = quiet();
    expect(await realDeps(d, { log: q.log, bridgeWaitS: 3 }).startBridge(bridgeOpts(59871), { PATH: join(d, 'nowhere') })).toBeNull();
    expect(q.lines.join('\n')).toMatch(/could not start/);
  });
  it.skipIf(!hasSs)('a bridge that exits at once is not reported as up', async () => {
    const d = tmp(), q = quiet();
    const bin = join(d, 'bin'); mkdirSync(bin);
    writeFileSync(join(bin, 'npx'), '#!/bin/sh\nexit 1\n'); chmodSync(join(bin, 'npx'), 0o755);
    const t0 = Date.now();
    expect(await realDeps(d, { log: q.log, bridgeWaitS: 20 }).startBridge(bridgeOpts(59872), { PATH: bin })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});

describe('repo hygiene of the new command', () => {
  const files = ['tools/lib/perf-alt.ts', 'tools/perf-lab-alt.ts', 'tools/perf-alt.ts', 'tools/perf-alt-prep.ts', 'tests/verify-perf-lab-alt-command.ts'];
  // The repo is public: no owner user name, host name, LAN address or real perf account in these files. Built from pieces so this file does not contain what it forbids.
  const PRIVATE = new RegExp([['dan', 'ie'], ['Living', 'Rm'], ['2024', '1222-'], ['192', '168', '1', '2\\b'], ['perf', 'alt']].map((p, i) => (i === 3 ? p.join('\\.') : p.join(''))).join('|'), 'i');
  it('carries no private-LAN address, password literal or machine user name', () => {
    for (const f of files) {
      const s = readFileSync(join(ROOT, f), 'utf8');
      expect(s, f).not.toMatch(/\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+(?:\.\d+)?\b/);
      if (!f.startsWith('tests/')) expect(s, f).not.toMatch(/AC_PASSWORD\s*[:=]\s*['"`]/);
      expect(s, f).not.toMatch(/\/home\/[A-Za-z][A-Za-z0-9_-]*\//);
      expect(s, f).not.toMatch(PRIVATE);
    }
  });
  it('has no en or em dash', () => { for (const f of files) expect(readFileSync(join(ROOT, f), 'utf8'), f).not.toMatch(/[\u2013\u2014]/); });
  it('perf-out/ is git-ignored, so pulled results are not synced back to the alt PC, pruned there, or committed', () => {
    expect(readFileSync(join(ROOT, '.gitignore'), 'utf8')).toMatch(/^\/perf-out\/$/m);
    expect(spawnSync('git', ['check-ignore', '-q', 'perf-out/floors/x.json'], { cwd: ROOT }).status).toBe(0);
  });
  it('package.json exposes npm run perf:alt', () => { expect(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts['perf:alt']).toBe('tsx tools/perf-alt.ts'); });
  it('docs/perf-lab.md section 7 names every flag of both usages, and says exit 3 is not a failure', () => {
    const doc = readFileSync(join(ROOT, 'docs/perf-lab.md'), 'utf8');
    const i = doc.indexOf('## 7. ');
    expect(i).toBeGreaterThan(0);
    const sec = doc.slice(i);
    for (const flag of new Set([...ALT_USAGE.matchAll(/--[a-z-]+/g), ...WRAPPER_USAGE.matchAll(/--[a-z-]+/g)].map((m) => m[0]))) expect(sec, flag).toContain(flag);
    expect(sec).toMatch(/\| 3 \|[^\n]*NOT a failure/);
    expect(sec).toContain('dungeon-1');
    expect(OUT_DIR).toBe('perf-out');
  });
  it('defaultAltOptions is a fresh object each call (no shared mutable state between parses)', () => { expect(defaultAltOptions()).not.toBe(defaultAltOptions()); });
});
