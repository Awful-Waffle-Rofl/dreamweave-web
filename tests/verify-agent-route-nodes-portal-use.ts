/**
 * routeNodes.runUseStep on a portal that does not answer a use (strict playtest FH2, 2026-12-20: HauntedMansion, MiteMaze, Catacombs). The body parked 2.4-3.6 m from
 * a portal and sent `api.use` up to 15 times per 30 s round, twice, never checking that it had moved and never reading the reply, then failed "no portal space".
 *
 * A STUB agent API and a SIMULATED clock (`sleep` advances `now`; no real delay, no dats): what the step asks of the API, in what order, and what it answers.
 */
import { describe, expect, it } from 'vitest';
import type { AgentApi } from '../packages/renderer/src/agent/AgentApi.js';
import { mapCoordsText } from '../packages/renderer/src/dreamweave/autoplay/mapCoords.js';
import { NODE_TIMEOUT_MS, PORTAL_STALLED_USES, runUseStep, type NodeCtx } from '../packages/renderer/src/agent/routeNodes.js';

interface Rig {
  ctx: NodeCtx;
  uses: number[];
  walks: Array<{ target: string | number; opts: Record<string, unknown> }>;
  trace: Array<Record<string, unknown>>;
  clock: () => number;
  /** The portal's distance from the body now (horizontal, metres). */
  dist: { value: number };
}

const GUID = 0x7bd8_1000;
const NAME = 'Destroyed Portal to Holtburg';

/**
 * A portal at `dist` metres. `use` answers `reply` and, per `onUse`, may begin portal space; `walkTo` answers `walk`, and `onWalk` may teleport the body
 * (portal space begins) or move it nearer.
 */
function rig(o: { dist: number; object?: { kind: string; name: string }; reply?: string; ok?: boolean; onUse?: (n: number, r: Rig, enter: () => void) => void; walk?: { ok: boolean; message: string; teleported?: boolean; viaPortalSpace?: boolean }; onWalk?: (r: Rig, enter: () => void) => void }): Rig {
  let t = 0;
  let seq = 0;
  let screen = 'world';
  const events: Array<{ seq: number; type: string; text: string }> = [];
  const dist = { value: o.dist };
  const uses: number[] = [];
  const walks: Rig['walks'] = [];
  const trace: Rig['trace'] = [];
  const enter = (): void => { events.push({ seq: ++seq, type: 'portal', text: 'entered portal space' }); screen = 'portal-space'; };
  const arrive = (): void => { events.push({ seq: ++seq, type: 'portal', text: 'arrived' }); screen = 'world'; };
  const me = { x: 100, y: 100, z: 0 };
  const api = {
    self: () => ({ pos: { ...me }, cell: '0x01E20103' }),
    nearby: () => [{ guid: GUID, name: o.object?.name ?? NAME, kind: o.object?.kind ?? 'portal', dist: dist.value, bearing: 0, relBearing: 0, dz: 0 }],
    status: () => ({ screen }),
    currentSeq: () => seq,
    eventsSince: (mark: number) => events.filter((e) => e.seq > mark),
    use: async (g: number) => {
      uses.push(g);
      r.ctx.sleep(0);
      o.onUse?.(uses.length, r, () => { enter(); });
      // a portal trip ends by itself a little after it began
      if (screen === 'portal-space') { me.x += 5000; setTimeout(() => undefined, 0); arrive(); }
      return { ok: o.ok ?? true, message: o.reply ?? 'nothing happens' };
    },
    walkTo: async (target: string | number, opts: Record<string, unknown>) => {
      walks.push({ target, opts });
      o.onWalk?.(r, () => { enter(); arrive(); me.x += 5000; });
      return o.walk ?? { ok: true, message: 'arrived' };
    },
  };
  const r: Rig = {
    ctx: { api: api as unknown as AgentApi, now: () => t, sleep: async (ms: number) => { t += ms; }, alive: () => true, trace: (ev) => { trace.push(ev); } },
    uses, walks, trace, clock: () => t, dist,
  };
  return r;
}

const useStep = (r: Rig) => runUseStep(r.ctx, { kind: 'use-portal', id: GUID }, { point: null, usePortalDistance: 3 });

