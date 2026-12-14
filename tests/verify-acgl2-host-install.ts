/**
 * acgl2 host bridge (dreamweave/acgl2/install.ts, switch.ts, feed.ts): the URL switch, the live toggle, the `__ac.acgl2` handle
 * shape, the unhealthy / throwing / indoor / unmirrored / context-lost fallbacks, and the world feed (objects signal, replay, terrain observer).
 */
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { Acgl2Dats, Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { ACGL2_EXEC_DEFAULT, ACGL2_STAT_KEYS, acgl2ExecFromSearch, acgl2FilterSpace, acgl2SearchFor, acgl2TextureBudgetBytes, createAcgl2Handle, rendererChoice, type RendererChoice } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { Acgl2FeedHub, fileIdOfBlockKey, landblockObserverFor, teeObjectsSignal, type Acgl2WorldFeed } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { mirrorCameraX } from '../packages/renderer/src/scene/WorldMirror.ts';
import { createAcgl2Roots } from '../packages/renderer/src/dreamweave/acgl2/roots.ts';
import type { Acgl2ViewportLike } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.ts';
import { ACGL2_FAILURE_NOTICE, installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import { drawAcgl2FrameThreeOff, type Acgl2OverlayFrame } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { threeOffFrameCount, threeOffGate, threeOffOn } from '../packages/renderer/src/dreamweave/gfx/shadows/live.ts';
import type { WorldParticleAdopter, WorldParticleManager } from '../packages/renderer/src/dreamweave/acgl2/worldParticles.ts';
import type { HorizonAdopter, HorizonRingTarget } from '../packages/renderer/src/dreamweave/acgl2/horizonAdopter.ts';
import type { MarkerAdopter, MarkerTarget } from '../packages/renderer/src/dreamweave/acgl2/markerAdopter.ts';
import type { SkyGradientAdopter, SkyGradientTarget } from '../packages/renderer/src/dreamweave/acgl2/skyGradientAdopter.ts';
import type { SkyCloudAdopter, SkyCloudTarget, SkyCloudVerdict } from '../packages/renderer/src/dreamweave/acgl2/skyCloudAdopter.ts';
import type { SkyDetailAdopter, SkyDetailVerdict } from '../packages/renderer/src/dreamweave/acgl2/skyDetailAdopter.ts';
import type { SkyVeilAdopter, SkyVeilTarget } from '../packages/renderer/src/dreamweave/acgl2/skyVeilAdopter.ts';
import type { SkyLayersPorted } from '../packages/renderer/src/dreamweave/acgl2/skySource.ts';
import { legacyInstall } from './_harness/acgl2LegacyInstall.ts';

describe('acgl2 filtering-space switch (a measurement mode, retail gamma by default)', () => {
  it.each([
    ['', 'gamma'], ['?acgl2=1', 'gamma'], ['?acgl2filter=gamma', 'gamma'], ['?acgl2filter=', 'gamma'], ['?acgl2filter=srgb', 'gamma'],
    ['?acgl2filter=linear', 'linear'], ['?acgl2=1&acgl2filter=LINEAR', 'linear'],
  ])('%s -> %s', (search, want) => { expect(acgl2FilterSpace(search)).toBe(want); });
});

describe('acgl2 texture budget switch (?acgl2texbudget, a measurement mode)', () => {
  it.each([
    ['', undefined], ['?acgl2=1', undefined], ['?acgl2texbudget=', undefined], ['?acgl2texbudget=abc', undefined], ['?acgl2texbudget=-5', undefined], ['?acgl2texbudget=7', undefined],
    ['?acgl2texbudget=8', 8 * 1024 * 1024], ['?acgl2texbudget=48', 48 * 1024 * 1024], ['?acgl2=1&acgl2texbudget=1024', 1024 * 1024 * 1024], ['?acgl2texbudget=1025', undefined], ['?acgl2texbudget=4.5', undefined],
  ])('%s -> %s', (search, want) => { expect(acgl2TextureBudgetBytes(search)).toBe(want); });
});

describe('acgl2 executor switches (?acgl2exec)', () => {
  it.each([
    ['', ACGL2_EXEC_DEFAULT], ['?acgl2=1', ACGL2_EXEC_DEFAULT], ['?acgl2exec=', ACGL2_EXEC_DEFAULT], ['?acgl2exec=bogus', ACGL2_EXEC_DEFAULT], ['?acgl2exec=coalesce,bogus', ACGL2_EXEC_DEFAULT],
    ['?acgl2exec=coalesce', { coalesce: true, multidraw: false }], ['?acgl2exec=multidraw', { coalesce: false, multidraw: true }],
    ['?acgl2exec=both', { coalesce: true, multidraw: true }], ['?acgl2exec=COALESCE,multidraw', { coalesce: true, multidraw: true }],
    ['?acgl2exec=off,both', { coalesce: true, multidraw: true }], ['?acgl2exec=off', { coalesce: false, multidraw: false }], ['?acgl2exec=none', { coalesce: false, multidraw: false }],
  ])('%s -> %j', (search, want) => { expect(acgl2ExecFromSearch(search)).toEqual(want); });

  it('the instance is built with the switches the URL names (what the core receives)', async () => {
    const def = rig({ search: '?acgl2=1' });
    await def.settle();
    expect(def.loads.inits.map((i) => i.executor)).toEqual([ACGL2_EXEC_DEFAULT]);
    const both = rig({ search: '?acgl2=1&acgl2exec=both' });
    await both.settle();
    expect(both.loads.inits.map((i) => i.executor)).toEqual([{ coalesce: true, multidraw: true }]);
    const off = rig({ search: '?acgl2=1&acgl2exec=off' });
    await off.settle();
    expect(off.loads.inits.map((i) => i.executor)).toEqual([{ coalesce: false, multidraw: false }]);
  });
});

describe('acgl2 pick predicates (M6 threeOff)', () => {
  it('threeDrawsNothing is the knob while acgl2 is on, and false the moment it is off (three picks again)', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    expect(r.inst.threeDrawsNothing()).toBe(true); // the landed threeOff installs the hook with the switch: from then on every frame is acgl2's (a clear until it is built), so three is out of the find too
    await r.settle();
    expect(r.inst.threeDrawsNothing()).toBe(true);
    r.inst.setEnabled(false);
    expect(r.inst.threeDrawsNothing()).toBe(false);
    const noKnob = rig({ search: '?acgl2=1' });
    await noKnob.settle();
    expect(noKnob.inst.threeDrawsNothing()).toBe(false);
  });

  it('under threeOff: a drawn frame sets drewFrame, a clear frame clears it, and a failure keeps three out of the find (the hook stays, every frame is a clear)', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.settle();
    r.frame();
    expect(r.inst.drewFrame()).toBe(true);
    r.state.outdoors = false; // not drawable: a clear, three draws nothing
    r.frame();
    expect(r.inst.drewFrame()).toBe(false);
    expect(r.inst.threeDrawsNothing()).toBe(true);
    const bad = rig({ search: '?acgl2=1&acgl2threeoff=1', acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await bad.settle();
    bad.frame();
    expect(bad.inst.handle.enabled).toBe(false);
    expect(bad.inst.threeDrawsNothing()).toBe(true); // three still draws nothing after the failure, so it must not pick either
    expect(bad.inst.drewFrame()).toBe(false);
  });

  it('drewFrame: false before a frame, true after a drawn frame, false after a frame three drew alone, a context loss, a failure and the switch', async () => {
    const r = rig({ search: '?acgl2=1' });
    await r.settle();
    expect(r.inst.drewFrame()).toBe(false);
    r.frame();
    expect(r.inst.drewFrame()).toBe(true);
    r.state.outdoors = false; // the non-draw branch: three draws this frame
    r.frame();
    expect(r.inst.drewFrame()).toBe(false);
    r.state.outdoors = true;
    r.frame();
    expect(r.inst.drewFrame()).toBe(true);
    r.inst.setEnabled(false);
    expect(r.inst.drewFrame()).toBe(false);
    // a context loss between frames: the last frame's pick data is gone, and a restore that throws (fail() outside the hook) leaves it false
    const lost = rig({ search: '?acgl2=1', acgl2: fakeAcgl2({ restoreThrows: true }) });
    await lost.settle();
    lost.frame();
    expect(lost.inst.drewFrame()).toBe(true);
    lost.canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(lost.inst.drewFrame()).toBe(false);
    lost.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(lost.inst.handle.enabled).toBe(false);
    expect(lost.inst.drewFrame()).toBe(false);
    const bad = rig({ search: '?acgl2=1', acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await bad.settle();
    bad.frame();
    expect(bad.inst.handle.enabled).toBe(false);
    expect(bad.inst.drewFrame()).toBe(false);
  });
});

describe('the install reads the renderer choice, never the URL (rendererChoice, switch.ts)', () => {
  const ACGL2: RendererChoice = { renderer: 'acgl2', threeOff: true };

  it('a handed choice turns acgl2 on and starts the handle three-off, whatever the search says', async () => {
    const r = rig({ search: '', choice: ACGL2 });
    await r.settle();
    expect(r.inst.handle.knobs.threeOff).toBe(true);
    expect(r.loads.n).toBe(1);
    expect(r.inst.handle.enabled).toBe(true);
  });
  it('the page choice is what decides, not a URL spelling in the search: no `?acgl2=1` is needed, and `?acgl2=0` or `?renderer=three` change nothing', async () => {
    for (const search of ['', '?acgl2=0', '?renderer=three', '?acgl2=off&renderer=three']) {
      const r = rig({ search, choice: rendererChoice() });
      await r.settle();
      expect(r.inst.handle.enabled).toBe(true);
      expect(r.inst.handle.knobs.threeOff).toBe(true);
    }
  });
  it('no search spelling asks for three back: `?acgl2threeoff=0` starts the handle three-off like any other page', async () => {
    for (const search of ['?acgl2threeoff=0', '?acgl2threeoff=off&renderer=three']) {
      const r = rig({ search, choice: rendererChoice() });
      await r.settle();
      expect(r.inst.handle.enabled).toBe(true);
      expect(r.inst.handle.knobs.threeOff).toBe(true);
    }
  });
});

describe('acgl2 failure: a blank world and a notice, never a three.js frame', () => {
  const ACGL2: RendererChoice = { renderer: 'acgl2', threeOff: true };
  afterEach(() => { threeOffGate.active = null; });

  it('the notice text is short and plain', () => {
    expect(ACGL2_FAILURE_NOTICE).toBe('The 3D view stopped working. Reload the page to restore it.');
  });

  /** After a failure: every frame is a clear (no plain three render), the handle is off, and the notice was given once. */
  const expectBlank = (r: ReturnType<typeof rig>, notices: Array<string | null>): void => {
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.inst.handle.knobs.threeOff).toBe(true);
    expect(r.host.worldDrawHook).not.toBeNull();
    r.renders.length = 0;
    r.frame();
    r.frame();
    expect(r.renders).not.toContain('plain');
    expect(r.renders.filter((x) => x.endsWith('meshes'))).toEqual([]); // three drew no scene
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE]);
  };

  it.each([
    ['an unhealthy device', { health: { ok: false, reason: 'self-check failed' } as Acgl2Health }],
    ['a program link failure', { linkFail: 'fragment shader: link error' }],
  ])('%s: the world is blank and the player is told, on the player path', async (_name, opts) => {
    for (const choice of [ACGL2]) {
      const notices: Array<string | null> = [];
      const r = rig({ search: '', choice, notices, acgl2: fakeAcgl2(opts) });
      await r.settle();
      expectBlank(r, notices);
      expect(r.logs.join('\n')).toMatch(/\[acgl2\] failed/);
    }
  });

  it('a module that does not load: the world is blank and the player is told', async () => {
    const notices: Array<string | null> = [];
    const r = rig({ search: '', choice: ACGL2, notices, loadFails: true });
    await r.settle();
    await r.settle();
    expectBlank(r, notices);
  });

  it('missing client dats: the world is blank and the player is told', async () => {
    const notices: Array<string | null> = [];
    const r = rig({ search: '', choice: ACGL2, notices, dats: null });
    await r.settle();
    expectBlank(r, notices);
  });

  it('a throw while drawing: the failed frame is not redrawn by three, every frame after is a clear, the player is told once', async () => {
    for (const choice of [ACGL2]) {
      const notices: Array<string | null> = [];
      const r = rig({ search: '', choice, notices, acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
      await r.settle();
      expect(r.inst.handle.enabled).toBe(true);
      r.renders.length = 0;
      r.frame();
      expect(r.renders).not.toContain('plain');
      expectBlank(r, notices);
    }
  });

  it.each([
    ['a throw outside any frame phase (invalidateGlState)', { acgl2: fakeAcgl2({ throwIn: 'invalidateGlState' }) }],
    ['a throw in the host before the frame (the sky root list)', { skyPivotsFn: () => { throw new Error('sky roots broke'); } }],
  ])('%s: one notice, a blank world, no three frame and no throw on any later frame', async (_name, extra) => {
    const notices: Array<string | null> = [];
    const r = rig({ search: '', choice: ACGL2, notices, ...extra });
    await r.settle();
    expect(r.inst.handle.enabled).toBe(true);
    expect(() => r.frame()).not.toThrow(); // the frame that threw is absorbed, not rethrown into the render loop
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE]);
    expect(r.logs.join('\n')).toMatch(/\[acgl2\] failed.*hook threw/);
    r.renders.length = 0;
    for (let i = 0; i < 3; i++) expect(() => r.frame()).not.toThrow();
    expectBlank(r, notices); // still one notice, hook kept, no plain render, no three scene draw
  });

  it('a clear that keeps throwing after the first failure: still exactly one notice, no throw, no plate rebuilt per frame', async () => {
    const notices: Array<string | null> = [];
    const r = rig({ search: '', choice: ACGL2, notices, acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await r.settle();
    r.frame(); // the draw throw: the first failure, the one notice
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE]);
    (r.renderer as { getContext: () => unknown }).getContext = () => { throw new Error('context gone'); }; // every clear from here on throws, on a device that is not lost
    for (let i = 0; i < 5; i++) expect(() => r.frame()).not.toThrow();
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE]);
    expect(r.host.worldDrawHook).not.toBeNull();
    expect(r.renders).not.toContain('plain');
  });

  it('a hook that keeps throwing after the first failure (an adopter release outside any try): the wrapper reports only the first, so still one notice and no throw', async () => {
    const notices: Array<string | null> = [];
    let broken = false;
    const horizon = { frame: () => null, release: () => { if (broken) throw new Error('release broke'); } } as unknown as HorizonAdopter;
    const r = rig({ search: '', choice: ACGL2, notices, horizon, acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await r.settle();
    r.frame(); // the draw throw: the first failure, the one notice
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE]);
    broken = true; // from here the clear branch throws before its own try, every frame
    for (let i = 0; i < 5; i++) expect(() => r.frame()).not.toThrow();
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE]);
    expect(r.renders).not.toContain('plain');
  });

  it('a context that does not restore: the player is told, the world stays blank, and a later restore cannot bring three back', async () => {
    for (const choice of [ACGL2]) {
      const notices: Array<string | null> = [];
      const r = rig({ search: '', choice, notices, acgl2: fakeAcgl2({ restoreThrows: true }) });
      await r.settle();
      expect(r.inst.handle.enabled).toBe(true);
      r.canvas.dispatchEvent(new Event('webglcontextlost'));
      expect(notices).toEqual([ACGL2_FAILURE_NOTICE]); // the device is gone: the notice is up at once
      r.renders.length = 0;
      r.frame();
      expect(r.renders).not.toContain('plain'); // a lost device is a clear, not a three frame
      r.canvas.dispatchEvent(new Event('webglcontextrestored'));
      expect(r.inst.handle.enabled).toBe(false);
      expect(r.inst.handle.knobs.threeOff).toBe(true);
      expect(notices).toEqual([ACGL2_FAILURE_NOTICE, ACGL2_FAILURE_NOTICE]);
      r.renders.length = 0;
      r.frame();
      expect(r.renders).not.toContain('plain');
      expect(notices.at(-1)).not.toBeNull();
    }
  });

  it('a device that was lost and came back: the notice goes up, then is taken down, and acgl2 draws again', async () => {
    const notices: Array<string | null> = [];
    const r = rig({ search: '', choice: ACGL2, notices });
    await r.settle();
    r.canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE]);
    r.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE, null]);
    expect(r.inst.handle.enabled).toBe(true);
  });
});

