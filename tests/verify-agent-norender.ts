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
import { describe, expect, it } from 'vitest';
import { captureTimeoutMs, NORENDER_CAPTURE_TIMEOUT_MS, noRenderRequested, skipWorldDraw, startFrameLoop } from '../packages/renderer/src/dreamweave/perf/noRender';
import { BackgroundTicker, STARVED_MS, TICK_MS } from '../packages/renderer/src/scene/BackgroundTicker';
import { agentPageUrl } from '../tools/ac-agent/daemon.ts';
import { drawOneFrame } from '../tools/lib/draw-one-frame.ts';
import { finalPageUrl, gameUrl, withToolNoRender } from '../tools/lib/game-session.ts';

function fakeWorker() {
  return { posted: [] as unknown[], onmessage: null as ((e: MessageEvent) => void) | null, terminated: false,
    postMessage(m: unknown) { this.posted.push(m); }, terminate() { this.terminated = true; },
    beat() { this.onmessage?.({ data: 0 } as MessageEvent); } };
}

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
