import { pagePortalWorker } from '../packages/renderer/src/dreamweave/acgl2/tunnelOverlayPage.ts';
/**
 * The page side of the worker-drawn portal tunnel (dreamweave/acgl2/tunnelOverlay.ts) joined to the real worker logic through a fake port
 * (tests/_harness/portalTunnelWorkerRig.ts). The rule under test: the main thread draws the tunnel until the worker reports the first frame drawn FOR THIS
 * TUNNEL. Also the hand-overs, the failures, the switch (`?portalworker=`, on by default), install.ts's wiring and GameUI's snapshots.
 */
import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTunnelCore } from '../packages/acgl2/src/world/TunnelCore.ts';
import { tunnelFiles } from '../packages/acgl2/src/world/tunnelFiles.ts';
import type { TunnelFilesFunction, TunnelViewSnapshot } from '../packages/acgl2/src/world/tunnelTypes.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { PortalTunnelHost } from '../packages/renderer/src/dreamweave/acgl2/portalTunnelHost.ts';
import { PortalTunnelOverlay, WORKER_OVERLAP_PASSES } from '../packages/renderer/src/dreamweave/acgl2/tunnelOverlay.ts';
import { portalTunnelDrawer } from '../packages/renderer/src/dreamweave/acgl2/portalTunnelDrawer.ts';
import { mountOverlayCanvas } from '../packages/renderer/src/dreamweave/acgl2/tunnelOverlayPage.ts';
import { DoorLinks } from '../packages/renderer/src/dreamweave/frontdoor/doorLinks.ts';
import { ZLayer, zLayer } from '../packages/renderer/src/ui/ZIndexRegistry.ts';
import { loadDomWindow } from './_harness/dom.js';
import { PORTAL_WORKER_DREAMWEAVE_DEFAULT, perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.ts';
import { TeleportAnimation, TeleportAnimState } from '../packages/renderer/src/effects/PortalSpaceModel.ts';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { TestCamera } from './_harness/testNode.js';
import { recordOfCamera } from './_harness/cameraRecordOf.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { FakeOverlayCanvas, FakeWorker, FakeClock, FakeCores, fakePortal, overlayRig, type RigOptions } from './_harness/portalTunnelWorkerRig.ts';

type Rig = ReturnType<typeof overlayRig>;

function snapshot(state: TeleportAnimState): TunnelViewSnapshot {
  const anim = new TeleportAnimation(() => 0.5);
  anim.begin(TeleportAnimState.Tunnel, 20);
  anim.update(20, 0);
  return { ...anim.snapshot(90), state };
}

function rig(options: Partial<RigOptions> = {}): Rig {
  return overlayRig({ collect: tunnelFiles, ...options });
}

/** GameUI's order on one teleport pass: the tunnel mounts, then the pass feeds it. */
function openTunnel(r: Rig, state = TeleportAnimState.Tunnel): void {
  r.overlay.open(r.clock.page);
  r.overlay.setView(r.clock.page, 10, null, 90);
  r.overlay.setSnapshot(snapshot(state));
}

/** One page frame (main.ts calls draw once), then one worker frame. */
function frame(r: Rig): void {
  r.overlay.draw();
  r.workerFrame();
}

/** A primed rig with the worker drawing the open tunnel. */
async function handedOver(options: Partial<RigOptions> = {}): Promise<Rig> {
  const r = rig(options);
  r.overlay.prime();
  await r.loaded();
  openTunnel(r);
  for (let i = 0; i < 3 + WORKER_OVERLAP_PASSES; i++) frame(r);
  expect(r.overlay.drawer).toBe('worker');
  return r;
}

describe('the main thread draws until the worker reports this tunnel\'s first frame', () => {
  it('hands over on the report, not before, and shows the overlay only then', async () => {
    const r = rig();
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    expect(r.canvas().onScreen).toBe(false);
    r.overlay.draw();
    expect(r.mainRenders()).toBe(1);
    expect(r.canvas().style).toMatchObject({ display: 'block', opacity: '0' }); // presented but unseen
    r.workerFrame(); // the worker's first frame: drawn, not reported
    expect(r.cores.draws).toHaveLength(1);
    r.overlay.draw();
    expect(r.mainRenders()).toBe(2);
    expect(r.canvas().onScreen).toBe(false);
    r.workerFrame(); // the report
    expect(r.canvas().onScreen).toBe(true);
    expect(r.overlay.drawer).toBe('worker');
    for (let i = 0; i < WORKER_OVERLAP_PASSES; i++) expect(r.overlay.draw()).toBe(true); // under the shown overlay
    expect(r.overlay.draw()).toBe(false);
    expect(r.mainRenders()).toBe(2 + WORKER_OVERLAP_PASSES);
    expect(r.overlay.drawCount).toBe(2 + WORKER_OVERLAP_PASSES);
    expect(r.overlay.workerFrames).toBe(2);
    expect(r.overlay.frames.map((f) => f.source).filter((x) => x === 'worker')).toHaveLength(1); // the one drawn before the overlay was shown is not a seen frame
    expect(r.overlay.frames.every((f, i, all) => i === 0 || f.t >= all[i - 1].t)).toBe(true);
  });

  it('a worker that never answers is never handed the tunnel', async () => {
    const r = rig();
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    for (let i = 0; i < 600; i++) { r.clock.page += 16; r.overlay.draw(); }
    expect(r.mainRenders()).toBe(600);
    expect(r.overlay.drawer).toBe('main');
    expect(r.canvas().onScreen).toBe(false);
  });

  it('ignores a report for an earlier tunnel', async () => {
    const r = rig();
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    r.overlay.draw();
    r.worker().toWorker();
    r.worker().animationFrame();
    r.worker().animationFrame(); // `drawn` for tunnel 1 is on its way
    r.overlay.close();
    openTunnel(r);
    r.overlay.draw();
    r.worker().toPage(); // ... and arrives during tunnel 2
    expect(r.overlay.drawer).toBe('main');
    expect(r.canvas().onScreen).toBe(false);
    for (let i = 0; i < 3; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
  });

  it('a tunnel with no snapshot (a pinned still) never uses the worker', async () => {
    const r = rig();
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    for (let i = 0; i < 3; i++) frame(r);
    r.overlay.close();
    r.overlay.open(r.clock.page);
    r.overlay.setView(r.clock.page, 0, null, 90);
    const starts = r.worker().sent.filter((t) => t === 'start').length;
    for (let i = 0; i < 5; i++) frame(r);
    expect(r.worker().sent.filter((t) => t === 'start')).toHaveLength(starts);
    expect(r.overlay.drawer).toBe('main');
  });
});

describe('hand-overs', () => {
  it('end of the tunnel: the overlay goes at once, the worker stops and shrinks its canvas', async () => {
    const r = await handedOver();
    r.overlay.close();
    expect(r.canvas().onScreen).toBe(false);
    expect(r.canvas().style.display, 'still laid out, so the cleared frame is presented').toBe('block');
    r.workerFrame();
    r.workerFrame();
    expect(r.worker().animating).toBe(false);
    expect([r.worker().canvas.width, r.worker().canvas.height]).toEqual([1, 1]);
    expect(r.canvas().style.display).toBe('none');
    expect(r.overlay.drawer).toBeNull();
  });

  it('a second portal right after the first: main draws it until the worker has ITS first frame, on the same worker with the files sent once', async () => {
    const r = await handedOver();
    r.overlay.close();
    const before = r.mainRenders();
    openTunnel(r);
    r.overlay.draw();
    expect(r.mainRenders()).toBe(before + 1);
    expect(r.canvas().onScreen).toBe(false);
    for (let i = 0; i < 3; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
    expect(r.workers).toHaveLength(1);
    expect(r.worker().sent.filter((t) => t === 'files')).toHaveLength(1);
  });

  it('a tunnel restarted without closing: the worker\'s picture stays up until the main thread has drawn the new one', async () => {
    const r = await handedOver();
    openTunnel(r);
    expect(r.canvas().onScreen).toBe(true); // nothing has drawn the new tunnel yet
    const before = r.mainRenders();
    r.overlay.draw();
    expect(r.mainRenders()).toBe(before + 1);
    expect(r.canvas().onScreen).toBe(false);
  });

  it('a restart with no snapshot yet (a tunnel mounted ahead of its first pass): the old picture goes with the main thread\'s first frame', async () => {
    const r = await handedOver();
    r.overlay.open(r.clock.page);
    const before = r.mainRenders();
    r.overlay.draw();
    expect(r.mainRenders()).toBe(before + 1);
    expect(r.canvas().onScreen).toBe(false);
  });

  it('a new teleport during the zoom-out keeps the worker drawing, at the new state', async () => {
    const r = await handedOver();
    r.overlay.setSnapshot({ ...snapshot(TeleportAnimState.TunnelFadeOut), transitionStart: r.clock.page / 1000 - 0.9 });
    r.workerFrame();
    expect(r.cores.draws.at(-1)!.view.viewDistanceRatio).toBeGreaterThan(2);
    r.overlay.setSnapshot(snapshot(TeleportAnimState.Tunnel));
    r.workerFrame();
    expect(r.cores.draws.at(-1)!.view.viewDistanceRatio).toBeNull();
    expect(r.overlay.drawer).toBe('worker');
  });

  it('a teleport aborted before the report: the late report does nothing', async () => {
    const r = rig();
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    r.overlay.draw();
    r.worker().toWorker();
    r.worker().animationFrame();
    r.worker().animationFrame();
    r.overlay.close();
    r.worker().toPage();
    expect(r.canvas().onScreen).toBe(false);
    expect(r.overlay.drawer).toBeNull();
    r.worker().toWorker();
    r.worker().animationFrame();
    r.worker().animationFrame();
    expect(r.worker().animating).toBe(false);
  });

  it('a login tunnel before the files attach: main draws, and the worker takes over once primed', async () => {
    const r = rig();
    r.state.attached = false;
    openTunnel(r);
    await r.loaded();
    r.overlay.draw();
    expect(r.workers).toHaveLength(0);
    r.state.attached = true;
    r.overlay.prime(); // install.ts, after attachDats
    for (let i = 0; i < 3; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
  });

  it('a resize in the middle reaches the worker and the overlay follows the game canvas\'s CSS size', async () => {
    const r = await handedOver();
    r.state.size = { width: 800, height: 600 };
    r.state.css = { width: '800px', height: '600px' };
    frame(r);
    expect([r.worker().canvas.width, r.worker().canvas.height]).toEqual([800, 600]);
    expect(r.canvas().style).toMatchObject({ width: '800px', height: '600px' });
    expect(r.cores.draws.at(-1)).toMatchObject({ width: 800, height: 600 });
    expect(r.overlay.drawer).toBe('worker');
  });

  it('acgl2 switched off during a tunnel: the overlay goes', async () => {
    const r = await handedOver();
    r.state.wanted = false;
    r.overlay.draw();
    expect(r.canvas().onScreen).toBe(false);
    expect(r.overlay.drawer).toBeNull(); // the main thread cannot draw it either
  });
});

describe('a worker that goes quiet after the hand-over', () => {
  /** Page passes with nothing from the worker. */
  const quiet = (r: Rig, passes: number, ms = 16): void => { for (let i = 0; i < passes; i++) { r.clock.page += ms; r.overlay.draw(); } };

  it('after about a second of main passes the main thread draws again and the overlay comes down', async () => {
    const r = await handedOver();
    const before = r.mainRenders();
    quiet(r, 55);
    expect(r.overlay.drawer).toBe('worker');
    expect(r.mainRenders()).toBe(before);
    quiet(r, 10);
    expect(r.overlay.drawer).toBe('main');
    expect(r.mainRenders()).toBeGreaterThan(before);
    expect(r.canvas().onScreen).toBe(false);
    expect(r.logs.filter((l) => String(l[0]).includes('no frame for a second'))).toHaveLength(1);
  });

  it('frames of the new tunnel do not take it back while the clear is not reported', async () => {
    const r = await handedOver();
    quiet(r, 70);
    r.worker().toWorker();
    for (let i = 0; i < 6; i++) { r.clock.page += 16; r.worker().animationFrame(); }
    const held = r.worker().outbox.splice(0);
    expect(held.filter((m) => m.t === 'frame').length, 'two close frames of the new tunnel').toBeGreaterThanOrEqual(2);
    r.worker().outbox.push(...held.filter((m) => m.t !== 'cleared'));
    r.worker().toPage();
    expect(r.overlay.drawer).toBe('main');
    expect(r.canvas().onScreen).toBe(false);
  });

  it('frames again: the second one hands the tunnel back', async () => {
    const r = await handedOver();
    quiet(r, 70);
    r.workerFrame(); // the clear of the old picture
    r.workerFrame(); // reported, and the first new frame
    expect(r.overlay.drawer).toBe('main');
    r.workerFrame();
    expect(r.overlay.drawer).toBe('worker');
    expect(r.canvas().onScreen).toBe(true);
    for (let i = 0; i < WORKER_OVERLAP_PASSES; i++) frame(r);
    const renders = r.mainRenders();
    for (let i = 0; i < 80; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
    expect(r.mainRenders()).toBe(renders);
  });

  it('a blocked main thread is not a quiet worker, and neither is a fast display', async () => {
    const r = await handedOver();
    r.clock.page += 30_000;
    r.overlay.draw();
    expect(r.overlay.drawer).toBe('worker');
    quiet(r, 200, 4); // 240 Hz: 0.8 s of passes
    expect(r.overlay.drawer).toBe('worker');
  });

  it('the next tunnel starts with no quiet counted', async () => {
    const r = await handedOver();
    quiet(r, 70);
    r.overlay.close();
    openTunnel(r);
    for (let i = 0; i < 3; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
  });
});

describe('one canvas for every tunnel, cleared after each', () => {
  it('the overlap is at least one pass', () => { expect(WORKER_OVERLAP_PASSES).toBeGreaterThanOrEqual(1); });

  it('an ended tunnel is cleared and reported; the next one is drawn on the same canvas and context', async () => {
    const r = await handedOver();
    r.overlay.close();
    r.workerFrame();
    expect(r.cores.cleared).toBe(1);
    r.workerFrame();
    openTunnel(r);
    for (let i = 0; i < 6; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
    expect(r.canvas().onScreen).toBe(true);
    expect([r.canvases.length, r.cores.made, r.cores.disposed, r.workers.length]).toEqual([1, 1, 0, 1]);
  });

  it('the overlay is not shown before the clear was reported, whatever else arrives', async () => {
    const r = await handedOver();
    r.overlay.close();
    openTunnel(r);
    r.overlay.draw();
    r.worker().toWorker();
    for (let i = 0; i < 6; i++) r.worker().animationFrame();
    const held = r.worker().outbox.splice(0);
    expect(held.map((m) => m.t).filter((t) => t !== 'frame'), 'the clear is reported before the next tunnel is drawn').toEqual(['cleared', 'drawn']);
    r.worker().outbox.push(...held.filter((m) => m.t !== 'cleared'));
    r.worker().toPage();
    r.overlay.draw();
    expect(r.overlay.drawer).toBe('main');
    expect(r.canvas().onScreen).toBe(false);
  });

  it('a clear for an earlier tunnel does not stand for the last one', async () => {
    const r = await handedOver();
    r.overlay.close();
    r.worker().outbox.push({ t: 'cleared', mount: 99 });
    r.worker().toPage();
    expect(r.canvas().style.display).toBe('block');
  });

  it('a quiet worker is told to clear the canvas, and a worker with frames far apart never has the tunnel back', async () => {
    const r = await handedOver();
    for (let i = 0; i < 70; i++) { r.clock.page += 16; r.overlay.draw(); }
    expect(r.overlay.drawer).toBe('main');
    expect(r.canvas().onScreen).toBe(false);
    for (let i = 0; i < 6; i++) { r.overlay.draw(); r.workerFrame(150); }
    expect(r.cores.cleared).toBe(1);
    expect(r.overlay.drawer).toBe('main');
    expect(r.canvas().onScreen).toBe(false);
    r.workerFrame(16);
    expect(r.overlay.drawer).toBe('worker');
    expect(r.canvas().onScreen).toBe(true);
    expect(r.canvases).toHaveLength(1);
  });
});

describe('Firefox: the main thread draws the first tunnel, the worker starts once the world is up', () => {
  it('makes no worker until a first tunnel has closed, then hands the next one over', async () => {
    const r = rig({ afterFirstTunnel: true });
    r.overlay.prime();
    openTunnel(r);
    await r.loaded();
    for (let i = 0; i < 4; i++) r.overlay.draw();
    // null: no worker can take this tunnel, so what loads under it keeps the full budget.
    expect([r.workers.length, r.canvases.length, r.overlay.drawer]).toEqual([0, 0, null]);
    r.overlay.close();
    await r.loaded();
    expect(r.workers).toHaveLength(1);
    openTunnel(r);
    r.overlay.draw();
    expect(r.overlay.drawer, 'before the hand-over, with the worker still building: it can take this one').toBe('main');
    for (let i = 0; i < 6; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
  });

  it('a close with no tunnel open does not count as the first', async () => {
    const r = rig({ afterFirstTunnel: true });
    r.overlay.close();
    r.overlay.prime();
    openTunnel(r);
    await r.loaded();
    expect(r.workers).toHaveLength(0);
  });

  it('is asked of Firefox alone', () => {
    const asked = (userAgent: string): boolean | undefined => {
      vi.stubGlobal('navigator', { userAgent });
      try { return pagePortalWorker().afterFirstTunnel; } finally { vi.unstubAllGlobals(); }
    };
    expect(asked('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0')).toBe(true);
    expect(asked('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0')).toBe(false);
  });
});

describe('the frames and the drawer are what the player sees', () => {
  it('no worker stamp before the overlay is shown, and no main stamp under it', async () => {
    const r = rig();
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    r.overlay.draw();
    r.workerFrame(); // drawn on the hidden overlay
    expect(r.overlay.frames.map((f) => f.source)).toEqual(['main']);
    r.overlay.draw();
    r.workerFrame(); // the report
    const shown = r.overlay.frames.length;
    for (let i = 0; i < WORKER_OVERLAP_PASSES; i++) r.overlay.draw();
    expect(r.overlay.frames).toHaveLength(shown);
    expect(r.overlay.frames.map((f) => f.source)).toEqual(['main', 'main', 'worker']);
  });

  it('a tunnel nobody draws has no drawer: no drawing pass, or a main thread that cannot draw', async () => {
    const r = rig();
    r.overlay.open(r.clock.page);
    expect(portalTunnelDrawer()).toBeNull();
    r.overlay.draw();
    expect(portalTunnelDrawer()).toBe('main');
    r.state.wanted = false;
    r.overlay.draw();
    expect(portalTunnelDrawer()).toBeNull();
  });
});

describe('the drawer reading and the overlay canvas', () => {
  it('the overlay answers portalTunnelDrawer until it is disposed', async () => {
    const r = await handedOver();
    expect(portalTunnelDrawer()).toBe('worker');
    r.overlay.close();
    expect(portalTunnelDrawer()).toBeNull();
    r.overlay.open(r.clock.page);
    r.overlay.draw();
    expect(portalTunnelDrawer()).toBe('main');
    r.overlay.dispose();
    expect(portalTunnelDrawer()).toBeNull();
  });

  it('a lost context in the worker alone is logged', async () => {
    const r = await handedOver();
    r.worker().onmessage!({ data: { t: 'lost' } } as never);
    expect(r.logs.filter((l) => String(l[0]).includes('context was lost'))).toHaveLength(1);
  });

  it('mounts at the tunnel\'s layer, hidden, and never takes the mouse', async () => {
    const win = await loadDomWindow();
    const canvas = mountOverlayCanvas(win.document as Document);
    expect(canvas.parentElement).toBe(win.document.body);
    expect(canvas.style.pointerEvents).toBe('none');
    expect(canvas.style.zIndex).toBe(String(zLayer(ZLayer.PORTAL_TUNNEL)));
    expect([canvas.style.position, canvas.style.display, canvas.style.opacity]).toEqual(['fixed', 'none', '0']);
    expect([canvas.style.background, canvas.style.backgroundColor]).toEqual(['', '']); // a shown canvas with no frame yet must not hide the main thread's picture
  });

  it('the main thread draws under the shown overlay for a few passes, then stops', async () => {
    const r = rig();
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    for (let i = 0; i < 10 && r.overlay.drawer !== 'worker'; i++) frame(r);
    const before = r.mainRenders();
    for (let i = 0; i < WORKER_OVERLAP_PASSES; i++) {
      frame(r);
      expect(r.canvas().onScreen).toBe(true);
    }
    expect(r.mainRenders()).toBe(before + WORKER_OVERLAP_PASSES);
    for (let i = 0; i < 5; i++) frame(r);
    expect(r.mainRenders()).toBe(before + WORKER_OVERLAP_PASSES);
    expect(r.canvas().onScreen).toBe(true);
  });
});

describe('failures: the main thread draws on', () => {
  async function staysOnMain(r: Rig): Promise<void> {
    openTunnel(r);
    const before = r.mainRenders();
    for (let i = 0; i < 4; i++) { r.overlay.draw(); r.clock.page += 16; }
    expect(r.mainRenders()).toBe(before + 4);
    expect(r.overlay.drawer, 'the worker is gone for the session').toBeNull();
    expect(r.canvases.filter((c) => !c.removed)).toEqual([]);
  }
  const broken: Array<[string, (r: Rig) => void]> = [
    ['no OffscreenCanvas', (r) => { r.state.offscreen = false; }],
    ['no Worker', (r) => { r.state.hasWorker = false; }],
    ['a worker the page may not create', (r) => { r.state.workerThrows = true; }],
  ];
  for (const [name, breakIt] of broken) {
    it(name, async () => {
      const r = rig();
      breakIt(r);
      r.overlay.prime();
      await r.loaded();
      await staysOnMain(r);
      expect(r.logs.filter((l) => String(l[0]).includes('portal tunnel worker'))).toHaveLength(1);
      // for the session: nothing is tried again
      r.state.offscreen = true; r.state.hasWorker = true; r.state.workerThrows = false;
      r.overlay.close();
      r.overlay.contextRestored();
      openTunnel(r);
      r.overlay.draw();
      expect(r.workers).toHaveLength(0);
    });
  }

  const during: Array<[string, (r: Rig) => void]> = [
    ['an error the worker reports', (r) => { r.cores.throwOnDraw = true; r.workerFrame(); }],
    ['the worker\'s error event', (r) => { r.worker().onerror!(new Event('error')); }],
    ['a message that cannot be read', (r) => { r.worker().onmessageerror!(new Event('messageerror')); }],
  ];
  for (const [name, fail] of during) {
    it(`${name}: the overlay stays until the main thread's next frame, then goes; no second worker`, async () => {
      const r = await handedOver();
      const canvas = r.canvas(), worker = r.worker();
      const before = r.mainRenders();
      fail(r);
      expect(worker.terminated).toBe(true);
      expect(canvas.removed).toBe(false); // nothing has drawn under it yet
      r.overlay.draw();
      expect(r.mainRenders()).toBe(before + 1);
      expect(canvas.removed).toBe(true);
      r.overlay.close();
      openTunnel(r);
      r.overlay.draw();
      r.overlay.prime();
      expect(r.workers).toHaveLength(1);
    });
  }

  it('a lost context: a new worker only once the main context is restored', async () => {
    const r = await handedOver();
    r.worker().canvas.loseContext();
    r.worker().toPage();
    r.overlay.draw();
    expect(r.overlay.drawer, 'no worker can take this tunnel until the restore').toBeNull();
    r.overlay.close();
    openTunnel(r);
    r.overlay.draw();
    expect(r.workers).toHaveLength(1);
    r.overlay.contextRestored();
    expect(r.workers).toHaveLength(2);
    for (let i = 0; i < 3; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
    expect(r.canvas()).not.toBe(r.canvases[0]); // a canvas is transferred once
    expect(r.worker().sent.slice(0, 2)).toEqual(['init', 'files']);
  });

  it('a loss reported after the restore already happened restarts at once', async () => {
    const r = await handedOver();
    r.worker().canvas.loseContext();
    r.overlay.contextRestored();
    r.worker().toPage();
    expect(r.workers).toHaveLength(2);
  });

  it('a message from a terminated worker changes nothing', async () => {
    const r = await handedOver();
    const old = r.worker();
    old.canvas.loseContext();
    old.toPage();
    r.overlay.contextRestored();
    r.overlay.close();
    openTunnel(r);
    r.overlay.draw();
    old.outbox.push({ t: 'drawn', mount: 2 }, { t: 'error', message: 'late' });
    old.toPage();
    expect(r.overlay.drawer).toBe('main');
    for (let i = 0; i < 3; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
  });
});

describe('the files', () => {
  it('are sent as copies: the worker gets the bytes and the page\'s readers keep theirs', async () => {
    const portal = fakePortal();
    const r = rig({ portal: portal.dat });
    r.overlay.prime();
    await r.loaded();
    r.worker().toWorker();
    expect([...r.cores.files[0].portal.keys()].sort()).toEqual([...portal.buffers.keys()].sort());
    for (const [id, buffer] of portal.buffers) {
      expect(buffer.byteLength, `0x${id.toString(16)} is still readable`).toBe(4);
      expect([...new Uint8Array(r.cores.files[0].portal.get(id)!)]).toEqual([1, 2, 3, 4]);
    }
    expect(r.logs).toEqual([]);
  });

  it('that are not all there yet: asked again when files arrive, not every frame; the main thread draws meanwhile', async () => {
    let ready = false;
    const collect: TunnelFilesFunction = (dat) => (ready ? tunnelFiles(dat) : null);
    const r = rig({ collect });
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    for (let i = 0; i < 20; i++) frame(r);
    expect(r.collects).toBe(1);
    expect(r.mainRenders()).toBe(20);
    ready = true;
    for (const l of r.arrivals) l();
    expect(r.collects).toBe(2);
    for (let i = 0; i < 3; i++) frame(r);
    expect(r.overlay.drawer).toBe('worker');
    for (const l of r.arrivals) l(); // later arrivals are not ours
    expect(r.collects).toBe(2);
  });

  it('are collected and sent again when the high-resolution setting changes', async () => {
    const r = await handedOver();
    r.overlay.close();
    r.state.highRes = fakePortal([]).dat;
    openTunnel(r);
    for (let i = 0; i < 3; i++) frame(r);
    expect(r.worker().sent.filter((t) => t === 'files')).toHaveLength(2);
    expect(r.cores.files.at(-1)!.highRes).not.toBeNull();
    expect(r.overlay.drawer).toBe('worker');
  });
});

describe('teardown', () => {
  it('dispose ends the worker, removes the canvas, stops listening, and nothing starts again', async () => {
    const r = await handedOver();
    r.overlay.dispose();
    expect(r.worker().terminated).toBe(true);
    expect(r.canvas().removed).toBe(true);
    expect(r.arrivals.size).toBe(0);
    r.overlay.prime();
    r.overlay.contextRestored();
    expect(r.workers).toHaveLength(1);
  });
});

// ------------------------------------------------------------------------------------------------- the switch and install.ts

describe('the switch', () => {
  const on = (search: string, urlOverrides: boolean): boolean => perfSwitchOn('portalworker', { search, urlOverrides, dreamWeave: true, dreamWeaveDefault: PORTAL_WORKER_DREAMWEAVE_DEFAULT });
  it('is on by default in DreamWeave; ?portalworker=0 turns it off on every build', () => {
    expect(on('', false)).toBe(true);
    for (const urlOverrides of [true, false]) expect(on('?portalworker=0', urlOverrides)).toBe(false);
  });
});

async function install(portalWorker?: Parameters<typeof installAcgl2>[0]['portalWorker'], links?: DoorLinks) {
  const a = {
    health: { ok: true }, programsReady: () => true, finishPrograms: () => null, stats: {}, profile: false, dispose: () => undefined,
    invalidateGlState: () => undefined, beginFrame: () => undefined, drawOpaque: () => undefined, drawAlpha: () => undefined,
    attachDats: () => null, loadBlock: () => true, setFocus: () => undefined, unloadBlock: () => undefined, setObjectsLoaded: () => undefined,
    restoreContext: () => undefined, viewports: { create: () => ({ dispose: () => undefined }) },
  } as unknown as Acgl2Instance;
  const canvas = Object.assign(new EventTarget(), { width: 640, height: 480, style: { width: '640px', height: '480px' } });
  const gl = new Proxy({} as Record<string, unknown>, { get: () => () => undefined });
  const host: Acgl2SceneHost = {
    cameraRecord: recordOfCamera(new TestCamera()), worldDrawHook: null,
    renderer: { autoClear: true, info: { autoReset: true, reset() {} }, render() {}, getContext: () => gl, domElement: canvas } as unknown as WorldCanvas,
  };
  const inst = installAcgl2({
    host, search: '?acgl2=1', debugBag: () => ({}), hub: new Acgl2FeedHub(), roots: { skyPresent: () => false },
    sources: { degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 8 },
    dats: () => ({ cell: { getFileData: () => null }, portal: fakePortal().dat, region: {} }) as never, outdoors: () => true,
    load: () => Promise.resolve(() => a), log: () => undefined, now: () => 0,
    ...(portalWorker ? { portalWorker } : {}), ...(links ? { links } : {}),
  });
  inst.setEnabled(true);
  await new Promise<void>((r) => setTimeout(r, 0));
  return { inst, canvas };
}

describe('install.ts', () => {
  it('switch off: the tunnel is the main thread\'s host as before, and no worker is made', async () => {
    let made = 0;
    const had = (globalThis as { Worker?: unknown }).Worker;
    (globalThis as { Worker?: unknown }).Worker = class { constructor() { made++; } };
    try {
      const { inst } = await install();
      expect(inst.portalTunnel).toBeInstanceOf(PortalTunnelHost);
      expect(inst.portalTunnel.setSnapshot).toBeUndefined();
      inst.portalTunnel.open(0);
      inst.portalTunnel.draw();
      inst.dispose();
      expect(made).toBe(0);
    } finally { (globalThis as { Worker?: unknown }).Worker = had; }
  });

  it('switch on: primed when the game files attach, told of a restored context, disposed with the install', async () => {
    const clock = new FakeClock();
    const workers: FakeWorker[] = [];
    const canvases: FakeOverlayCanvas[] = [];
    const { inst, canvas } = await install({
      makeWorker: () => { const w = new FakeWorker(clock, new FakeCores()); workers.push(w); return w; },
      makeCanvas: () => { const c = new FakeOverlayCanvas(); canvases.push(c); return c; },
      now: () => clock.page, timeOrigin: 0, onFilesArrived: () => () => {}, loadCollect: () => Promise.resolve(tunnelFiles),
    });
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(inst.portalTunnel).toBeInstanceOf(PortalTunnelOverlay);
    expect(workers).toHaveLength(1);
    expect(workers[0].sent).toEqual(['init', 'files']);
    expect(workers[0].inbox[1]).toMatchObject({ t: 'files', settings: { anisotropy: 8, mipFilter: 'linear', mipBias: 0, filterSpace: 'gamma' } });
    workers[0].onmessage!({ data: { t: 'lost' } } as never);
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(workers).toHaveLength(2);
    inst.dispose();
    expect(workers[1].terminated).toBe(true);
    expect(canvases.every((c) => c.removed)).toBe(true);
  });

  it('the worker\'s first picture tells the front door, also when the main thread has drawn none', async () => {
    const clock = new FakeClock();
    const workers: FakeWorker[] = [];
    const links = new DoorLinks();
    const arrived = vi.spyOn(links, 'arrived');
    const { inst } = await install({
      makeWorker: () => { const w = new FakeWorker(clock, new FakeCores()); workers.push(w); return w; },
      makeCanvas: () => new FakeOverlayCanvas(),
      now: () => clock.page, timeOrigin: 0, onFilesArrived: () => () => {}, loadCollect: () => Promise.resolve(tunnelFiles),
    }, links);
    await new Promise<void>((r) => setTimeout(r, 0));
    const tunnel = inst.portalTunnel as PortalTunnelOverlay;
    tunnel.open(clock.page);
    tunnel.setView(clock.page, 10, null, 90);
    tunnel.setSnapshot(snapshot(TeleportAnimState.Tunnel));
    expect(tunnel.draw(), 'the main thread has no picture: the instance cannot build a tunnel').toBe(false);
    const mount = workers[0].inbox.map((m) => (m as { mount?: number }).mount).find((n) => n !== undefined);
    expect(mount).toBeDefined();
    expect(arrived).not.toHaveBeenCalled();
    workers[0].onmessage!({ data: { t: 'drawn', mount } } as never);
    expect(arrived).toHaveBeenCalledTimes(1);
    inst.dispose();
  });
});

// ------------------------------------------------------------------------------------------------- GameUI's side

describe('GameUI feeds the overlay', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let H: any;
  let r: Rig;
  let now = 0;
  const host = (tunnel: unknown) => ({ gameFov: 90, setViewDistanceRatio: () => {}, portalTunnel: tunnel, portalTunnelHold: () => false });
  beforeAll(async () => {
    const { mountGameUI } = await import('./_harness/gameui.js');
    H = await mountGameUI();
    H.ui.playUISound = () => {};
    H.ui.startTeleportLoop = () => {}; // the test calls the passes itself
  });
  afterAll(() => H?.teardown());
  beforeEach(async () => {
    r = rig();
    r.overlay.prime();
    await r.loaded();
    H.ui.setUIHost(host(r.overlay));
    now = r.clock.page;
    H.ui.portalClock = () => now / 1000; // hidePortalSpace puts the live clock back
  });
  afterEach(() => { H.ui.hidePortalSpace(); H.ui.setUIHost(host(null)); });

  /** A browser frame: the game loop's draw, the worker's frame, then the teleport loop's pass. */
  function pass(ms = 16): void {
    r.overlay.draw();
    r.workerFrame(ms);
    now = r.clock.page;
    H.ui.teleportTick(now / 1000);
  }

  it('a whole teleport: the worker draws the tunnel through the zoom-out, and the overlay goes on the pass that uncovers the world', () => {
    H.ui.showPortalSpace();
    for (let i = 0; i < 6; i++) pass();
    expect(r.overlay.drawer).toBe('worker');
    H.ui.endPortalSpace();
    let seen5 = false;
    for (let i = 0; i < 200 && H.ui.portalSpaceState !== TeleportAnimState.WorldFadeIn; i++) {
      pass();
      if (H.ui.portalSpaceState === TeleportAnimState.TunnelFadeOut) { seen5 = true; expect(r.canvas().onScreen).toBe(true); }
    }
    expect(seen5).toBe(true);
    expect(r.canvas().onScreen).toBe(false);
    expect(r.worker().inbox.at(-1)?.t).toBe('end'); // stopped, and told to clear the canvas
    expect(r.cores.draws.some((d) => (d.view.viewDistanceRatio ?? 0) > 100)).toBe(true);
  });

  it('a logoff: state 2\'s zoom-in is on the main thread until the worker\'s first frame, then the worker\'s', () => {
    H.ui.noteLogOffRequested(false);
    r.clock.page += 3100; now = r.clock.page;
    expect(H.ui.pollLogOffRequest(now / 1000)).toBe(true);
    pass(); // state 1: the world fades, nothing is mounted
    expect(r.overlay.isOpen).toBe(false);
    for (let i = 0; i < 70 && !r.overlay.isOpen; i++) pass();
    expect(H.ui.portalSpaceState).toBe(TeleportAnimState.TunnelFadeIn);
    const before = r.mainRenders();
    pass();
    expect(r.mainRenders()).toBeGreaterThan(before);
    for (let i = 0; i < 4; i++) pass();
    expect(r.overlay.drawer).toBe('worker');
    H.ui.hidePortalSpace();
    expect(r.canvas().onScreen).toBe(false);
  });

  it('a pinned still sends no snapshot', () => {
    H.ui.pinPortalSpace(0.5);
    H.ui.teleportTick(1000.5);
    for (let i = 0; i < 5; i++) { r.overlay.draw(); r.worker().toWorker(); }
    expect(r.worker().sent).not.toContain('start');
  });
});

// ------------------------------------------------------------------------------------------------- the real core

const HAS_DATS = existsSync(DAT_PATHS.portal);

describe.skipIf(!HAS_DATS)('with the real files and the real tunnel core', { timeout: 120_000 }, () => {
  it('the worker builds from the transferred copies and draws; the page\'s dat still reads', async () => {
    const portal = openDat(DAT_PATHS.portal);
    const fake = createFakeGl();
    const r = rig({ portal, createCore: (_gl, files, opts) => createTunnelCore(fake.gl, files, opts) });
    const before = portal.getFileData(0x02000306)!.byteLength;
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    for (let i = 0; i < 3; i++) frame(r);
    expect(r.logs).toEqual([]);
    expect(r.overlay.drawer).toBe('worker');
    expect(r.overlay.workerFrames).toBeGreaterThan(0);
    expect(portal.getFileData(0x02000306)!.byteLength).toBe(before);
  });
});

describe('the front door hears of the tunnel\'s picture', () => {
  it('each main thread picture, and the worker\'s when it takes over', async () => {
    const r = rig();
    r.overlay.prime();
    await r.loaded();
    openTunnel(r);
    r.overlay.draw();
    expect(r.pictures).toEqual({ main: 1, worker: 0 });
    r.workerFrame();
    r.overlay.draw();
    r.workerFrame();
    expect(r.overlay.drawer).toBe('worker');
    expect(r.pictures.worker).toBe(1);
  });
});