describe('acgl2 in a release build', () => {
  it('a release page drops every URL knob, so the handle runs on the defaults: acgl2, three off', () => {
    const search = '?acgl2=1&acgl2threeoff=0&acgl2particles=0&acgl2skip=creature&acgl2sky=0&acgl2skyveil=0&acgl2exec=off&acgl2texbudget=64&acgl2filter=linear';
    const rel = acgl2SearchFor(search, false);
    expect(rel).toBe('');
    expect(rendererChoice()).toEqual({ renderer: 'acgl2', threeOff: true });
    expect(createAcgl2Handle(rel).knobs).toEqual(createAcgl2Handle().knobs);
    expect(acgl2ExecFromSearch(rel)).toEqual(ACGL2_EXEC_DEFAULT);
    expect(acgl2FilterSpace(rel)).toBe('gamma');
    expect(acgl2TextureBudgetBytes(rel)).toBeUndefined();
    // discriminates: the unfiltered search does carry the knobs
    expect(createAcgl2Handle(search).knobs.particles).toBe(false);
    expect(createAcgl2Handle(search).knobs.threeOff).toBe(true); // even the unfiltered search cannot turn three back on
    // the sky layers' opt-outs are debug knobs too: a release page keeps them ON
    expect(createAcgl2Handle(search).knobs).toMatchObject({ sky: false, skyVeil: false });
    expect(createAcgl2Handle(rel).knobs).toMatchObject({ sky: true, skyClouds: true, skyDetail: true, skyVeil: true });
  });
  it('the diagnostics build with its debug tools on passes the search through untouched', () => {
    expect(acgl2SearchFor('?acgl2=1&acgl2sky=1', true)).toBe('?acgl2=1&acgl2sky=1');
  });
});

describe('__ac.acgl2 handle', () => {
  it('has exactly enabled, frameMs, stats and the debug knobs, with the nine agreed counters plus the four block-capacity ones, all zero at start', () => {
    const h = createAcgl2Handle();
    expect(Object.keys(h).sort()).toEqual(['enabled', 'frameMs', 'knobs', 'stats']);
    // every knob off = the normal frame; `objects` is the server-object feed's (A3.3, objectKnobsFromSearch): feed on, no kind skipped, the appearance layer on (recolour true is its default)
    expect(h.knobs).toEqual({ noPorted: false, stopAfter: 'none', keepShadowCasters: false, legacyPrepass: false, threeSky: false, gpuProbe: 'none', particles: true, horizon: true, markers: true, sky: true, skyClouds: true, skyDetail: true, skyVeil: true, shadow: null, threeOff: true, objects: { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, partWatch: true, detach: false, batchSkip: true, batchEmpty: true, dynFeed: 0, listFix: true, feedFx: true }, views: { paperdoll: true, examine: true, chargen: true, barber: true } });
    expect(Object.keys(h.stats).sort()).toEqual([...ACGL2_STAT_KEYS].sort());
    expect([...ACGL2_STAT_KEYS].sort()).toEqual(['blocksCapacity', 'blocksEvicted', 'blocksLoaded', 'blocksRefused', 'cullMs', 'draws', 'glCalls', 'partsDrawn', 'partsTested', 'programSwitches', 'submitMs', 'textureBinds', 'triangles']);
    // The nine names the perf tools read are unchanged.
    for (const k of ['draws', 'glCalls', 'programSwitches', 'textureBinds', 'triangles', 'partsTested', 'partsDrawn', 'cullMs', 'submitMs']) expect(ACGL2_STAT_KEYS).toContain(k);
    expect(h.enabled).toBe(false);
    expect(h.frameMs).toBe(0);
    expect(Object.values(h.stats).every((v) => v === 0)).toBe(true);
  });
});

describe('the local player\'s kill switch (A4.7b)', () => {
  it('?acgl2skip=self is `knobs.objects.skipSelf` and nothing else: the other-player kind knob and the rest stay as they were', () => {
    const on = createAcgl2Handle('?acgl2=1&acgl2skip=self').knobs.objects;
    expect(on).toEqual({ off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: true, recolour: true, partWatch: true, detach: false, batchSkip: true, batchEmpty: true, dynFeed: 0, listFix: true, feedFx: true });
    const both = createAcgl2Handle('?acgl2skip=Self, player').knobs.objects;
    expect(both.skipSelf).toBe(true);
    expect(both.skipPlayer).toBe(true);
    expect(createAcgl2Handle('?acgl2skip=player').knobs.objects.skipSelf).toBe(false); // other players only
    expect(createAcgl2Handle('').knobs.objects.skipSelf).toBe(false); // default: the player is drawn by acgl2
  });
});

const STATS: FrameStats = { draws: 41, glCalls: 101, programSwitches: 3, textureBinds: 9, triangles: 5000, partsTested: 70, partsDrawn: 60, cullMs: 0.5, submitMs: 1.5, blocksLoaded: 25, blocksCapacity: 2688, blocksRefused: 2, blocksEvicted: 1 };

/** A viewport that records only its lifetime (the views' own behaviour is tests/verify-acgl2-host-views.ts). */
function fakeViewport(calls: string[]): Acgl2ViewportLike {
  return {
    objects: { create: () => 3, remove: () => true, setTranslucency: () => true, setLuminosity: () => true, setDiffuse: () => true },
    setCamera() {}, setLight() {}, placeAtOrigin: () => true,
    offscreen: () => ({ target: {}, read: () => true }), render: () => null,
    dispose: () => { calls.push('viewport dispose'); },
  };
}

function fakeAcgl2(opts: { health?: Acgl2Health; linkFail?: string | null; throwIn?: 'drawOpaque' | 'drawAlpha' | 'invalidateGlState' | null; attachThrows?: boolean; restoreThrows?: boolean; refuse?: number[]; viewports?: boolean; particles?: WorldParticleManager; horizon?: HorizonRingTarget; markers?: MarkerTarget; ready?: { r: { programsReady: boolean; uploadDebt: number; waitingBlocks: number }; settleThrows?: boolean } } = {}) {
  const calls: string[] = [];
  const feedCalls: string[] = [];
  const a: Acgl2Instance & { calls: string[]; feedCalls: string[]; seenSky: unknown[] } = {
    calls, feedCalls, seenSky: [],
    health: opts.health ?? { ok: true },
    programsReady: () => true,
    finishPrograms: () => opts.linkFail ?? null,
    stats: STATS,
    profile: false,
    dispose: () => { calls.push('dispose'); },
    invalidateGlState: () => { calls.push('invalidate'); if (opts.throwIn === 'invalidateGlState') throw new Error('gl state broke'); },
    beginFrame: (f) => { calls.push('begin'); a.seenSky.push(f.sky); },
    drawSky: (_t, pass) => { calls.push(`sky${pass}`); return 0; },
    drawOpaque: () => { calls.push('opaque'); if (opts.throwIn === 'drawOpaque') throw new Error('not implemented'); },
    drawAlpha: () => { calls.push('alpha'); if (opts.throwIn === 'drawAlpha') throw new Error('alpha broke'); },
    attachDats: () => { calls.push('attachDats'); if (opts.attachThrows) throw new Error('no region'); return null; },
    loadBlock: (id, objects) => { feedCalls.push(`load ${id.toString(16)} ${objects}`); return !(opts.refuse ?? []).includes(id); },
    setFocus: (id) => { calls.push(`focus ${id.toString(16)}`); },
    unloadBlock: (id) => { feedCalls.push(`unload ${id.toString(16)}`); },
    setObjectsLoaded: (id, on) => { feedCalls.push(`objects ${id.toString(16)} ${on}`); },
    restoreContext: () => { calls.push('restore'); if (opts.restoreThrows) throw new Error('rebuild failed'); },
    ...(opts.ready ? { readiness: () => ({ ...opts.ready!.r }), settleUploads: () => { calls.push('settle'); if (opts.ready!.settleThrows) throw new Error('settle broke'); opts.ready!.r.uploadDebt = 0; return 0; } } : {}),
    ...(opts.particles ? { particles: opts.particles } : {}),
    ...(opts.horizon ? { horizon: opts.horizon } : {}),
    ...(opts.markers ? { markers: opts.markers } : {}),
    ...(opts.viewports ? { viewports: { create: () => { calls.push('viewport create'); return fakeViewport(calls); } } } : {}),
  };
  return a;
}

const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

