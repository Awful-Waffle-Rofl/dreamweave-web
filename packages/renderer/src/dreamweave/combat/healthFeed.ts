/**
 * DreamWeave health feed: the wire (healthWire.ts) into the store (healthStore.ts), over the shared session glue
 * (feedSession.ts). An old server never answers, which leaves the store empty and not ready.
 */
import { HEALTH_UPDATE, buildHealthSubscribeMessage, parseHealthUpdate, type HealthUpdate } from './healthWire.js';
import type { HealthStore } from './healthStore.js';
import { SubscribedFeed, type FeedDeps, type FeedSpec } from './feedSession.js';

export type HealthFeedDeps = FeedDeps<HealthStore>;

const SPEC: FeedSpec<HealthUpdate> = {
  name: 'health feed',
  updateOpcode: HEALTH_UPDATE,
  subscribeMessage: () => buildHealthSubscribeMessage(),
  parse: parseHealthUpdate,
};

export class HealthFeed extends SubscribedFeed<HealthUpdate> {
  constructor(deps: HealthFeedDeps) { super(SPEC, deps); }
}
