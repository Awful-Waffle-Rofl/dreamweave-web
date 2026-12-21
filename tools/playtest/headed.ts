/**
 * run-guides --headed: ask the sim job manager to restart the job's browser as a HEADED one (a visible window on the owner's desktop) before the session pages open.
 * The request goes through the existing file protocol (tools/lib/browser-ctl.ts); the debugging port and attach endpoint are unchanged across the restart, so the run attaches afterwards as usual.
 * Never falls back to headless: a machine without the `headed` capability, a refusal, or any other failure throws HeadedError, and the run exits as a setup failure.
 */
import { EXIT } from './runner-core.ts';
import { BrowserCtl, CtlError, ctlEnv, launchRefusal, type CtlEnv, type CtlReply, type LaunchSpec } from '../lib/browser-ctl.ts';

export class HeadedError extends Error {}

const HINT = 'a headed run needs the machine\'s headed config and `sim submit --class exclusive`';

export interface HeadedDeps {
  env: CtlEnv;
  /** Send one launch request and wait for its reply (default: the BrowserCtl file protocol over `env.dir`). */
  request: (spec: LaunchSpec) => Promise<CtlReply>;
}

/** The real dependencies: process environment, file protocol. */
export function realHeadedDeps(procEnv: NodeJS.ProcessEnv = process.env): HeadedDeps {
  const env = ctlEnv(procEnv);
  let ctl: BrowserCtl | null = null;
  return { env, request: async (spec) => { ctl ??= new BrowserCtl(env.dir as string, { waitS: env.waitS }); return ctl.request(spec); } };
}

/** Request one headed launch. Resolves with the manager's reply; throws HeadedError (with the reason and a hint) when the machine lacks `headed`, or the request is refused or fails. */
export async function requestHeaded(deps: HeadedDeps): Promise<CtlReply> {
  const spec: LaunchSpec = { mode: 'headed', dsf: null };
  const why = launchRefusal(spec, deps.env);
  if (why !== null) throw new HeadedError(`--headed: ${why} (${HINT})`);
  try { return await deps.request(spec); } catch (e) {
    if (e instanceof CtlError) throw new HeadedError(`--headed: ${e.message} (${HINT})`);
    throw new HeadedError(`--headed: the restart request failed: ${(e as Error).message}`);
  }
}

/**
 * The attach rule: the manager restarts only the job's own browser (the one AC_ATTACH names), so a headed request is meaningful only when the run attaches to that endpoint. With no attach the run
 * would launch its OWN (headless) browser, and with a different `--attach` it would drive another one: either way the visible window would not be the one used. Returns the refusal or null.
 */
export function attachRefusal(attach: string | undefined, envAttach: string | undefined): string | null {
  if (!attach) return '--headed: no browser to attach to (AC_ATTACH / --attach unset): the run would launch its own headless browser, not the restarted one';
  if (attach !== (envAttach || undefined)) return `--headed: the run attaches to ${attach}, which is not the job's browser (AC_ATTACH ${envAttach ? envAttach : 'unset'}): the manager restarts only the job's browser`;
  return null;
}

/** The run's one call: without `--headed` nothing is sent and nothing is read (null); with it, one headed request (see requestHeaded). `deps` is a thunk so a plain run never even reads the environment. */
export async function headedForRun(headed: boolean, deps: () => HeadedDeps): Promise<CtlReply | null> {
  if (!headed) return null;
  return requestHeaded(deps());
}

export interface HeadedStepOptions {
  headed: boolean;
  /** The attach endpoint the run resolved (`--attach` or AC_ATTACH). */
  attach: string | undefined;
  envAttach: string | undefined;
  deps: () => HeadedDeps;
  log: (s: string) => void;
  error: (s: string) => void;
}

/** The run's headed step: null to carry on, or the exit code to stop with (EXIT.SETUP; nothing was opened). */
export async function headedStep(o: HeadedStepOptions): Promise<number | null> {
  try {
    if (o.headed) { const why = attachRefusal(o.attach, o.envAttach); if (why !== null) throw new HeadedError(why); }
    const r = await headedForRun(o.headed, o.deps);
    if (r !== null) o.log(`[run] headed browser started (pid ${r.pid}, renderer ${r.renderer})`);
    return null;
  } catch (e) {
    if (!(e instanceof HeadedError)) throw e;
    o.error(e.message);
    return EXIT.SETUP;
  }
}

/** Run the headed step, and only when it lets the run continue run `open` (the sessions' browser and pages): the restart always comes first, and a stop opens nothing. */
export async function openAfterHeaded<T>(o: HeadedStepOptions, open: () => Promise<T>): Promise<{ stop: number } | { value: T }> {
  const stop = await headedStep(o);
  if (stop !== null) return { stop };
  return { value: await open() };
}