function rig(opts: { choice?: RendererChoice; notices?: Array<string | null>; overlay?: (f: Acgl2OverlayFrame) => void; search?: string; acgl2?: ReturnType<typeof fakeAcgl2>; outdoors?: boolean; hub?: Acgl2FeedHub; loadFails?: boolean; dats?: Acgl2Dats | null; unmirrored?: boolean; skyPivots?: boolean; setVisible?: (o: THREE.Object3D, v: boolean) => void; worldParticles?: WorldParticleAdopter; horizon?: HorizonAdopter; markers?: MarkerAdopter; skyGradient?: SkyGradientAdopter; skyThreeLeft?: boolean; skyPivotsFn?: (ported?: SkyLayersPorted) => readonly THREE.Object3D[] | null; skyClouds?: SkyCloudAdopter; skyDetail?: SkyDetailAdopter; skyVeil?: SkyVeilAdopter; objects?: NonNullable<Parameters<typeof installAcgl2>[0]['objects']> } = {}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  if (!opts.unmirrored) mirrorCameraX(camera);
  const sky = new THREE.Mesh(); scene.add(sky);
  const land = new THREE.Mesh(); scene.add(land);
  const pivot = new THREE.Mesh(); // not in the scene: only its visibility is the install's business, and the scene-mesh counts of the older tests stay as they were
  const sun = new THREE.DirectionalLight(); scene.add(sun);
  const renders: string[] = [];
  /** The child count of every private (sky pre-pass) scene the renderer was asked to render: 0 = a bare clear. */
  const preKids: number[] = [];
  // A recording GL: every method is a no-op that notes its name and arguments (a `clear` also lands in the fake acgl2's call list, so the order against `begin` and the passes is checkable).
  const glCalls: string[] = [];
  const glBase: Record<string, unknown> = { FRAMEBUFFER_BINDING: 1, getParameter: () => null, FRAMEBUFFER: 0x8d40, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x100, STENCIL_BUFFER_BIT: 0x400, SCISSOR_TEST: 0xc11 };
  const gl = new Proxy(glBase, { get: (t, k) => (typeof k === 'string' && k in t ? t[k] : (...args: unknown[]) => { glCalls.push(`${String(k)} ${args.join(',')}`); if (k === 'clear') a.calls.push('gl:clear'); }) });
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} },
    resetState() {}, getRenderTarget: () => null, setRenderTarget() {},
    render(s: THREE.Object3D) { renders.push(s === scene ? scene.children.filter((c) => (c as THREE.Mesh).isMesh && c.visible).length + ' meshes' : 'empty'); if (s !== scene) preKids.push(s.children.length); },
    getDrawingBufferSize: (t: THREE.Vector2) => t.set(100, 50), getContext: () => gl, domElement: new EventTarget(),
  };
  const host: Acgl2SceneHost = { scene, camera, renderer: renderer as unknown as THREE.WebGLRenderer, worldDrawHook: null };
  const a = opts.acgl2 ?? fakeAcgl2();
  const bag: Record<string, unknown> = {};
  const bagRef = { cur: bag };
  const loads: { n: number; inits: Array<{ textures?: { filterSpace?: string }; executor?: { coalesce?: boolean; multidraw?: boolean } }> } = { n: 0, inits: [] };
  const logs: string[] = [];
  const hub = opts.hub ?? new Acgl2FeedHub();
  const state = { outdoors: opts.outdoors ?? true };
  const inst = installAcgl2({
    host, search: opts.search ?? '', ...(opts.choice ? { choice: opts.choice } : legacyInstall(opts.search ?? '')), notice: opts.notices ? (t) => { opts.notices!.push(t); } : undefined, debugBag: () => bagRef.cur, hub,
    roots: { sky: () => [sky], ported: () => [land], skyPivots: opts.skyPivotsFn ?? (opts.skyPivots ? () => [pivot] : undefined), ...(opts.skyThreeLeft === undefined ? {} : { skyThreeLeft: () => opts.skyThreeLeft! }) },
    sources: { sky: () => ({ dayGroup: 3, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 1, follow: false }), sun, ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => (opts.dats === undefined ? FAKE_DATS : opts.dats),
    outdoors: () => state.outdoors,
    setVisible: opts.setVisible,
    worldParticles: opts.worldParticles,
    horizon: opts.horizon,
    markers: opts.markers,
    skyGradient: opts.skyGradient,
    skyClouds: opts.skyClouds,
    skyDetail: opts.skyDetail,
    skyVeil: opts.skyVeil,
    overlay: opts.overlay,
    objects: opts.objects,
    load: () => { loads.n++; return opts.loadFails ? Promise.reject(new Error('chunk 404')) : Promise.resolve((init) => { loads.inits.push(init as typeof loads.inits[number]); return a; }); },
    log: (m) => { logs.push(m); },
    now: (() => { let t = 0; return () => (t += 0.5); })(),
  });
  /** What SceneManager.drawWorld does with the hook. */
  const frame = () => {
    const plain = () => { renders.push('plain'); };
    if (host.worldDrawHook) host.worldDrawHook(renderer as unknown as THREE.WebGLRenderer, scene, camera, plain); else plain();
  };
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  /** Turn the switch on and wait for the (lazy) module load; true when it is drawing. */
  const enable = async (): Promise<boolean> => { inst.setEnabled(true); await settle(); return inst.handle.enabled; };
  return { inst, host, a, bag, bagRef, logs, renders, preKids, frame, settle, enable, loads, state, hub, land, sky, canvas: renderer.domElement, glCalls, renderer };
}

describe('acgl2 install / switch', () => {
  it('is off by default: the handle exists and reads off, nothing is built, no hook, the frame is the plain one', async () => {
    const r = rig();
    await r.settle();
    expect(r.bag.acgl2).toBe(r.inst.handle);
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.host.worldDrawHook).toBeNull();
    expect(r.inst.info().built).toBe(false);
    expect(r.loads.n).toBe(0); // the module is not even imported until the switch is first turned on
    r.frame();
    expect(r.renders).toEqual(['plain']);
    expect(r.a.calls).toEqual([]);
  });

  it('the instance is built with retail gamma-space texture filtering unless ?acgl2filter=linear asks for the measurement mode', async () => {
    const def = rig({ search: '?acgl2=1' });
    await def.settle();
    expect(def.loads.inits.map((i) => i.textures?.filterSpace)).toEqual(['gamma']);
    const lin = rig({ search: '?acgl2=1&acgl2filter=linear' });
    await lin.settle();
    expect(lin.loads.inits.map((i) => i.textures?.filterSpace)).toEqual(['linear']);
  });

  it('?acgl2=1 turns it on once the module has loaded, and fills the handle from the frame', async () => {
    const r = rig({ search: '?acgl2=1' });
    expect(r.inst.handle.enabled).toBe(false); // the module is still arriving
    await r.settle();
    expect(r.inst.handle.enabled).toBe(true);
    expect(r.host.worldDrawHook).not.toBeNull();
    r.frame();
    expect(r.a.calls).toEqual(['attachDats', 'focus ffff', 'invalidate', 'begin', 'opaque', 'invalidate', 'alpha']);
    expect(r.inst.handle.frameMs).toBe(1.0); // two timed spans (beginFrame+drawOpaque, drawAlpha) of 0.5 ms each on the fake clock
    expect(r.inst.handle.stats).toEqual(STATS);
    expect(r.inst.handle.stats).not.toBe(STATS); // a copy: the page holds this object
  });

  it('setEnabled toggles live in both directions; off restores the plain frame and zeroes the handle', async () => {
    const r = rig();
    expect(await r.enable()).toBe(true);
    r.frame();
    // the sky pre-pass renders the host's private scene (not `scene`, so it reads 'empty' here), then the main pass: sky and ported hidden, nothing else visible
    expect(r.renders).toEqual(['empty', '0 meshes']);
    expect(r.inst.handle.stats.draws).toBe(41);
    r.renders.length = 0;
    expect(r.inst.setEnabled(false)).toBe(false);
    expect(r.host.worldDrawHook).toBeNull();
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.inst.handle.frameMs).toBe(0);
    expect(r.inst.handle.stats.draws).toBe(0);
    r.frame();
    expect(r.renders).toEqual(['plain']);
    expect(r.inst.setEnabled(true)).toBe(true);
    expect(r.host.worldDrawHook).not.toBeNull();
  });

  it('the legacyPrepass knob puts the old pre-pass back (the world scene rendered with everything else hidden), and clearing it returns to the private sky scene', async () => {
    const r = rig();
    await r.enable();
    r.inst.handle.knobs.legacyPrepass = true;
    r.frame();
    expect(r.renders).toEqual(['1 meshes', '0 meshes']); // pre-pass: only the sky visible in `scene`; main pass: neither sky nor ported
    r.renders.length = 0;
    r.inst.handle.knobs.legacyPrepass = false;
    r.frame();
    expect(r.renders).toEqual(['empty', '0 meshes']);
  });

  it('a toggle before the module loads is applied when it arrives', async () => {
    const r = rig();
    expect(r.inst.setEnabled(true)).toBe(false);
    await r.settle();
    expect(r.inst.handle.enabled).toBe(true);
  });

  it('an unhealthy acgl2 is logged once and the world is blank: the hook stays, so no frame is three\'s', async () => {
    const r = rig({ acgl2: fakeAcgl2({ health: { ok: false, reason: 'self-check: depth' } }) });
    expect(await r.enable()).toBe(false);
    expect(r.inst.setEnabled(true)).toBe(false);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('self-check: depth');
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.host.worldDrawHook).not.toBeNull();
    r.frame();
    expect(r.renders).not.toContain('plain');
    expect(r.a.calls).toContain('dispose');
    expect(r.inst.info().failure).toContain('self-check: depth');
  });

  it('a program link failure is the same: logged once, three stays', async () => {
    const r = rig({ acgl2: fakeAcgl2({ linkFail: 'land: link failed' }) });
    expect(await r.enable()).toBe(false);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('land: link failed');
  });

  it('a module that cannot load is logged once and leaves the switch off', async () => {
    const r = rig({ loadFails: true });
    await r.enable();
    await r.settle();
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.logs.length).toBeGreaterThanOrEqual(1);
    expect(r.logs[0]).toContain('chunk 404');
  });

  it('indoors / dungeon (outdoors() false): the WHOLE frame is three\'s plain pass and the handle reads zero for it', async () => {
    const r = rig();
    await r.enable();
    r.frame();
    expect(r.inst.handle.stats.draws).toBe(41);
    r.a.calls.length = 0; r.renders.length = 0;
    r.state.outdoors = false;
    r.frame();
    expect(r.renders).toEqual(['plain']);
    expect(r.a.calls).toEqual([]);
    expect(r.inst.handle.enabled).toBe(true); // the switch is still on
    expect(r.inst.handle.frameMs).toBe(0);
    expect(r.inst.handle.stats.draws).toBe(0);
    r.state.outdoors = true;
    r.frame();
    expect(r.inst.handle.stats.draws).toBe(41);
  });

  it('acgl2 throwing in drawOpaque (the not-implemented state of the core today): one log, the switch turns itself off, the frame is NOT redrawn by three', async () => {
    const r = rig({ acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await r.enable();
    r.frame();
    expect(r.renders).not.toContain('plain');
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('drawOpaque');
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.host.worldDrawHook).not.toBeNull();
    r.renders.length = 0;
    r.frame();
    expect(r.renders).not.toContain('plain');
    expect(r.logs).toHaveLength(1);
    expect(r.inst.setEnabled(true)).toBe(false); // a failed session does not retry on its own
  });

  it('acgl2 throwing in drawAlpha: three\'s main pass already drew, so it is NOT redrawn', async () => {
    const r = rig({ acgl2: fakeAcgl2({ throwIn: 'drawAlpha' }) });
    await r.enable();
    r.frame();
    expect(r.renders).not.toContain('plain');
    expect(r.inst.handle.enabled).toBe(false);
  });

  it('dispose removes the hook and the handle', async () => {
    const r = rig({ search: '?acgl2=1' });
    await r.settle();
    r.inst.dispose();
    expect(r.host.worldDrawHook).toBeNull();
    expect(r.bag.acgl2).toBeUndefined();
    expect(r.a.calls).toContain('dispose');
  });
});

describe('acgl2 world feed', () => {
  const collect = () => {
    const calls: string[] = [];
    const feed: Acgl2WorldFeed = {
      loadBlock: (id, o) => { calls.push(`load ${id.toString(16)} ${o}`); return true; },
      setObjectsLoaded: (id, on) => { calls.push(`objects ${id.toString(16)} ${on}`); },
      unloadBlock: (id) => { calls.push(`unload ${id.toString(16)}`); },
    };
    return { calls, feed };
  };

  it('replays the terrain loaded before acgl2 existed (with each block\'s object state) when it attaches, then forwards live', () => {
    const hub = new Acgl2FeedHub();
    const { calls, feed } = collect();
    hub.terrainLoaded(0xa9b4ffff); hub.terrainLoaded(0xa9b5ffff); hub.terrainUnloaded(0xa9b5ffff); hub.terrainLoaded(0xa9b6ffff);
    hub.objectsShown(0xa9b4ffff, true);
    hub.objectsShown(0xa9b5ffff, true); // its terrain is gone: remembered, never forwarded
    expect(hub.counts).toEqual({ landblocks: 2, objects: 1, refused: 0 });
    hub.attach(feed);
    expect(calls).toEqual(['load a9b4ffff true', 'load a9b6ffff false']);
    hub.objectsShown(0xa9b6ffff, true);
    hub.objectsShown(0xa9b4ffff, false);
    hub.terrainUnloaded(0xa9b4ffff);
    expect(calls.slice(2)).toEqual(['objects a9b6ffff true', 'objects a9b4ffff false', 'unload a9b4ffff']);
  });

  it('an objects signal that arrives before its terrain is applied with the terrain', () => {
    const hub = new Acgl2FeedHub();
    const { calls, feed } = collect();
    hub.attach(feed);
    hub.objectsShown(0x10ffff, true);
    expect(calls).toEqual([]);
    hub.terrainLoaded(0x10ffff);
    expect(calls).toEqual(['load 10ffff true']);
  });

  it('a feed that throws is reported and never reaches the caller; the hub still records; a replay throw does not stop the rest', () => {
    const errors: string[] = [];
    const hub = new Acgl2FeedHub((where) => { errors.push(where); });
    hub.terrainLoaded(1); hub.terrainLoaded(2);
    const seen: number[] = [];
    hub.attach({ loadBlock(id) { seen.push(id); throw new Error('x'); }, setObjectsLoaded() {}, unloadBlock() {} });
    expect(seen).toEqual([1, 2]);
    expect(errors).toEqual(['replay', 'replay']);
    expect(() => hub.terrainLoaded(3)).not.toThrow();
    expect(errors[2]).toBe('loadBlock');
    expect(hub.counts.landblocks).toBe(3);
  });

  it('the block key maps to the landblock file id', () => {
    expect(fileIdOfBlockKey((0xa9 << 8) | 0xb4)).toBe(0xa9b4ffff);
    expect(fileIdOfBlockKey(0)).toBe(0x0000ffff);
    expect(fileIdOfBlockKey(0xffff)).toBe(0xffffffff);
  });

  it('teeObjectsSignal runs the real pool first, tells the hub the file id and the on / off, and forwards visibility', () => {
    const log: string[] = [];
    const pool = {
      addBlock: (k: number, e: unknown[]) => { log.push(`pool add ${k} ${e.length}`); },
      removeBlock: (k: number) => { log.push(`pool remove ${k}`); },
      setVisible: (v: boolean) => { log.push(`pool visible ${v}`); },
    };
    const hub = new Acgl2FeedHub();
    hub.terrainLoaded(0xa9b4ffff);
    hub.attach({
      loadBlock() { return true; },
      setObjectsLoaded: (id, on) => { log.push(`feed objects ${id.toString(16)} ${on}`); },
      unloadBlock() {},
    });
    const tee = teeObjectsSignal(pool, hub);
    tee.addBlock((0xa9 << 8) | 0xb4, []);
    tee.removeBlock((0xa9 << 8) | 0xb4);
    tee.setVisible(false);
    expect(log).toEqual(['pool add 43444 0', 'feed objects a9b4ffff true', 'pool remove 43444', 'feed objects a9b4ffff false', 'pool visible false']);
  });

  it('a throwing real pool is not hidden by the tee and tells the hub nothing', () => {
    const hub = new Acgl2FeedHub();
    hub.terrainLoaded(0xa9b4ffff);
    const tee = teeObjectsSignal({ addBlock() { throw new Error('pool'); }, removeBlock() {}, setVisible() {} }, hub);
    expect(() => tee.addBlock((0xa9 << 8) | 0xb4, [])).toThrow('pool');
    expect(hub.counts.objects).toBe(0);
  });

  it('the terrain observer unloads before it loads, so a reloaded id ends loaded', () => {
    const hub = new Acgl2FeedHub();
    const { calls, feed } = collect();
    hub.attach(feed);
    landblockObserverFor(hub)([0x10, 0x20], [0x20, 0x30]);
    expect(calls).toEqual(['unload 20', 'unload 30', 'load 10 false', 'load 20 false']);
  });

  it('install attaches the dats once, turns profiling on, and replays the loaded blocks into the instance', async () => {
    const hub = new Acgl2FeedHub();
    hub.terrainLoaded(0xa9b4ffff);
    hub.terrainLoaded(0xa9b5ffff);
    hub.objectsShown(0xa9b4ffff, true);
    const r = rig({ hub });
    await r.enable();
    r.inst.setEnabled(false);
    r.inst.setEnabled(true);
    expect(r.a.calls.filter((c) => c === 'attachDats')).toHaveLength(1);
    expect(r.a.calls.indexOf('attachDats')).toBeGreaterThanOrEqual(0);
    expect(r.a.profile).toBe(true);
    expect(r.a.feedCalls).toEqual(['load a9b4ffff true', 'load a9b5ffff false']);
    expect(r.inst.info().worldFeed).toBe('attached');
    expect(r.inst.info().feed).toEqual({ landblocks: 2, objects: 1, refused: 0 });
    hub.objectsShown(0xa9b5ffff, true);
    hub.terrainUnloaded(0xa9b4ffff);
    expect(r.a.feedCalls.slice(2)).toEqual(['objects a9b5ffff true', 'unload a9b4ffff']);
  });

  it('no dats yet: logged once, the world is blank (the hook stays)', async () => {
    const r = rig({ dats: null });
    expect(await r.enable()).toBe(false);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('dats');
    expect(r.host.worldDrawHook).not.toBeNull();
    expect(r.a.calls).toContain('dispose');
  });

  it('attachDats throwing: logged once, disposed, the page stays on three', async () => {
    const r = rig({ acgl2: fakeAcgl2({ attachThrows: true }) });
    expect(await r.enable()).toBe(false);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('attachDats');
    expect(r.inst.info().worldFeed).toBe('none');
    expect(r.a.calls).toContain('dispose');
  });
});