describe('runUseStep on a portal: uses that gain nothing end in one deliberate walk-in, then an early distinct failure', () => {
  it('a use that does nothing from 2.4 m: after PORTAL_STALLED_USES uses exactly one walk into the portal (a walk the portal sentinel lets through), one more use, then a distinct early failure that carries the reply', async () => {
    const r = rig({ dist: 2.4, reply: 'The portal does not respond to you.' });
    const res = await useStep(r);
    expect(res.ok).toBe(false);
    expect(r.walks).toHaveLength(1);
    expect(r.walks[0]!.target).toBe(GUID);
    expect(r.walks[0]!.opts).toMatchObject({ enterPortal: true });
    expect(r.uses).toHaveLength(PORTAL_STALLED_USES + 1);
    expect(res.message).toMatch(/still no portal space after 3 uses and a walk into it/);
    expect(res.message).toContain('The portal does not respond to you.');
    expect(res.message).not.toMatch(/no portal space in 30 s/);
    // early: nowhere near the 30 s round it used to sit through (twice)
    expect(r.clock()).toBeLessThan(NODE_TIMEOUT_MS / 2);
  });

  it('the same body that is carried through by the walk-in passes: portal space, the arrival waited out, ok, and no further use', async () => {
    const r = rig({ dist: 2.4, onWalk: (_r, enter) => { enter(); } });
    const res = await useStep(r);
    expect(res.ok).toBe(true);
    expect(r.walks).toHaveLength(1);
    expect(r.walks[0]!.opts).toMatchObject({ enterPortal: true });
    expect(r.uses).toHaveLength(PORTAL_STALLED_USES);
    expect(res.message).toMatch(/went through Destroyed Portal to Holtburg on a walk into it/);
  });

  it('a walk-in that fails ends the step at once with that failure and the last reply, with no further use', async () => {
    const r = rig({ dist: 2.4, reply: 'You cannot use that yet.', walk: { ok: false, message: 'stuck 2.0 m short' } });
    const res = await useStep(r);
    expect(res.ok).toBe(false);
    expect(r.walks).toHaveLength(1);
    expect(r.uses).toHaveLength(PORTAL_STALLED_USES);
    expect(res.message).toContain('the walk into it failed: stuck 2.0 m short');
    expect(res.message).toContain('You cannot use that yet.');
  });

  it('control: a use that works on its first try needs no walk-in', async () => {
    const r = rig({ dist: 2.4, onUse: (_n, _r, enter) => { enter(); } });
    const res = await useStep(r);
    expect(res.ok).toBe(true);
    expect(r.walks).toHaveLength(0);
    expect(r.uses).toHaveLength(1);
  });

  it('control: uses that bring the body nearer are not stalls; the step then fails on its own 30 s clock with the last reply in the message', async () => {
    const r = rig({ dist: 28, reply: 'You are too far away.', ok: true, onUse: (_n, rr) => { rr.dist.value -= 1; } });
    const res = await useStep(r);
    expect(res.ok).toBe(false);
    expect(r.walks.filter((w) => w.opts.enterPortal === true && w.opts.within === 0.5)).toHaveLength(0);
    expect(res.message).toMatch(/no portal space in 30 s/);
    expect(res.message).toContain('You are too far away.');
  });

  it('the first approach walk (the portal is beyond reach) is sent INTO the portal, so the portal sentinel lets it close in', async () => {
    const r = rig({ dist: 12, onUse: (_n, _r, enter) => { enter(); } });
    await useStep(r);
    expect(r.walks[0]!.opts).toMatchObject({ within: 3, enterPortal: true, keepCriticalStop: true }); // a long approach still stops at critical health
  });

  it('each use is traced: the portal (name and guid), the reply text and the distance; the walk-in too', async () => {
    const r = rig({ dist: 2.4, reply: 'nothing happens' });
    await useStep(r);
    const uses = r.trace.filter((e) => e.ev === 'use');
    expect(uses).toHaveLength(PORTAL_STALLED_USES + 1);
    expect(uses[0]).toMatchObject({ k: 'use', portal: NAME, guid: GUID, n: 1, reply: 'nothing happens', distM: 2.4, portalSpace: false });
    expect(r.trace.filter((e) => e.ev === 'walk-in')).toHaveLength(1);
    expect(r.trace.find((e) => e.ev === 'walk-in')).toMatchObject({ k: 'use', portal: NAME, guid: GUID, ok: true });
  });
});

describe('a portal step whose place is a pressure plate', () => {
  it('a use it refuses does not end the step: the body is walked onto it, and the teleport is the success', async () => {
    const r = rig({
      dist: 2, ok: false, reply: "you can't use that", object: { kind: 'other', name: 'Pressure Plate' },
      // The first use brings the body nearer, so the third is reached before the walk-in.
      onUse: (n, rg) => { if (n === 1) rg.dist.value = 1; },
      onWalk: (_r, enter) => enter(),
    });
    const res = await runUseStep(r.ctx, { kind: 'use-portal', id: 0 }, { point: mapCoordsText({ x: 100, y: 100 }), usePortalDistance: 3, named: 'Pressure Plate' });
    expect(res).toMatchObject({ ok: true });
    expect(r.walks.map((w) => w.opts.within)).toEqual([0.1]);
  });
});
