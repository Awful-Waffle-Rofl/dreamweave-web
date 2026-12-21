/**
 * The host's inventory() list, built once per agent tick.
 *
 * The page's host `inventory()` (main.ts) rebuilds the whole list from the object table on every call, and inside ONE
 * agent tick several helpers each asked for it (AgentApi.self twice per call through tradeNotes and packSlots, fightsMelee,
 * agentRangeInput, the routine's yield-to-combat check and its engage pool): a 2026-12-09 profile of a combat run at 4x CPU
 * throttle counted 4 builds per check and 8 to 11 ms per second of main-thread time in inventory() (before the slotNames
 * table was hoisted out of it). Offline, on the FakeHost run of the same scenario, the host's builds per tick went from
 * 1.23 on average (19 at most) to 0.49 (1 at most).
 *
 * The memo lives between two calls, `enter()` and `leave()`, that AgentApi.tick makes around its body. Outside that window
 * (the UI, the debug hooks, an agent call that runs in a later task, the other plugins' ticks) every read goes to the host
 * and is fresh. Inside it:
 *  - the first read builds the list, the rest of the tick shares it; `enter()` and `leave()` both drop it, so no tick sees a
 *    list older than its own start (the page is single-threaded: the network cannot change the object table inside a tick);
 *  - any host call that is not on HOST_READ_ONLY drops it before and after the call, because an action (wield, pick up, drop,
 *    give, sell, buy, use, a key press, a typed command, ...) can change what inventory() returns at once (the client moves
 *    the item optimistically). A name that is not listed invalidates: forgetting a read costs one extra build, forgetting an
 *    action would serve a stale list, so the list is of reads and everything else counts as an action.
 *
 * The array and its rows are shared by every reader in the tick, so a reader must not change them (AgentApi's readers copy
 * with map/filter/slice before they sort or edit; tests/verify-agent-inventory-tick-memo.ts runs the traces on frozen lists).
 */
import type { AgentHost } from './AgentApi.js';

/**
 * Host calls that cannot change what host.inventory() returns: they read, or they move the body, steer, aim, or send a
 * request whose answer arrives in a later network message (never inside the tick). Anything not here drops the memo.
 * `appraise` and `spellNotKnown` are left OFF on purpose: the host's raw inventory() does not read appraisal or spellbook
 * state today, but listing them would make that an unwritten invariant, and an appraise in a tick is rare.
 */
export const HOST_READ_ONLY: ReadonlySet<string> = new Set([
  'now', 'wallClock', 'screen', 'self', 'serverSelfPosition', 'objects', 'wielded', 'object', 'isAttackable', 'isDying',
  'targetGuid', 'targetHealth', 'carriedGuids', 'spells', 'characterSheet',
  'lineOfFire', 'lineOfFireOpenSpot', 'lineOfFireFrom', 'missileLineOfFire', 'cellSees', 'cellSealed',
  'navProbe', 'navFloor', 'navAirStep', 'navCeiling', 'navTerrain', 'navFlight', 'objectReach', 'roomAhead',
  'floorsAt', 'cellPoint', 'cellRange', 'bodyPosition', 'bodyHeights', 'cameraBoom',
  'skill', 'skillList', 'activeSpells', 'vitae', 'cooldownRemaining', 'freePackSlots', 'burdenPercent', 'busy', 'dialogs', 'openContainer',
  'appraisalData', 'appraisal', 'inventoryPending', 'packs', 'itemSlots', 'spellComponents', 'spellTableData', 'charInt',
  'fellowship', 'fellowshipInfo', 'fellows', 'fellowshipXp', 'allegiance', 'route', 'navGraphs', 'routeBarrier', 'routeCutOff',
  'key', 'setYaw', 'steerYaw', 'stopMovingAction', 'stopMovingNeeded', 'attackPending', 'attacking', 'attackHeight', 'attackPower', 'keyBindings',
  'magicNeedsCaster', 'combatModeRefusal', 'runIsDefault', 'skillSpellLine', 'playerOption', 'agentAttached',
  'backgroundAppraisalAllowed',
  // Pure reads of page state (main.ts: vendor reads the open vendor window's data, bodyInAir a flag, lastPlacement the last sent
  // placement, fallServer the wire flavour, serverSwitchPending the drain handover's own state): none touches the object table.
  'vendor', 'bodyInAir', 'lastPlacement', 'fallServer', 'serverSwitchPending',
]);

export class HostTickMemo {
  private depth = 0;
  private cached: ReturnType<AgentHost['inventory']> | null = null;
  /** Host inventory() builds made through this memo (a counter for tests and the bench). */
  builds = 0;

  /** A tick starts: nothing older than now may be served. */
  enter(): void {
    this.depth++;
    this.cached = null;
  }

  /** The tick is over: the next read, wherever it comes from, goes to the host. */
  leave(): void {
    if (this.depth > 0) this.depth--;
    this.cached = null;
  }

  /** An action ran (or may have): the next read in this tick builds again. */
  invalidate(): void {
    this.cached = null;
  }

  get active(): boolean { return this.depth > 0; }

  read(build: () => ReturnType<AgentHost['inventory']>): ReturnType<AgentHost['inventory']> {
    if (this.depth === 0) return build();
    const hit = this.cached;
    if (hit) return hit;
    const list = build();
    this.builds++;
    this.cached = list;
    return list;
  }
}

/** Every string-keyed property name of `o` and its prototype chain (class methods included), without running a getter. */
function memberNames(o: object): Set<string> {
  const names = new Set<string>();
  for (let p: object | null = o; p && p !== Object.prototype; p = Object.getPrototypeOf(p) as object | null) {
    for (const k of Object.getOwnPropertyNames(p)) if (k !== 'constructor') names.add(k);
  }
  return names;
}

/**
 * `host` seen through the memo. The view's prototype is the host itself, so every read-only member is the host's own
 * property, looked up live at full speed (a Proxy here cost about +0.02 ms per 100 ms tick in Node, as much as the builds it
 * saved). Only inventory() and the members that are not HOST_READ_ONLY are shadowed, by accessors that wrap the host's
 * current function: inventory() is served by the memo, the rest drop it before and after the call. An accessor reads the
 * host live, so a method swapped in later (a test's stub) is seen and still wrapped.
 *
 * "Not HOST_READ_ONLY" is decided for the names the host has when the view is built (data members that are still unset
 * included, such as an optional method assigned later), so a member added to the host AFTER that is read as read-only: the
 * page's host is complete before AgentApi is built, and tests add theirs before it or swap members that already exist.
 */
export function memoizedHost(host: AgentHost, memo: HostTickMemo): AgentHost {
  const view = Object.create(host) as Record<string, unknown>;
  const raw = host as unknown as Record<string, unknown>;
  for (const name of memberNames(host)) {
    if (name !== 'inventory' && HOST_READ_ONLY.has(name)) continue;
    let had: unknown;
    let w: ((...a: unknown[]) => unknown) | undefined;
    Object.defineProperty(view, name, {
      configurable: true,
      enumerable: false,
      get(): unknown {
        const v = raw[name];
        if (typeof v !== 'function') return v;
        if (w && had === v) return w;
        const fn = v as (...a: unknown[]) => unknown;
        had = v;
        w = name === 'inventory'
          ? () => memo.read(() => fn.call(host) as ReturnType<AgentHost['inventory']>)
          : (...a) => { memo.invalidate(); try { return fn.apply(host, a); } finally { memo.invalidate(); } };
        return w;
      },
      set(v: unknown): void { raw[name] = v; },
    });
  }
  return view as unknown as AgentHost;
}