describe('acgl2 camera mirror and context loss', () => {
  it('a camera without the CORE.18 mirror is drawn entirely by three (acgl2\'s winding assumes the mirror)', async () => {
    const r = rig({ search: '?acgl2=1', unmirrored: true });
    await r.settle();
    r.frame();
    expect(r.renders).toEqual(['plain']);
    expect(r.a.calls).not.toContain('begin');
    expect(r.inst.handle.stats.draws).toBe(0);
  });

  it('context lost: the frame is a clear (no three draw); restored: acgl2 rebuilds (restoreContext, finishPrograms) and draws again', async () => {
    const r = rig({ search: '?acgl2=1' });
    await r.settle();
    r.frame();
    expect(r.a.calls).toContain('begin');
    r.a.calls.length = 0; r.renders.length = 0;
    r.canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(r.inst.info().contextLost).toBe(true);
    r.frame();
    expect(r.renders).not.toContain('plain');
    expect(r.a.calls).not.toContain('begin');
    r.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(r.a.calls).toContain('restore');
    expect(r.inst.info().contextLost).toBe(false);
    r.renders.length = 0;
    r.frame();
    expect(r.a.calls).toContain('begin');
    expect(r.inst.handle.enabled).toBe(true);
  });

  it('a restore that throws: logged once, the switch is off, the world is a clear (the hook stays)', async () => {
    const r = rig({ search: '?acgl2=1', acgl2: fakeAcgl2({ restoreThrows: true }) });
    await r.settle();
    r.canvas.dispatchEvent(new Event('webglcontextlost'));
    r.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('restore');
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.host.worldDrawHook).not.toBeNull();
  });

  it('dispose removes the context listeners', async () => {
    const r = rig({ search: '?acgl2=1' });
    await r.settle();
    r.inst.dispose();
    r.a.calls.length = 0;
    r.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(r.a.calls).toEqual([]);
  });
});

describe('acgl2 host: world feed required, failure cleanup, handle exposure', () => {
  it('F1: an instance that draws but lacks the world-feed methods fails blank: no hide, not enabled, logged once', async () => {
    const a = fakeAcgl2();
    delete (a as Partial<Acgl2Instance>).loadBlock;
    delete (a as Partial<Acgl2Instance>).setObjectsLoaded;
    const r = rig({ acgl2: a });
    expect(await r.enable()).toBe(false);
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.host.worldDrawHook).not.toBeNull();
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('no world feed');
    r.frame();
    expect(r.renders).not.toContain('plain'); // no three frame in its place
    expect(r.land.visible).toBe(true); // nothing was hidden: acgl2 never drew
    expect(a.calls).not.toContain('begin');
    expect(a.calls).toContain('dispose');
  });

  it('F9: after a mid-frame throw the failed instance is detached from the feed and disposed', async () => {
    const r = rig({ acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await r.enable();
    expect(r.hub.attached).toBe(true);
    r.frame();
    expect(r.hub.attached).toBe(false);
    expect(r.a.calls).toContain('dispose');
    expect(r.inst.info().built).toBe(false);
    expect(r.inst.info().worldFeed).toBe('none');
    r.hub.terrainLoaded(0x1234ffff); // must not reach the dead instance
    expect(r.a.feedCalls.some((c) => c.includes('1234ffff'))).toBe(false);
  });

  it('F10: the handle is exposed again on the CURRENT debug bag when the switch is toggled (a later exposeDebugGlobal replaces __ac)', async () => {
    const r = rig();
    const fresh: Record<string, unknown> = {};
    r.bagRef.cur = fresh; // what `exposeDebugGlobal('__ac', {...})` does to the bag
    expect(fresh.acgl2).toBeUndefined();
    await r.enable();
    expect(fresh.acgl2).toBe(r.inst.handle);
    r.inst.dispose();
    expect(fresh.acgl2).toBeUndefined();
  });

  it('F6: the host frame hands the quiet setter to the frame, which restores every hide through it', async () => {
    const calls: string[] = [];
    const r = rig({ search: '?acgl2=1', setVisible: (o, v) => { calls.push(`${o === r.land ? 'land' : o === r.sky ? 'sky' : 'other'}:${v}`); o.visible = v; } });
    await r.settle();
    r.frame();
    expect(calls).toContain('land:true');
    expect(calls).toContain('sky:true');
    expect(r.land.visible).toBe(true);
  });
});

describe('acgl2 sky wiring through the install (roots.skyPivots, knobs.threeSky, FrameInput.sky)', () => {
  const SKY_CALLS = /^(begin|sky0|opaque|sky1|alpha)$/;
  it('with sky pivots from the roots acgl2 draws pass 0 before the opaque world and pass 1 before the alpha list, and gets the sky input', async () => {
    const r = rig({ search: '?acgl2=1', skyPivots: true });
    expect(await r.enable()).toBe(true);
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => SKY_CALLS.test(c))).toEqual(['begin', 'sky0', 'opaque', 'sky1', 'alpha']);
    expect(r.a.seenSky.at(-1)).toMatchObject({ dayGroup: 3, follow: false }) // what the rig's source returns; the host's own switch is tested in verify-acgl2-sky-host.ts;
  });

  it('knobs.threeSky hands the sky back to three: no sky pass, no sky input, the pivot stays in the pre-pass', async () => {
    const r = rig({ search: '?acgl2=1', skyPivots: true });
    await r.enable();
    r.inst.handle.knobs.threeSky = true;
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => SKY_CALLS.test(c))).toEqual(['begin', 'opaque', 'alpha']);
    expect(r.a.seenSky.at(-1)).toBeUndefined();
  });

  it('without sky pivots (an Enhanced sky layer is on) three draws the sky: no sky pass, no sky input', async () => {
    const r = rig({ search: '?acgl2=1' });
    await r.enable();
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => SKY_CALLS.test(c))).toEqual(['begin', 'opaque', 'alpha']);
    expect(r.a.seenSky.at(-1)).toBeUndefined();
  });
});

