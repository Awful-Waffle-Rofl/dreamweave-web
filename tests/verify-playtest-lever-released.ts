/**
 * tools/playtest/lever-doors.ts with the REAL AgentApi walking a fake host: a switch the client saw and then let go, or lost on the way. `walkTo` words those in other ways
 * than for an id it never had, so the lever step asks the client's object list (`observe`, as session.ts's `inView` does) and walks to the switch's recorded point.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { USEABLE_NO } from '../packages/renderer/src/input/UseObject.ts';
import { globalOf, guidTarget, openLeverDoor, pointTarget, type LeverEnv, type LeverPoint } from '../tools/playtest/lever-doors.ts';
import { doorOpenIn, listedIn, stopReasonOf } from '../tools/playtest/session.ts';
import type { LeverDoorMap, LeverOpener } from '../tools/playtest/playbook.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

type P = { x: number; y: number; z: number };
const CELL = 0xa9b40105; // the fake world's own cell
const FAR = 0x70145101, INNER = 0x70145013, EAST = 0x8000004a; // doors
const L_FAR = 0x70145111, L_INNER = 0x70145112; // their levers
/** What ac_walk_to hands `walkTo` for a `#hex` target: the number (tools/ac-agent/tools.ts guidOrName), so the answers here are the ones a run gets. */
const id = (t: string): number => Number.parseInt(t.slice(1), 16);
const inBand = (v: number, c: number, half: number): boolean => Math.abs(v - c) < half;
/** Inside the 7 m box round (80, 40). */
const boxed = (p: P): boolean => p.x > 76.5 && p.x < 83.5 && p.y > 36.5 && p.y < 43.5;

