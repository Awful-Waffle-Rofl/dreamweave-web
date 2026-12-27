/**
 * DreamWeave debuff feed: the wire (debuffWire.ts) into the store (debuffStore.ts), over the shared session glue
 * (feedSession.ts).
 */
import { DEBUFF_UPDATE, buildDebuffSubscribeMessage, parseDebuffUpdate, type DebuffUpdate } from './debuffWire.js';
import type { DebuffStore } from './debuffStore.js';
import { SubscribedFeed, type FeedDeps, type FeedSpec } from './feedSession.js';

export type DebuffFeedDeps = FeedDeps<DebuffStore>;

const SPEC: FeedSpec<DebuffUpdate> = {
  name: 'debuff feed',
  updateOpcode: DEBUFF_UPDATE,
  subscribeMessage: () => buildDebuffSubscribeMessage(),
  parse: parseDebuffUpdate,
};

export class DebuffFeed extends SubscribedFeed<DebuffUpdate> {
  constructor(deps: DebuffFeedDeps) { super(SPEC, deps); }
}
