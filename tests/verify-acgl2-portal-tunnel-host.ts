/**
 * C9: the portal tunnel is acgl2's (packages/acgl2/src/world/PortalTunnel.ts), opened and fed by GameUI through `UIHost.portalTunnel` and drawn by
 * main.ts once per frame (dreamweave/acgl2/portalTunnelHost.ts). Pins:
 *  - PortalTunnelHost: built lazily on the first draw that finds the dats attached, started at the teleport's clock, sized to the canvas, released on close,
 *    and a throw ends the tunnel for the session (no three fallback: the tunnel is absent);
 *  - GameUI: the mount opens the seam at the animation clock, every visible pass feeds the view, hide/unmount closes it, a login mounts ahead of the loop once.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { PortalTunnelHost, type PortalTunnelLike } from '../packages/renderer/src/dreamweave/acgl2/portalTunnelHost.js';
import { TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.js';

class FakeTunnel implements PortalTunnelLike {
  starts: number[] = [];
  rects: Array<{ x: number; y: number; width: number; height: number }> = [];
  renders: Array<{ nowMs: number; rollDeg: number; viewDistanceRatio: number | null; gameFovDeg?: number }> = [];
  disposed = 0;
  throwOnRender = false;
  readonly viewport = { setRect: (r: { x: number; y: number; width: number; height: number }) => { this.rects.push({ ...r }); } };
  start(nowMs: number): void { this.starts.push(nowMs); }
  render(_t: unknown, f: { nowMs: number; rollDeg: number; viewDistanceRatio: number | null; gameFovDeg?: number }): void {
    if (this.throwOnRender) throw new Error('boom');
    this.renders.push({ ...f });
  }
  dispose(): void { this.disposed++; }
}

function hostRig() {
  const state = { wanted: true, lost: false, attached: false, size: { width: 800, height: 600 } as { width: number; height: number } | null };
  const made: FakeTunnel[] = [];
  const created: Array<{ x: number; y: number; width: number; height: number }> = [];
  const calls = { invalidate: 0 };
  const logs: string[] = [];
  const host = new PortalTunnelHost({
    instance: () => ({
      createPortalTunnel: (rect) => { if (!state.attached) throw new Error('attachDats first'); created.push(rect); const t = new FakeTunnel(); made.push(t); return t; },
      invalidateGlState: () => { calls.invalidate++; },
    }),
    wanted: () => state.wanted,
    contextLost: () => state.lost,
    drawingBufferSize: () => state.size,
    log: (m) => { logs.push(m); },
  });
  return { host, state, made, created, calls, logs };
}

describe('PortalTunnelHost', () => {
  it('draws nothing until opened, and opening never throws without an instance', () => {
    const r = hostRig();
    expect(r.host.draw()).toBe(false);
    r.host.open(1000);
    expect(r.host.isOpen).toBe(true);
    expect(r.host.draw()).toBe(false); // dats not attached: ask again next frame
    expect(r.made).toHaveLength(0);
  });

  it('builds on the first draw that finds the dats, starts the loop at the open clock, and renders the fed view', () => {
    const r = hostRig();
    r.host.open(1000);
    r.host.setView(1016, 12, 0.5, 80);
    r.host.draw();
    r.state.attached = true;
    expect(r.host.draw()).toBe(true);
    expect(r.created).toEqual([{ x: 0, y: 0, width: 800, height: 600 }]);
    const t = r.made[0];
    expect(t.starts).toEqual([1000]);
    expect(t.renders).toEqual([{ nowMs: 1016, rollDeg: 12, viewDistanceRatio: 0.5, gameFovDeg: 80 }]);
    expect(r.calls.invalidate).toBe(1);
    expect(r.host.drawCount).toBe(1); // a draw that did not render (not open, dats missing, a throw) is not counted
    r.host.setView(1032, 13, null, undefined);
    r.host.draw();
    expect(t.starts).toEqual([1000]); // started once
    expect(t.renders[1]).toEqual({ nowMs: 1032, rollDeg: 13, viewDistanceRatio: null, gameFovDeg: undefined });
  });

  it('follows the canvas size, and a second open restarts the loop on the same tunnel', () => {
    const r = hostRig();
    r.state.attached = true;
    r.host.open(1000);
    r.host.draw();
    r.state.size = { width: 1280, height: 720 };
    r.host.draw();
    expect(r.made[0].rects).toEqual([{ x: 0, y: 0, width: 1280, height: 720 }]);
    r.host.open(5000);
    r.host.draw();
    expect(r.made).toHaveLength(1);
    expect(r.made[0].starts).toEqual([1000, 5000]);
  });

  it('close releases the viewport; a new open builds a new tunnel', () => {
    const r = hostRig();
    r.state.attached = true;
    r.host.open(1);
    r.host.draw();
    r.host.close();
    expect(r.made[0].disposed).toBe(1);
    expect(r.host.isOpen).toBe(false);
    expect(r.host.draw()).toBe(false);
    r.host.open(2);
    r.host.draw();
    expect(r.made).toHaveLength(2);
  });

  it('a lost context or a switched-off acgl2 draws no tunnel (blank) and keeps the viewport; release() gives it back', () => {
    const r = hostRig();
    r.state.attached = true;
    r.host.open(1);
    r.host.draw();
    r.state.lost = true;
    expect(r.host.draw()).toBe(false);
    r.state.lost = false;
    expect(r.host.draw()).toBe(true);
    expect(r.made).toHaveLength(1); // the same tunnel: a context loss does not drop it
    r.state.wanted = false;
    expect(r.host.draw()).toBe(false);
    expect(r.made[0].disposed).toBe(0);
    r.host.release(); // setEnabled(false): the instance lives, so the viewport is disposed through it
    expect(r.made[0].disposed).toBe(1);
    r.state.wanted = true;
    expect(r.host.draw()).toBe(true);
    expect(r.made).toHaveLength(2);
  });

  it('consecutive failed builds log once after 900 frames, then ask only about once a second', () => {
    const r = hostRig();
    r.host.open(1);
    let asks = 0;
    const inst = { createPortalTunnel: () => { asks++; throw new Error('attachDats first'); }, invalidateGlState: () => {} };
    const host = new PortalTunnelHost({ instance: () => inst, wanted: () => true, contextLost: () => false, drawingBufferSize: () => ({ width: 8, height: 8 }), log: (m) => { r.logs.push(m); } });
    host.open(1);
    for (let i = 0; i < 900; i++) host.draw();
    expect(asks).toBe(900);
    expect(r.logs.filter((m) => m.includes('still cannot be built'))).toHaveLength(1);
    for (let i = 0; i < 600; i++) host.draw();
    expect(asks).toBeLessThanOrEqual(900 + 11); // one ask per 60 frames after the log
    expect(asks).toBeGreaterThan(900);
    expect(r.logs.filter((m) => m.includes('still cannot be built'))).toHaveLength(1);
  });

  it('no drawing buffer (a render target is current) draws nothing', () => {
    const r = hostRig();
    r.state.attached = true;
    r.state.size = null;
    r.host.open(1);
    expect(r.host.draw()).toBe(false);
    expect(r.made).toHaveLength(0);
  });

  it('a throw while drawing ends the tunnel for the session, and logs once', () => {
    const r = hostRig();
    r.state.attached = true;
    r.host.open(1);
    r.host.draw();
    r.made[0].throwOnRender = true;
    expect(r.host.draw()).toBe(false);
    expect(r.logs).toHaveLength(1);
    expect(r.made[0].disposed).toBe(1);
    r.host.open(2);
    expect(r.host.draw()).toBe(false); // faulted: no tunnel, no retry
    expect(r.made).toHaveLength(1);
    expect(r.logs).toHaveLength(1);
  });

  it('forget drops the tunnel without disposing it (the instance and its viewports are gone)', () => {
    const r = hostRig();
    r.state.attached = true;
    r.host.open(1);
    r.host.draw();
    r.host.forget();
    r.host.draw();
    expect(r.made).toHaveLength(2);
    expect(r.made[0].disposed).toBe(0);
  });
});

class SeamSpy {
  calls: string[] = [];
  views: Array<{ nowMs: number; rollDeg: number; ratio: number | null; fov: number | undefined }> = [];
  opens: number[] = [];
  isOpen = false;
  drawCount = 0;
  open(nowMs: number): void { this.calls.push('open'); this.opens.push(nowMs); this.isOpen = true; }
  setView(nowMs: number, rollDeg: number, ratio: number | null, fov: number | undefined): void { this.views.push({ nowMs, rollDeg, ratio, fov }); }
  close(): void { this.calls.push('close'); this.isOpen = false; }
  draw(): boolean { return false; }
}

describe('GameUI drives UIHost.portalTunnel', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  let seam: SeamSpy;
  const host = (extra: Record<string, unknown> = {}) => ({ gameFov: 90, setViewDistanceRatio: () => {}, portalTunnel: seam, ...extra });
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI();
    H.ui.playUISound = () => {};
  });
  afterAll(() => H?.teardown());
  beforeEach(() => { seam = new SeamSpy(); H.ui.setUIHost(host()); });
  afterEach(() => { H.ui.hidePortalSpace(); H.ui.setUIHost(host()); });

  it('an in-game teleport: pending from the start, mounted (seam opened, no DOM overlay) at the loop pass, view fed with the host gameFov, closed on hide', () => {
    const ui = H.ui;
    H.ui.setUIHost(host({ worldFramePresented: () => true }));
    expect(ui.portalTunnelRevealPending).toBe(false);
    ui.showPortalSpace();
    expect(ui.portalSpaceState).toBe(TeleportAnimState.Tunnel);
    expect(ui.portalTunnelRevealPending).toBe(true); // begun, not mounted
    expect(seam.opens).toHaveLength(0);
    ui.teleportTick(performance.now() / 1000);
    expect(seam.opens).toHaveLength(1);
    expect(ui.portalSpaceCovering).toBe(true);
    expect(ui.portalTunnelRevealPending).toBe(false);
    expect(document.getElementById('portal-space-tunnel')).toBeNull(); // the tunnel is drawn on acgl2's canvas: no overlay element
    expect(seam.views.length).toBeGreaterThan(0);
    expect(seam.views[seam.views.length - 1].fov).toBe(90);
    ui.hidePortalSpace();
    expect(seam.isOpen).toBe(false);
    expect(ui.portalTunnelRevealPending).toBe(false);
  });

  it('a login (the world canvas holds no frame): showPortalSpace opens the seam itself, before any tick, and the tick does not open a second', () => {
    const ui = H.ui;
    H.ui.setUIHost(host({ worldFramePresented: () => false }));
    ui.showPortalSpace();
    expect(seam.opens).toHaveLength(1); // no frame between the call and the loop's pass shows the page background
    expect(ui.portalTunnelRevealPending).toBe(false);
    ui.teleportTick(performance.now() / 1000);
    expect(seam.opens).toHaveLength(1);
  });

  it('pinPortalSpace on a login host: nothing opens ahead, then the first tick opens at the pinned clock', () => {
    const ui = H.ui;
    H.ui.setUIHost(host({ worldFramePresented: () => false }));
    ui.pinPortalSpace(1.8, 7);
    expect(seam.opens).toHaveLength(0);
    ui.teleportTick(ui.portalClock());
    expect(seam.opens).toEqual([1_001_800]);
    expect(seam.views[0].nowMs).toBe(1_001_800);
  });

  it('hide before the first loop pass, then a fresh show: one open per mount; a stale ahead-mount flag never swallows the next mount', () => {
    const ui = H.ui;
    H.ui.setUIHost(host({ worldFramePresented: () => false }));
    ui.showPortalSpace();
    ui.hidePortalSpace();
    expect(seam.isOpen).toBe(false);
    H.ui.setUIHost(host({ worldFramePresented: () => true }));
    ui.showPortalSpace(); // a frame exists now: no mount ahead
    expect(seam.opens).toHaveLength(1);
    ui.teleportTick(performance.now() / 1000);
    expect(seam.opens).toHaveLength(2); // the pass mounts it
    expect(seam.isOpen).toBe(true);
  });

  it('a second showPortalSpace while mounted does not open a second tunnel', () => {
    const ui = H.ui;
    H.ui.setUIHost(host({ worldFramePresented: () => false }));
    ui.showPortalSpace();
    ui.showPortalSpace();
    ui.teleportTick(performance.now() / 1000);
    expect(seam.opens).toHaveLength(1);
  });

  it('without acgl2 (no seam) the teleport state machine still runs and mounts nothing', () => {
    const ui = H.ui;
    H.ui.setUIHost({ gameFov: 90, setViewDistanceRatio: () => {} });
    ui.showPortalSpace();
    expect(() => ui.teleportTick(performance.now() / 1000)).not.toThrow();
    expect(ui.portalSpaceCovering).toBe(true);
    ui.hidePortalSpace();
    expect(ui.portalSpaceCovering).toBe(false);
  });
});

describe('SceneManager.worldFramePresented (the tunnel mounts ahead only when the canvas has no frame)', () => {
  it('false until the first draw, true after it, false again once the canvas is hidden', async () => {
    const { SceneManager } = await import('../packages/renderer/src/scene/SceneManager.js');
    const sm = new SceneManager();
    const style = { visibility: 'hidden' };
    let draws = 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sm as any).renderer = { domElement: { style }, render: () => { draws++; }, info: { programs: [] } };
    (sm as any).worldDrawHook = (rr: { render(): void }) => { rr.render(); }; // stands in for acgl2's hook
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

describe('PortalTunnelHost tells the front door', () => {
  function told() {
    let pictures = 0;
    const fault = { on: false };
    const host = new PortalTunnelHost({
      instance: () => ({ createPortalTunnel: () => { const t = new FakeTunnel(); t.throwOnRender = fault.on; return t; }, invalidateGlState: () => undefined }),
      wanted: () => true, contextLost: () => false, drawingBufferSize: () => ({ width: 8, height: 8 }), log: () => undefined, onPicture: () => { pictures++; },
    });
    return { host, fault, n: () => pictures };
  }

  it('of a picture drawn, and of a tunnel closed before or after one', () => {
    const r = told();
    r.host.close(); // never opened: nothing to say
    r.host.open(1);
    expect(r.n()).toBe(0);
    r.host.draw();
    expect(r.n()).toBe(1);
    r.host.close();
    r.host.close();
    expect(r.n()).toBe(2);
    r.host.open(2);
    r.host.close();
    expect(r.n()).toBe(3);
  });

  it('of a tunnel that faults and will give no picture', () => {
    const r = told();
    r.fault.on = true;
    r.host.open(1);
    expect(r.host.draw()).toBe(false);
    expect(r.n()).toBe(1);
  });
});
