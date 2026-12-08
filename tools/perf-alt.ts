/**
 * perf-alt - the main-PC wrapper for the alt-PC lab: `npm run perf:alt -- --server-host <ACE host> [options]`. It checks the arguments, then runs
 *
 *   altpc run --kind perf --budget <ceiling + 20m> --wait <w> --label <l> --own-procs msedge --pull perf-out -- npx tsx tools/perf-lab-alt.ts <flags>
 *
 * from the current directory (altpc syncs it to the alt PC, takes the perf lease and the quiet gate, runs the alt command there and pulls perf-out/
 * back). Everything else is in tools/perf-lab-alt.ts and docs/perf-lab.md section 7. `--owner-present` runs with PERF_IDLE_MIN_SECS=0 for that run only;
 * it changes nothing in altpc's own configuration. Exit code: altpc's, which is the alt command's (3 = floor not complete yet, NOT a failure).
 */
import { spawn, spawnSync } from 'node:child_process';
import { EXIT_USAGE, PASSWORD_ENV, PASSWORD_REDACTED, WRAPPER_USAGE, altpcArgv, describeExit, parseWrapperArgs, passwordProblem } from './lib/perf-alt.ts';

export const ALTPC_MISSING = 'altpc is not on PATH (the dispatcher lives in the altpc repo; its bin is normally ~/.local/bin/altpc). Nothing was synced or started.';

/** Is `altpc` an executable on PATH? */
export function altpcOnPath(env: NodeJS.ProcessEnv = process.env): boolean {
  return spawnSync('sh', ['-c', 'command -v altpc >/dev/null 2>&1'], { env, stdio: 'ignore' }).status === 0;
}

export interface WrapperDeps {
  altpcOnPath(): boolean;
  /** Run altpc with these args from the current directory, output inherited; resolve with its exit code. */
  runAltpc(args: string[]): Promise<number>;
  log(line: string): void;
}

export function realWrapperDeps(): WrapperDeps {
  return {
    altpcOnPath: () => altpcOnPath(),
    runAltpc: (args) => new Promise<number>((res) => {
      const c = spawn('altpc', args, { stdio: 'inherit' });
      const fwd = (s: NodeJS.Signals): void => { c.kill(s); };
      process.on('SIGINT', fwd); process.on('SIGTERM', fwd);
      c.once('error', () => res(75));
      c.once('close', (code, sig) => { process.off('SIGINT', fwd); process.off('SIGTERM', fwd); res(code ?? (sig === 'SIGINT' ? 130 : 143)); });
    }),
    log: (l) => console.log(l),
  };
}

export async function main(argv: string[], deps: WrapperDeps = realWrapperDeps(), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let w;
  try { w = parseWrapperArgs(argv, env); } catch (e) { console.error(`[perf-alt] ${(e as Error).message}\n${WRAPPER_USAGE}`); return EXIT_USAGE; }
  if (w.help) { deps.log(WRAPPER_USAGE); return 0; }
  if (w.dryRun) {
    const args = altpcArgv(w, PASSWORD_REDACTED);
    deps.log(`altpc ${args.map((a) => (/^[A-Za-z0-9_@%+=:,./<>-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(' ')}`);
    return 0;
  }
  const noPassword = passwordProblem(env);
  if (noPassword) { console.error(`[perf-alt] ${noPassword}`); return EXIT_USAGE; }
  const args = altpcArgv(w, env[PASSWORD_ENV]!);
  if (!deps.altpcOnPath()) { console.error(`[perf-alt] ${ALTPC_MISSING}`); return 75; }
  deps.log(`[perf-alt] altpc run: A/A floor build of ${w.alt.scenario}, label ${w.alt.label}, ${w.ownerPresent ? 'owner present (idle gate off for this run)' : 'idle gate on'}`);
  const code = await deps.runAltpc(args);
  const rep = describeExit('perf-ab', code);
  if (code === 0) deps.log('[perf-alt] done: exit 0, a result was written; the pulled files are under perf-out/ (see altpc\'s "results" line above)');
  else if (rep.kind === 'not-complete') deps.log(`[perf-alt] exit 3 is NOT a failure: ${rep.text.replace(/^perf-ab exit 3: NOT a failure\. /, '')}`);
  else deps.log(`[perf-alt] exit ${code}: ${rep.kind === 'skipped' ? rep.text : code === 75 ? 'altpc could not run it (lease held, alt PC unreachable or busy); nothing was measured. See altpc\'s own message above' : 'see the lines above for the failing step (the alt command prints a RESULT line)'}`);
  return code;
}

if (process.argv[1] && /perf-alt\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
}
