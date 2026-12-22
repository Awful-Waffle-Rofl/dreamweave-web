/**
 * A NavStore that tests can drive with wire messages. The client's store is written only by the trip watch (`take`); this
 * puts a message's own state there, for tests of the store's readers.
 */
import { NavStore as Base } from '../../packages/renderer/src/dreamweave/nav/navStore.js';
import type { NavRouteMsg } from '../../packages/renderer/src/dreamweave/nav/navWire.js';

/** What `msg` says, written into a store the way the client's one writer (`take`) does it. */
export function applyNav(store: Base, msg: NavRouteMsg): void {
  switch (msg.kind) {
    case 'snapshot':
      if (msg.steps.length === 0) { store.clear(); return; }
      store.take({ kind: 'route', indicator: msg.indicator, current: Math.min(msg.current, msg.steps.length - 1), steps: msg.steps.slice() });
      return;
    case 'pending':
      store.take({ kind: 'pending', indicator: msg.indicator });
      return;
    case 'cleared': {
      // A Cleared for an indicator other than the live one is stale.
      const live = store.activeIndicator();
      if (live !== null && live !== msg.indicator) return;
      store.take({ kind: 'cleared', indicator: msg.indicator, reason: msg.reason });
      return;
    }
    case 'disabled':
      store.take({ kind: 'disabled' });
  }
}

export class NavStore extends Base {
  apply(msg: NavRouteMsg): void { applyNav(this, msg); }
}