describe('acgl2 threeOff (M6 step 5): acgl2 draws the world frame alone', () => {
  const SKY_CALLS = /^(gl:clear|begin|sky0|opaque|sky1|alpha)$/;
  afterEach(() => { threeOffGate.active = null; });

  it.each([
    ['', true], ['?acgl2=1', true], ['?acgl2threeoff=', true], ['?acgl2threeoff=2', true], ['?acgl2threeoff=1', true], ['?acgl2=1&acgl2threeoff=TRUE', true],
    ['?acgl2threeoff=0', true], ['?acgl2threeoff=off', true], ['?acgl2=1&acgl2threeoff=no', true], // no spelling turns it off
  ])('%s -> knobs.threeOff %s (always on: the page handle has no off spelling)', (search, want) => { expect(createAcgl2Handle(search).knobs.threeOff).toBe(want); });

  it('the frame is clear, begin, sky pass 0, opaque, sky pass 1, alpha, with ZERO three render calls and no plain() hand-back', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPivots: true });
    expect(await r.enable()).toBe(true);
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => SKY_CALLS.test(c))).toEqual(['gl:clear', 'begin', 'sky0', 'opaque', 'sky1', 'alpha']);
    expect(r.renders).toEqual([]); // `renders` records every three render() and every plain() hand-back
    r.frame(); r.frame();
    expect(r.renders).toEqual([]);
    // The control: the same rig without the knob renders with three (the pre-pass, the main pass, the resolve) so the empty list above is a measurement, not a dead recorder.
    const ctl = rig({ search: '?acgl2=1', skyPivots: true });
    await ctl.enable();
    ctl.frame();
    expect(ctl.renders.length).toBeGreaterThan(0);
  });

  it('clears colour, depth and stencil of the canvas framebuffer to the fog colour (the bytes acgl2 blends toward), before acgl2 draws', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    r.host.scene.fog = new THREE.Fog(new THREE.Color().setRGB(0.5, 0.25, 0.75, THREE.SRGBColorSpace), 10, 100);
    await r.enable();
    r.glCalls.length = 0;
    r.frame();
    const clear = r.glCalls.find((c) => c.startsWith('clearColor '))!;
    const [cr, cg, cb, ca] = clear.slice('clearColor '.length).split(',').map(Number);
    expect([cr, cg, cb].map((v) => Math.round(v * 1000) / 1000)).toEqual([0.5, 0.25, 0.75]);
    expect(ca).toBe(1);
    expect(r.glCalls).toContain(`clear ${0x4000 | 0x100 | 0x400}`);
    expect(r.glCalls).toContain('disable ' + 0xc11); // no scissor can shrink the clear
    expect(r.glCalls.some((c) => c.startsWith('bindFramebuffer '))).toBe(true);
  });

  it('a frame acgl2 cannot draw is cleared to the same fog colour, and to the scene background (else black) where there is no fog', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.enable();
    r.state.outdoors = false;
    const clearOf = (): number[] => {
      r.glCalls.length = 0;
      r.frame();
      return r.glCalls.find((c) => c.startsWith('clearColor '))!.slice('clearColor '.length).split(',').map((v) => Math.round(Number(v) * 1000) / 1000);
    };
    expect(clearOf()).toEqual([0, 0, 0, 1]);
    r.host.scene.background = new THREE.Color().setRGB(0.1, 0.2, 0.3, THREE.SRGBColorSpace);
    expect(clearOf()).toEqual([0.1, 0.2, 0.3, 1]);
    r.host.scene.fog = new THREE.Fog(new THREE.Color().setRGB(0.5, 0.25, 0.75, THREE.SRGBColorSpace), 10, 100);
    expect(clearOf()).toEqual([0.5, 0.25, 0.75, 1]);
    expect(r.renders).toEqual([]);
  });

  it('keeps three\'s matrix walk: the scene and the camera are updated although three renders nothing', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.enable();
    r.land.position.set(5, 0, 0);
    r.host.camera.position.set(3, 4, 5);
    const camBefore = r.host.camera.matrixWorld.elements.slice();
    expect(r.land.matrixWorld.elements[12]).toBe(0);
    r.frame();
    expect(r.land.matrixWorld.elements[12]).toBe(5);
    expect(r.host.camera.matrixWorld.elements).not.toEqual(camBefore);
    expect(r.renders).toEqual([]);
    // A frame acgl2 cannot draw walks the matrices too (nothing else in it would: the FrameInput is not built there).
    r.state.outdoors = false;
    r.land.position.set(6, 0, 0);
    r.host.camera.position.set(8, 9, 10);
    const camMid = r.host.camera.matrixWorld.elements.slice();
    r.frame();
    expect(r.land.matrixWorld.elements[12]).toBe(6);
    expect(r.host.camera.matrixWorld.elements).not.toEqual(camMid);
    expect(r.renders).toEqual([]);
  });

  it('hides nothing from three: no hide list, the ported roots and the sky roots stay visible through the whole frame', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPivots: true });
    await r.enable();
    const seen: boolean[] = [];
    r.a.drawOpaque = () => { seen.push(r.land.visible, r.sky.visible); };
    r.frame();
    expect(seen).toEqual([true, true]);
    expect(r.land.visible && r.sky.visible).toBe(true);
  });

  it('clearTarget sets its own GL state: depth 1, stencil 0, rasterizer discard off, and the clear has no scissor', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.enable();
    r.glCalls.length = 0;
    r.frame();
    const at = (name: string): number => r.glCalls.findIndex((c) => c === name);
    expect(at('clearDepth 1')).toBeGreaterThanOrEqual(0);
    expect(at('clearStencil 0')).toBeGreaterThanOrEqual(0);
    expect(at('disable 35977')).toBeGreaterThanOrEqual(0);
    const clear = r.glCalls.findIndex((c) => c.startsWith('clear '));
    expect(at('disable 35977')).toBeLessThan(clear); // before the clear, or it would be dropped
    expect(at('clearDepth 1')).toBeLessThan(clear);
    expect(at('clearStencil 0')).toBeLessThan(clear);
  });

  it('the framebuffer is read back only for a render target: the canvas is framebuffer null without asking', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.enable();
    let reads = 0;
    const deps = { scene: r.host.scene, camera: r.host.camera, acgl2: null, sky: false, input: () => { throw new Error('no input without acgl2'); }, readFramebuffer: () => { reads++; return null; }, now: () => 0 };
    drawAcgl2FrameThreeOff({ ...deps, renderer: r.renderer as never });
    expect(reads).toBe(0);
    drawAcgl2FrameThreeOff({ ...deps, renderer: { ...r.renderer, getRenderTarget: () => ({ width: 8, height: 8, samples: 0 }) } as never });
    expect(reads).toBe(1);
  });

  it('stopAfter and gpuProbe reach the threeOff frame: the bisect ends after sky 0 / opaque / sky 1, and the probe wraps the passes', async () => {
    const run = async (stop: 'none' | 'sky' | 'opaque' | 'main', probe: 'none' | 'discard' = 'none') => {
      const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPivots: true });
      await r.enable();
      r.inst.handle.knobs.stopAfter = stop;
      r.inst.handle.knobs.gpuProbe = probe;
      r.a.calls.length = 0; r.glCalls.length = 0;
      r.frame();
      return { calls: r.a.calls.filter((c) => c !== 'invalidate' && !c.startsWith('focus ')), gl: r.glCalls.slice() };
    };
    expect((await run('none')).calls).toEqual(['gl:clear', 'begin', 'sky0', 'opaque', 'sky1', 'alpha']);
    expect((await run('sky')).calls).toEqual(['gl:clear', 'begin', 'sky0']);
    expect((await run('opaque')).calls).toEqual(['gl:clear', 'begin', 'sky0', 'opaque']);
    expect((await run('main')).calls).toEqual(['gl:clear', 'begin', 'sky0', 'opaque', 'sky1']);
    const enables = (gl: string[]) => gl.filter((c) => c.startsWith('enable ')).length; // the rig's GL has no constants, so the probe's enable is recorded by call, not by value
    expect(enables((await run('none', 'none')).gl)).toBe(0);
    expect(enables((await run('none', 'discard')).gl)).toBe(2); // the sky/opaque group and the alpha pass
  });

  it('a threeOff frame bumps the frame counter the black-frame watcher reads, drawn or cleared; a hidden / three frame does not', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.enable();
    const n0 = threeOffFrameCount();
    r.frame();
    expect(threeOffFrameCount()).toBe(n0 + 1);
    r.state.outdoors = false;
    r.frame();
    expect(threeOffFrameCount()).toBe(n0 + 2);
    const off = rig({ search: '?acgl2=1' });
    await off.enable();
    const n1 = threeOffFrameCount();
    off.frame();
    expect(threeOffFrameCount()).toBe(n1);
  });

  it('flipping knobs.threeOff live while enabled and back: three is handed nothing while on, every hidden root is visible, the batch is revealed again after, and the gate follows', async () => {
    let reveals = 0;
    const objects = { feed: { drewRoot: () => false, drawables: () => {} } as never, batchReveal: () => { reveals++; } };
    const r = rig({ search: '?acgl2=1', skyPivots: true, objects });
    await r.enable();
    r.frame();
    expect(r.renders.length).toBeGreaterThan(0); // three draws its part (the pre-pass and the main pass)
    expect(reveals).toBeGreaterThan(0);
    expect(r.land.visible && r.sky.visible).toBe(true);
    expect(threeOffOn()).toBe(false);
    const rendersOff = r.renders.length, revealsOff = reveals;
    r.inst.handle.knobs.threeOff = true;
    expect(threeOffOn()).toBe(true);
    r.frame(); r.frame();
    expect(r.renders.length).toBe(rendersOff); // no three render at all
    expect(reveals).toBe(revealsOff);
    expect(r.land.visible && r.sky.visible).toBe(true);
    r.inst.handle.knobs.threeOff = false;
    expect(threeOffOn()).toBe(false);
    r.frame();
    expect(r.renders.length).toBeGreaterThan(rendersOff);
    expect(reveals).toBeGreaterThan(revealsOff);
    expect(r.land.visible && r.sky.visible).toBe(true);
  });

  it('the object batch reveal (the detach bookkeeping) never runs in a threeOff frame; the control frame without the knob does call it', async () => {
    let reveals = 0;
    const objects = { feed: { drewRoot: () => false, drawables: () => {} } as never, batchReveal: () => { reveals++; } };
    const off = rig({ search: '?acgl2=1&acgl2threeoff=1', objects });
    await off.enable();
    reveals = 0;
    off.frame(); off.frame();
    expect(reveals).toBe(0);
    off.state.outdoors = false; // the cannot-draw branch (a clear) hands nothing back to three either
    off.frame();
    expect(reveals).toBe(0);
    const on = rig({ search: '?acgl2=1', objects });
    await on.enable();
    reveals = 0;
    on.frame(); on.frame();
    expect(reveals).toBeGreaterThan(0);
  });

  it('asks the sky gate as if every Enhanced layer were acgl2\'s (a layer acgl2 does not draw is absent, the sky objects stay), and draws the sky', async () => {
    const asked: Array<Readonly<SkyLayersPorted> | undefined> = [];
    const pivot = new THREE.Mesh();
    const mk = (search: string) => rig({ search, skyPivotsFn: (p) => { asked.push(p ? { ...p } : p); return [pivot]; } });
    const on = mk('?acgl2=1&acgl2threeoff=1');
    await on.enable();
    on.a.calls.length = 0;
    on.frame();
    expect(asked.at(-1)).toEqual({ sky: true, clouds: true, skydetail: true });
    expect(on.a.calls.filter((c) => /^sky[01]$/.test(c))).toEqual(['sky0', 'sky1']);
    const off = mk('?acgl2=1');
    await off.enable();
    off.frame();
    expect(asked.at(-1)).toEqual({ sky: false, clouds: false, skydetail: false });
  });

  it('the whole sky is acgl2\'s whatever the sky knobs say: the gradient and the three layer adopters get their targets under threeOff, and three\'s sky pre-pass does not run (M6 step 3)', async () => {
    const GRAD = { active: false } as unknown as SkyGradientTarget;
    const mk = () => {
      const seen = { grad: [] as Array<unknown>, cloud: [] as Array<unknown>, veil: [] as Array<unknown>, detail: [] as Array<unknown> };
      const mesh = new THREE.Mesh();
      const grad = { frame: (t: unknown) => { seen.grad.push(t); return t === null ? null : mesh; }, release: () => {} } as unknown as SkyGradientAdopter;
      const cloud = { frame: (t: unknown) => { seen.cloud.push(t); return t === null ? 'off' : 'taken'; }, release: () => {} } as unknown as SkyCloudAdopter;
      const veil = { frame: (t: unknown) => { seen.veil.push(t); return t === null ? 'off' : 'taken'; }, release: () => {} } as unknown as SkyVeilAdopter;
      const detail = { frame: (t: unknown) => { seen.detail.push(t); return t === null ? 'off' : 'taken'; }, release: () => {} } as unknown as SkyDetailAdopter;
      return { seen, grad, cloud, veil, detail };
    };
    const sky = { cloud: {}, veil: {}, detail: {}, setDisc: () => true };
    const OPT_OUT = '&acgl2sky=0&acgl2skyclouds=0&acgl2skydetail=0&acgl2skyveil=0';
    const build = (search: string, m: ReturnType<typeof mk>) => {
      const a = Object.assign(fakeAcgl2(), { skyGradient: GRAD, sky }) as ReturnType<typeof fakeAcgl2>;
      return rig({ search, skyPivots: true, skyThreeLeft: false, skyGradient: m.grad, skyClouds: m.cloud, skyVeil: m.veil, skyDetail: m.detail, acgl2: a });
    };
    const on = mk();
    const r = build('?acgl2=1&acgl2threeoff=1' + OPT_OUT, on);
    expect(r.inst.handle.knobs).toMatchObject({ sky: false, skyClouds: false, skyDetail: false, skyVeil: false }); // the opt-outs parsed: the forcing is the install's, not the parser's
    await r.enable();
    r.a.calls.length = 0;
    r.frame();
    expect(on.seen.grad).toEqual([GRAD]);
    expect(on.seen.cloud).toEqual([sky.cloud]);
    expect(on.seen.veil).toEqual([sky.veil]);
    expect(on.seen.detail).toEqual([sky]);
    expect(r.a.calls.filter((c) => /^sky[01]$/.test(c))).toEqual(['sky0', 'sky1']);
    expect(r.renders).toEqual([]); // three is never asked to render: no pre-pass, no main pass
    expect(r.preKids).toEqual([]);
    // The control: on three's frame the opt-outs are honoured (no layer taken, the gradient stays in three's pre-pass).
    const off = mk();
    const c = build('?acgl2=1' + OPT_OUT, off);
    await c.enable();
    c.frame();
    expect(off.seen.grad).toEqual([]);
    expect(off.seen.cloud).toEqual([]);
    expect(off.seen.veil).toEqual([]);
    expect(off.seen.detail).toEqual([]);
    expect(c.preKids.at(-1)).toBeGreaterThan(0); // three's pre-pass still holds the gradient
    // And the default hybrid frame (no sky knob at all) is acgl2's: the gradient taken, the pre-pass a bare clear.
    const dflt = mk();
    const d = build('?acgl2=1', dflt);
    await d.enable();
    d.frame();
    expect(dflt.seen.grad).toEqual([GRAD]);
    expect(dflt.seen.cloud).toEqual([sky.cloud]);
    expect(d.preKids.at(-1)).toBe(0);
  });

  it('the world markers are acgl2\'s whatever ?acgl2markers says, and nothing is left out of three\'s pass or kept between frames (three draws nothing)', async () => {
    const TARGET = {} as MarkerTarget;
    const mk = () => {
      const obj = new THREE.Mesh();
      const seen: Array<{ target: MarkerTarget | null; entry: number }> = [];
      // Like the real adopter: nothing is queued or handed over for a null target; `entry` is the length of the list it is given BEFORE it pushes.
      const ad = { frame: (t: MarkerTarget | null, out: unknown[]) => { seen.push({ target: t, entry: out.length }); if (t) out.push(obj); return t ? 1 : 0; }, release: () => {} } as unknown as MarkerAdopter;
      return { obj, seen, ad };
    };
    const off = mk();
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1&acgl2markers=0', skyPivots: true, markers: off.ad, acgl2: fakeAcgl2({ markers: TARGET }) });
    r.host.scene.add(off.obj);
    await r.enable();
    off.seen.length = 0;
    for (let i = 0; i < 6; i++) r.frame();
    expect(off.seen.map((s) => s.target)).toEqual(Array(6).fill(TARGET)); // forced on under threeOff
    expect(off.seen.map((s) => s.entry)).toEqual(Array(6).fill(0)); // a scratch list each frame: it never carries last frame's object (the main list would grow by one a frame)
    expect(off.obj.visible).toBe(true); // nothing is hidden: three draws nothing
    // The control: on three's frame the knob is honoured (null target, nothing hidden).
    const ctl = mk();
    const c = rig({ search: '?acgl2=1&acgl2markers=0', skyPivots: true, markers: ctl.ad, acgl2: fakeAcgl2({ markers: TARGET }) });
    c.host.scene.add(ctl.obj);
    await c.enable();
    ctl.seen.length = 0;
    c.frame();
    expect(ctl.seen.map((s) => s.target)).toEqual([null]);
    expect(c.renders[c.renders.length - 1]).toBe('1 meshes'); // three's main pass drew the object
  });

  it('an object the adopter hands over is left out of three\'s main pass and visible again after it; with the knob off it is drawn by three', async () => {
    const TARGET = {} as MarkerTarget;
    const obj = new THREE.Mesh();
    const ad = { frame: (t: MarkerTarget | null, out: unknown[]) => { if (t) out.push(obj); return t ? 1 : 0; }, release: () => {} } as unknown as MarkerAdopter;
    const r = rig({ search: '?acgl2=1', markers: ad, acgl2: fakeAcgl2({ markers: TARGET }) });
    r.host.scene.add(obj);
    await r.enable();
    r.frame();
    expect(r.renders[r.renders.length - 1]).toBe('0 meshes'); // the sky, the ported land and the marker are all out of three's pass
    expect(obj.visible).toBe(true); // restored after the call
    r.frame();
    expect(r.renders[r.renders.length - 1]).toBe('0 meshes'); // and again on the next frame (the list does not carry the object twice)
    r.inst.handle.knobs.markers = false;
    r.frame();
    expect(r.renders[r.renders.length - 1]).toBe('1 meshes'); // the knob off: nothing handed over, three draws it
    // A frame three draws alone (acgl2 switched off) draws it too.
    r.inst.handle.knobs.markers = true;
    r.inst.setEnabled(false);
    r.frame();
    expect(r.renders[r.renders.length - 1]).toBe('plain');
    expect(obj.visible).toBe(true);
  });

  it('an adopter refusing a layer does not take the sky back: the layer is absent, the sky passes still run', async () => {
    const veil: SkyVeilAdopter = { frame: () => 'refused', release: () => {} } as unknown as SkyVeilAdopter;
    const mkRig = (search: string) => rig({
      search, skyPivots: true, skyVeil: veil,
      acgl2: Object.assign(fakeAcgl2(), { sky: { veil: {} as SkyVeilTarget } }) as ReturnType<typeof fakeAcgl2>,
    });
    const r = mkRig('?acgl2=1&acgl2threeoff=1&acgl2skyveil=1');
    await r.enable();
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => /^sky[01]$/.test(c))).toEqual(['sky0', 'sky1']);
    expect(r.renders).toEqual([]);
    // The control: without threeOff a refusal hands the whole sky back to three (no sky pass).
    const ctl = mkRig('?acgl2=1&acgl2skyveil=1');
    await ctl.enable();
    ctl.a.calls.length = 0;
    ctl.frame();
    expect(ctl.a.calls.filter((c) => /^sky[01]$/.test(c))).toEqual([]);
  });

  it.each([
    ['not outdoors and no cell feed', (r: ReturnType<typeof rig>) => { r.state.outdoors = false; }],
    ['a lost context', (r: ReturnType<typeof rig>) => { r.canvas.dispatchEvent(new Event('webglcontextlost')); }],
  ])('%s: a cleared frame, acgl2 draws nothing, three is never asked (no render, no plain)', async (_name, arrange) => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPivots: true });
    await r.enable();
    arrange(r);
    r.a.calls.length = 0;
    r.glCalls.length = 0;
    r.frame();
    expect(r.renders).toEqual([]);
    expect(r.a.calls.filter((c) => /^(begin|sky0|opaque|sky1|alpha)$/.test(c))).toEqual([]);
    expect(r.glCalls.some((c) => c.startsWith('clear '))).toBe(true);
  });

  it('an unmirrored camera is a cleared frame too, and the hook is in before the module arrives (the frames meanwhile are clears, not three draws)', async () => {
    const un = rig({ search: '?acgl2=1&acgl2threeoff=1', unmirrored: true });
    await un.enable();
    un.frame();
    expect(un.renders).toEqual([]);
    const early = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    expect(early.host.worldDrawHook).not.toBeNull(); // the module has not loaded: nothing is built yet
    expect(early.inst.handle.enabled).toBe(false);
    early.frame();
    expect(early.renders).toEqual([]);
    expect(early.glCalls.some((c) => c.startsWith('clear '))).toBe(true);
    await early.settle();
    expect(early.inst.handle.enabled).toBe(true);
  });

  it('acgl2 throwing in drawOpaque: one log, the switch turns itself off, the frame is cleared again, three is NOT asked to redraw it, and every later frame is a clear', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await r.enable();
    r.glCalls.length = 0;
    r.frame();
    expect(r.logs.filter((l) => l.includes('every frame is now a clear')).length).toBe(1);
    expect(r.logs.filter((l) => l.includes('staying on three.js')).length).toBe(0); // under the knob three is not what stays
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.renders).toEqual([]);
    expect(r.glCalls.filter((c) => c.startsWith('clear ')).length).toBe(2); // the frame's own clear and the one after the throw
    expect(r.host.worldDrawHook).not.toBeNull(); // kept: dropping it would hand every frame to three
    r.glCalls.length = 0;
    r.frame();
    expect(r.renders).toEqual([]);
    expect(r.glCalls.filter((c) => c.startsWith('clear ')).length).toBe(1);
    // The same failure in a test rig that started three in the frame (the install-test seam, no page can ask for it) is blank too: there is no fallback to three.
    const ctl = rig({ search: '?acgl2=1', acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await ctl.enable();
    ctl.frame();
    expect(ctl.host.worldDrawHook).not.toBeNull();
    expect(ctl.renders).not.toContain('plain');
  });

  it('turning the switch off returns to three exactly (the hook goes, the gate reads off); dispose clears the gate', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.enable();
    expect(threeOffOn()).toBe(true);
    r.inst.setEnabled(false);
    expect(threeOffOn()).toBe(false);
    expect(r.host.worldDrawHook).toBeNull();
    r.frame();
    expect(r.renders).toEqual(['plain']);
    r.inst.setEnabled(true);
    expect(threeOffOn()).toBe(true);
    r.inst.dispose();
    expect(threeOffGate.active).toBeNull();
    // The knob alone is not the gate: an installation without it never turns it on.
    const plain = rig({ search: '?acgl2=1' });
    await plain.enable();
    expect(threeOffOn()).toBe(false);
  });

  it('the overlay hook runs once per frame after the alpha pass; a throw is logged and costs the overlay only', async () => {
    const seen: string[] = [];
    let boom = false;
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', overlay: (f) => { seen.push(`overlay ${r.a.calls.at(-1)} ${f.target.width}x${f.target.height}`); if (boom) throw new Error('overlay broke'); } });
    await r.enable();
    r.frame();
    expect(seen).toEqual(['overlay alpha 100x50']);
    boom = true;
    r.frame();
    expect(seen.length).toBe(2);
    expect(r.logs.some((l) => l.includes('overlay threw'))).toBe(true);
    expect(r.inst.handle.enabled).toBe(true);
    expect(r.renders).toEqual([]);
  });
});

