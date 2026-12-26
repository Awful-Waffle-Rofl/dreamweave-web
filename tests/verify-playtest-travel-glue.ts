/**
 * The pieces around the playtest executor's travel and pickup support (the executor's own branches are in verify-playtest-executor.ts):
 *  - the page's `travel` method (dreamweave/autoplay/agentTravel.ts) over a real NavStore and a fake host, on fake timers;
 *  - the ac_travel tool's text grammar and its AgentPort wrapper (parseTravelText is the executor's reader of it);
 *  - run-guides' --travel / --pickups flags reaching the planner;
 *  - the single-session Vite port being strict in the shared default profile.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NavClearReason, NavStepKind, parseNavRoute, type NavRouteMsg, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { stepPoint } from '../packages/renderer/src/dreamweave/nav/navFollow.js';
import { NavStore } from './_harness/navMessageStore.js';
import type { AgentApi } from '../packages/renderer/src/agent/AgentApi.js';
import { publishRunning as publishTripRunning, tripRunning as readTripRunning } from '../packages/renderer/src/dreamweave/autoplay/agentTripState.js';
import { agentTravelMarker, makeAgentTravel, DEFAULT_AGENT_TRAVEL_MS, TRACE_POSITION_MS, type AgentTravelHostHooks, type AgentTravelNav, type TravelTraceEvent } from '../packages/renderer/src/dreamweave/autoplay/agentTravel.js';
import type { HostResult, TravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelController.js';
import { DEFAULT_TRAVEL_S, formatTravelOutcome, MAX_TRAVEL_S, TRAVEL_JOIN_SLACK_MS, parseTravelText, TOOL_BY_NAME, TOOL_CALLER, travelOutput, type ToolCaller } from '../tools/ac-agent/tools.ts';
import { makeAgentPort, strictVitePort, vitePortFor } from '../tools/playtest/session.ts';
import { PortBusyError } from '../tools/playtest/bundle.ts';
import { parseArgs, planOptions } from '../tools/playtest/run-guides.ts';
import { coverageRowFor, planGuide, TRAVEL_TIMEOUT_MS } from '../tools/playtest/planner.ts';
import { loadPlaybookFile } from '../tools/playtest/playbook.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------------------------------------------------------------------ the page's travel

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: NavRouteMsg = ((): NavRouteMsg => {
  for (const line of readFileSync(resolve(HERE, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^snapshot: ([0-9a-f]+)$/.exec(line.trim());
    if (m) { const r = parseNavRoute(fromHex(m[1]!)); if (r.ok) return r.msg; }
  }
  throw new Error('golden snapshot missing');
})();
const WALK = GOLDEN.steps[2] as NavStep;
const msg = (kind: NavRouteMsg['kind'], indicator: number, steps: NavStep[] = [], current = 0, reason = 0): NavRouteMsg => ({ ...GOLDEN, kind, indicator, steps, current, reason });

function pageRig(o: { notOver?: boolean; lb?: () => number | null; start?: (i: number) => boolean; walk?: HostResult | 'hang'; portal?: 'hang'; pos?: () => { x: number; y: number; z: number; realm: number | null } | null; trace?: boolean; self?: () => unknown; hooks?: (h: AgentTravelHostHooks) => void } = {}) {
  const store = new NavStore();
  const starts: number[] = [];
  const stops: number[] = [];
  const logs: string[] = [];
  const walks: string[] = [];
  const points: Array<{ x: number; y: number; z: number }> = [];
  const remaining: number[] = [];
  const tags: string[] = [];
  const feed: AgentTravelNav['feed'] = {
    startNav: (i, from) => { tags.push(`start:${from}`); const sent = o.start ? o.start(i) : true; starts.push(i); feed.onSend?.({ op: 'start', from: from ?? 'unknown', indicator: i, sent }); return sent; },
    stopNav: (from) => { tags.push(`stop:${from}`); stops.push(1); feed.onSend?.({ op: 'stop', from: from ?? 'unknown', indicator: null, sent: true }); },
    onSend: null,
    takeOver: () => {},
    // What the trip watch does with a finished walk (the real one is exercised in verify-dreamweave-travel-trip.ts).
    walkArrived: () => { if (!o.notOver) store.take({ kind: 'cleared', indicator: 0, reason: NavClearReason.Arrived }); },
    portalRefused: () => false,
  };
  const nav: AgentTravelNav = { store, feed };
  const traced: TravelTraceEvent[] = [];
  const host: TravelHost = {
    position: () => (o.pos ? o.pos() : { x: 0, y: 0, z: 12, realm: null }), // the golden walk's floor
    walk: (a, ctl) => {
      walks.push(`walk@${a.step}`);
      points.push(a.point);
      remaining.push(ctl.remainingMs?.() ?? Number.NaN);
      if (o.walk === 'hang') return new Promise<HostResult>((res) => { const t = setInterval(() => { if (!ctl.alive()) { clearInterval(t); res({ result: 'refused', message: 'stopped' }); } }, 50); });
      return Promise.resolve(o.walk ?? { result: 'ok', message: 'arrived' });
    },
    usePortal: (_a, ctl) => o.portal === 'hang'
      ? new Promise<HostResult>((res) => { const t = setInterval(() => { if (!ctl.alive()) { clearInterval(t); res({ result: 'refused', message: 'stopped' }); } }, 50); })
      : Promise.resolve({ result: 'ok', message: '' }),
    talk: async () => ({ result: 'ok', message: '' }), recall: async () => ({ result: 'ok', message: '' }), useGem: async () => ({ result: 'ok', message: '' }),
    ...(o.lb ? { landblock: o.lb } : {}),
  };
  let current: AgentTravelNav | null = nav;
  let running: () => boolean = () => { throw new Error('publishRunning was not called'); };
  const travel = makeAgentTravel({
    api: (o.self ? { self: o.self } : {}) as unknown as AgentApi, nav: () => current, ...(o.trace ? { trace: (ev: TravelTraceEvent) => { traced.push(ev); } } : {}), now: () => Date.now(), after: (fn, ms) => { const t = setTimeout(fn, ms); return () => { clearTimeout(t); }; },
    log: (t) => logs.push(t), makeHost: (_api, hooks) => { o.hooks?.(hooks); return host; }, publishRunning: (r) => { running = r; publishTripRunning(r); }, // main.ts passes agentTripState's publishRunning here
  });
  return { running: () => running(), store, feed, tags, traced, starts, stops, logs, walks, points, remaining, travel, setNav: (n: AgentTravelNav | null) => { current = n; } };
}

describe('the agent TEST surface travel(indicator, opts)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('starts the indicator (0 by default) and returns the controller outcome as plain data when the server says arrived', async () => {
    const t = pageRig();
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.starts).toEqual([0]);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(10);
    expect(t.walks).toEqual(['walk@0']);
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    const out = await p;
    expect(out).toMatchObject({ result: 'arrived', reason: null });
    expect(JSON.parse(JSON.stringify(out))).toEqual(out); // JSON-safe: the daemon's /call carries it
    expect(t.logs.every((l) => l.startsWith(`[${agentTravelMarker}] travel:`))).toBe(true);
  });

  it('opts.arriveIn reaches the controller: a walk that has entered the set ends the trip arrived inside it; without it the same walk runs on', async () => {
    const inSet = pageRig({ walk: 'hang', lb: () => 0x01e2 });
    const p = inSet.travel(0, { arriveIn: [0x01e2] });
    await vi.advanceTimersByTimeAsync(0);
    inSet.store.apply(msg('pending', 0));
    inSet.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(0);
    // the first check (loop top) is already inside the set: no walk starts at all
    expect(await p).toMatchObject({ result: 'arrived', detail: 'inside set (landblock 0x01E2)' });
    expect(inSet.walks).toEqual([]);
    const plain = pageRig({ walk: 'hang', lb: () => 0x01e2 });
    const q = plain.travel(0, { timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    plain.store.apply(msg('pending', 0));
    plain.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(10);
    expect(plain.walks).toEqual(['walk@0']);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await q).toMatchObject({ result: 'failed', reason: 'timeout' });
  });

  it('opts.goal reaches the controller: the route\'s last walk goes to the goal, not the server\'s step; junk goals are dropped (the server\'s step)', async () => {
    const goal = { cell: 0xdf610120, x: 33.9, y: 60.2, z: 18 };
    const withGoal = pageRig({ walk: 'hang' });
    void withGoal.travel(0, { goal });
    await vi.advanceTimersByTimeAsync(0);
    withGoal.store.apply(msg('pending', 0));
    withGoal.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(10);
    expect(withGoal.points).toEqual([stepPoint({ ...WALK, ...goal })]);
    const plain = pageRig({ walk: 'hang' });
    void plain.travel(0, { goal: { cell: 0, x: Number.NaN, y: 0, z: 0 } });
    await vi.advanceTimersByTimeAsync(0);
    plain.store.apply(msg('pending', 0));
    plain.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(10);
    expect(plain.points).toEqual([stepPoint(WALK)]);
  });

  it('publishes the controller running state: false idle, true while a trip walks, false once it ends', async () => {
    const t = pageRig({ walk: 'hang' });
    expect(t.running()).toBe(false);
    expect(readTripRunning()).toBe(false);
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(10);
    expect(t.running()).toBe(true);
    expect(readTripRunning()).toBe(true);
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    await p;
    expect(t.running()).toBe(false);
    expect(readTripRunning()).toBe(false);
  });

  it('agentTripState reads false until a follower publishes', async () => {
    vi.resetModules();
    const fresh = await import('../packages/renderer/src/dreamweave/autoplay/agentTripState.js');
    expect(fresh.tripRunning()).toBe(false);
    fresh.publishRunning(() => true);
    expect(fresh.tripRunning()).toBe(true);
  });

  it('a Start the feed did not send is a busy failure, not a throw; no nav session is a noroute failure', async () => {
    const t = pageRig({ start: () => false });
    expect(await t.travel(2)).toMatchObject({ result: 'failed', reason: 'busy' });
    expect(t.starts).toEqual([2]);
    t.setNav(null);
    expect(await t.travel()).toMatchObject({ result: 'failed', reason: 'noroute', detail: 'no nav session in this world' });
  });

  it('timeoutMs: past it the trip is cancelled and the outcome says timeout (not cancelled); the server is asked to drop the route', async () => {
    const t = pageRig({ walk: 'hang' });
    const p = t.travel(0, { timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(4000);
    expect(t.walks).toEqual(['walk@0']);
    await vi.advanceTimersByTimeAsync(2000);
    const out = await p;
    expect(out).toMatchObject({ result: 'failed', reason: 'timeout' });
    expect(out.detail).toContain('5 s budget');
    expect(t.stops.length).toBeGreaterThan(0);
  });

  it('a budget that cut off a walk says which step was running (the live bellows run reported only "budget" for 120 s with nothing to go on)', async () => {
    const t = pageRig({ walk: 'hang' });
    const p = t.travel(0, { timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(6000);
    const out = await p;
    expect(out).toMatchObject({ result: 'failed', reason: 'timeout' });
    expect(out.detail).toContain('step 1 of 1 walk still running');
    expect(out.detail).not.toMatch(/cancelled \(cancelled/);
  });

  it('a budget that cut off a trip whose finished walk did not end the route says so', async () => {
    const t = pageRig({ walk: { result: 'ok', message: 'arrived' }, notOver: true });
    const p = t.travel(0, { timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(6000);
    const out = await p;
    expect(out).toMatchObject({ result: 'failed', reason: 'timeout' });
    expect(out.detail).toContain('walk done, the route not yet over');
  });

  it('the trip budget is passed to the controller: an action is told it has no more than that left', async () => {
    const t = pageRig({ walk: 'hang' });
    const p = t.travel(0, { timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.remaining).toHaveLength(1);
    expect(t.remaining[0]!).toBeLessThanOrEqual(5000);
    expect(t.remaining[0]!).toBeGreaterThan(3000);
    await vi.advanceTimersByTimeAsync(6000);
    await p;
  });

  it('a cancel that is not the budget keeps its own reason; the default budget is the planner\'s ceiling', async () => {
    expect(DEFAULT_AGENT_TRAVEL_MS).toBe(600_000);
    const t = pageRig({ walk: 'hang' });
    const p = t.travel(0, { timeoutMs: 600_000 });
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(10);
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.NoRoute));
    expect(await p).toMatchObject({ result: 'failed', reason: 'noroute' });
  });

  it('the ceiling layers agree: the planner\'s per-action timeout, the page\'s default and ac_travel\'s default and maximum are one number', () => {
    expect(TRAVEL_TIMEOUT_MS).toBe(DEFAULT_AGENT_TRAVEL_MS);
    expect(DEFAULT_TRAVEL_S * 1000).toBe(DEFAULT_AGENT_TRAVEL_MS);
    expect(MAX_TRAVEL_S * 1000).toBe(DEFAULT_AGENT_TRAVEL_MS);
  });

  it('the default ceiling caps a trip that keeps progressing forever: a hung portal step with the character moving 5 m/s fails timeout at 600 s, naming the budget', async () => {
    let x = 0;
    const t = pageRig({ portal: 'hang', pos: () => ({ x: (x += 5), y: 0, z: 0, realm: null }) });
    const p = t.travel(0);
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [GOLDEN.steps[1] as NavStep], 0));
    await vi.advanceTimersByTimeAsync(590_000);
    let done = false;
    void p.then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false); // still going at 590 s: it kept making progress
    await vi.advanceTimersByTimeAsync(12_000);
    const out = await p;
    expect(out).toMatchObject({ result: 'failed', reason: 'timeout' });
    expect(out.detail).toContain('600 s budget');
  });

  it('the same hung portal step with the character NOT moving fails timeout at the 90 s progress window, long before the ceiling', async () => {
    const t = pageRig({ portal: 'hang' });
    const p = t.travel(0);
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [GOLDEN.steps[1] as NavStep], 0));
    await vi.advanceTimersByTimeAsync(95_000);
    const out = await p;
    expect(out).toMatchObject({ result: 'failed', reason: 'timeout' });
    expect(out.detail).toContain('made no progress for 90 s');
  });

  it('join: answers the outcome of the trip started here (still running, or finished); with no trip started it is a noroute failure', async () => {
    const t = pageRig({ portal: 'hang' });
    expect(await t.travel(0, { join: true })).toMatchObject({ result: 'failed', reason: 'noroute', detail: 'no trip was started to join' });
    const first = t.travel(0);
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [GOLDEN.steps[1] as NavStep], 0));
    const joined = t.travel(0, { join: true });
    const busy = await t.travel(0);
    expect(busy).toMatchObject({ result: 'failed', reason: 'busy' });
    await vi.advanceTimersByTimeAsync(95_000);
    const out = await first;
    expect(await joined).toBe(out);
    expect(await t.travel(0, { join: true })).toBe(out); // a join after the end still hears it; the refused busy call did not replace it
  });

  it('one controller per nav store: a second trip right after the first still waits out the Start gap, and a new store gets a fresh controller', async () => {
    const t = pageRig();
    const p1 = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.NoRoute));
    await p1;
    const p2 = t.travel();
    await vi.advanceTimersByTimeAsync(100);
    expect(t.starts).toEqual([0]); // the throttle belongs to the shared controller
    await vi.advanceTimersByTimeAsync(200);
    expect(t.starts).toEqual([0, 0]);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.NoRoute));
    await p2;
  });
});

// ------------------------------------------------------------------------------------------------------------------------ the tool and the port

describe('the travel trace (the trace dep): position samples, nav messages and sends with their caller', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const SELF = (): unknown => ({ cell: '0x8602021e', pos: { x: 100.123, y: 200.456, z: 3.5 } });

  it('a trip that arrives traces its start, a position sample every TRACE_POSITION_MS, each nav message, the Start it sent (tagged travel) and its end', async () => {
    const t = pageRig({ trace: true, self: SELF, walk: 'hang' });
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(TRACE_POSITION_MS * 2 + 10);
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    expect(await p).toMatchObject({ result: 'arrived' });
    const ev = t.traced;
    expect(ev[0]).toMatchObject({ k: 'trip', ev: 'start', ms: 0, indicator: 0, budgetMs: DEFAULT_AGENT_TRAVEL_MS });
    expect(ev.filter((e) => e.k === 'send')).toEqual([{ k: 'send', ms: 0, op: 'start', from: 'travel', indicator: 0, sent: true }]);
    expect(ev.filter((e) => e.k === 'nav').map((e) => `${e.kind}${e.kind === 'cleared' ? `:${e.reason}` : ''}`)).toEqual(['pending', 'route', 'cleared:Arrived']);
    expect(ev.filter((e) => e.k === 'nav' && e.kind === 'route')[0]).toMatchObject({ indicator: 0, step: 0, total: 1 });
    const pos = ev.filter((e) => e.k === 'pos');
    expect(pos.slice(0, 1)).toEqual([{ k: 'pos', ms: 0, cell: '0x8602021e', x: 100.12, y: 200.46, z: 3.5 }]);
    expect(pos.map((e) => e.ms).slice(0, 3)).toEqual([0, TRACE_POSITION_MS, TRACE_POSITION_MS * 2]);
    expect(ev[ev.length - 1]).toMatchObject({ k: 'trip', ev: 'end', result: 'arrived', reason: null });
  });

  it('a route\'s nav event says what its current step is: label, kind, cell, point and landing cell', async () => {
    const t = pageRig({ trace: true, self: SELF });
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    await p;
    const route = t.traced.find((e) => e.k === 'nav' && e.kind === 'route')!;
    const at = stepPoint(WALK);
    expect(route).toMatchObject({ label: WALK.label, stepKind: 'walk', cell: `0x${(WALK.cell >>> 0).toString(16).toUpperCase().padStart(8, '0')}`, point: { x: Math.round(at.x * 100) / 100, y: Math.round(at.y * 100) / 100, z: Math.round(at.z * 100) / 100 }, toCell: '0x00000000' });
    expect(typeof route.label).toBe('string');
    expect((route.label as string).length).toBeGreaterThan(0);
  });

  it('a use event the host reports reaches the trip\'s trace (portal name and guid, reply, distance), and only while a trip runs', async () => {
    let hooks: AgentTravelHostHooks | null = null;
    const t = pageRig({ trace: true, self: SELF, hooks: (h) => { hooks = h; } });
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    hooks!.trace({ k: 'use', ev: 'use', portal: 'Destroyed Portal to Holtburg', guid: 0x7bd81000, reply: 'nothing happens', distM: 2.4 });
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    await p;
    expect(t.traced.filter((e) => e.k === 'use')).toEqual([{ k: 'use', ms: 0, ev: 'use', portal: 'Destroyed Portal to Holtburg', guid: 0x7bd81000, reply: 'nothing happens', distM: 2.4 }]);
    const n = t.traced.length;
    hooks!.trace({ k: 'use', ev: 'use', portal: 'late', guid: 1 });
    expect(t.traced.length).toBe(n);
  });

  it('the landing the host is given comes from the route\'s own portal steps: the one standing at the portal, null elsewhere or with no route', async () => {
    let hooks: AgentTravelHostHooks | null = null;
    const t = pageRig({ trace: true, self: SELF, hooks: (h) => { hooks = h; } });
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    expect(hooks!.portalLanding({ guid: 1, name: 'x' }, { x: 0, y: 0, z: 0 }, [])).toBeNull(); // no route held yet
    const portalStep = { ...WALK, kind: NavStepKind.Portal, toCell: 0x07070001 } as NavStep;
    t.store.apply(msg('snapshot', 0, [portalStep], 0));
    const at = stepPoint(portalStep);
    expect(hooks!.portalLanding({ guid: 1, name: 'Surface' }, { x: at.x + 2, y: at.y, z: at.z }, [])).toBe(0x07070001);
    expect(hooks!.portalLanding({ guid: 2, name: 'Surface' }, { x: at.x + 40, y: at.y, z: at.z }, [])).toBeNull();
    expect(hooks!.portalLanding({ guid: 3, name: 'Surface' }, { x: at.x + 2, y: at.y, z: at.z + 36 }, [])).toBeNull(); // another storey
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    await p;
  });

  it('a route Portal step belongs to the ONE portal in view nearest it: a neighbour 4 m off gets no landing (and the nearer one does, whichever order they are asked in)', async () => {
    let hooks: AgentTravelHostHooks | null = null;
    const t = pageRig({ trace: true, self: SELF, hooks: (h) => { hooks = h; } });
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    const portalStep = { ...WALK, kind: NavStepKind.Portal, toCell: 0x07070001 } as NavStep;
    t.store.apply(msg('snapshot', 0, [portalStep], 0));
    const at = stepPoint(portalStep);
    const A = { guid: 10, at: { x: at.x + 1, y: at.y, z: at.z } };
    const B = { guid: 11, at: { x: at.x + 5, y: at.y, z: at.z } }; // 4 m from A, 5 m from the step: inside the 6 m match, but A is nearer
    const peers = [A, B];
    expect(hooks!.portalLanding({ guid: 10, name: 'A' }, A.at, peers)).toBe(0x07070001);
    expect(hooks!.portalLanding({ guid: 11, name: 'B' }, B.at, peers)).toBeNull();
    expect(hooks!.portalLanding({ guid: 11, name: 'B' }, B.at, [B])).toBe(0x07070001); // alone it is the step's
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    await p;
  });

  it('the trip number the host reads changes with every trip', async () => {
    let hooks: AgentTravelHostHooks | null = null;
    const t = pageRig({ trace: true, self: SELF, hooks: (h) => { hooks = h; } });
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    const first = hooks!.tripEpoch();
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    await p;
    const p2 = t.travel();
    await vi.advanceTimersByTimeAsync(10_000); // past the Start gap
    expect(hooks!.tripEpoch()).toBe(first + 1);
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    await vi.advanceTimersByTimeAsync(10_000);
    await p2;
  });

  it('a failed trip traces the Stop it sent, tagged travel, after the failure; the sampler stops with the trip', async () => {
    const t = pageRig({ trace: true, self: SELF, walk: 'hang' });
    const p = t.travel(0, { timeoutMs: 2000 });
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toMatchObject({ result: 'failed', reason: 'timeout' });
    const sends = t.traced.filter((e) => e.k === 'send');
    expect(sends.map((e) => `${e.op}:${e.from}`)).toEqual(['start:travel', 'stop:travel']);
    const last = t.traced[t.traced.length - 1]!;
    expect(last).toMatchObject({ k: 'trip', ev: 'end', result: 'failed', reason: 'timeout' });
    const n = t.traced.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.traced.length).toBe(n); // nothing after the end: no sampler left running, no store listener left
    t.store.apply(msg('pending', 0));
    expect(t.traced.length).toBe(n);
  });

  it('a send another caller makes DURING the trip is traced with that caller\'s tag (the question the trace exists to answer: who stopped the route)', async () => {
    const t = pageRig({ trace: true, self: SELF, walk: 'hang' });
    const p = t.travel(0, { timeoutMs: 4000 });
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('snapshot', 0, [WALK], 0));
    await vi.advanceTimersByTimeAsync(700);
    t.feed.stopNav('questDirections'); // somebody else drops the route
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Stopped));
    await vi.advanceTimersByTimeAsync(5000);
    await p;
    const other = t.traced.find((e) => e.k === 'send' && e.from === 'questDirections');
    expect(other).toMatchObject({ op: 'stop', sent: true });
    expect(other!.ms).toBeGreaterThanOrEqual(700);
    expect(t.traced.find((e) => e.k === 'nav' && e.kind === 'cleared')).toMatchObject({ reason: 'Stopped' });
  });

  it('a Start the feed refused is traced as not sent, and the feed\'s own hook is put back after the trip', async () => {
    const t = pageRig({ trace: true, self: SELF, start: () => false });
    const mine = (): void => undefined;
    t.feed.onSend = mine;
    expect(await t.travel(2)).toMatchObject({ result: 'failed', reason: 'busy' });
    expect(t.traced.filter((e) => e.k === 'send')).toEqual([{ k: 'send', ms: 0, op: 'start', from: 'travel', indicator: 2, sent: false }]);
    expect(t.feed.onSend).toBe(mine);
  });

  it('a page that cannot say where the character is traces a `none` sample; a trace that throws never fails the trip', async () => {
    const t = pageRig({ trace: true, self: () => null });
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    expect(await p).toMatchObject({ result: 'arrived' });
    expect(t.traced.find((e) => e.k === 'pos')).toEqual({ k: 'pos', ms: 0, none: true });
    const boom = pageRig({ trace: true, self: () => { throw new Error('no self'); } });
    const p2 = boom.travel();
    await vi.advanceTimersByTimeAsync(0);
    boom.store.apply(msg('pending', 0));
    boom.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    expect(await p2).toMatchObject({ result: 'arrived' });
  });

  it('without the trace dep nothing is traced, no sampler timer is armed and the nav feed is left alone', async () => {
    const t = pageRig({ self: SELF });
    const p = t.travel();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.feed.onSend).toBeNull();
    t.store.apply(msg('pending', 0));
    t.store.apply(msg('cleared', 0, [], 0, NavClearReason.Arrived));
    await p;
    expect(t.traced).toEqual([]);
  });
});

describe('ac_travel text grammar', () => {
  it('formats and parses an arrival and a failure back', () => {
    const ok = formatTravelOutcome({ result: 'arrived', reason: null, stepsDone: 3, elapsedMs: 12_340, detail: 'arrived' });
    expect(ok).toBe('travel arrived after 12.3 s (3 steps)');
    expect(parseTravelText(ok)).toEqual({ arrived: true, reason: null, elapsedMs: 12_300, stepsDone: 3 });
    const bad = formatTravelOutcome({ result: 'failed', reason: 'missing-item', stepsDone: 1, elapsedMs: 800, detail: 'no gem: carried none' });
    expect(bad).toBe('travel failed (missing-item) after 0.8 s (1 step): no gem: carried none');
    expect(parseTravelText(bad)).toEqual({ arrived: false, reason: 'missing-item', elapsedMs: 800, stepsDone: 1 });
    // An arrival inside an area says so, and the executor's reader still reads it.
    const inSet = formatTravelOutcome({ result: 'arrived', reason: null, stepsDone: 1, elapsedMs: 2000, detail: 'inside set (landblock 0x01E2)' });
    expect(inSet).toBe('travel arrived after 2.0 s (1 step): inside set (landblock 0x01E2)');
    expect(parseTravelText(inSet)).toEqual({ arrived: true, reason: null, elapsedMs: 2000, stepsDone: 1 });
    expect(parseTravelText('travel is still in progress after 240 s')).toBeNull();
    expect(parseTravelText('error: agent API not loaded')).toBeNull();
  });

  it('travelOutput: an outcome is an error only when it failed; a daemon answer (still in progress, unknown method) is passed on as an error text', () => {
    expect(travelOutput({ result: 'arrived', reason: null, stepsDone: 2, elapsedMs: 1000, detail: 'arrived' })).toEqual({ text: 'travel arrived after 1.0 s (2 steps)', isError: false });
    expect(travelOutput({ result: 'failed', reason: 'stuck', stepsDone: 0, elapsedMs: 2000, detail: 'x' })).toMatchObject({ isError: true });
    expect(travelOutput({ ok: true, message: 'travel is still in progress after 240 s and keeps going' })).toMatchObject({ isError: true, text: expect.stringContaining('still in progress') });
    expect(travelOutput(null)).toMatchObject({ isError: true });
  });
});

describe('the ac_travel tool and the AgentPort over it', () => {
  const calls: Array<[string, unknown[], number | undefined]> = [];
  let answer: unknown = { result: 'arrived', reason: null, stepsDone: 4, elapsedMs: 9100, detail: 'arrived' };
  const caller: ToolCaller = { notice: null, call: async <T,>(method: string, args?: unknown[], timeoutMs?: number) => { calls.push([method, args ?? [], timeoutMs]); return answer as T; } };
  beforeEach(() => { calls.length = 0; answer = { result: 'arrived', reason: null, stepsDone: 4, elapsedMs: 9100, detail: 'arrived' }; });

  it('calls the page method `travel` with the indicator and the budget, and gives the daemon 30 s more than the trip', async () => {
    const r = await TOOL_CALLER.run(caller, () => TOOL_BY_NAME.get('ac_travel')!.run({ timeout_s: 90 }));
    expect(r).toEqual({ text: 'travel arrived after 9.1 s (4 steps)', isError: false });
    expect(calls).toEqual([['travel', [0, { timeoutMs: 90_000 }], 120_000]]);
    expect(TOOL_BY_NAME.get('ac_travel')!.description).toContain('AGENT TEST BUILD ONLY');
  });

  it('arrive_in (hex or decimal landblock ids) becomes the page\'s arriveIn; junk entries are dropped; absent, the call is the old shape', async () => {
    await TOOL_CALLER.run(caller, () => TOOL_BY_NAME.get('ac_travel')!.run({ timeout_s: 90, arrive_in: '0x01E2, 0x01E3;x;-1' }));
    expect(calls).toEqual([['travel', [0, { timeoutMs: 90_000, arriveIn: [0x01e2, 0x01e3] }], 120_000]]);
    calls.length = 0;
    await TOOL_CALLER.run(caller, () => TOOL_BY_NAME.get('ac_travel')!.run({ timeout_s: 90, arrive_in: '' }));
    expect(calls).toEqual([['travel', [0, { timeoutMs: 90_000 }], 120_000]]);
  });

  it('arrive_in reads the server\'s grammar (0x hex, a bare number decimal), drops EMPTY tokens (a trailing comma is not landblock 0), and a non-empty value that names no landblock is an error that never reaches the page', async () => {
    const tool = TOOL_BY_NAME.get('ac_travel')!;
    calls.length = 0;
    await TOOL_CALLER.run(caller, () => tool.run({ timeout_s: 90, arrive_in: '0x01E2,' }));
    await TOOL_CALLER.run(caller, () => tool.run({ timeout_s: 90, arrive_in: ' , 482 ,, ' }));
    await TOOL_CALLER.run(caller, () => tool.run({ timeout_s: 90, arrive_in: '0x10000, 0x0137' }));
    expect(calls.map((c) => (c[1][1] as { arriveIn: number[] }).arriveIn)).toEqual([[0x01e2], [482], [0x0137]]);
    calls.length = 0;
    for (const bad of ['abc', '-1', '0x', '65536', ' , abc ,', ',', ' ; , ']) {
      const r = await TOOL_CALLER.run(caller, () => tool.run({ timeout_s: 90, arrive_in: bad }));
      expect(r.isError, bad).toBe(true);
      expect(r.text, bad).toContain('names no landblock id');
    }
    expect(calls).toEqual([]);
  });

  it('the port: travel(timeoutMs, arriveIn) carries the landblocks to the page, and says the target is the runner\'s own', async () => {
    const port = makeAgentPort('p');
    await TOOL_CALLER.run(caller, () => port.travel(120_000, [0x01e2]));
    expect(calls[0]).toEqual(['travel', [0, { timeoutMs: 120_000, arriveIn: [0x01e2], testTarget: true }], 150_000]);
  });

  it('goal ("0xCELL,x,y,z") becomes the page\'s goal; a malformed one is an error and no call; absent, the call is the old shape', async () => {
    const tool = TOOL_BY_NAME.get('ac_travel')!;
    calls.length = 0;
    await TOOL_CALLER.run(caller, () => tool.run({ timeout_s: 90, goal: '0xDF610120, 33.9, 60.2, 18' }));
    expect(calls).toEqual([['travel', [0, { timeoutMs: 90_000, goal: { cell: 0xdf610120, x: 33.9, y: 60.2, z: 18 } }], 120_000]]);
    calls.length = 0;
    for (const bad of ['abc', '0xDF610120,1,2', '0xDF610120,1,2,x', '12345,1,2,3', '0x0,1,2,3', '0xDF610120,1,2,3,4']) {
      const r = await TOOL_CALLER.run(caller, () => tool.run({ timeout_s: 90, goal: bad }));
      expect(r.isError, bad).toBe(true);
      expect(r.text, bad).toContain('is not "0xCELL,x,y,z"');
    }
    expect(calls).toEqual([]);
  });

  it('the port: travel(timeoutMs, arriveIn, goal) carries the goal to the page', async () => {
    const port = makeAgentPort('p');
    await TOOL_CALLER.run(caller, () => port.travel(120_000, [0xdf61], { cell: 0xdf610120, x: 33.9, y: 60.2, z: 18 }));
    expect(calls[0]).toEqual(['travel', [0, { timeoutMs: 120_000, arriveIn: [0xdf61], goal: { cell: 0xdf610120, x: 33.9, y: 60.2, z: 18 }, testTarget: true }], 150_000]);
  });

  it('clamps timeout_s to MAX_TRAVEL_S (the ceiling); the reply says it was cut', async () => {
    expect(MAX_TRAVEL_S).toBe(600);
    const r = await TOOL_CALLER.run(caller, () => TOOL_BY_NAME.get('ac_travel')!.run({ timeout_s: 900 }));
    expect(calls).toEqual([['travel', [0, { timeoutMs: 600_000 }], 630_000]]);
    expect(r.text).toContain('timeout_s=900 was cut to 600 s');
    calls.length = 0;
    const exact = await TOOL_CALLER.run(caller, () => TOOL_BY_NAME.get('ac_travel')!.run({ timeout_s: 600 }));
    expect(calls).toEqual([['travel', [0, { timeoutMs: 600_000 }], 630_000]]);
    expect(exact.text).not.toContain('was cut');
  });

  it('a trip longer than the daemon\'s 240 s reply is JOINED: "still in progress" answers are followed by `travel` with join until the outcome comes', async () => {
    const inProgress = { ok: true, message: 'travel is still in progress after 240 s and keeps going: ac_wait types=task-done to hear when it finishes, or ac_observe to see where you are' };
    const answers: unknown[] = [inProgress, inProgress, { result: 'arrived', reason: null, stepsDone: 5, elapsedMs: 410_000, detail: 'arrived' }];
    const seq: ToolCaller = { notice: null, call: async <T,>(method: string, args?: unknown[], timeoutMs?: number) => { calls.push([method, args ?? [], timeoutMs]); return answers.shift() as T; } };
    const r = await TOOL_CALLER.run(seq, () => TOOL_BY_NAME.get('ac_travel')!.run({ timeout_s: 600 }));
    expect(r).toEqual({ text: 'travel arrived after 410.0 s (5 steps)', isError: false });
    expect(calls.map((c) => [c[0], c[1]])).toEqual([['travel', [0, { timeoutMs: 600_000 }]], ['travel', [0, { join: true }]], ['travel', [0, { join: true }]]]);
    expect(TRAVEL_JOIN_SLACK_MS).toBeGreaterThan(0);
  });

  it('a join that ends on a FAILED outcome is that outcome: the second iteration\'s failure is the tool\'s answer (an error with the reason), and nothing is joined after it', async () => {
    const inProgress = { ok: true, message: 'travel is still in progress after 240 s and keeps going: ac_wait types=task-done to hear when it finishes, or ac_observe to see where you are' };
    const answers: unknown[] = [inProgress, { result: 'failed', reason: 'timeout', stepsDone: 3, elapsedMs: 600_000, detail: 'the trip passed its 600 s budget' }, inProgress];
    const seq: ToolCaller = { notice: null, call: async <T,>(method: string, args?: unknown[], timeoutMs?: number) => { calls.push([method, args ?? [], timeoutMs]); return answers.shift() as T; } };
    const r = await TOOL_CALLER.run(seq, () => TOOL_BY_NAME.get('ac_travel')!.run({ timeout_s: 600 }));
    expect(r.isError).toBe(true);
    expect(r.text).toBe('travel failed (timeout) after 600.0 s (3 steps): the trip passed its 600 s budget');
    expect(parseTravelText(r.text)).toMatchObject({ arrived: false, reason: 'timeout' });
    expect(calls.map((c) => [c[0], c[1]])).toEqual([['travel', [0, { timeoutMs: 600_000 }]], ['travel', [0, { join: true }]]]);
  });

  it('a call that never ends is not joined forever: past the ceiling and its slack the "still in progress" answer is the result', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const inProgress = { ok: true, message: 'travel is still in progress after 240 s and keeps going: ac_wait' };
    const seq: ToolCaller = { notice: null, call: async <T,>(method: string, args?: unknown[], timeoutMs?: number) => { calls.push([method, args ?? [], timeoutMs]); vi.setSystemTime(Date.now() + 240_000); return inProgress as T; } };
    const r = await TOOL_CALLER.run(seq, () => TOOL_BY_NAME.get('ac_travel')!.run({ timeout_s: 60 }));
    expect(r.isError).toBe(true);
    expect(r.text).toContain('still in progress');
    expect(calls).toHaveLength(1); // 240 s into a 60 s ceiling + slack: nothing left to join
    vi.useRealTimers();
  });

  it('refuses an indicator outside 0-5 and a budget under 1 s without calling the page', async () => {
    const tool = TOOL_BY_NAME.get('ac_travel')!;
    expect((await TOOL_CALLER.run(caller, () => tool.run({ indicator: 9 }))).isError).toBe(true);
    expect((await TOOL_CALLER.run(caller, () => tool.run({ timeout_s: 0 }))).isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('the port: travel reads the outcome text into ok / reason / elapsedMs; a failure keeps the reason; an unknown method is not ok with no reason', async () => {
    const port = makeAgentPort('p');
    expect(await TOOL_CALLER.run(caller, () => port.travel(120_000))).toEqual({ ok: true, text: 'travel arrived after 9.1 s (4 steps)', reason: null, elapsedMs: 9100 });
    expect(calls[0]).toEqual(['travel', [0, { timeoutMs: 120_000, testTarget: true }], 150_000]);
    answer = { result: 'failed', reason: 'otherrealm', stepsDone: 0, elapsedMs: 300, detail: 'x' };
    expect(await TOOL_CALLER.run(caller, () => port.travel(60_000))).toMatchObject({ ok: false, reason: 'otherrealm', elapsedMs: 300 });
    answer = { ok: false, message: 'unknown agent method: travel' };
    const unknown = await TOOL_CALLER.run(caller, () => port.travel(60_000));
    expect(unknown.ok).toBe(false);
    expect(unknown.reason).toBeNull();
  });

  it('the port: pickUp is the existing ac_pick_up tool (item by name), not a new path', async () => {
    answer = { ok: true, message: 'picked up A torn note' };
    const port = makeAgentPort('p');
    expect(await TOOL_CALLER.run(caller, () => port.pickUp('A torn note'))).toEqual({ ok: true, text: 'picked up A torn note' });
    // The port's walk up goes first (it walks on through hits), then the pick up itself.
    expect(calls).toEqual([
      ['walkTo', ['A torn note', expect.objectContaining({ within: 2, stopOnAggro: false, avoidMonsters: false })], 320_000],
      ['pickUp', ['A torn note'], 120_000],
    ]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------ the flags

const PB = loadPlaybookFile(join(HERE, 'fixtures', 'playtest', 'playbook-onboarding-v2.json'));

describe('run-guides --travel / --pickups', () => {
  const base = ['--playbook', 'pb.json', '--all'];
  it('both parse as booleans, default off, and reach the planner options', () => {
    expect(parseArgs(base, {})).toMatchObject({ travel: false, pickups: false });
    expect(parseArgs([...base, '--travel', '--pickups'], {})).toMatchObject({ travel: true, pickups: true });
    expect(planOptions({ optional: false, travel: false, pickups: false })).toEqual({ includeOptional: false });
    expect(planOptions({ optional: true, travel: true, pickups: true })).toEqual({ includeOptional: true, travel: true, pickups: true });
    expect(() => parseArgs([...base, '--travel=1'], {})).toThrow(/takes no value/);
  });

  it('a plan made with the options has travel actions and a coverage column; without them it does not', () => {
    const plain = planGuide(PB, 'TrainingAcademy', planOptions({ optional: false, travel: false, pickups: false }));
    expect(plain.steps.some((s) => s.travel === true)).toBe(false);
    const travelled = planGuide(PB, 'TrainingAcademy', planOptions({ optional: false, travel: true, pickups: false }));
    expect(travelled.steps.some((s) => s.travel === true)).toBe(true);
    expect(coverageRowFor(travelled, { travel: true }).travel).toBeGreaterThan(0);
    expect(coverageRowFor(plain, {}).travel).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------------------------------ the single-session port

describe('the single-session Vite port', () => {
  it('strictVitePort: strict only for a launched browser in the shared default profile (no --attach, no AC_BROWSER_PROFILE_DIR); a blank dir counts as unset', () => {
    expect(strictVitePort(undefined, {})).toBe(true);
    expect(strictVitePort('http://127.0.0.1:9222', {})).toBe(false);
    expect(strictVitePort(undefined, { AC_BROWSER_PROFILE_DIR: '/data/prof' })).toBe(false);
    expect(strictVitePort(undefined, { AC_BROWSER_PROFILE_DIR: '   ' })).toBe(true);
    expect(strictVitePort('http://127.0.0.1:9222', { AC_BROWSER_PROFILE_DIR: '/data/prof' })).toBe(false);
  });
  const busy = (...ports: number[]) => async (p: number) => !ports.includes(p);
  it('free: that port, strict or not', async () => {
    expect(await vitePortFor(3231, true, busy())).toBe(3231);
    expect(await vitePortFor(3231, false, busy())).toBe(3231);
  });
  it('busy and strict (the shared default profile): PortBusyError naming the port and the way out, and no other port is tried', async () => {
    const tried: number[] = [];
    const free = async (p: number): Promise<boolean> => { tried.push(p); return p !== 3231; };
    const err = await vitePortFor(3231, true, free).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PortBusyError);
    expect((err as Error).message).toContain('port 3231 is already in use');
    expect((err as Error).message).toContain('AC_BROWSER_PROFILE_DIR');
    expect(tried).toEqual([3231]);
  });
  it('busy and not strict (own profile dir or --attach): the next free port, as before', async () => {
    expect(await vitePortFor(3231, false, busy(3231, 3232))).toBe(3233);
    await expect(vitePortFor(3231, false, async () => false)).rejects.toThrow(/no free port/);
  });
});
