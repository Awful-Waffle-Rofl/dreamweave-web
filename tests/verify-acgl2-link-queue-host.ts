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

  it('programs that held past the upload cap are followed by their drain, still under the program cap', () => {
    const s = source();
    let settles = 0;
    s.debt = 500;
    s.settle = () => { settles++; };
    const g = gate(s);
    g.arm(0);
    for (const t of [16, 3000, WORLD_READY_CAP_MS + 100]) { g.tick(t); expect(g.hold(t), `at ${t}`).toBe(true); }
    s.linked = true;
    const before = settles;
    g.tick(7000);
    expect(g.hold(7000)).toBe(true);
    expect(settles).toBe(before + 1);
    s.debt = 0;
    g.tick(7016);
    expect(g.hold(7016)).toBe(false);
  });

  it('links that end between the last look before the upload cap and the first one past it still get their drain', () => {
    // [the look that saw them unready, whether the gate's own tick or the tunnel's question; a later question before the cap that already sees them linked]
    for (const [look, askedAfter] of [['tick', false], ['hold', false], ['tick', true]] as const) {
      const s = source();
      let settles = 0;
      s.debt = 500;
      s.settle = () => { settles++; };
      const g = gate(s);
      g.arm(0);
      g.tick(16);
      if (look === 'hold') { s.linked = true; g.tick(5970); s.linked = false; expect(g.hold(5990)).toBe(true); } else g.tick(5990);
      s.linked = true;
      if (askedAfter) expect(g.hold(5995)).toBe(true);
      const before = settles;
      g.tick(WORLD_READY_CAP_MS + 6);
      expect(g.hold(WORLD_READY_CAP_MS + 6), `${look} ${askedAfter}`).toBe(true);
      expect(settles).toBe(before + 1);
      g.tick(PROGRAM_HOLD_CAP_MS);
      expect(g.hold(PROGRAM_HOLD_CAP_MS)).toBe(false);
    }
  });

  it('a drain that never finishes is cut at the program cap', () => {
    const s = source();
    s.debt = 500;
    const g = gate(s);
    g.arm(0);
    g.tick(WORLD_READY_CAP_MS + 100);
    s.linked = true;
    g.tick(PROGRAM_HOLD_CAP_MS - 1);
    expect(g.hold(PROGRAM_HOLD_CAP_MS - 1)).toBe(true);
    g.tick(PROGRAM_HOLD_CAP_MS);
    expect(g.hold(PROGRAM_HOLD_CAP_MS)).toBe(false);
  });

  it('at the program cap a core still linking holds on; late feature sets do not', () => {
    const building = source();
    let core = true;
    const s: WorldReadySource = Object.assign(building, { coreBuilding: () => core });
    const g = gate(s);
    g.arm(0);
    for (const t of [16, WORLD_READY_CAP_MS, PROGRAM_HOLD_CAP_MS, 20000, 29000]) { g.tick(t); expect(g.hold(t), `at ${t}`).toBe(true); }
    core = false; // the core is up, the feature sets are not
    g.tick(29016);
    expect(g.hold(29016)).toBe(false);
    const late = source();
    Object.assign(late, { coreBuilding: () => false });
    const h = gate(late);
    h.arm(0);
    h.tick(16);
    expect(h.hold(PROGRAM_HOLD_CAP_MS - 1)).toBe(true);
    expect(h.hold(PROGRAM_HOLD_CAP_MS)).toBe(false);
  });

  it('a first covered frame past the upload cap still starts the programs before judging it', () => {
    for (const first of ['tick', 'hold'] as const) {
      const s = source();
      let started = false;
      s.prepare = () => { started = true; return true; };
      s.readiness = () => ({ programsReady: !started, uploadDebt: 0, waitingBlocks: 0 });
      const g = gate(s);
      g.arm(0);
      if (first === 'tick') g.tick(7000);
      expect(g.hold(7000), first).toBe(true);
      expect(started).toBe(true);
    }
  });

  it('records the times of an arrival: login, arm, release, the world showing', () => {
    const s = source();
    s.linked = true;
    Object.assign(s, { programReadyAt: () => ({ land: 40 }) });
    const g = gate(s);
    g.noteLogin(5);
    g.noteFrame(8, false); // before an arrival nothing is a reveal
    g.arm(10);
    g.noteFrame(12, false); // the old picture, before the cover
    g.noteFrame(20, true);
    g.tick(20);
    expect(g.hold(30)).toBe(false);
    g.noteFrame(50, false);
    g.noteFrame(60, false);
    expect(g.readings).toEqual({ loginAt: 5, armedAt: 10, releasedAt: 30, revealedAt: 50, linkQueue: true, programs: { land: 40 } });
  });

  it('once the programs have linked the upload cap holds as before', () => {
    const s = source();
    s.debt = 100;
    const g = gate(s);
    g.arm(0);
    g.tick(16);
    expect(g.hold(16)).toBe(true);
    s.linked = true;
    g.tick(5000);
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

  it('plans the far scenery only while its knob is on', () => {
    expect(programPlan({}, { ...KNOBS, farScenery: true }, false, false).farScenery).toBe(true);
    expect(programPlan({}, { ...KNOBS, farScenery: false }, true, false)).not.toHaveProperty('farScenery');
    expect(programPlan({}, { ...KNOBS, farScenery: null }, true, false).farScenery).toBe(true); // no knob: the Distant Trees row
    expect(programPlan({}, { ...KNOBS, farScenery: null }, false, false)).not.toHaveProperty('farScenery');
  });

  it('asks for what the settings draw with', () => {
    expect(programPlan({}, KNOBS, false, false)).toEqual({ sway: false, detailFade: false, softGlow: false, water: 0, grass: null, godRays: false });
    const high = programPlan({ foliage: true, softGlow: true, water: true, waterdetail: true, grass: true, shadows: true, godRays: true }, KNOBS, false, false);
    expect(high).toMatchObject({ sway: true, detailFade: true, softGlow: true, water: 2, godRays: true });
    expect(high.grass).toMatchObject({ receiver: true });
    expect(high.grass!.programs).toBeGreaterThan(0);
  });

  it('the grass knobs win over the effect', () => {
    expect(programPlan({ grass: true }, { ...KNOBS, grass: false }, false, false).grass).toBeNull();
    expect(programPlan({}, { ...KNOBS, grass: true, grassShadow: false, grassStyle: GRASS_DEFAULT_STYLE }, false, false).grass).toMatchObject({ receiver: false });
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