describe('createAcgl2Roots (the main.ts hide-list wiring)', () => {
  const mk = (name: string): THREE.Object3D => { const o = new THREE.Object3D(); o.name = name; return o; };
  it('sky = the retail sky roots plus the Veil, in that order; the optional ones are skipped when absent', () => {
    let veil: THREE.Object3D | null = mk('veil');
    let group: THREE.Object3D | null = mk('group');
    const roots = createAcgl2Roots({
      skyObject: () => mk('sky'), skyObjectsGroup: () => group, veil: () => veil,
      appendTerrainMeshes: () => {}, buildingMeshes: () => [], portedMeshes: () => [],
    });
    expect(roots.sky().map((o) => o.name)).toEqual(['sky', 'group', 'veil']);
    group = null; veil = null;
    expect(roots.sky().map((o) => o.name)).toEqual(['sky']);
  });

  it('ported = terrain pool meshes, then pooled buildings, then the tracked scenery / statics / punch roots, with no stale entries', () => {
    const terrain = [mk('t1'), mk('t2')];
    const buildings = new Set([mk('b1')]);
    const tracked = new Set([mk('s1'), mk('punch')]);
    const roots = createAcgl2Roots({
      skyObject: () => mk('sky'), skyObjectsGroup: () => null, veil: () => null,
      appendTerrainMeshes: (out) => { for (const m of terrain) out.push(m); },
      buildingMeshes: () => buildings, portedMeshes: () => tracked,
    });
    expect(roots.ported().map((o) => o.name)).toEqual(['t1', 't2', 'b1', 's1', 'punch']);
    terrain.pop(); tracked.clear();
    const again = roots.ported();
    expect(again.map((o) => o.name)).toEqual(['t1', 'b1']);
    expect(roots.ported()).toBe(again); // the same array, reused
  });
});

describe('acgl2 host: capacity refusals, focus, stats', () => {
  it('a refused loadBlock is recorded (counts.refused), retried on the next signal for the block, and cleared when it loads or unloads', () => {
    const hub = new Acgl2FeedHub();
    const refuse = new Set<number>([0x10ffff]);
    const calls: string[] = [];
    hub.attach({
      loadBlock: (id, o) => { calls.push(`load ${id.toString(16)} ${o}`); return !refuse.has(id); },
      setObjectsLoaded: (id, on) => { calls.push(`objects ${id.toString(16)} ${on}`); },
      unloadBlock: (id) => { calls.push(`unload ${id.toString(16)}`); },
    });
    hub.terrainLoaded(0x10ffff); hub.terrainLoaded(0x20ffff);
    expect(hub.counts.refused).toBe(1);
    refuse.clear(); // room again (a farther block unloaded)
    hub.objectsShown(0x10ffff, true); // the objects signal for a refused block re-requests it, with its objects, rather than a bare setObjectsLoaded
    expect(calls.slice(2)).toEqual(['load 10ffff true']);
    expect(hub.counts.refused).toBe(0);
    hub.objectsShown(0x20ffff, true);
    expect(calls[calls.length - 1]).toBe('objects 20ffff true');
    refuse.add(0x30ffff);
    hub.terrainLoaded(0x30ffff);
    expect(hub.counts.refused).toBe(1);
    hub.terrainUnloaded(0x30ffff);
    expect(hub.counts.refused).toBe(0);
  });

  it('install replays into a full world: refused blocks show in info().feed.refused', async () => {
    const hub = new Acgl2FeedHub();
    hub.terrainLoaded(0xa9b4ffff); hub.terrainLoaded(0xa9b5ffff);
    const r = rig({ hub, acgl2: fakeAcgl2({ refuse: [0xa9b5ffff] }) });
    await r.enable();
    expect(r.inst.info().feed.refused).toBe(1);
  });

  it('the world is focused on the camera\'s landblock, once per change', async () => {
    const r = rig({ search: '?acgl2=1' });
    await r.settle();
    r.frame();
    const focuses = () => r.a.calls.filter((c) => c.startsWith('focus'));
    expect(focuses()).toHaveLength(1);
    r.frame();
    expect(focuses()).toHaveLength(1); // unchanged: not repeated
    // camera at world x = 0xa9 * 192 + 10, z = 0xb4 * 192 + 5 (renderer space: x = east, z = AC y)
    r.host.camera.position.set(0xa9 * 192 + 10, 50, 0xb4 * 192 + 5);
    r.host.camera.updateMatrixWorld();
    r.frame();
    expect(focuses().pop()).toBe('focus a9b4ffff');
    expect(focuses()).toHaveLength(2);
  });

  it('the block-capacity counters reach __ac.acgl2.stats with the existing names untouched', async () => {
    const r = rig({ search: '?acgl2=1' });
    await r.settle();
    r.frame();
    expect(r.inst.handle.stats).toMatchObject({ draws: 41, glCalls: 101, blocksLoaded: 25, blocksCapacity: 2688, blocksRefused: 2, blocksEvicted: 1 });
    r.inst.setEnabled(false);
    expect(r.inst.handle.stats.blocksCapacity).toBe(0);
  });
});

describe('acgl2 creature views on the installation (A4.8c.2)', () => {
  it('open is null until the switch is wanted and the instance is built, and while the instance has no viewports', async () => {
    const r = rig({ acgl2: fakeAcgl2({ viewports: true }) });
    expect(r.inst.creatureViews.open('paperdoll')).toBeNull(); // switch off, nothing built
    await r.enable();
    expect(r.inst.creatureViews.open('paperdoll')).not.toBeNull();
    const bare = rig();
    await bare.enable();
    expect(bare.inst.creatureViews.open('paperdoll')).toBeNull(); // an instance with no viewports: three keeps every view
  });

  it('the views knob is read from ?acgl2views= and is on the handle', async () => {
    const r = rig({ search: '?acgl2views=chargen', acgl2: fakeAcgl2({ viewports: true }) });
    expect(r.inst.handle.knobs.views).toEqual({ paperdoll: false, examine: false, chargen: true, barber: false });
    await r.enable();
    expect(r.inst.creatureViews.open('paperdoll')).toBeNull();
    expect(r.inst.creatureViews.open('chargen')).not.toBeNull();
    r.inst.handle.knobs.views.paperdoll = true; // the live knob
    expect(r.inst.creatureViews.open('paperdoll')).not.toBeNull();
  });

  it('turning the switch off gives every open view back (its figure holds band rows the world feed shares), and open is null after', async () => {
    const r = rig({ acgl2: fakeAcgl2({ viewports: true }) });
    await r.enable();
    r.inst.creatureViews.open('examine')!.setFigure({ setupId: 1 });
    r.a.calls.length = 0;
    r.inst.setEnabled(false);
    expect(r.a.calls).toContain('viewport dispose');
    expect(r.inst.creatureViews.open('examine')).toBeNull();
  });

  it('a failed acgl2 (a throw in the frame) closes the views without calling the dead instance\'s viewports', async () => {
    const a = fakeAcgl2({ viewports: true, throwIn: 'drawOpaque' });
    const r = rig({ acgl2: a });
    await r.enable();
    const view = r.inst.creatureViews.open('paperdoll')!;
    view.setFigure({ setupId: 1 });
    r.frame(); // the throw: fail() disposes the instance
    expect(r.inst.info().failure).not.toBeNull();
    expect(a.calls.filter((c) => c === 'viewport dispose')).toHaveLength(0);
    expect(view.draw({ width: 8, height: 8, getContext: () => null } as unknown as HTMLCanvasElement)).toBe(false);
    expect(r.inst.creatureViews.open('paperdoll')).toBeNull();
  });

  it('the world frame is not required: a view opens with acgl2 wanted and built even when the frame is three\'s (indoors)', async () => {
    const r = rig({ acgl2: fakeAcgl2({ viewports: true }), outdoors: false });
    await r.enable();
    expect(r.inst.creatureViews.open('chargen')).not.toBeNull();
  });
});

