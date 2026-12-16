/**
 * Agent test build: the no-draw mode (`?norender=1`, 2026-12-12). A headless playtest session on SwiftShader costs ~15 cores to draw
 * frames nobody looks at; norender never starts the draw loop and runs the game from the BackgroundTicker beat instead.
 *
 * Covers: the gate (honoured in the agent test build only, only 1/true); the frame loop (norender never calls animate and the forced
 * ticker steps every beat, even right after a frame; off, animate runs and the ticker keeps its rAF-silence rule); the world-draw
 * decision (a beat step skips the draw, a pending screenshot gets exactly one frame, a portal-space tunnel still wins); the screenshot
 * wait; the tools' side (AC_NORENDER opt-in on gameUrl / finalPageUrl / agentPageUrl, `--param norender` precedence, and drawOneFrame
 * calling the page's agent screenshot only on a norender page).
 */
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureTimeoutMs, NORENDER_CAPTURE_TIMEOUT_MS, noRenderMode, noRenderRequested, skipWorldDraw, startFrameLoop } from '../packages/renderer/src/dreamweave/perf/noRender';
import { BackgroundTicker, STARVED_MS, TICK_MS } from '../packages/renderer/src/scene/BackgroundTicker';
import { SceneManager } from '../packages/renderer/src/scene/SceneManager';
import { agentPageUrl, pageScreenshotJpeg } from '../tools/ac-agent/daemon.ts';
import { makeDumpFailure } from '../tools/playtest/runner-core.ts';
import { drawOneFrame, DRAW_ONE_FRAME_TIMEOUT_MS } from '../tools/lib/draw-one-frame.ts';
import { finalPageUrl, gameUrl, withToolNoRender } from '../tools/lib/game-session.ts';
import type { Acgl2Dats, Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';

function fakeWorker() {
  return { posted: [] as unknown[], onmessage: null as ((e: MessageEvent) => void) | null, terminated: false,
    postMessage(m: unknown) { this.posted.push(m); }, terminate() { this.terminated = true; },
    beat() { this.onmessage?.({ data: 0 } as MessageEvent); } };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

// Not pinnable here: that noRenderMode is written `DW_AGENT_BUILD && ...` (so a player build folds it away and the param name leaves the
// bundle). Vitest cannot tell that shape from a plain call; tools/agent-build-proof.sh and check-built-assets.mjs do, on the built output
// (the `norender` literal must be absent from a player bundle). The two tests below pin the behaviour on both sides of the define.
describe('noRenderMode (main.ts\'s call: the build gate is read inside it)', () => {
  it('a bundle without the agent-test define (a player bundle; vitest) ignores ?norender=1', () => {
    expect(noRenderMode('?ace&agent&norender=1')).toBe(false);
  });
  it('a bundle built with the agent-test define honours it, and only with the param', async () => {
    vi.stubGlobal('__DW_AGENT__', true);
    vi.resetModules();
    const fresh = await import('../packages/renderer/src/dreamweave/perf/noRender');
    expect(fresh.noRenderMode('?ace&agent&norender=1')).toBe(true);
    expect(fresh.noRenderMode('?ace&agent')).toBe(false);
  });
});

describe('noRenderRequested (the gate)', () => {
  it('is honoured in the agent test build and ignored in every other build', () => {
    expect(noRenderRequested('?ace&agent&norender=1', true)).toBe(true);
    expect(noRenderRequested('?norender=true', true)).toBe(true);
    expect(noRenderRequested('?ace&agent&norender=1', false)).toBe(false); // the player build: a link cannot stop the picture
  });
  it('does nothing without the param or with another value', () => {
    for (const s of ['', '?ace&agent', '?norender=0', '?norender=', '?norender=yes', '?norenderx=1']) expect(noRenderRequested(s, true)).toBe(false);
  });
});

describe('startFrameLoop + BackgroundTicker (norender skips the draw but keeps ticking)', () => {
  function rig(noRender: boolean) {
    let t = 1000, steps = 0, animates = 0;
    const w = fakeWorker();
    const ticker = new BackgroundTicker(() => { steps++; }, () => t, () => w as never);
    ticker.start();
    startFrameLoop({ noRender, ticker, animate: () => { animates++; } });
    return { w, ticker, advance: (ms: number) => { t += ms; }, get steps() { return steps; }, get animates() { return animates; } };
  }

  it('norender: animate (the rAF draw loop) never starts, and every beat steps the simulation, even within STARVED_MS of a frame', () => {
    const r = rig(true);
    expect(r.animates).toBe(0);
    r.ticker.frame(); // a stray frame just now: the ordinary rule would hold the step back
    r.advance(1);
    r.w.beat(); r.w.beat(); r.w.beat();
    expect(r.steps).toBe(3);
    expect(r.w.posted).toEqual([TICK_MS]);
  });

  it('norender off: animate runs once and the ticker keeps its rule (steps only while rAF is silent)', () => {
    const r = rig(false);
    expect(r.animates).toBe(1);
    r.advance(STARVED_MS - 1); r.w.beat();
    expect(r.steps).toBe(0);
    r.advance(STARVED_MS + 1); r.w.beat();
    expect(r.steps).toBe(1);
  });

  it('without the beat\'s worker (Worker missing or refused) norender falls back to the draw loop and says so', () => {
    const ticker = new BackgroundTicker(() => undefined, () => 0, () => { throw new Error('no workers here'); });
    ticker.start();
    expect(ticker.hasWorker).toBe(false);
    let animates = 0;
    const warnings: string[] = [];
    startFrameLoop({ noRender: true, ticker, animate: () => { animates++; }, warn: (m) => warnings.push(m) });
    expect(animates).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('norender');
    // a normal page is untouched by all this: animate once, no warning
    startFrameLoop({ noRender: false, ticker, animate: () => { animates++; }, warn: (m) => warnings.push(m) });
    expect(animates).toBe(2);
    expect(warnings).toHaveLength(1);
  });

  it('a step that overran TICK_MS drops the beats queued behind it; a quick step drops none', () => {
    let t = 1000, steps = 0, cost = 0;
    const w = fakeWorker();
    const ticker = new BackgroundTicker(() => { steps++; t += cost; }, () => t, () => w as never);
    ticker.start();
    ticker.forceStepping(true);
    cost = 80;
    w.beat(); // runs, takes 80 ms: the worker's posts from that time arrive now, back to back
    w.beat(); w.beat();
    expect(steps).toBe(1);
    t += TICK_MS; // the next beat after the backlog is on time
    w.beat();
    expect(steps).toBe(2);
    cost = 1;
    steps = 0;
    t += TICK_MS; w.beat(); w.beat(); w.beat(); // quick steps (no overrun) all run, as before
    expect(steps).toBe(3);
  });

  it('forceStepping(false) returns the ticker to the rAF-silence rule', () => {
    const r = rig(true);
    r.ticker.frame(); r.w.beat();
    expect(r.steps).toBe(1);
    r.ticker.forceStepping(false);
    r.ticker.frame(); r.w.beat();
    expect(r.steps).toBe(1);
  });
});

describe('skipWorldDraw (what a beat step draws)', () => {
  it('a rAF frame draws; a beat step does not', () => {
    expect(skipWorldDraw(true, false, false)).toBe(false);
    expect(skipWorldDraw(false, false, false)).toBe(true);
  });
  it('a waiting screenshot gets its frame from a beat step (the norender render-one-frame path)', () => {
    expect(skipWorldDraw(false, true, false)).toBe(false);
  });
  it('a portal-space tunnel over the world still skips the draw, screenshot or not', () => {
    expect(skipWorldDraw(true, false, true)).toBe(true);
    expect(skipWorldDraw(false, true, true)).toBe(true);
  });
});

describe('captureTimeoutMs', () => {
  it('norender waits long for the first draw; otherwise the capture keeps its own default', () => {
    expect(captureTimeoutMs(true)).toBe(NORENDER_CAPTURE_TIMEOUT_MS);
    expect(NORENDER_CAPTURE_TIMEOUT_MS).toBeGreaterThan(1500);
    expect(captureTimeoutMs(false)).toBeUndefined();
  });
});

describe('the tools: AC_NORENDER and --param', () => {
  const noTips = { AC_TIPS: '1' }; // keep tips=0 out of the way
  it('is opt-in: nothing is added unless AC_NORENDER is 1/on/true/yes', () => {
    expect(gameUrl({ env: noTips, params: [] })).not.toMatch(/norender/);
    expect(gameUrl({ env: { ...noTips, AC_NORENDER: '0' }, params: [] })).not.toMatch(/norender/);
    for (const v of ['1', 'on', 'TRUE', 'yes']) expect(gameUrl({ env: { ...noTips, AC_NORENDER: v }, params: [] })).toMatch(/[?&]norender=1(&|$)/);
  });
  it('a --param or a URL that names norender wins over the env', () => {
    const env = { ...noTips, AC_NORENDER: '1' };
    expect(withToolNoRender('http://x/?ace', [['norender', '0']], env)).toEqual([['norender', '0']]);
    expect(withToolNoRender('http://x/?ace&norender=0', [], env)).toEqual([]);
    expect(withToolNoRender('http://x/?ace', [], env)).toEqual([['norender', '1']]);
  });
  it('finalPageUrl (hand-built game URLs) and agentPageUrl (the daemon) carry it, once, ahead of any #fragment', () => {
    const env = { ...noTips, AC_NORENDER: '1' };
    const u = finalPageUrl('http://localhost:3000/?ace&bridge=ws://b&account=a#frag', env);
    expect(u.match(/norender=1/g)?.length).toBe(1);
    expect(u.indexOf('norender=1')).toBeLessThan(u.indexOf('#frag'));
    expect(finalPageUrl(u, env).match(/norender=1/g)?.length).toBe(1); // idempotent
    const d = agentPageUrl({ base: 'http://localhost:3000/', bridge: 'ws://b', account: 'a', env });
    expect(d).toMatch(/[?&]agent&/);
    expect(d.match(/norender=1/g)?.length).toBe(1);
    expect(agentPageUrl({ base: 'http://localhost:3000/', bridge: 'ws://b', account: 'a', env: noTips })).not.toMatch(/norender/);
  });
});

describe('drawOneFrame (a page screenshot of a norender session)', () => {
  function fakePage(url: string, result: unknown = true) {
    const calls: string[] = [];
    return { calls, url: () => url, evaluate: async (fn: string) => { calls.push(fn); if (result instanceof Error) throw result; return result; } };
  }
  it('asks the page agent API for one frame on a norender page', async () => {
    const p = fakePage('http://localhost:3000/?ace&agent&norender=1');
    expect(await drawOneFrame(p)).toBe(true);
    expect(p.calls.length).toBe(1);
    expect(p.calls[0]).toContain('__acAgent');
    expect(p.calls[0]).toContain('screenshot');
  });
  it('does nothing on a page that draws normally', async () => {
    const p = fakePage('http://localhost:3000/?ace&agent');
    expect(await drawOneFrame(p)).toBe(false);
    expect(p.calls.length).toBe(0);
  });
  it('never throws: a failed capture or an unreadable URL leaves the screenshot as it was', async () => {
    expect(await drawOneFrame(fakePage('http://x/?norender=1', new Error('gone')))).toBe(false);
    expect(await drawOneFrame(fakePage('http://x/?norender=1', false))).toBe(false);
    expect(await drawOneFrame(fakePage('not a url'))).toBe(false);
  });
});

describe('SceneManager.captureNextFrame (the norender screenshot wait)', () => {
  function sceneWith(visibility: string): SceneManager {
    const sm = new SceneManager();
    sm.renderer = { domElement: { style: { visibility } } } as never;
    return sm;
  }
  // "At once" is asserted on a fake clock: nothing is advanced, so a capture that waited its timeout (20 s) would still be pending.
  async function answersAtOnce(p: Promise<string | null>): Promise<string | null | 'pending'> {
    let out: string | null | 'pending' = 'pending';
    void p.then((v) => { out = v; });
    await vi.advanceTimersByTimeAsync(0);
    return out;
  }
  it('a hidden world canvas (char select, Disconnected) answers null at once and queues nothing', async () => {
    vi.useFakeTimers();
    const sm = sceneWith('hidden');
    expect(await answersAtOnce(sm.captureNextFrame(NORENDER_CAPTURE_TIMEOUT_MS, () => false))).toBeNull();
    expect(sm.capturePending).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('a portal-space tunnel over the world answers null at once and queues nothing', async () => {
    vi.useFakeTimers();
    const sm = sceneWith('visible');
    expect(await answersAtOnce(sm.captureNextFrame(NORENDER_CAPTURE_TIMEOUT_MS, () => true))).toBeNull();
    expect(sm.capturePending).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('a player-build capture (no worldCovered, the default timeout) is unchanged: a hidden canvas or a tunnel still waits, and lapses to null at 1500 ms', async () => {
    vi.useFakeTimers();
    for (const visibility of ['hidden', 'visible']) {
      const sm = sceneWith(visibility);
      expect(await answersAtOnce(sm.captureNextFrame())).toBe('pending');
      expect(sm.capturePending).toBe(true); // a frame could still come (a canvas shown a moment later)
      let out: string | null | 'pending' = 'pending';
      const p = sm.captureNextFrame();
      void p.then((v) => { out = v; });
      await vi.advanceTimersByTimeAsync(1499);
      expect(out).toBe('pending');
      await vi.advanceTimersByTimeAsync(2);
      expect(out).toBeNull();
      expect(sm.capturePending).toBe(false);
    }
  });
  it('a shown world waits for its frame; one that never comes lapses AND leaves the queue, so capturePending goes false', async () => {
    vi.useFakeTimers();
    const sm = sceneWith('visible');
    const p = sm.captureNextFrame(NORENDER_CAPTURE_TIMEOUT_MS, () => false);
    expect(sm.capturePending).toBe(true); // a beat step would now take the draw path
    await vi.advanceTimersByTimeAsync(NORENDER_CAPTURE_TIMEOUT_MS - 1);
    expect(sm.capturePending).toBe(true);
    await vi.advanceTimersByTimeAsync(2);
    expect(await p).toBeNull();
    expect(sm.capturePending).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('drawOneFrame is bounded', () => {
  it('a wedged page (evaluate never answers) resolves false at the timeout and leaves no timer behind', async () => {
    vi.useFakeTimers();
    const page = { url: () => 'http://x/?ace&agent&norender=1', evaluate: () => new Promise<unknown>(() => undefined) };
    let result: boolean | null = null;
    void drawOneFrame(page).then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(DRAW_ONE_FRAME_TIMEOUT_MS - 1);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(2);
    expect(result).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('an answered evaluate clears its timer', async () => {
    vi.useFakeTimers();
    const page = { url: () => 'http://x/?norender=1', evaluate: async () => true };
    expect(await drawOneFrame(page)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the screenshot callers draw a frame first, on a norender page only', () => {
  function recordingPage(url: string) {
    const log: string[] = [];
    return { log, url: () => url, evaluate: async (fn: string) => { log.push(fn.includes('__acAgent') ? 'draw-frame' : 'evaluate'); return true; },
      screenshot: async () => { log.push('screenshot'); return Buffer.from('jpeg'); } };
  }
  it('daemon /screenshot (pageScreenshotJpeg): draw-frame then screenshot on a norender page, just the screenshot otherwise', async () => {
    const nr = recordingPage('http://x/?ace&agent&norender=1');
    expect((await pageScreenshotJpeg(nr)).toString()).toBe('jpeg');
    expect(nr.log).toEqual(['draw-frame', 'screenshot']);
    const normal = recordingPage('http://x/?ace&agent');
    await pageScreenshotJpeg(normal);
    expect(normal.log).toEqual(['screenshot']);
  });
  it('the playtest failure dump (makeDumpFailure): same order, files written, and a plain page (no url/evaluate) still works', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'norender-dump-'));
    try {
      const nr = recordingPage('http://x/?ace&agent&norender=1');
      const dump = makeDumpFailure({ screenshot: async (o) => { await nr.screenshot(); return o; }, url: nr.url, evaluate: nr.evaluate }, join(dir, 'a'));
      expect(await dump('talk', 'no reply', ['line 1'])).toBe(join(dir, 'a'));
      expect(nr.log).toEqual(['draw-frame', 'screenshot']);
      expect(readFileSync(join(dir, 'a', 'failure.txt'), 'utf8')).toContain('no reply');
      const normal = recordingPage('http://x/?ace&agent');
      await makeDumpFailure({ screenshot: async (o) => { await normal.screenshot(); return o; }, url: normal.url, evaluate: normal.evaluate }, join(dir, 'b'))('talk', 'd', []);
      expect(normal.log).toEqual(['screenshot']);
      const bare: string[] = [];
      await makeDumpFailure({ screenshot: async () => { bare.push('screenshot'); } }, join(dir, 'c'))('talk', 'd', []);
      expect(bare).toEqual(['screenshot']);
      expect(existsSync(join(dir, 'c', 'failure.txt'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('?norender=1 through acgl2\'s real draw hook (the real install, a real SceneManager, the real ticker and draw decision)', () => {
  const STATS = { draws: 1, glCalls: 1, programSwitches: 1, textureBinds: 1, triangles: 1, partsTested: 1, partsDrawn: 1, cullMs: 0, submitMs: 0, blocksLoaded: 0, blocksCapacity: 0, blocksRefused: 0 } as unknown as FrameStats;
  const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;
  function fakeAcgl2(calls: string[]): Acgl2Instance {
    const health: Acgl2Health = { ok: true };
    return {
      health, programsReady: () => true, finishPrograms: () => null, stats: STATS, profile: false, dispose: () => undefined,
      invalidateGlState: () => undefined, beginFrame: () => { calls.push('beginFrame'); },
      drawOpaque: () => { calls.push('drawOpaque'); }, drawAlpha: () => undefined,
      attachDats: () => null, loadBlock: () => true, setFocus: () => undefined, unloadBlock: () => undefined, setObjectsLoaded: () => undefined, restoreContext: () => undefined,
      drawShadowCasters: () => 0, setShadowReceiver: () => undefined, releaseShadowMap: () => undefined,
      drainWaterIdle: () => { calls.push('idleDrain'); return 0; },
    };
  }

  it('beat steps draw nothing; a pending capture makes the NEXT beat step run acgl2\'s hook exactly once, the canvas is read after that draw in the same task, and the beat after it draws nothing again', async () => {
    const calls: string[] = [];
    const canvas = Object.assign(new EventTarget(), { width: 100, height: 50, style: { visibility: 'visible' } });
    vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage: (src: unknown) => { calls.push(src === canvas ? 'read:canvas' : 'read:other'); } }), toDataURL: () => 'data:image/jpeg;base64,SHOT' }) });
    const gl = new Proxy({} as Record<string, unknown>, { get: (t, k) => (k in t ? t[k as string] : () => undefined) });
    const sm = new SceneManager();
    sm.renderer = { autoClear: true, info: { autoReset: true, reset() {} }, getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 100; v.y = 50; return v; }, getContext: () => gl, domElement: canvas } as never;
    const inst = installAcgl2({
      host: sm as unknown as Acgl2SceneHost, search: '?acgl2=1&acgl2threeoff=1', debugBag: () => ({}), hub: new Acgl2FeedHub(),
      roots: { skyPresent: () => false },
      sources: { degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
      dats: () => FAKE_DATS, outdoors: () => true,
      load: () => Promise.resolve(() => fakeAcgl2(calls)), log: () => undefined, now: () => 0,
    });
    inst.setEnabled(true);
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(sm.worldDrawHook).not.toBeNull();
    // Control: a rAF-style render (what a drawing page does) reaches the same hook, so the fake does record a draw.
    sm.render();
    expect(calls).toContain('beginFrame');
    calls.length = 0;

    vi.useFakeTimers();
    let t = 1000, steps = 0;
    const w = fakeWorker();
    // main.ts frameStep(draw = false), the beat's step: the draw decision is the shipped skipWorldDraw, the draw is SceneManager.render.
    const ticker = new BackgroundTicker(() => { steps++; if (skipWorldDraw(false, sm.capturePending, false)) sm.skipDraw(); else sm.render(); }, () => t, () => w as never);
    ticker.start();
    startFrameLoop({ noRender: true, ticker, animate: () => { throw new Error('norender must never start the draw loop'); } });
    const beat = (): void => { t += TICK_MS; w.beat(); };

    beat(); beat();
    expect(steps).toBe(2);
    expect(calls).toEqual(['idleDrain', 'idleDrain']); // no capture waiting: the draw hook is not called; each undrawn step runs the idle hook (the water queue drains with no draw)
    calls.length = 0;

    const shot = sm.captureNextFrame(NORENDER_CAPTURE_TIMEOUT_MS, () => false);
    expect(sm.capturePending).toBe(true);
    beat();
    expect(calls.filter((c) => c === 'beginFrame')).toHaveLength(1);
    expect(calls).toEqual(['beginFrame', 'drawOpaque', 'read:canvas']); // drawn, then read, in the one task (a drawn frame drains in beginFrame, so no idle drain on it)
    expect(await shot).toBe('SHOT');
    expect(sm.capturePending).toBe(false);

    calls.length = 0;
    beat();
    expect(calls).toEqual(['idleDrain']); // the capture is served: the beat is back to drawing nothing, and to the idle drain
    expect(steps).toBe(4);
  });
});
