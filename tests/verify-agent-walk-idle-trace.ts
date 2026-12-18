/**
 * The walk's `idle:` trace (AgentApi.walkTo, Phase 3 F11). The int1 run's final stair leg printed "walk leg blocked straight;
 * searching 3.5 m to (22088.0, 555.0)" and then nothing for 20 s until the host gave up (Training Academy, 2026-12-18
 * 19:29:37-57Z): no search result, no stall line, the body still. A walk step that returns with nothing done now says which gate
 * it stands at (here: a search that never finishes), once it has stood 1.5 s and then every 3 s, and the search-start line names
 * the start the search uses and how far the last sent frame is from it. Trace only: the walk's behaviour is unchanged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { PathSearch } from '../packages/renderer/src/agent/navPlanner.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

describe('the walk idle trace', () => {
  let host: FakeHost;
  let api: AgentApi;
  let lines: Array<{ t: number; text: string }>;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { lines.push({ t: host.t, text: String(m) }); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const idleLines = (): Array<{ t: number; text: string }> => lines.filter((l) => /walk idle:/.test(l.text));
  const waitLines = (): Array<{ t: number; text: string }> => lines.filter((l) => /walk (idle|waiting):/.test(l.text));

  /** A wall across the way with a gap far off: the straight walk is blocked at once, so a search starts at the first plan. */
  function blockedWalk(): void {
    host.floors = () => [94];
    host.me.x = 60; host.me.y = 20; host.me.z = 94;
    host.wall = (x, y) => Math.abs(y - 40) < 0.4 && x > 40 && x < 120 && !(x > 95 && x < 98);
    host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, x: 80, y: 60 });
  }

  it('a search that never finishes is named as the gate within 4 s, with its age and point count', () => {
    vi.spyOn(PathSearch.prototype, 'step').mockImplementation(() => null);
    blockedWalk();
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
    run(api, host, 4_000);
    const idle = idleLines();
    expect(idle.length, lines.map((l) => l.text).join('\n')).toBeGreaterThanOrEqual(1);
    expect(idle[0].t).toBeLessThanOrEqual(4_000);
    expect(idle[0].text).toMatch(/walk idle: search for \d+\.\d s; a search is live: \d+ point\(s\) expanded, \d+ open, (no|with) jumps, tier \d, \d+\.\d s old/);
  });

  it('is rate-limited: once per gate per 3 s', () => {
    vi.spyOn(PathSearch.prototype, 'step').mockImplementation(() => null);
    blockedWalk();
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
    run(api, host, 12_000);
    const idle = idleLines().filter((l) => /walk idle: search/.test(l.text));
    // 12 s of standing: the first line at ~1.5 s, then no sooner than every 3 s (4 lines at most, never one per tick).
    expect(idle.length).toBeGreaterThanOrEqual(3);
    expect(idle.length).toBeLessThanOrEqual(4);
    for (let i = 1; i < idle.length; i++) expect(idle[i].t - idle[i - 1].t).toBeGreaterThanOrEqual(AgentApi.IDLE_TRACE_EVERY_MS);
  });

  it('the search-start line names the start used and its distance from the last sent frame', () => {
    vi.spyOn(PathSearch.prototype, 'step').mockImplementation(() => null);
    blockedWalk();
    void api.walkTo('Skeleton Warrior', { within: 1.5, timeoutMs: 300_000 });
    run(api, host, 500);
    const start = lines.find((l) => /walk leg blocked straight; searching/.test(l.text));
    expect(start, lines.map((l) => l.text).join('\n')).toBeDefined();
    expect(start!.text).toMatch(/; from \(\d+\.\d, \d+\.\d, z 94\.0\), \d+\.\d m from the last sent frame; the probe stops at/);
  });

  it('a walk that walks says nothing idle', async () => {
    host.me.x = 60; host.me.y = 20;
    host.add({ guid: 0x8000004b, name: 'Skeleton Warrior', itemType: 0x10, x: 60, y: 30 });
    const p = api.walkTo('Skeleton Warrior', { within: 1.5 });
    run(api, host, 10_000);
    const r = await p;
    expect(r.ok, lines.map((l) => l.text).join('\n')).toBe(true);
    expect(idleLines()).toEqual([]);
  });

  it('a follow standing beside a still leader for 10 s says nothing (an expected wait, not an idle walk)', async () => {
    host.me.x = 60; host.me.y = 20;
    host.add({ guid: 0x8000004b, name: 'Claude Arcanist', itemType: 0x10, x: 60, y: 22 });
    const p = api.follow('Claude Arcanist', { within: 4, durationMs: 10_000 });
    run(api, host, 10_000);
    run(api, host, 1_000);
    const r = await p;
    expect(r.ok, lines.map((l) => l.text).join('\n')).toBe(true);
    // Beside the leader the whole time (the body never moved): no `idle:` or `waiting:` line of any gate, unnamed included.
    expect(waitLines(), lines.map((l) => l.text).join('\n')).toEqual([]);
  });
});
