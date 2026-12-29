/**
 * The host side of the link queue: while the core is still linking the world-ready gate hears "building" (never null, which releases the tunnel), no world frame is
 * drawn, and the programs' own cap (`PROGRAM_HOLD_CAP_MS`) bounds the wait past the upload cap.
 */
import { describe, expect, it } from 'vitest';
import { PROGRAM_HOLD_CAP_MS, WORLD_READY_CAP_MS, createWorldReadyGate, type WorldReadySource } from '../packages/renderer/src/dreamweave/acgl2/worldReady.ts';
import { programPlan } from '../packages/renderer/src/dreamweave/acgl2/programPlan.ts';
import { PortalTunnelHost } from '../packages/renderer/src/dreamweave/acgl2/portalTunnelHost.ts';
import { LINK_QUEUE_DREAMWEAVE_DEFAULT, perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.ts';
import { ARRIVAL_SAFETY_CAP_MS } from '../packages/renderer/src/dreamweave/world/ArrivalRing.ts';
import { TELEPORT_ANIM_WARM_HOLD_MAX_TIME } from '../packages/renderer/src/effects/PortalSpaceModel.ts';
import { GRASS_DEFAULT_STYLE } from '../packages/acgl2/src/grass/contract.js';

/** A source whose programs are still linking until `linked` is set. */
function source(opts: { holds?: boolean } = {}) {
  const s = {
    linked: false, debt: 0, prepared: 0, canPrepare: true,
    holdsForPrograms: opts.holds ?? true,
    prepare(): boolean { if (!s.canPrepare) return false; s.prepared++; return true; },
    readiness: () => ({ programsReady: s.linked, uploadDebt: s.debt, waitingBlocks: 0 }),
    settle: (): void => {},
  };
  return s;
}

describe('the world-ready gate with the link queue', () => {
  const gate = (s: WorldReadySource) => createWorldReadyGate(() => s);

  it('programs are waited for past the upload cap, at most PROGRAM_HOLD_CAP_MS from the arrival', () => {
    const s = source();
    const g = gate(s);
    g.arm(0);
    for (const t of [16, WORLD_READY_CAP_MS - 1, WORLD_READY_CAP_MS, WORLD_READY_CAP_MS + 500, PROGRAM_HOLD_CAP_MS - 1]) { g.tick(t); expect(g.hold(t), `at ${t}`).toBe(true); }
    g.tick(PROGRAM_HOLD_CAP_MS);
    expect(g.hold(PROGRAM_HOLD_CAP_MS)).toBe(false);
    expect(PROGRAM_HOLD_CAP_MS).toBe(10000);
  });

  it('the arrival\'s other limits stay above the program cap', () => {
    expect(ARRIVAL_SAFETY_CAP_MS).toBeGreaterThan(PROGRAM_HOLD_CAP_MS);
    expect(TELEPORT_ANIM_WARM_HOLD_MAX_TIME * 1000).toBeGreaterThan(PROGRAM_HOLD_CAP_MS);
  });

  it('once the programs have linked the upload cap holds as before', () => {
    const s = source();
    s.debt = 100;
    const g = gate(s);
    g.arm(0);
    g.tick(16);
    expect(g.hold(16)).toBe(true);
    s.linked = true;
    g.tick(WORLD_READY_CAP_MS + 100);
    expect(g.hold(WORLD_READY_CAP_MS + 100)).toBe(false);
  });

  it('linked past the upload cap releases at once', () => {
    const s = source();
    const g = gate(s);
    g.arm(0);
    g.tick(7000);
    expect(g.hold(7000)).toBe(true);
    s.linked = true;
    expect(g.hold(7016)).toBe(false);
  });

  it('without holdsForPrograms the one cap is the upload cap', () => {
    const s = source({ holds: false });
    const g = gate(s);
    g.arm(0);
    g.tick(16);
    expect(g.hold(WORLD_READY_CAP_MS - 1)).toBe(true);
    expect(g.hold(WORLD_READY_CAP_MS)).toBe(false);
  });

  it('prepare is asked once per arrival, again while it answers false', () => {
    const s = source();
    s.canPrepare = false;
    const g = gate(s);
    g.arm(0);
    g.tick(16); g.tick(32);
    expect(s.prepared).toBe(0);
    s.canPrepare = true;
    g.tick(48); g.tick(64);
    expect(s.prepared).toBe(1);
    g.arm(100);
    g.tick(116);
    expect(s.prepared).toBe(2);
  });
});

describe('the switch and the plan', () => {
  it('?linkqueue=0 brings back the waiting; the DreamWeave default is on', () => {
    expect(LINK_QUEUE_DREAMWEAVE_DEFAULT).toBe(true);
    const i = { search: '', dreamWeave: true, urlOverrides: false, dreamWeaveDefault: LINK_QUEUE_DREAMWEAVE_DEFAULT };
    expect([perfSwitchOn('linkqueue', i), perfSwitchOn('linkqueue', { ...i, search: '?linkqueue=0' }), perfSwitchOn('linkqueue', { ...i, dreamWeave: false })]).toEqual([true, false, false]);
  });

  const KNOBS = { grass: null, grassStyle: null, grassShadow: null };

  it('asks for what the settings draw with', () => {
    expect(programPlan({}, KNOBS)).toEqual({ sway: false, detailFade: false, softGlow: false, water: 0, grass: null, godRays: false });
    const high = programPlan({ foliage: true, softGlow: true, water: true, waterdetail: true, grass: true, shadows: true, godRays: true }, KNOBS);
    expect(high).toMatchObject({ sway: true, detailFade: true, softGlow: true, water: 2, godRays: true });
    expect(high.grass).toMatchObject({ receiver: true });
    expect(high.grass!.programs).toBeGreaterThan(0);
  });

  it('the grass knobs win over the effect', () => {
    expect(programPlan({ grass: true }, { ...KNOBS, grass: false }).grass).toBeNull();
    expect(programPlan({}, { ...KNOBS, grass: true, grassShadow: false, grassStyle: GRASS_DEFAULT_STYLE }).grass).toMatchObject({ receiver: false });
  });
});

describe('the tunnel host behind a link', () => {
  it('draws nothing while the instance says a frame is not due, and reports each frame it drew', () => {
    let due = false, drawn = 0, made = 0, renders = 0;
    const instance = {
      createPortalTunnel: () => { made++; return { start: () => {}, render: () => { renders++; }, viewport: { setRect: () => {} }, dispose: () => {} }; },
      invalidateGlState: () => {},
      tunnelFrameDue: () => due,
      tunnelFrameDone: () => { drawn++; },
    };
    const host = new PortalTunnelHost({ instance: () => instance as never, wanted: () => true, contextLost: () => false, drawingBufferSize: () => ({ width: 100, height: 50 }), log: () => {} });
    host.open(0);
    host.draw();
    expect([made, renders, drawn]).toEqual([0, 0, 0]);
    due = true;
    host.draw();
    expect([made, renders, drawn]).toEqual([1, 1, 1]);
  });
});
