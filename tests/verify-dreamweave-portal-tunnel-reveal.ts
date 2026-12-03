/**
 * DreamWeave portal entry: the tunnel overlay stays hidden until a
 * worker-drawn tunnel's first frame (dreamweave/perf/PortalTunnelReveal.ts),
 * so no solid black frame shows between the world and the tunnel
 * (owner report 2026-12-02), and GameUI reports the reveal as pending.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PortalTunnelReveal, TUNNEL_REVEAL_MAX_MS } from '../packages/renderer/src/dreamweave/perf/PortalTunnelReveal.js';
import { TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.js';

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
    const el = { style: { visibility: '' } };
    const t = workerTunnel();
    r.mount(el, t);
    expect(el.style.visibility).toBe('hidden');
    expect(r.shown).toBe(false);
    expect(timers.due.map((d) => d.ms)).toEqual([TUNNEL_REVEAL_MAX_MS]);
    t.draw();
    expect(el.style.visibility).toBe('');
    expect(r.shown).toBe(true);
    expect(timers.due).toHaveLength(0);
  });

  it('no first frame: the cap shows it anyway', () => {
    const timers = new FakeTimers();
    const r = new PortalTunnelReveal(timers);
    const el = { style: { visibility: '' } };
    r.mount(el, workerTunnel());
    timers.fire();
    expect(el.style.visibility).toBe('');
    expect(r.shown).toBe(true);
  });

  it('a main-thread tunnel (no whenFirstFrame) shows at once, no timer', () => {
    const timers = new FakeTimers();
    const r = new PortalTunnelReveal(timers);
    const el = { style: { visibility: '' } };
    r.mount(el, {});
    expect(el.style.visibility).toBe('');
    expect(r.shown).toBe(true);
    expect(timers.due).toHaveLength(0);
  });

  it("a stale mount's first frame or cap does not touch the next mount", () => {
    const timers = new FakeTimers();
    const r = new PortalTunnelReveal(timers);
    const a = { style: { visibility: '' } };
    const b = { style: { visibility: '' } };
    const ta = workerTunnel();
    r.mount(a, ta);
    const staleCap = timers.due[0].fn;
    r.unmount();
    expect(timers.due).toHaveLength(0);
    r.mount(b, workerTunnel());
    ta.draw();
    staleCap();
    expect(b.style.visibility).toBe('hidden');
    expect(r.shown).toBe(false);
  });
});

describe('GameUI.portalTunnelRevealPending (main.ts holds the renderer warm-up on it)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI();
    H.ui.setUIHost({ gameFov: 90, setViewDistanceRatio: () => {} });
    H.ui.playUISound = () => {};
  });
  afterAll(() => H?.teardown());

  it('pending from the teleport start until the overlay is up and shown; never outside portal space', () => {
    const ui = H.ui;
    expect(ui.portalTunnelRevealPending).toBe(false);
    ui.showPortalSpace();
    expect(ui.portalSpaceState).toBe(TeleportAnimState.Tunnel);
    expect(ui.portalTunnelRevealPending).toBe(true); // begun, overlay not mounted yet
    ui.teleportTick(performance.now() / 1000);
    // The harness's tunnel is not worker-drawn: shown at mount.
    expect(document.getElementById('portal-space-tunnel')?.style.visibility).toBe('');
    expect(ui.portalTunnelRevealPending).toBe(false);
    ui.hidePortalSpace();
    expect(ui.portalTunnelRevealPending).toBe(false);
  });
});
