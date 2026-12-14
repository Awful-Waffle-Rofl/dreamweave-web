/**
 * The pinned page URL of a perf-lab session (moved here from the retired doorway cull A/B probe's session helpers, which the world-feature shot probes still use).
 */
import { gameUrl, paramArgs, withToolDiagnostics } from './game-session.ts';
import type { PerfScenario } from './perf-scenario.ts';

/**
 * The page URL for a session whose pins must hold: the scenario's two URL switches, `?degmul=` and `?renderAdapt=`, are read once at page load
 * (perf-scenario.ts applyPinsJs), so a session that was opened without them can never pin the scenario, whatever applyPinsTask writes afterwards.
 * Built the way perf-ablate's openLiveSession builds its URL (tools/perf-ablate.ts) and perf-ab's liveSessionBody (tools/lib/perf-ab-session.ts).
 * Without `renderAdapt=0` the dynamic-resolution controller runs: it sheds the gfx preset (SceneManager.ts adaptPixelRatio -> frameShed.shed, which
 * drops the shadow effect) and lowers the draw distance (onDrawDistanceSteps), the frame-time-driven state a pixel A/B must not have.
 */
export function pinnedSessionUrl(s: Pick<PerfScenario, 'pins'>, env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): string {
  const base = gameUrl({ params: [], env });
  const given = paramArgs(argv);
  // The probes read window.__ac and window.acDebug, which only a debug=1 page exposes; without it enterWorld waits 120 s and throws. An operator's own debug= wins.
  const debug: Array<[string, string]> = given.some(([k]) => k === 'debug') ? [] : [['debug', '1']];
  const params = withToolDiagnostics(base, [...debug, ['degmul', String(s.pins.degmul)], ['renderAdapt', String(s.pins.renderAdapt)], ...given]);
  return gameUrl({ params, env });
}