describe('acgl2 world particles on the installation: every frame three draws alone gives the emitters back (A4.4c)', () => {
  const MGR: WorldParticleManager = { adopt: () => 1, setAdoptedDrawn: () => true, destroy: () => true };
  /** A recording stand-in for the adopter: what the install tells it, in order. */
  function adopterLog(opts: { frameThrows?: boolean } = {}) {
    const events: string[] = [];
    const ad = {
      frame: (m: WorldParticleManager | null) => { events.push(m === null ? 'frame null' : 'frame mgr'); if (opts.frameThrows) throw new Error('adopter broke'); },
      release: () => { events.push('release'); },
      adoptedCount: 0,
    } as unknown as WorldParticleAdopter;
    return { ad, events };
  }
  const last = (events: string[]): string => events[events.length - 1];

  it('an acgl2 frame hands the adopter the manager; a frame with the knob off hands it null and the adopter releases', async () => {
    const { ad, events } = adopterLog();
    const r = rig({ worldParticles: ad, acgl2: fakeAcgl2({ particles: MGR }) });
    await r.enable();
    r.frame();
    expect(events).toEqual(['frame mgr']);
    r.inst.handle.knobs.particles = false;
    r.frame();
    expect(last(events)).toBe('frame null'); // `frame(null)` is the adopter's release: the real adopter hands every system back
  });

  it('enabled off (setEnabled false) releases', async () => {
    const { ad, events } = adopterLog();
    const r = rig({ worldParticles: ad, acgl2: fakeAcgl2({ particles: MGR }) });
    await r.enable();
    r.frame();
    events.length = 0;
    r.inst.setEnabled(false);
    expect(events).toContain('release');
  });

  it('a context loss releases on the next frame three draws alone, and a frame after the restore adopts again', async () => {
    const { ad, events } = adopterLog();
    const r = rig({ search: '?acgl2=1', worldParticles: ad, acgl2: fakeAcgl2({ particles: MGR }) });
    await r.settle();
    r.frame();
    events.length = 0;
    r.canvas.dispatchEvent(new Event('webglcontextlost'));
    r.frame();
    expect(events).toEqual(['release']);
    r.canvas.dispatchEvent(new Event('webglcontextrestored'));
    r.frame();
    expect(last(events)).toBe('frame mgr');
  });

  it('indoors with no cell feed (outdoors() false): the plain frame releases; back outdoors it adopts again', async () => {
    const { ad, events } = adopterLog();
    const r = rig({ worldParticles: ad, acgl2: fakeAcgl2({ particles: MGR }) });
    await r.enable();
    r.frame();
    events.length = 0;
    r.state.outdoors = false;
    r.frame();
    expect(events).toEqual(['release']);
    r.state.outdoors = true;
    r.frame();
    expect(last(events)).toBe('frame mgr');
  });

  it('a camera without the mirror (three draws the whole frame) releases', async () => {
    const { ad, events } = adopterLog();
    const r = rig({ search: '?acgl2=1', unmirrored: true, worldParticles: ad, acgl2: fakeAcgl2({ particles: MGR }) });
    await r.settle();
    r.frame();
    expect(events).toEqual(['release']);
  });

  it('an adopter that throws is logged and released; the frame still draws, and the next frame tries again', async () => {
    const { ad, events } = adopterLog({ frameThrows: true });
    const r = rig({ worldParticles: ad, acgl2: fakeAcgl2({ particles: MGR }) });
    await r.enable();
    r.frame();
    expect(events).toEqual(['frame mgr', 'release']);
    expect(r.logs.some((l) => l.includes('world particles threw'))).toBe(true);
    expect(r.a.calls).toContain('opaque');
    expect(r.inst.handle.enabled).toBe(true);
    r.frame();
    expect(events.slice(2)).toEqual(['frame mgr', 'release']);
  });

  it('a frame acgl2 itself throws in (the switch turns itself off) releases, so three draws every emitter again', async () => {
    const { ad, events } = adopterLog();
    const r = rig({ worldParticles: ad, acgl2: fakeAcgl2({ throwIn: 'drawOpaque', particles: MGR }) });
    await r.enable();
    r.frame();
    expect(r.inst.handle.enabled).toBe(false);
    expect(last(events)).toBe('release');
  });
});

describe('acgl2 horizon ring on the installation: acgl2 draws it while it draws the frame, three on every other frame (M6)', () => {
  const TARGET = { active: false } as unknown as HorizonRingTarget;
  /** A recording stand-in for the adopter; `root` is what it tells the install to leave out of three's main pass. */
  function adopterLog(root: THREE.Object3D | null, opts: { frameThrows?: boolean } = {}) {
    const events: string[] = [];
    const ad = {
      frame: (t: HorizonRingTarget | null) => { events.push(t === null ? 'frame null' : 'frame target'); if (opts.frameThrows) throw new Error('horizon adopter broke'); return t === null ? null : root; },
      release: () => { events.push('release'); },
    } as unknown as HorizonAdopter;
    return { ad, events };
  }

  it('hands the adopter the instance ring; the knob off hands it null; the root it returns is hidden from three\'s main pass only', async () => {
    const ring = new THREE.Mesh(); ring.name = 'ring';
    const { ad, events } = adopterLog(ring);
    const r = rig({ horizon: ad, acgl2: fakeAcgl2({ horizon: TARGET }) });
    r.host.scene.add(ring);
    await r.enable();
    r.frame();
    expect(events).toEqual(['frame target']);
    expect(r.renders[r.renders.length - 1]).toBe('0 meshes'); // three's main pass left the ring out (and the sky, and the ported land)
    expect(ring.visible).toBe(true); // restored after the call
    r.inst.handle.knobs.horizon = false;
    r.frame();
    expect(events[events.length - 1]).toBe('frame null');
  });

  it('a frame three draws alone (acgl2 switched off) releases the ring; an adopter that throws is logged and released, the frame still draws', async () => {
    const { ad, events } = adopterLog(null);
    const r = rig({ horizon: ad, acgl2: fakeAcgl2({ horizon: TARGET }) });
    await r.enable();
    r.frame();
    events.length = 0;
    r.inst.setEnabled(false);
    expect(events).toContain('release');
    const t = adopterLog(null, { frameThrows: true });
    const r2 = rig({ horizon: t.ad, acgl2: fakeAcgl2({ horizon: TARGET }) });
    await r2.enable();
    r2.frame();
    expect(t.events).toEqual(['frame target', 'release']);
    expect(r2.logs.some((l) => l.includes('horizon ring threw'))).toBe(true);
    expect(r2.inst.handle.enabled).toBe(true);
  });
});

describe('acgl2 sky takeover on the installation: the gradient is acgl2\'s and the pre-pass a bare clear only while acgl2 draws the sky objects and three holds nothing else (M6)', () => {
  const TARGET = { active: false } as unknown as SkyGradientTarget;
  function gradLog(opts: { frameThrows?: boolean } = {}) {
    const events: string[] = [];
    const mesh = new THREE.Mesh();
    const ad = {
      frame: (t: SkyGradientTarget | null) => { events.push(t === null ? 'frame null' : 'frame target'); if (opts.frameThrows) throw new Error('gradient adopter broke'); return t === null ? null : mesh; },
      release: () => { events.push('release'); },
    } as unknown as SkyGradientAdopter;
    return { ad, events };
  }

  it('takes the gradient and renders the pre-pass with no children while the sky objects are acgl2\'s and nothing else is three\'s', async () => {
    const { ad, events } = gradLog();
    const r = rig({ skyGradient: ad, skyPivots: true, skyThreeLeft: false, acgl2: fakeAcgl2() });
    (r.a as unknown as { skyGradient: SkyGradientTarget }).skyGradient = TARGET;
    await r.enable();
    expect(r.inst.handle.knobs.sky).toBe(true); // the default: no knob set here
    r.frame();
    expect(events).toEqual(['frame target']);
    expect(r.preKids[r.preKids.length - 1]).toBe(0);
  });

  it('keeps three\'s pre-pass (and the gradient on three, the adopter never called) for the knob off, a three emitter or Veil left, an unknown roots answer, and Enhanced layers (no sky pivots)', async () => {
    const cases: Array<{ name: string; opts: Parameters<typeof rig>[0]; knobOff?: boolean }> = [
      { name: 'knob off (?acgl2sky=0)', opts: { skyPivots: true, skyThreeLeft: false }, knobOff: true },
      { name: 'three left', opts: { skyPivots: true, skyThreeLeft: true } },
      { name: 'unknown', opts: { skyPivots: true } },
      { name: 'enhanced layers', opts: { skyThreeLeft: false } },
    ];
    for (const c of cases) {
      const { ad, events } = gradLog();
      const r = rig({ ...c.opts, skyGradient: ad, acgl2: fakeAcgl2() });
      (r.a as unknown as { skyGradient: SkyGradientTarget }).skyGradient = TARGET;
      await r.enable();
      r.inst.handle.knobs.sky = c.knobOff !== true;
      r.frame();
      expect(events, c.name).toEqual([]); // nothing was adopted and the knob or the frame says no: the adopter is not even called (F3)
      expect(r.a.skyGradient, c.name).toBe(TARGET);
      expect(TARGET.active, c.name).toBe(false);
      expect(r.preKids[r.preKids.length - 1], c.name).toBeGreaterThan(0);
    }
  });

  it('a frame three draws alone releases the gradient, and an adopter that throws is logged and released with the pre-pass kept', async () => {
    const { ad, events } = gradLog();
    const r = rig({ skyGradient: ad, skyPivots: true, skyThreeLeft: false, acgl2: fakeAcgl2() });
    await r.enable();
    r.frame();
    events.length = 0;
    r.inst.setEnabled(false);
    expect(events).toContain('release');
    const t = gradLog({ frameThrows: true });
    const r2 = rig({ skyGradient: t.ad, skyPivots: true, skyThreeLeft: false, acgl2: fakeAcgl2() });
    (r2.a as unknown as { skyGradient: SkyGradientTarget }).skyGradient = TARGET;
    await r2.enable();
    r2.inst.handle.knobs.sky = true;
    r2.frame();
    expect(t.events).toEqual(['frame target', 'release']);
    expect(r2.logs.some((l) => l.includes('sky gradient threw'))).toBe(true);
    expect(r2.preKids[r2.preKids.length - 1]).toBeGreaterThan(0);
    expect(r2.inst.handle.enabled).toBe(true);
  });

  it('legacyPrepass with the knob on never takes the gradient (it would draw twice): the adopter gets nothing, the pre-pass keeps its roots, the target stays inactive (F1)', async () => {
    const { ad, events } = gradLog();
    const r = rig({ skyGradient: ad, skyPivots: true, skyThreeLeft: false, acgl2: fakeAcgl2() });
    (r.a as unknown as { skyGradient: SkyGradientTarget }).skyGradient = TARGET;
    TARGET.active = false;
    await r.enable();
    r.inst.handle.knobs.sky = true;
    r.inst.handle.knobs.legacyPrepass = true;
    r.frame();
    expect(events).toEqual([]);
    expect(TARGET.active).toBe(false);
    expect(r.preKids.length).toBe(0); // the legacy pre-pass renders the world scene itself, not the private sky scene (so no takeover, no private bare clear)
    r.inst.handle.knobs.legacyPrepass = false;
    r.frame();
    expect(events).toEqual(['frame target']);
    expect(r.preKids[r.preKids.length - 1]).toBe(0); // and the takeover is back with the legacy knob off
  });

  it('knob off with nothing adopted costs no adopter call per frame; a knob flipped off mid-session hands the gradient back once, then stops calling (F3)', async () => {
    const { ad, events } = gradLog();
    const r = rig({ skyGradient: ad, skyPivots: true, skyThreeLeft: false, acgl2: fakeAcgl2() });
    (r.a as unknown as { skyGradient: SkyGradientTarget }).skyGradient = TARGET;
    await r.enable();
    r.inst.handle.knobs.sky = false; // the opt-out (?acgl2sky=0); the default is on
    for (let i = 0; i < 3; i++) r.frame();
    expect(events).toEqual([]);
    r.inst.handle.knobs.sky = true;
    r.frame();
    expect(events).toEqual(['frame target']);
    r.inst.handle.knobs.sky = false;
    r.frame(); r.frame(); r.frame();
    expect(events).toEqual(['frame target', 'frame null']);
  });

  it('a mid-session Classic to High change (the Enhanced layers come on, so there are no sky pivots) hands the gradient back and puts three\'s pre-pass back (F4)', async () => {
    const { ad, events } = gradLog();
    let classic = true;
    const pivot = new THREE.Mesh();
    const r = rig({ skyGradient: ad, skyPivotsFn: () => (classic ? [pivot] : null), skyThreeLeft: false, acgl2: fakeAcgl2() });
    (r.a as unknown as { skyGradient: SkyGradientTarget }).skyGradient = TARGET;
    await r.enable();
    r.inst.handle.knobs.sky = true;
    r.frame();
    expect(events).toEqual(['frame target']);
    expect(r.preKids[r.preKids.length - 1]).toBe(0);
    classic = false; // gfx preset High: skyDrawnByAcgl2 is false
    r.frame();
    expect(events).toEqual(['frame target', 'frame null']);
    expect(r.preKids[r.preKids.length - 1]).toBeGreaterThan(0);
    r.frame();
    expect(events.length).toBe(2);
    classic = true; // and back to Classic: the takeover resumes
    r.frame();
    expect(events[events.length - 1]).toBe('frame target');
    expect(r.preKids[r.preKids.length - 1]).toBe(0);
  });
});

