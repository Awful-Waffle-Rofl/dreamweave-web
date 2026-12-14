/**
 * DreamWeave portal entry: the tunnel overlay stays hidden until a
 * worker-drawn tunnel's first frame (dreamweave/perf/PortalTunnelReveal.ts),
 * so no solid black frame shows between the world and the tunnel
 * (owner report 2026-12-02), and GameUI reports the reveal as pending.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { primePortalTunnelWorker, setPortalTunnelEnvForTest } from '../packages/renderer/src/dreamweave/perf/portalTunnelFactory.js';
import { TunnelRig } from './_harness/portalTunnelRig.js';
import { PortalTunnelReveal, TUNNEL_REVEAL_MAX_MS } from '../packages/renderer/src/dreamweave/perf/PortalTunnelReveal.js';
import { TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

class FakeTimers {
  due: Array<{ fn: () => void; ms: number; id: number }> = [];
  private next = 1;
  set = (fn: () => void, ms: number): unknown => { const id = this.next++; this.due.push({ fn, ms, id }); return id; };
  clear = (id: unknown): void => { this.due = this.due.filter((d) => d.id !== id); };
  fire(): void { const d = this.due; this.due = []; for (const x of d) x.fn(); }
}

function workerTunnel() {
  const waiters: Array<() => void> = [];
  return { waiters, whenFirstFrame: (cb: () => void) => { waiters.push(cb); }, draw: () => { for (const w of waiters.splice(0)) w(); } };
}

describe('PortalTunnelReveal', () => {
  it('a worker-drawn tunnel: hidden at mount, shown at its first frame, the cap cancelled', () => {
    const timers = new FakeTimers();
    const r = new PortalTunnelReveal(timers);
    const el = { style: { opacity: '' } };
    const t = workerTunnel();
    r.mount(el, t);
    expect(el.style.opacity).toBe('0');
    expect(r.shown).toBe(false);
    expect(timers.due.map((d) => d.ms)).toEqual([TUNNEL_REVEAL_MAX_MS]);
    t.draw();
    expect(el.style.opacity).toBe('');
    expect(r.shown).toBe(true);
    expect(timers.due).toHaveLength(0);
  });

  it('no first frame: the cap shows it anyway', () => {
    const timers = new FakeTimers();
    const r = new PortalTunnelReveal(timers);
    const el = { style: { opacity: '' } };
    r.mount(el, workerTunnel());
    timers.fire();
    expect(el.style.opacity).toBe('');
    expect(r.shown).toBe(true);
  });

  it('a main-thread tunnel (no whenFirstFrame) shows at once, no timer', () => {
    const timers = new FakeTimers();
    const r = new PortalTunnelReveal(timers);
    const el = { style: { opacity: '' } };
    r.mount(el, {});
    expect(el.style.opacity).toBe('');
    expect(r.shown).toBe(true);
    expect(timers.due).toHaveLength(0);
  });

  it('no world frame to freeze (a login): shown at mount, no hide, no timer', () => {
    const timers = new FakeTimers();
    const r = new PortalTunnelReveal(timers);
    const el = { style: { opacity: '' } };
    r.mount(el, workerTunnel(), false);
    expect(el.style.opacity).toBe('');
    expect(r.shown).toBe(true);
    expect(timers.due).toHaveLength(0);
  });

  it("a stale mount's first frame or cap does not touch the next mount", () => {
    const timers = new FakeTimers();
    const r = new PortalTunnelReveal(timers);
    const a = { style: { opacity: '' } };
    const b = { style: { opacity: '' } };
    const ta = workerTunnel();
    r.mount(a, ta);
    const staleCap = timers.due[0].fn;
    r.unmount();
    expect(timers.due).toHaveLength(0);
    r.mount(b, workerTunnel());
    ta.draw();
    staleCap();
    expect(b.style.opacity).toBe('0');
    expect(r.shown).toBe(false);
  });
});

describe('GameUI.portalTunnelRevealPending (main.ts holds the renderer warm-up on it)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  let rig: TunnelRig;
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI();
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {} });
    H.ui.playUISound = () => {};
  });
  afterAll(() => H?.teardown());
  beforeEach(() => {
    rig = new TunnelRig({
      // A real (happy-dom) element, so GameUI can put it in the overlay.
      makeCanvas: () => Object.assign(document.createElement('canvas'), {
        transferControlToOffscreen: () => ({ fakeOffscreen: true }) as unknown as OffscreenCanvas,
      }) as never,
    });
    setPortalTunnelEnvForTest(rig.env());
    expect(primePortalTunnelWorker({ portalDb: {} as never, highResDb: () => null })).toBe(true);
  });
  afterEach(() => { H.ui.hidePortalSpace(); setPortalTunnelEnvForTest(null); });

  const overlay = (): HTMLElement | null => document.getElementById('portal-space-tunnel');

  it("a worker-drawn tunnel: pending from the teleport start until the worker's first frame reaches the page", () => {
    const ui = H.ui;
    expect(ui.portalTunnelRevealPending).toBe(false);
    ui.showPortalSpace();
    expect(ui.portalSpaceState).toBe(TeleportAnimState.Tunnel);
    expect(ui.portalTunnelRevealPending).toBe(true); // begun, overlay not mounted yet
    rig.holdMain = true; // the worker draws; its drawn message has not reached the page
    ui.teleportTick(performance.now() / 1000);
    expect(overlay()?.style.opacity).toBe('0');
    expect(ui.portalSpaceCovering).toBe(true);
    expect(ui.portalTunnelRevealPending).toBe(true);
    rig.holdMain = false;
    rig.deliverMain();
    expect(overlay()?.style.opacity).toBe('');
    expect(ui.portalTunnelRevealPending).toBe(false);
  });

  // Login entry gap (owner capture 2026-12-05): the canvas has never been drawn into (hidden pre-play, or shown but
  // not yet drawn), so a hidden overlay left the page's #111 behind the built HUD for the whole cap.
  it('a login (the world canvas holds no frame): the overlay is up at the first pass, never hidden', () => {
    const ui = H.ui;
    let presented = false;
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {}, worldFramePresented: () => presented });
    ui.showPortalSpace();
    rig.holdMain = true; // the worker has not drawn: black backdrop only, as retail's tunnel viewport starts
    ui.teleportTick(performance.now() / 1000);
    expect(overlay()).not.toBeNull();
    expect(overlay()?.style.opacity).toBe('');
    expect(overlay()?.style.background).toBe('#000');
    expect(ui.portalTunnelRevealPending).toBe(false);
    rig.holdMain = false;
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {} });
  });

  it('a login: showPortalSpace mounts the overlay itself, before any tick, and the tick does not mount a second', () => {
    const ui = H.ui;
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {}, worldFramePresented: () => false });
    ui.showPortalSpace();
    const first = overlay();
    expect(first).not.toBeNull(); // no frame between the call and the loop's pass shows the page background
    expect(first?.style.opacity).toBe('');
    expect(first?.style.background).toBe('#000');
    ui.teleportTick(performance.now() / 1000);
    expect(overlay()).toBe(first); // the pass that reports tunnelShown kept the same element
    expect(document.querySelectorAll('#portal-space-tunnel')).toHaveLength(1);
    expect(rig.canvases).toHaveLength(1); // one tunnel canvas, not a remount
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {} });
  });

  const beginMsgs = (): Array<{ type: string; clock?: unknown; animStartMs?: number }> =>
    rig.side.inbox.map((x: { msg: unknown }) => x.msg as { type: string; clock?: unknown; animStartMs?: number }).filter((m: { type: string }) => m.type === 'begin');

  it('pinPortalSpace on a login host: no overlay until the first tick, and the tunnel begins on the pinned clock', () => {
    const ui = H.ui;
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {}, worldFramePresented: () => false });
    ui.pinPortalSpace(1.8, 7);
    expect(overlay()).toBeNull(); // no mount ahead of the pass: the clock is not pinned inside showPortalSpace
    expect(beginMsgs()).toHaveLength(0);
    ui.teleportTick(ui.portalClock());
    expect(overlay()).not.toBeNull();
    const begins = beginMsgs();
    expect(begins).toHaveLength(1);
    expect(begins[0].clock).toEqual({ kind: 'pinned', ms: 1_001_800 });
    expect(begins[0].animStartMs).toBe(1_001_800);
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {} });
  });

  it('hidePortalSpace before the first loop pass, then a fresh showPortalSpace: exactly one overlay', () => {
    const ui = H.ui;
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {}, worldFramePresented: () => false });
    ui.showPortalSpace();
    expect(overlay()).not.toBeNull();
    ui.hidePortalSpace();
    expect(overlay()).toBeNull();
    ui.showPortalSpace();
    ui.teleportTick(performance.now() / 1000);
    expect(document.querySelectorAll('#portal-space-tunnel')).toHaveLength(1);
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {} });
  });

  it('a stale ahead-mount flag never swallows the next teleport\'s mount (hide, then a teleport over a presented frame)', () => {
    const ui = H.ui;
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {}, worldFramePresented: () => false });
    ui.showPortalSpace(); // mounts ahead
    ui.hidePortalSpace(); // before any pass: the flag must go with the overlay
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {}, worldFramePresented: () => true });
    ui.showPortalSpace(); // a frame exists now: no mount ahead
    expect(overlay()).toBeNull();
    ui.teleportTick(performance.now() / 1000);
    expect(overlay()).not.toBeNull(); // the pass mounts it
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {} });
  });

  it('a second showPortalSpace while the overlay is up: still exactly one overlay and one tunnel canvas', () => {
    const ui = H.ui;
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {}, worldFramePresented: () => false });
    ui.showPortalSpace();
    const first = overlay();
    ui.showPortalSpace();
    expect(overlay()).toBe(first);
    ui.teleportTick(performance.now() / 1000);
    expect(overlay()).toBe(first);
    expect(document.querySelectorAll('#portal-space-tunnel')).toHaveLength(1);
    expect(rig.canvases).toHaveLength(1);
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {} });
  });

  it('an in-game teleport: showPortalSpace mounts nothing until the loop pass', () => {
    const ui = H.ui;
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {}, worldFramePresented: () => true });
    ui.showPortalSpace();
    expect(overlay()).toBeNull();
    ui.teleportTick(performance.now() / 1000);
    expect(overlay()).not.toBeNull();
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {} });
  });

  it('an in-game teleport (the world canvas holds a frame): the overlay stays hidden over it until the first frame', () => {
    const ui = H.ui;
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {}, worldFramePresented: () => true });
    ui.showPortalSpace();
    rig.holdMain = true;
    ui.teleportTick(performance.now() / 1000);
    expect(overlay()?.style.opacity).toBe('0');
    expect(ui.portalTunnelRevealPending).toBe(true);
    rig.holdMain = false;
    rig.deliverMain();
    expect(overlay()?.style.opacity).toBe('');
    H.ui.setUIHost({ playerRecord: new ObjectRecord(), gameFov: 90, setViewDistanceRatio: () => {} });
  });

  it('never pending outside portal space, or after a teardown', () => {
    const ui = H.ui;
    ui.showPortalSpace();
    rig.holdMain = true;
    ui.teleportTick(performance.now() / 1000);
    expect(ui.portalTunnelRevealPending).toBe(true);
    ui.hidePortalSpace();
    rig.holdMain = false;
    rig.deliverMain();
    expect(ui.portalTunnelRevealPending).toBe(false);
    expect(overlay()).toBeNull();
  });
});

describe('SceneManager.worldFramePresented (the reveal holds the overlay only over a frame the canvas has)', () => {
  it('false until the first draw, true after it, false again once the canvas is hidden', async () => {
    const { SceneManager } = await import('../packages/renderer/src/scene/SceneManager.js');
    const sm = new SceneManager();
    const style = { visibility: 'hidden' };
    let draws = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any).renderer = { domElement: { style }, render: () => { draws++; }, info: { programs: [] } };
    expect(sm.worldFramePresented).toBe(false);
    sm.render(); // hidden canvas: no draw
    expect(draws).toBe(0);
    expect(sm.worldFramePresented).toBe(false);
    sm.setWorldShown(true); // startGame's reveal: shown, nothing drawn yet
    expect(sm.worldFramePresented).toBe(false);
    sm.skipDraw(); // the world stops drawing under the tunnel
    expect(sm.worldFramePresented).toBe(false);
    sm.render();
    expect(draws).toBe(1);
    expect(sm.worldFramePresented).toBe(true);
    sm.setWorldShown(false); // logout
    expect(sm.worldFramePresented).toBe(false);
  });

  it('a render with no renderer presents nothing', async () => {
    const { SceneManager } = await import('../packages/renderer/src/scene/SceneManager.js');
    const sm = new SceneManager();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any).renderer = null;
    sm.render();
    expect(sm.worldFramePresented).toBe(false);
  });
});
