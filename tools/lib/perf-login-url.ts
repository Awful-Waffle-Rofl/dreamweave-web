/**
 * The perf account's login URL for a perf tool that logs in itself (perf-crowd-restore, perf-world-reset, perf-drawcall-probe): the same URL perf-ablate's session loads
 * (`ablateGameUrl`), `diag=1` and `debug=1`, with `cb` naming the tool. `debug=1` is what a production-shaped build (the night step's static server) needs to install
 * `window.__ac` / `window.acDebug`; without it the login waits 120 s for a first-run screen or `window.__ac` that never comes ("AC_DW_FILES_DIR is set but neither the
 * first-run screen nor window.__ac appeared") and the tool fails with exit 2. The Vite dev server always has the globals, so it changes nothing there.
 * A tool that needs more page params (perf-scenario goto: degmul, renderAdapt, --param) passes them as `extra`; `debug=1` is added unless `extra` already sets `debug`.
 * A dynamic import of game-session keeps this module free to import from tests.
 */
export async function perfLoginUrl(cb: string, env: NodeJS.ProcessEnv = process.env, extra: Array<[string, string]> = []): Promise<string> {
  const { gameUrl, ownFilesBootParams, withToolDiagnostics } = await import('./game-session.ts');
  const base = gameUrl({ role: 'perf', cb, params: [], env });
  const own: Array<[string, string]> = [...ownFilesBootParams(env), ...extra];
  const params: Array<[string, string]> = own.some(([k]) => k === 'debug') ? own : [...own, ['debug', '1']];
  return gameUrl({ role: 'perf', cb, params: withToolDiagnostics(base, params), env });
}
