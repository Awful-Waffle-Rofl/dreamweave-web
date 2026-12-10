/**
 * perf-step-tools - the three live perf tools as steps (tools/lib/perf-steps-lib.ts): perf-ablate, probe-indoor-shots and perf-pixel-twin.
 *
 * Each adapter parses the step's arguments with the tool's OWN parser (so a step accepts exactly what the CLI accepts, plus nothing the runner owns), loads the scenario,
 * says what page URL and window the tool needs, and runs the tool's on-session entry point (ablateOnSession, shotsOnSession, twinOnSession): the measurement code is the
 * CLI's, not a copy. The runner picks where each step writes (`where.runDir`/`where.label`).
 */
import { join } from 'node:path';
import { LIVE_VIEWPORT, ablateGameUrl, ablateOnSession, formatSummary, parseArgs as parseAblateArgs, type PerfAblateDeps } from '../perf-ablate.ts';
import { withTimeOfDay, parseArgs as parseTwinArgs, twinOnSession } from '../perf-pixel-twin.ts';
import { SHOTS_VIEWPORT, shotsOnSession, type ShotsOptions } from '../probe-indoor-shots.ts';
import { loadScenario, gotoScenarioTask, type PerfScenario } from './perf-scenario.ts';
import { readRenderer } from './perf-renderer.ts';
import { parseRetries } from './perf-pixel-retry.ts';
import { StepUsageError, type ParsedStep, type StepSpec, type StepTool, type StepToolName } from './perf-steps-lib.ts';

/** What a tool run on a session needs from the real world: the deps the tools already take (goto, settle, readPins, cleanup, crowdSnapshot, now, log). */
export interface StepToolEnv { deps: PerfAblateDeps; env: NodeJS.ProcessEnv; load?: (name: string) => PerfScenario }

const usage = <T>(f: () => T): T => { try { return f(); } catch (e) { throw e instanceof StepUsageError ? e : new StepUsageError((e as Error).message); } };

function ablateTool(x: StepToolEnv): StepTool {
  return {
    name: 'ablate',
    parse(step, where): ParsedStep {
      const argv = ['--scenario', step.scenario, ...step.args, '--label', where.label, '--runs-dir', where.runDir, ...(where.attended ? ['--attended'] : [])];
      const opts = usage(() => parseAblateArgs(argv));
      const scenario = usage(() => (x.load ?? loadScenario)(step.scenario));
      return {
        scenario, spawns: true, viewport: LIVE_VIEWPORT,
        url: () => ablateGameUrl(scenario.pins, x.env, argv),
        async run(ctx) {
          const out = await ablateOnSession(opts, x.deps, scenario, ctx.pre, { page: ctx.session.page, close: () => ctx.session.close() }, ctx.prepared ?? undefined, ctx.onPrepared);
          if (out.result) for (const l of formatSummary(out.result)) console.log(l);
          return out.exitCode;
        },
      };
    },
  };
}

function twinTool(x: StepToolEnv): StepTool {
  return {
    name: 'pixel-twin',
    parse(step, where): ParsedStep {
      const argv = ['--scenario', step.scenario, ...step.args, '--label', where.label, '--runs-dir', where.runDir, ...(where.attended ? ['--attended'] : [])];
      const opts = usage(() => parseTwinArgs(argv));
      const scenario = withTimeOfDay(usage(() => (x.load ?? loadScenario)(step.scenario)), opts.timeOfDay);
      return {
        scenario, spawns: true, viewport: LIVE_VIEWPORT,
        url: () => ablateGameUrl(scenario.pins, x.env, argv),
        run: (ctx) => twinOnSession(opts, x.deps, scenario, ctx.pre, ctx.session.page, ctx.prepared ?? undefined, ctx.onPrepared),
      };
    },
  };
}

const SHOTS_FLAGS = ['--on', '--off', '--headings', '--warm', '--settle-ms', '--retries', '--param'];

function shotsTool(x: StepToolEnv): StepTool {
  return {
    name: 'indoor-shots',
    parse(step, where): ParsedStep {
      const a = step.args;
      const val = (k: string): string | undefined => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
      for (let i = 0; i < a.length; i++) {
        if (!a[i]!.startsWith('--')) continue;
        if (!SHOTS_FLAGS.includes(a[i]!)) throw new StepUsageError(`indoor-shots: unknown flag '${a[i]}' (it takes ${SHOTS_FLAGS.join(' ')})`);
        if (a[i + 1] === undefined) throw new StepUsageError(`indoor-shots: ${a[i]} needs a value`);
        i++;
      }
      const onJs = val('--on'), offJs = val('--off');
      if (!onJs || !offJs) throw new StepUsageError('indoor-shots: --on "<page expr>" and --off "<page expr>" are required');
      const headings = (val('--headings') ?? Array.from({ length: 24 }, (_, i) => i * 15).join(',')).split(',').map(Number);
      if (headings.some((h) => !Number.isFinite(h) || h < 0 || h >= 360)) throw new StepUsageError('indoor-shots: --headings are compass degrees in [0, 360)');
      const o: ShotsOptions = { headings, onJs, offJs, warm: Number(val('--warm') ?? 4), settleMs: Number(val('--settle-ms') ?? 2500), retries: usage(() => parseRetries(val('--retries'))) };
      if (!Number.isFinite(o.warm) || !Number.isFinite(o.settleMs)) throw new StepUsageError('indoor-shots: --warm and --settle-ms are numbers');
      const scenario = usage(() => (x.load ?? loadScenario)(step.scenario));
      // The pins' page URL, like the pixel twin's session (the standalone tool opens a URL without degmul / renderAdapt and does not check them); only --param is read from the argv.
      const urlArgv = a.flatMap((v, i) => (v === '--param' ? ['--param', a[i + 1]!] : []));
      return {
        scenario, spawns: false, viewport: SHOTS_VIEWPORT,
        url: () => ablateGameUrl(scenario.pins, x.env, urlArgv),
        async run(ctx) {
          const rendererAtLogin = ctx.prepared ? undefined : await readRenderer(ctx.session.page);
          return shotsOnSession(
            ctx.session.page, scenario, o, join(where.runDir, where.label), { goto: (p, s) => gotoScenarioTask(p, s, { spawn: false }), log: ctx.log },
            ctx.prepared ?? undefined, ctx.onPrepared, rendererAtLogin,
          );
        },
      };
    },
  };
}

export function stepTools(x: StepToolEnv): Map<StepToolName, StepTool> {
  return new Map<StepToolName, StepTool>([['ablate', ablateTool(x)], ['pixel-twin', twinTool(x)], ['indoor-shots', shotsTool(x)]]);
}

/** Parse every step with its tool, before anything live: the first bad step throws a StepUsageError naming it. */
export function parseAll(steps: readonly StepSpec[], labels: readonly string[], tools: ReadonlyMap<StepToolName, StepTool>, where: { runDir: string; attended: boolean }): ParsedStep[] {
  return steps.map((s, i) => {
    try { return tools.get(s.tool)!.parse(s, { label: labels[i]!, runDir: where.runDir, attended: where.attended }); }
    catch (e) { throw new StepUsageError(`step ${i + 1} (${s.tool} ${s.scenario}): ${(e as Error).message}`); }
  });
}
