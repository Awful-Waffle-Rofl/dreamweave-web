/**
 * perf-scenario - the perf lab's scenario CLI (plan: docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 4, PR1).
 *
 *   npx tsx tools/perf-scenario.ts list                     scenarios and sets
 *   npx tsx tools/perf-scenario.ts check [<name>|--all]     validate scenario files (default --all) and sets.json; no browser
 *   npx tsx tools/perf-scenario.ts import <file>            validate a captured dwscene-<name>.json, write perf-lab/scenarios/<name>.json
 *   npx tsx tools/perf-scenario.ts scene <name>...          the `--scene <realm>:0x<LLLL>` flags a scheduler job for these scenarios needs (sim run --class exclusive ...); no browser
 *   npx tsx tools/perf-scenario.ts goto <name>              LIVE: log in, teleport to the scenario, (spawn its crowd,) apply its pins, report each pin, remove the crowd
 *
 * Exit codes: 0 ok; 2 bad arguments or an invalid file; 3 (goto) the teleport never landed, a spawn failed (CrowdSpawnError) or a pin did not hold;
 * 75 (goto) another tool holds the account (game-session). `goto` is the live gate for every later perf tool's pins: it
 * claims the perf account like any live tool, so run it under the live-stack lock (CLAUDE.md "Live gfx-ab").
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import {
  SCENARIO_DIR, SETS_FILE, readPinsTask, sceneFlagFor, gotoScenarioTask, listScenarioNames, loadScenario, loadSet, parseScenario, readSets, scenarioPath, serializeScenario,
  type PinReport,
} from './lib/perf-scenario.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { CrowdSpawnError, CrowdTargetError, assertLocalCrowdTarget, cleanupCrowdIfAny, hasCrowd } from './lib/crowd-spawn.ts';

const out = (s: string): void => { console.log(s); };

export function cmdList(dir = SCENARIO_DIR, setsFile = SETS_FILE): string[] {
  const lines: string[] = [];
  for (const n of listScenarioNames(dir)) {
    const s = loadScenario(n, dir);
    const spawned = (s.population.spawn ?? []).reduce((a, e) => a + (e.count ?? e.offsets?.length ?? 0), 0);
    lines.push(`${n}  ${s.teleport.replace('@teleloc ', '')}  heading ${s.heading}  ${s.preset}  tod ${s.pins.timeOfDay}${spawned ? `  spawns ${spawned}` : ''}`);
  }
  const sets = readSets(setsFile).sets;
  for (const k of Object.keys(sets)) lines.push(`set ${k}: ${loadSet(k, setsFile, dir).join(', ')}`);
  return lines;
}

/** The distinct `--scene` flags (in first-seen order) for these scenarios, one string ready to paste into a `sim run`/`sim submit` line. Throws for an unknown scenario. */
export function cmdScene(names: string[], dir = SCENARIO_DIR): string {
  return [...new Set(names.map((n) => sceneFlagFor(loadScenario(n, dir))))].join(' ');
}

/** Validate scenarios (all, or one) and the sets file. Returns the problem lines (empty = clean). */
export function cmdCheck(names: string[] | 'all', dir = SCENARIO_DIR, setsFile = SETS_FILE): string[] {
  const problems: string[] = [];
  for (const n of names === 'all' ? listScenarioNames(dir) : names) {
    try { loadScenario(n, dir); } catch (err) { problems.push((err as Error).message); }
  }
  if (names === 'all') {
    try { for (const k of Object.keys(readSets(setsFile).sets)) loadSet(k, setsFile, dir); } catch (err) { problems.push((err as Error).message); }
    if (listScenarioNames(dir).length === 0) problems.push(`no scenarios under ${dir}`);
  }
  return problems;
}

/** Validate `file` and write its canonical form to `<dir>/<name>.json`. Returns the path written. */
export function cmdImport(file: string, dir = SCENARIO_DIR): string {
  if (!existsSync(file)) throw new Error(`no such file: ${file}`);
  const s = parseScenario(readFileSync(file, 'utf8'), basename(file));
  const dest = scenarioPath(s.name, dir);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, serializeScenario(s));
  return dest;
}

