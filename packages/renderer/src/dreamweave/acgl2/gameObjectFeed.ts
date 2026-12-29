/** The object feed as the game builds it (main.ts): the host's sources plus DreamWeave's off-camera cull and work budget, which the game cannot leave out. */
import { Acgl2ObjectFeed, FEED_WORK_BUDGET_MS, type ObjectFeedSources } from './objectFeed.js';
import { offCameraFeedSources, type OffCameraHost } from '../perf/offCameraPose.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';

/** `?buildbudget=`: a crowd's model builds and recolouring are spread over frames by time (FEED_WORK_BUDGET_MS) and finished as their textures arrive. On in DreamWeave; `=0` restores the count cap and the backoff alone. */
export const BUILD_BUDGET_DREAMWEAVE_DEFAULT = true;
const buildBudgetOn = pagePerfSwitch('buildbudget', BUILD_BUDGET_DREAMWEAVE_DEFAULT);
const workBudgetMs = (): number => (buildBudgetOn() ? FEED_WORK_BUDGET_MS : 0);

export function createGameObjectFeed(sources: Omit<ObjectFeedSources, 'offCamera' | 'frameEnds' | 'workBudgetMs'>, offCamera: OffCameraHost, onError?: (where: string, err: unknown) => void): Acgl2ObjectFeed {
  return new Acgl2ObjectFeed({ ...sources, ...offCameraFeedSources(offCamera), workBudgetMs }, onError);
}
