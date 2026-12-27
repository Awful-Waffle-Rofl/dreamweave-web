/** The object feed as the game builds it (main.ts): the host's sources plus DreamWeave's off-camera cull, which the game cannot leave out. */
import { Acgl2ObjectFeed, type ObjectFeedSources } from './objectFeed.js';
import { offCameraFeedSources, type OffCameraHost } from '../perf/offCameraPose.js';

export function createGameObjectFeed(sources: Omit<ObjectFeedSources, 'offCamera' | 'frameEnds'>, offCamera: OffCameraHost, onError?: (where: string, err: unknown) => void): Acgl2ObjectFeed {
  return new Acgl2ObjectFeed({ ...sources, ...offCameraFeedSources(offCamera) }, onError);
}