describe('a lever the client has let go, with the real walker', () => {
  let host: FakeHost;
  let api: AgentApi;
  let acts: string[];
  let said: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    host = new FakeHost();
    api = new AgentApi(host);
    acts = [];
    said = [];
    host.me.x = 70; host.me.y = 40;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  const door = (guid: number, x: number, y: number): AgentHostObject => host.add({ guid, name: 'Door', objectDescFlags: 0x1000, physicsState: 0, useability: USEABLE_NO, cell: CELL, x, y });
  const lever = (guid: number, x: number, y: number): AgentHostObject => host.add({ guid, name: 'Lever', itemType: 0x80, objectDescFlags: 0, cell: CELL, x, y });
  const at = (o: AgentHostObject): LeverPoint => ({ cell: CELL, x: o.x, y: o.y, z: o.z });
  const opener = (o: AgentHostObject): LeverOpener => ({ guid: o.guid, wcid: 1, kind: 'use', ...at(o), via: [] });
  const entry = (...openers: AgentHostObject[]) => ({ wcid: 5, reset: 300, openers: openers.map(opener), skipped: 0 });
  const open = (d: AgentHostObject) => (): void => { d.physicsState = 0x4; };

  /** The lever step's port as session.ts builds it, on this AgentApi. Using a lever does what `links` says; reaching a let-go lever's point brings it back into view. */
  const env = (map: LeverDoorMap, links: Map<number, () => void>): LeverEnv => {
    const walk = async (target: number | string, opts: Parameters<AgentApi['walkTo']>[1]) => {
      const p = api.walkTo(target, opts);
      run(api, host, 60_000);
      const r = await p;
      said.push(r.message);
      const reason = stopReasonOf({ reason: r.reason });
      return { ok: r.ok, text: r.message, ...(reason ? { reason } : {}) };
    };
    const see = (filter?: string) => api.observe({ radius: 200, max: 300, ...(filter ? { filter } : {}) });
    return {
      map,
      agent: {
        walkTo: async (t) => { acts.push(`walk ${t}`); return walk(id(t), {}); },
        walkToPoint: async (p, within) => {
          acts.push(`point ${p.x} ${p.y}`);
          const { target, z } = pointTarget(p);
          const r = await walk(target, { within, z, knownGoal: { cell: p.cell, ...globalOf(p), z } });
          if (r.ok) for (const o of host.objs.values()) if (inBand(o.x, p.x, 0.1) && inBand(o.y, p.y, 0.1)) o.lost = false;
          return r;
        },
        use: async (t) => { acts.push(`use ${t}`); links.get(parseInt(t.slice(1), 16))?.(); return { ok: true, text: 'used' }; },
        doorOpen: async (g) => doorOpenIn(see('door'), g),
        inView: async (g) => listedIn(see(), g),
      },
      now: () => host.now(), sleep: async (ms) => { run(api, host, ms); }, checkDeadline: () => undefined, note: () => undefined,
    };
  };

  it('seen, let go, asked for by guid: walked to by its point, then used', async () => {
    const far = door(FAR, 60, 40), l = lever(L_FAR, 70, 55);
    l.lost = true;
    const r = await openLeverDoor(env({ [FAR]: entry(l) }, new Map([[L_FAR, open(far)]])), { guid: FAR, name: 'Door' });
    expect(said[0]).toMatch(/out of sight: your client let it go/); // not one of the "no object" answers
    expect(r.ok).toBe(true);
    expect(acts).toEqual([`walk ${guidTarget(L_FAR)}`, 'point 70 55', `walk ${guidTarget(L_FAR)}`, `use ${guidTarget(L_FAR)}`, `walk ${guidTarget(FAR)}`]);
  });

  it('gone from the client DURING the walk to it: the walk to its point follows', async () => {
    const far = door(FAR, 60, 40), l = lever(L_FAR, 70, 55);
    const port = env({ [FAR]: entry(l) }, new Map([[L_FAR, open(far)]]));
    const first = port.agent.walkTo, back = port.agent.walkToPoint!;
    let n = 0;
    port.agent.walkTo = async (t) => {
      if (n++ > 0) return first(t);
      acts.push(`walk ${t}`);
      const p = api.walkTo(id(t), {});
      run(api, host, 500);
      host.objs.delete(L_FAR);
      run(api, host, 60_000);
      const r = await p;
      said.push(r.message);
      return { ok: r.ok, text: r.message };
    };
    port.agent.walkToPoint = async (p, w) => { const r = await back(p, w); if (r.ok) lever(L_FAR, 70, 55); return r; };
    expect((await openLeverDoor(port, { guid: FAR, name: 'Door' })).ok).toBe(true);
    expect(said[0]).toMatch(/target vanished/);
    expect(acts.slice(0, 4)).toEqual([`walk ${guidTarget(L_FAR)}`, 'point 70 55', `walk ${guidTarget(L_FAR)}`, `use ${guidTarget(L_FAR)}`]);
  });

  it('let go behind a second lever door: that door is opened first, then the lever is reached and used', async () => {
    let innerOpen = false;
    host.wall = (x, y) => {
      const onWall = ((inBand(x, 76.5, 0.4) || inBand(x, 83.5, 0.4)) && y > 36.1 && y < 43.9) || ((inBand(y, 36.5, 0.4) || inBand(y, 43.5, 0.4)) && x > 76.1 && x < 83.9);
      return onWall && !(innerOpen && inBand(x, 76.5, 0.5) && y > 39.4 && y < 40.6);
    };
    host.route = ((_fc: number, from: P, _tc: number, to: P, opts?: { closed?: P[] }) => {
      if (boxed(from) === boxed(to)) return [to];
      return opts?.closed?.some((c) => Math.hypot(c.x - 76.5, c.y - 40) <= 2.5) ? null : [{ x: 76.5, y: 40, z: 94 }, to];
    }) as typeof host.route;
    const inner = door(INNER, 75.8, 40);
    door(EAST, 84.2, 40);
    const far = door(FAR, 60, 40);
    const li = lever(L_INNER, 70, 47), lf = lever(L_FAR, 80, 40);
    lf.lost = true;
    api.setDataOpenerDoors([INNER, FAR]);
    const links = new Map([[L_FAR, open(far)], [L_INNER, () => { innerOpen = true; open(inner)(); }]]);
    const r = await openLeverDoor(env({ [FAR]: entry(lf), [INNER]: entry(li) }, links), { guid: FAR, name: 'Door' });
    expect(r, said.join(' || ')).toMatchObject({ ok: true });
    expect(acts.filter((a) => a.startsWith('use '))).toEqual([`use ${guidTarget(L_INNER)}`, `use ${guidTarget(L_FAR)}`]);
    expect(acts.filter((a) => a === 'point 80 40')).toHaveLength(2);
  });
});