describe('acgl2 cloud detail on the installation: the `clouds` layer is acgl2\'s only behind its knob, and a layer acgl2 cannot mirror hands the whole sky back (M6)', () => {
  const TARGET = { active: false } as unknown as SkyCloudTarget;
  function cloudLog(verdict: () => SkyCloudVerdict, opts: { throws?: boolean } = {}) {
    const events: string[] = [];
    const ad = {
      frame: (t: SkyCloudTarget | null) => { events.push(t === null ? 'frame null' : 'frame target'); if (opts.throws) throw new Error('cloud adopter broke'); return t === null ? 'off' : verdict(); },
      release: () => { events.push('release'); },
    } as unknown as SkyCloudAdopter;
    return { ad, events };
  }
  /** The roots answer High has: the sky belongs to acgl2 only when the clouds layer is the one layer on and acgl2 draws it (a stand-in for skyDrawnByAcgl2 with {clouds: true}). */
  const cloudsOnly = (pivot: THREE.Object3D, seen: Array<SkyLayersPorted>) => (p?: SkyLayersPorted) => { seen.push({ ...p! }); return p?.clouds ? [pivot] : null; };
  const SKY = /^(begin|sky0|opaque|sky1|alpha)$/;

  it('the knob off (?acgl2skyclouds=0): the ported layers say clouds false, three draws the sky, the adopter is never called', async () => {
    const { ad, events } = cloudLog(() => 'taken');
    const seen: SkyLayersPorted[] = [];
    const r = rig({ search: '?acgl2=1&acgl2skyclouds=0', skyClouds: ad, skyPivotsFn: cloudsOnly(new THREE.Mesh(), seen), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: { cloud: SkyCloudTarget } }).sky = { cloud: TARGET };
    await r.enable();
    r.frame();
    expect(seen.at(-1)).toEqual({ sky: false, clouds: false, skydetail: false });
    expect(events).toEqual([]);
    expect(r.a.seenSky.at(-1)).toBeUndefined();
  });

  it('the knob default (on, nothing set): the clouds layer is ported, the adopter takes the target, acgl2 draws the sky', async () => {
    const { ad, events } = cloudLog(() => 'taken');
    const seen: SkyLayersPorted[] = [];
    const r = rig({ skyClouds: ad, skyPivotsFn: cloudsOnly(new THREE.Mesh(), seen), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: { cloud: SkyCloudTarget } }).sky = { cloud: TARGET };
    await r.enable();
    expect(r.inst.handle.knobs.skyClouds).toBe(true); // the default: no knob set here
    r.a.calls.length = 0;
    r.frame();
    expect(seen.at(-1)).toEqual({ sky: false, clouds: true, skydetail: false });
    expect(events).toEqual(['frame target']);
    expect(r.a.calls.filter((c) => SKY.test(c))).toEqual(['begin', 'sky0', 'opaque', 'sky1', 'alpha']);
  });

  it('a refused layer hands the whole sky back for that frame (no sky input, no sky pass), and the next frame the adopter takes again', async () => {
    let v: SkyCloudVerdict = 'refused';
    const { ad, events } = cloudLog(() => v);
    const r = rig({ skyClouds: ad, skyPivotsFn: cloudsOnly(new THREE.Mesh(), []), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: { cloud: SkyCloudTarget } }).sky = { cloud: TARGET };
    await r.enable();
    r.inst.handle.knobs.skyClouds = true;
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => SKY.test(c))).toEqual(['begin', 'opaque', 'alpha']);
    expect(r.a.seenSky.at(-1)).toBeUndefined();
    v = 'taken';
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => SKY.test(c))).toContain('sky0');
    expect(events).toEqual(['frame target', 'frame target']);
  });

  it('turning the knob off after a take hands the detail back once; an adopter that throws is logged and the sky goes to three', async () => {
    const { ad, events } = cloudLog(() => 'taken');
    const r = rig({ skyClouds: ad, skyPivotsFn: cloudsOnly(new THREE.Mesh(), []), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: { cloud: SkyCloudTarget } }).sky = { cloud: TARGET };
    await r.enable();
    r.inst.handle.knobs.skyClouds = true;
    r.frame();
    r.inst.handle.knobs.skyClouds = false;
    r.frame(); r.frame();
    expect(events).toEqual(['frame target', 'frame null']);
    const t2 = cloudLog(() => 'taken', { throws: true });
    const r2 = rig({ skyClouds: t2.ad, skyPivotsFn: cloudsOnly(new THREE.Mesh(), []), acgl2: fakeAcgl2() });
    (r2.a as unknown as { sky: { cloud: SkyCloudTarget } }).sky = { cloud: TARGET };
    await r2.enable();
    r2.inst.handle.knobs.skyClouds = true;
    r2.a.calls.length = 0;
    r2.frame();
    expect(r2.logs.some((l) => l.includes('sky cloud detail threw'))).toBe(true);
    expect(r2.a.seenSky.at(-1)).toBeUndefined();
    expect(r2.inst.handle.enabled).toBe(true);
  });
});

describe('acgl2 sky detail on the installation: the `skydetail` layer is acgl2\'s only behind its knob, and a baked disc acgl2 cannot hold hands the whole sky back (M6)', () => {
  const TARGET = { dome: { active: false }, detail: { active: false }, setDisc: () => true, setScale: () => undefined };
  function detailLog(verdict: () => SkyDetailVerdict, opts: { throws?: boolean } = {}) {
    const events: string[] = [];
    const ad = {
      frame: (t: unknown) => { events.push(t === null ? 'frame null' : 'frame target'); if (opts.throws) throw new Error('detail adopter broke'); return t === null ? 'off' : verdict(); },
      release: () => { events.push('release'); },
    } as unknown as SkyDetailAdopter;
    return { ad, events };
  }
  const detailOnly = (pivot: THREE.Object3D, seen: Array<SkyLayersPorted>) => (p?: SkyLayersPorted) => { seen.push({ ...p! }); return p?.skydetail ? [pivot] : null; };
  const SKY = /^(begin|sky0|opaque|sky1|alpha)$/;

  it('the knob off (?acgl2skydetail=0): the ported layers say skydetail false, three draws the sky, the adopter is never called', async () => {
    const { ad, events } = detailLog(() => 'taken');
    const seen: SkyLayersPorted[] = [];
    const r = rig({ search: '?acgl2=1&acgl2skydetail=0', skyDetail: ad, skyPivotsFn: detailOnly(new THREE.Mesh(), seen), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: unknown }).sky = TARGET;
    await r.enable();
    r.frame();
    expect(seen.at(-1)).toEqual({ sky: false, clouds: false, skydetail: false });
    expect(events).toEqual([]);
    expect(r.a.seenSky.at(-1)).toBeUndefined();
  });

  it('the knob default (on, nothing set): the layer is ported, the adopter takes the sky pass, acgl2 draws the sky; a refusal hands the sky back for that frame; turning the knob off hands the detail back once', async () => {
    let v: SkyDetailVerdict = 'taken';
    const { ad, events } = detailLog(() => v);
    const seen: SkyLayersPorted[] = [];
    const r = rig({ skyDetail: ad, skyPivotsFn: detailOnly(new THREE.Mesh(), seen), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: unknown }).sky = TARGET;
    await r.enable();
    expect(r.inst.handle.knobs.skyDetail).toBe(true); // the default: no knob set here
    r.a.calls.length = 0;
    r.frame();
    expect(seen.at(-1)).toEqual({ sky: false, clouds: false, skydetail: true });
    expect(r.a.calls.filter((c) => SKY.test(c))).toEqual(['begin', 'sky0', 'opaque', 'sky1', 'alpha']);
    v = 'refused';
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => SKY.test(c))).toEqual(['begin', 'opaque', 'alpha']);
    v = 'taken';
    r.frame();
    r.inst.handle.knobs.skyDetail = false;
    r.frame(); r.frame();
    expect(events).toEqual(['frame target', 'frame target', 'frame target', 'frame null']);
  });

  it('an adopter that throws is logged and the sky goes to three', async () => {
    const t = detailLog(() => 'taken', { throws: true });
    const r = rig({ skyDetail: t.ad, skyPivotsFn: detailOnly(new THREE.Mesh(), []), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: unknown }).sky = TARGET;
    await r.enable();
    r.inst.handle.knobs.skyDetail = true;
    r.frame();
    expect(r.logs.some((l) => l.includes('sky detail threw'))).toBe(true);
    expect(r.a.seenSky.at(-1)).toBeUndefined();
    expect(r.inst.handle.enabled).toBe(true);
  });
});

describe('acgl2 Veil on the installation: the `sky` layer is acgl2\'s only behind its knob, and a Veil acgl2 cannot mirror hands the whole sky back (M6)', () => {
  const TARGET = { veil: { active: false, domeGfx: [], hasCube: false, hasSphere: false, hasStars: false, setCube: () => true, setSphere: () => true, setStars: () => true, setState: () => undefined } satisfies SkyVeilTarget };
  type Verdict = 'off' | 'taken' | 'refused';
  function veilLog(verdict: () => Verdict, opts: { throws?: boolean } = {}) {
    const events: string[] = [];
    const ad = {
      frame: (t: unknown) => { events.push(t === null ? 'frame null' : 'frame target'); if (opts.throws) throw new Error('veil adopter broke'); return t === null ? 'off' : verdict(); },
      release: () => { events.push('release'); },
    } as unknown as SkyVeilAdopter;
    return { ad, events };
  }
  const veilOnly = (pivot: THREE.Object3D, seen: Array<SkyLayersPorted>) => (p?: SkyLayersPorted) => { seen.push({ ...p! }); return p?.sky ? [pivot] : null; };
  const SKY = /^(begin|sky0|opaque|sky1|alpha)$/;

  it('the knob off (?acgl2skyveil=0): the ported layers say sky false, three draws the sky, the adopter is never called', async () => {
    const { ad, events } = veilLog(() => 'taken');
    const seen: SkyLayersPorted[] = [];
    const r = rig({ search: '?acgl2=1&acgl2skyveil=0', skyVeil: ad, skyPivotsFn: veilOnly(new THREE.Mesh(), seen), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: unknown }).sky = TARGET;
    await r.enable();
    r.frame();
    expect(seen.at(-1)).toEqual({ sky: false, clouds: false, skydetail: false });
    expect(events).toEqual([]);
    expect(r.a.seenSky.at(-1)).toBeUndefined();
  });

  it('the knob default (on, nothing set): the layer is ported, the adopter takes the Veil, acgl2 draws the sky; a refusal hands the sky back for that frame; turning the knob off hands the Veil back once', async () => {
    let v: Verdict = 'taken';
    const { ad, events } = veilLog(() => v);
    const seen: SkyLayersPorted[] = [];
    const r = rig({ skyVeil: ad, skyPivotsFn: veilOnly(new THREE.Mesh(), seen), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: unknown }).sky = TARGET;
    await r.enable();
    expect(r.inst.handle.knobs.skyVeil).toBe(true); // the default: no knob set here
    r.a.calls.length = 0;
    r.frame();
    expect(seen.at(-1)).toEqual({ sky: true, clouds: false, skydetail: false });
    expect(r.a.calls.filter((c) => SKY.test(c))).toEqual(['begin', 'sky0', 'opaque', 'sky1', 'alpha']);
    v = 'refused';
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => SKY.test(c))).toEqual(['begin', 'opaque', 'alpha']);
    v = 'taken';
    r.frame();
    r.inst.handle.knobs.skyVeil = false;
    r.frame(); r.frame();
    expect(events).toEqual(['frame target', 'frame target', 'frame target', 'frame null']);
  });

  it('an adopter that throws is logged and the sky goes to three', async () => {
    const t = veilLog(() => 'taken', { throws: true });
    const r = rig({ skyVeil: t.ad, skyPivotsFn: veilOnly(new THREE.Mesh(), []), acgl2: fakeAcgl2() });
    (r.a as unknown as { sky: unknown }).sky = TARGET;
    await r.enable();
    r.inst.handle.knobs.skyVeil = true;
    r.frame();
    expect(r.logs.some((l) => l.includes('sky veil threw'))).toBe(true);
    expect(r.a.seenSky.at(-1)).toBeUndefined();
    expect(r.inst.handle.enabled).toBe(true);
  });
});

describe('acgl2 world-ready source (the portal tunnel hold, C0w)', () => {
  const READY = () => ({ r: { programsReady: true, uploadDebt: 3, waitingBlocks: 0 } });

  it('reports null while acgl2 is off, the core readiness while it draws, and null again once it is switched off', async () => {
    const r = rig({ acgl2: fakeAcgl2({ ready: READY() }) });
    await r.settle();
    expect(r.inst.worldReady.readiness()).toBeNull();
    expect(await r.enable()).toBe(true);
    expect(r.inst.worldReady.readiness()).toEqual({ programsReady: true, uploadDebt: 3, waitingBlocks: 0 });
    r.inst.setEnabled(false);
    expect(r.inst.worldReady.readiness()).toBeNull();
  });

  it('settle hands the GL state over, issues the uploads, and the debt reads 0 after', async () => {
    const r = rig({ acgl2: fakeAcgl2({ ready: READY() }) });
    await r.enable();
    r.a.calls.length = 0;
    r.inst.worldReady.settle();
    expect(r.a.calls).toEqual(['invalidate', 'settle']);
    expect(r.inst.worldReady.readiness()!.uploadDebt).toBe(0);
  });

  it('settle is a no-op while acgl2 is off, and a throwing settle is logged and never reaches the caller', async () => {
    const off = rig({ acgl2: fakeAcgl2({ ready: READY() }) });
    await off.settle();
    off.inst.worldReady.settle();
    expect(off.a.calls).not.toContain('settle');
    const bad = rig({ acgl2: fakeAcgl2({ ready: { ...READY(), settleThrows: true } }) });
    await bad.enable();
    expect(() => bad.inst.worldReady.settle()).not.toThrow();
    expect(bad.logs.some((l) => l.includes('settleUploads threw'))).toBe(true);
  });

  it('an acgl2 that failed (a frame call threw, the switch turned itself off) reports null: no hold, a blank world and the notice', async () => {
    const r = rig({ acgl2: fakeAcgl2({ throwIn: 'drawOpaque', ready: READY() }) });
    await r.enable();
    r.frame();
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.inst.worldReady.readiness()).toBeNull();
  });

  it('a core without readiness (older build) reports null, so the tunnel is not held for it', async () => {
    const r = rig();
    await r.enable();
    expect(r.inst.worldReady.readiness()).toBeNull();
  });
});
