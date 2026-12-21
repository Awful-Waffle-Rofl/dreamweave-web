/**
 * run-guides --headed: ask the sim job manager to restart the job's browser as a HEADED one (a visible window on the owner's desktop) before the session pages open.
 * The request goes through the existing file protocol (tools/lib/browser-ctl.ts); the debugging port and attach endpoint are unchanged across the restart, so the run attaches afterwards as usual.
 * Never falls back to headless: a machine without the `headed` capability, a refusal, or any other failure throws HeadedError, and the run exits as a setup failure.
 */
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

/** The run's one call: without `--headed` nothing is sent and nothing is read (null); with it, one headed request (see requestHeaded). `deps` is a thunk so a plain run never even reads the environment. */
export async function headedForRun(headed: boolean, deps: () => HeadedDeps): Promise<CtlReply | null> {
  if (!headed) return null;
  return requestHeaded(deps());
}