export function formatReport(rep: PinReport): string[] {
  return rep.checks.map((c) => `${c.ok ? 'ok  ' : 'FAIL'} ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}${c.reason ? ` (${c.reason})` : ''}`);
}

async function cmdGoto(name: string): Promise<number> {
  const s = loadScenario(name);
  const { closeOwnPageWithBrowser, enterWorld, paramArgs, sessionArgs } = await import('./lib/game-session.ts');
  // debug=1 (through perfLoginUrl): gotoScenarioTask reads window.__ac, which a production-shaped build installs only with it.
  const url = await perfLoginUrl('perf-scenario', process.env, [['degmul', String(s.pins.degmul)], ['renderAdapt', String(s.pins.renderAdapt)], ...paramArgs()]);
  // A scenario with population.spawn sends @createliveops / @teleloc / @delete: local server only, no override. The URL is judged here, before any login; the page's own connection (an attached browser included) is judged after it, before the first command.
  if (hasCrowd(s)) {
    try { assertLocalCrowdTarget(url); } catch (e) {
      if (e instanceof CrowdTargetError) { console.error(`[perf-scenario] ${name}: refused: ${e.message}`); return 2; }
      throw e;
    }
  }
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-scenario', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const perfPage = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  try {
    const { arrived, report } = await gotoScenarioTask(perfPage, s);
    if (!arrived || !report) { console.error(`[perf-scenario] ${name}: the teleport never reached its target cell and position (within 2 m)`); return 3; }
    for (const l of formatReport(report)) out(`[perf-scenario] ${l}`);
    // A second PURE read (nothing written) 2 s on: the pins must still hold after more frames have run since the first judgement.
    await perfPage.waitForTimeout(2000);
    const again = await readPinsTask(perfPage, s);
    if (!report.held || !again.held) { console.error(`[perf-scenario] ${name}: a pin did not hold`); return 3; }
    out(`[perf-scenario] ${name}: every pin held`);
    return 0;
  } catch (e) {
    if (e instanceof CrowdSpawnError) { console.error(`[perf-scenario] ${name}: ${e.message}`); return 3; }
    if (e instanceof CrowdTargetError) { console.error(`[perf-scenario] ${name}: refused: ${e.message}`); return 2; }
    throw e;
  } finally {
    // A scenario with population.spawn: take its crowd away again (PERF_CROWD_KEEP=1 leaves it; the 3600 s lifespan expires it either way).
    await cleanupCrowdIfAny(perfPage, s, (m) => out(`[perf-scenario] ${m}`));
  }
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'list') { for (const l of cmdList()) out(l); return 0; }
    if (cmd === 'check') {
      const arg = rest[0];
      const problems = cmdCheck(arg === undefined || arg === '--all' ? 'all' : [arg]);
      for (const p of problems) console.error(p);
      out(problems.length ? `check: ${problems.length} problem(s)` : 'check: ok');
      return problems.length ? 2 : 0;
    }
    if (cmd === 'scene') {
      if (rest.length === 0) { console.error('usage: perf-scenario scene <name>...'); return 2; }
      out(cmdScene(rest));
      return 0;
    }
    if (cmd === 'import') {
      if (!rest[0]) { console.error('usage: perf-scenario import <dwscene-name.json>'); return 2; }
      out(`wrote ${cmdImport(resolve(rest[0]))}`);
      return 0;
    }
    if (cmd === 'goto') {
      if (!rest[0]) { console.error('usage: perf-scenario goto <name>'); return 2; }
      return await cmdGoto(rest[0]);
    }
  } catch (err) { console.error((err as Error).message); return 2; }
  console.error('usage: perf-scenario list | check [name|--all] | scene <name>... | import <file> | goto <name>');
  return 2;
}

// Run only as the entry point: the selftest imports cmdList/cmdCheck/cmdImport.
if (process.argv[1] && /perf-scenario\.ts$/.test(process.argv[1]) && !process.argv[1].endsWith('lib/perf-scenario.ts')) {
  void main(process.argv.slice(2)).then(async (code) => {
    if (process.argv[2] === 'goto') { const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts'); await exitAfterClosingOwnPages(code); } else process.exit(code);
  });
}
