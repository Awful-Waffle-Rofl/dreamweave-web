/**
 * acgl2 host bridge (dreamweave/acgl2/install.ts, switch.ts, feed.ts): the URL switch, the live toggle, the `__ac.acgl2` handle
 * shape, the unhealthy / throwing / indoor / context-lost fallbacks, and the world feed (objects signal, replay, terrain observer).
 */
import { DoorLinks } from '../packages/renderer/src/dreamweave/frontdoor/doorLinks.ts';
import { TestCamera, TestNode } from './_harness/testNode.js';
import { cameraRecordOf, recordOfCamera } from './_harness/cameraRecordOf.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { grassRecord } from '../packages/world-geom/src/records/grass.js';
import { RAIN_DEFAULTS } from '../packages/acgl2/src/rain/contract.js';
import { rainDropsOn } from '../packages/renderer/src/dreamweave/gfx/rain.js';
import type { GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { createWorldReadyGate } from '../packages/renderer/src/dreamweave/acgl2/worldReady.ts';
import { linkQueueFor } from '../packages/acgl2/src/gl/LinkQueue.ts';
import { peekProgramBank, programBankFor } from '../packages/acgl2/src/gl/ProgramBank.ts';
import type { Acgl2Dats, Acgl2Health, FrameStats } from '../packages/acgl2/src/index.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { ACGL2_EXEC_DEFAULT, ACGL2_STAT_KEYS, acgl2ExecFromSearch, acgl2FilterSpace, acgl2SearchFor, acgl2TextureBudgetBytes, createAcgl2Handle, farSceneryInput } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { FAR_DEFAULTS } from '../packages/acgl2/src/far/contract.ts';
import { LandblockEvents } from '@ac/world-geom/records/landblockEvents.js';
import { Acgl2FeedHub, fileIdOfBlockKey, type Acgl2WorldFeed } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import type { Acgl2ViewportLike } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.ts';
import { cellBoundsOn, setCellBoundsOverride } from '../packages/renderer/src/dreamweave/perf/cellBounds.ts';
import { storageWith } from './_harness/earlyProgramsRig.ts';
import { earlyProgramsInput } from '../packages/renderer/src/dreamweave/acgl2/earlyPrograms.ts';
import { ACGL2_FAILURE_NOTICE, installAcgl2, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';
import type { Acgl2OverlayFrame } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { acgl2FrameCount } from '../packages/renderer/src/dreamweave/acgl2/frameCount.ts';
import type { WorldParticleAdopter, WorldParticleManager } from '../packages/renderer/src/dreamweave/acgl2/worldParticles.ts';
import type { HorizonAdopter, HorizonRingTarget } from '../packages/renderer/src/dreamweave/acgl2/horizonAdopter.ts';
import { MarkerAdopter, type MarkerItemShape, type MarkerTarget } from '../packages/renderer/src/dreamweave/acgl2/markerAdopter.ts';
import { MarkerRecord } from '@ac/world-geom/records/markers.js';
import { createGlowRecord } from '@ac/world-geom/records/glow.js';
import { gradeRecord } from '@ac/world-geom/records/grade.js';
import { godRaysRecord } from '@ac/world-geom/records/godRays.js';
import { UI_EFFECTS_FIRE } from '../packages/renderer/src/dreamweave/gfx/lights/elementLight.ts';
import { WeaponGlowAdopter } from '../packages/renderer/src/dreamweave/acgl2/weaponGlow.ts';
import type { HoverHighlightAdopter } from '../packages/renderer/src/dreamweave/acgl2/hoverHighlightAdopter.ts';
import { skyFog } from '@ac/world-geom/records/skyLight.js';
import { NavWaypointOverlay } from '../packages/renderer/src/dreamweave/nav/NavWaypointOverlay.ts';
import { pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.ts';
import { NavStepKind } from '../packages/renderer/src/dreamweave/nav/navWire.ts';
import type { SkyGradientAdopter, SkyGradientTarget } from '../packages/renderer/src/dreamweave/acgl2/skyGradientAdopter.ts';
import type { SkyCloudAdopter } from '../packages/renderer/src/dreamweave/acgl2/skyCloudAdopter.ts';
import type { SkyDetailAdopter } from '../packages/renderer/src/dreamweave/acgl2/skyDetailAdopter.ts';
import type { SkyVeilAdopter, SkyVeilTarget } from '../packages/renderer/src/dreamweave/acgl2/skyVeilAdopter.ts';

/** Particle records are a page switch read once per page; the guess-against-build test turns them on and off. */
const forceRecords = vi.hoisted(() => ({ on: false }));
vi.mock('../packages/renderer/src/dreamweave/perf/gpuParticles.ts', async (original) => {
  const m = await original<typeof import('../packages/renderer/src/dreamweave/perf/gpuParticles.ts')>();
  return { ...m, gpuParticlesInit: () => (forceRecords.on ? { particleRecords: true as const } : m.gpuParticlesInit()) };
});

/** Switch the shared sky fog record on at a raw colour (the host's frame input and clear read it). */
const fogOn = (r: number, g: number, b: number): void => { skyFog.on = true; skyFog.color[0] = r; skyFog.color[1] = g; skyFog.color[2] = b; skyFog.near = 10; skyFog.far = 100; };
afterEach(() => { skyFog.on = false; });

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
  it('the world draw hook is the installed one from install on, and stays when acgl2 is switched off (a blank world, never a three frame): the mouse find has no three half to ask', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    const hook = r.host.worldDrawHook;
    expect(hook).not.toBeNull(); // set by the install itself, before the module arrives: every frame is acgl2's (a clear until it is built)
    await r.settle();
    expect(r.host.worldDrawHook).toBe(hook);
    r.inst.setEnabled(false);
    expect(r.host.worldDrawHook).toBe(hook); // switched off is a blank world: the hook stays
  });

  it('under threeOff: a drawn frame sets drewFrame, a clear frame clears it, and a failure keeps the hook (every frame is a clear)', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.settle();
    r.frame();
    expect(r.inst.drewFrame()).toBe(true);
    r.state.outdoors = false; // not drawable: a clear, three draws nothing
    r.frame();
    expect(r.inst.drewFrame()).toBe(false);
    const bad = rig({ search: '?acgl2=1&acgl2threeoff=1', acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await bad.settle();
    bad.frame();
    expect(bad.inst.handle.enabled).toBe(false);
    expect(bad.host.worldDrawHook).not.toBeNull(); // the hook stays after the failure: three still draws nothing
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

describe('the install turns acgl2 on and never reads the URL for it (switch.ts)', () => {

  it('the install turns acgl2 on whatever the search says', async () => {
    const r = rig({ search: '' });
    await r.settle();
    expect(r.loads.n).toBe(1);
    expect(r.inst.handle.enabled).toBe(true);
  });
  it('the page choice is what decides, not a URL spelling in the search: no `?acgl2=1` is needed, and `?acgl2=0` or `?renderer=three` change nothing', async () => {
    for (const search of ['', '?acgl2=0', '?renderer=three', '?acgl2=off&renderer=three']) {
      const r = rig({ search });
      await r.settle();
      expect(r.inst.handle.enabled).toBe(true);
    }
  });
  it('no search spelling asks for three back: `?acgl2threeoff=0` starts the handle three-off like any other page', async () => {
    for (const search of ['?acgl2threeoff=0', '?acgl2threeoff=off&renderer=three']) {
      const r = rig({ search });
      await r.settle();
      expect(r.inst.handle.enabled).toBe(true);
    }
  });
});

describe('acgl2 failure: a blank world and a notice, never a three.js frame', () => {

  it('the notice text is short and plain', () => {
    expect(ACGL2_FAILURE_NOTICE).toBe('The 3D view stopped working. Reload the page to restore it.');
  });

  /** After a failure: every frame is a clear (no plain three render), the handle is off, and the notice was given once. */
  const expectBlank = (r: ReturnType<typeof rig>, notices: Array<string | null>): void => {
    expect(r.inst.handle.enabled).toBe(false);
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
    for (const choice of ['acgl2']) {
      const notices: Array<string | null> = [];
      const r = rig({ search: '', notices, acgl2: fakeAcgl2(opts) });
      await r.settle();
      expectBlank(r, notices);
      expect(r.logs.join('\n')).toMatch(/\[acgl2\] failed/);
    }
  });

  it('a module that does not load: the world is blank and the player is told', async () => {
    const notices: Array<string | null> = [];
    const r = rig({ search: '', notices, loadFails: true });
    await r.settle();
    await r.settle();
    expectBlank(r, notices);
  });

  it('missing client dats: the world is blank and the player is told', async () => {
    const notices: Array<string | null> = [];
    const r = rig({ search: '', notices, dats: null });
    await r.settle();
    expectBlank(r, notices);
  });

  it('a throw while drawing: the failed frame is not redrawn by three, every frame after is a clear, the player is told once', async () => {
    for (const choice of ['acgl2']) {
      const notices: Array<string | null> = [];
      const r = rig({ search: '', notices, acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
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
    ['a throw in the host before the frame (the sky root list)', { skyPresentFn: () => { throw new Error('sky roots broke'); } }],
  ])('%s: one notice, a blank world, no three frame and no throw on any later frame', async (_name, extra) => {
    const notices: Array<string | null> = [];
    const r = rig({ search: '', notices, ...extra });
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
    const r = rig({ search: '', notices, acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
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
    const r = rig({ search: '', notices, horizon, acgl2: fakeAcgl2({ throwIn: 'drawOpaque' }) });
    await r.settle();
    r.frame(); // the draw throw: the first failure, the one notice
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE]);
    broken = true; // from here the clear branch throws before its own try, every frame
    for (let i = 0; i < 5; i++) expect(() => r.frame()).not.toThrow();
    expect(notices).toEqual([ACGL2_FAILURE_NOTICE]);
    expect(r.renders).not.toContain('plain');
  });

  it('a context that does not restore: the player is told, the world stays blank, and a later restore cannot bring three back', async () => {
    for (const choice of ['acgl2']) {
      const notices: Array<string | null> = [];
      const r = rig({ search: '', notices, acgl2: fakeAcgl2({ restoreThrows: true }) });
      await r.settle();
      expect(r.inst.handle.enabled).toBe(true);
      r.canvas.dispatchEvent(new Event('webglcontextlost'));
      expect(notices).toEqual([ACGL2_FAILURE_NOTICE]); // the device is gone: the notice is up at once
      r.renders.length = 0;
      r.frame();
      expect(r.renders).not.toContain('plain'); // a lost device is a clear, not a three frame
      r.canvas.dispatchEvent(new Event('webglcontextrestored'));
      expect(r.inst.handle.enabled).toBe(false);
      expect(notices).toEqual([ACGL2_FAILURE_NOTICE, ACGL2_FAILURE_NOTICE]);
      r.renders.length = 0;
      r.frame();
      expect(r.renders).not.toContain('plain');
      expect(notices.at(-1)).not.toBeNull();
    }
  });

  it('a device that was lost and came back: the notice goes up, then is taken down, and acgl2 draws again', async () => {
    const notices: Array<string | null> = [];
    const r = rig({ search: '', notices });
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
    const search = '?acgl2=1&acgl2threeoff=0&acgl2skip=creature&acgl2exec=off&acgl2texbudget=64&acgl2filter=linear';
    const rel = acgl2SearchFor(search, false);
    expect(rel).toBe('');
    expect(createAcgl2Handle(rel).knobs).toEqual(createAcgl2Handle().knobs);
    expect(acgl2ExecFromSearch(rel)).toEqual(ACGL2_EXEC_DEFAULT);
    expect(acgl2FilterSpace(rel)).toBe('gamma');
    expect(acgl2TextureBudgetBytes(rel)).toBeUndefined();
    // discriminates: the unfiltered search does carry the knobs
    expect(createAcgl2Handle(search).knobs.objects.skipCreature).toBe(true);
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
    expect(h.knobs).toEqual({ stopAfter: 'none', gpuProbe: 'none', post: 'none', shadow: null, farScenery: null, rain: null, grass: null, grassStyle: null, grassShadow: null, grassBand: null, grassRadius: null, objects: { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true, dynFeed: 0, listFix: true, feedFx: true } });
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
  it('the Distant Trees row decides; ?acgl2far=1 or =0 forces it on or off, never in a player build; an object forces it on and overrides parts of the shipped settings', () => {
    const input = (search: string, row: boolean) => farSceneryInput(createAcgl2Handle(search).knobs.farScenery, row);
    for (const search of ['', '?acgl2far=', '?acgl2far=x', acgl2SearchFor('?acgl2far=1', false), acgl2SearchFor('?acgl2far=0', false)]) {
      expect(input(search, true), search).toEqual(FAR_DEFAULTS);
      expect(input(search, false), search).toBeNull();
    }
    expect(input('?acgl2far=1', false)).toEqual(FAR_DEFAULTS);
    expect(input('?acgl2far=0', true)).toBeNull();
    expect(farSceneryInput({ minPx: 6 }, false)).toEqual({ ...FAR_DEFAULTS, minPx: 6 });
  });
  it('?acgl2skip=self is `knobs.objects.skipSelf` and nothing else: the other-player kind knob and the rest stay as they were', () => {
    const on = createAcgl2Handle('?acgl2=1&acgl2skip=self').knobs.objects;
    expect(on).toEqual({ off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: true, recolour: true, dynFeed: 0, listFix: true, feedFx: true });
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

function fakeAcgl2(opts: { health?: Acgl2Health; linkFail?: string | null; throwIn?: 'drawOpaque' | 'drawAlpha' | 'invalidateGlState' | null; attachThrows?: boolean; restoreThrows?: boolean; refuse?: number[]; viewports?: boolean; particles?: WorldParticleManager; horizon?: HorizonRingTarget; markers?: MarkerTarget; rain?: { drops: number; draws: number; amount: number; replacing: boolean; failure: string | null }; post?: { debug: 'none' | 'target' | 'identity'; on: boolean; releases?: number; grade?: boolean; godRays?: unknown; godRaysAtActive?: unknown; strengthAtActive?: number }; ready?: { r: { programsReady: boolean; uploadDebt: number; waitingBlocks: number }; settleThrows?: boolean }; lights?: { lit: number; stat: number; dyn: number; kept: number }; cell?: { mode: number; drawn: number; pool: number; lights: number; bakes: number; rebakes: number }; grass?: { drawing: boolean; instances: number; draws: number; rebuilds: number; failure: string | null; recv?: boolean; groundCells?: number; loadedCells?: number; groundArmed?: boolean } } = {}) {
  const calls: string[] = [];
  const feedCalls: string[] = [];
  const a: Acgl2Instance & { calls: string[]; feedCalls: string[]; seenSky: unknown[]; seenRecords: unknown[]; seenFrames: Array<{ scheme: unknown; radius: unknown }>; seenFar: unknown[]; seenRain: unknown[] } = {
    calls, feedCalls, seenSky: [], seenRecords: [], seenFrames: [], seenFar: [], seenRain: [],
    health: opts.health ?? { ok: true },
    ...(opts.rain ? { rainStats: { drops: opts.rain.drops, draws: opts.rain.draws, amount: opts.rain.amount, replacing: opts.rain.replacing }, rainFailure: opts.rain.failure } : {}),
    programsReady: () => true,
    finishPrograms: () => opts.linkFail ?? null,
    stats: STATS,
    profile: false,
    dispose: () => { calls.push('dispose'); },
    invalidateGlState: () => { calls.push('invalidate'); if (opts.throwIn === 'invalidateGlState') throw new Error('gl state broke'); },
    beginFrame: (f) => { calls.push('begin'); a.seenSky.push(f.sky); a.seenRecords.push(f.particleRecords); a.seenFrames.push({ scheme: f.farLodScheme, radius: f.grass?.radiusM }); a.seenFar.push(f.farScenery); a.seenRain.push(f.rain); },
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
    ...(opts.lights ? { serverObjects: { litObjects: opts.lights.lit } as never, objectLightStats: { dynamicLights: opts.lights.kept, objectStatic: opts.lights.stat, objectDynamic: opts.lights.dyn } } : {}),
    ...(opts.grass ? { grassDrawing: opts.grass.drawing, grassStats: { instances: opts.grass.instances, draws: opts.grass.draws, rebuilds: opts.grass.rebuilds, ...(opts.grass.groundCells !== undefined ? { groundCells: opts.grass.groundCells } : {}), ...(opts.grass.loadedCells !== undefined ? { loadedCells: opts.grass.loadedCells } : {}), ...(opts.grass.groundArmed !== undefined ? { groundArmed: opts.grass.groundArmed } : {}) }, grassProgramFailure: opts.grass.failure, ...(opts.grass.recv !== undefined ? { grassReceiver: opts.grass.recv } : {}) } : {}),
    ...(opts.cell ? { cellFrameRecord: { mode: opts.cell.mode, drawn: opts.cell.drawn, pool: opts.cell.pool }, staticLights: { count: opts.cell.lights }, cellBake: { stats: { bakes: opts.cell.bakes, rebakes: opts.cell.rebakes } } } : {}),
    ...(opts.particles ? { particles: opts.particles } : {}),
    ...(opts.horizon ? { horizon: opts.horizon } : {}),
    ...(opts.markers ? { markers: opts.markers } : {}),
    ...(opts.post ? { post: { get debug() { return opts.post!.debug; }, set debug(v) { opts.post!.debug = v; }, get grade() { return opts.post!.grade as boolean; }, set grade(v) { opts.post!.grade = v; }, get godRays() { return opts.post!.godRays as never; }, set godRays(v) { opts.post!.godRays = v; }, active: () => { calls.push(`post.active ${opts.post!.debug}`); opts.post!.godRaysAtActive = opts.post!.godRays; opts.post!.strengthAtActive = (opts.post!.godRays as { strength?: number } | undefined)?.strength; return opts.post!.on; }, begin: () => { calls.push('post.begin'); return null as never; }, end: () => { calls.push('post.end'); }, release: () => { calls.push('post.release'); opts.post!.releases = (opts.post!.releases ?? 0) + 1; } } } : {}),
    ...(opts.viewports ? { viewports: { create: () => { calls.push('viewport create'); return fakeViewport(calls); } } } : {}),
  };
  return a;
}

const FAKE_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} } as unknown as Acgl2Dats;

function rig(opts: { treesRow?: () => boolean; rainDrops?: () => boolean; farRow?: 'retail' | 'high'; notices?: Array<string | null>; overlay?: (f: Acgl2OverlayFrame) => void; search?: string; acgl2?: ReturnType<typeof fakeAcgl2>; outdoors?: boolean; hub?: Acgl2FeedHub; loadFails?: boolean; dats?: Acgl2Dats | null; skyPresent?: boolean; worldParticles?: WorldParticleAdopter; horizon?: HorizonAdopter; markers?: MarkerAdopter; coverFocus?: (out: { bx: number; by: number }) => void; skyGradient?: SkyGradientAdopter; skyPresentFn?: () => boolean; skyClouds?: SkyCloudAdopter; skyDetail?: SkyDetailAdopter; skyVeil?: SkyVeilAdopter; objects?: NonNullable<Parameters<typeof installAcgl2>[0]['objects']>; weaponGlow?: WeaponGlowAdopter; hoverHighlight?: HoverHighlightAdopter; coverLoadOn?: () => boolean; linkQueueOn?: () => boolean; oneCopyOn?: () => boolean; onRestored?: () => void; links?: DoorLinks; gfxEffects?: NonNullable<Parameters<typeof installAcgl2>[0]['gfxEffects']> } = {}) {
  const scene = new TestNode();
  const camera = new TestCamera();
  const sky = new TestNode(); scene.add(sky);
  const land = new TestNode(); scene.add(land);
  const renders: string[] = [];
  /** The child count of every private (sky pre-pass) scene the renderer was asked to render: 0 = a bare clear. */
  const preKids: number[] = [];
  // A recording GL: every method is a no-op that notes its name and arguments (a `clear` also lands in the fake acgl2's call list, so the order against `begin` and the passes is checkable).
  const glCalls: string[] = [];
  const glBase: Record<string, unknown> = { FRAMEBUFFER_BINDING: 1, getParameter: () => null, FRAMEBUFFER: 0x8d40, COLOR_BUFFER_BIT: 0x4000, DEPTH_BUFFER_BIT: 0x100, STENCIL_BUFFER_BIT: 0x400, SCISSOR_TEST: 0xc11 };
  const gl = new Proxy(glBase, { get: (t, k) => (typeof k === 'string' && k in t ? t[k] : (...args: unknown[]) => { glCalls.push(`${String(k)} ${args.join(',')}`); if (k === 'clear') a.calls.push('gl:clear'); }) });
  const renderer = {
    autoClear: true, info: { autoReset: true, reset() {} },
    render(s: TestNode) { renders.push(s === scene ? scene.children.filter((c) => (c as TestNode).isMesh && c.visible).length + ' meshes' : 'empty'); if (s !== scene) preKids.push(s.children.length); },
    getDrawingBufferSize: (t: { x: number; y: number }) => { t.x = 100; t.y = 50; return t; }, getContext: () => gl, domElement: new EventTarget(),
  };
  const cameraRecord = recordOfCamera(camera);
  const bg = { r: 0, g: 0, b: 0 }; // the world's clear colour (SceneManager.backdrop): display-encoded
  const host: Acgl2SceneHost = { cameraRecord, renderer: renderer as unknown as WorldCanvas, worldDrawHook: null };
  const a = opts.acgl2 ?? fakeAcgl2();
  const bag: Record<string, unknown> = {};
  const bagRef = { cur: bag };
  const loads: { n: number; inits: Array<{ textures?: { filterSpace?: string }; executor?: { coalesce?: boolean; multidraw?: boolean } }> } = { n: 0, inits: [] };
  const logs: string[] = [];
  const hub = opts.hub ?? new Acgl2FeedHub();
  const state = { outdoors: opts.outdoors ?? true };
  const inst = installAcgl2({
    host, search: opts.search ?? '', notice: opts.notices ? (t) => { opts.notices!.push(t); } : undefined, debugBag: () => bagRef.cur, hub,
    roots: { skyPresent: opts.skyPresentFn ?? (() => !!opts.skyPresent) },
    sources: { sky: () => ({ dayGroup: 3, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 1, follow: false }), degMul: () => 0, degradeDistance: () => 50, farLodScheme: () => opts.farRow ?? 'high', ...(opts.treesRow ? { farSceneryRow: opts.treesRow } : {}), ...(opts.rainDrops ? { rainDrops: opts.rainDrops } : {}), landscapeTexScale: () => 2, anisotropy: () => 1 },
    dats: () => (opts.dats === undefined ? FAKE_DATS : opts.dats),
    outdoors: () => state.outdoors,
    worldParticles: opts.worldParticles,
    horizon: opts.horizon,
    markers: opts.markers,
    skyGradient: opts.skyGradient,
    skyClouds: opts.skyClouds,
    skyDetail: opts.skyDetail,
    skyVeil: opts.skyVeil,
    overlay: opts.overlay,
    linkQueueOn: opts.linkQueueOn,
    links: opts.links,
    oneCopyOn: opts.oneCopyOn,
    onRestored: opts.onRestored,
    gfxEffects: opts.gfxEffects,
    objects: opts.objects,
    weaponGlow: opts.weaponGlow,
    hoverHighlight: opts.hoverHighlight,
    coverLoadOn: opts.coverLoadOn,
    coverFocus: opts.coverFocus,
    load: () => { loads.n++; return opts.loadFails ? Promise.reject(new Error('chunk 404')) : Promise.resolve((init) => { loads.inits.push(init as typeof loads.inits[number]); return a; }); },
    log: (m) => { logs.push(m); },
    now: (() => { let t = 0; return () => (t += 0.5); })(),
  });
  /** What SceneManager.drawWorld does with the hook. */
  const frame = () => {
    if (host.worldDrawHook) host.worldDrawHook(renderer as unknown as WorldCanvas, bg);
  };
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  /** Turn the switch on and wait for the (lazy) module load; true when it is drawing. */
  const enable = async (): Promise<boolean> => { inst.setEnabled(true); await settle(); return inst.handle.enabled; };
  return { bg, inst, host, a, bag, bagRef, logs, renders, preKids, frame, settle, enable, loads, state, hub, land, sky, canvas: renderer.domElement, glCalls, renderer };
}

describe('acgl2 install / switch', () => {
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
    expect(r.a.calls).toEqual(['attachDats', 'focus ffff', 'gl:clear', 'invalidate', 'begin', 'opaque', 'alpha']);
    // particle records (`gpuparticles`, on by default in DreamWeave only; this page is upstream's): the init does not name them, and each frame says the switch stands off
    expect('particleRecords' in r.loads.inits[0]).toBe(false);
    expect(r.a.seenRecords).toEqual([false]);
    expect(r.inst.handle.frameMs).toBe(0.5); // one timed span (beginFrame through drawAlpha): two reads of the 0.5 ms fake clock
    expect(r.inst.handle.stats).toEqual(STATS);
    expect(r.inst.handle.stats).not.toBe(STATS); // a copy: the page holds this object
  });

  it('setEnabled(false) is a blank world, never a three frame: the hook stays, the handle reads zero, and setEnabled(true) draws again', async () => {
    const r = rig();
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(r.renders).toEqual([]);
    expect(r.inst.handle.stats.draws).toBe(41);
    expect(r.inst.setEnabled(false)).toBe(false);
    expect(r.host.worldDrawHook).not.toBeNull();
    expect(r.inst.handle.enabled).toBe(false);
    expect(r.inst.handle.frameMs).toBe(0);
    expect(r.inst.handle.stats.draws).toBe(0);
    r.a.calls.length = 0;
    r.frame();
    expect(r.renders).toEqual([]);
    expect(r.a.calls).not.toContain('begin');
    expect(r.inst.setEnabled(true)).toBe(true);
    r.frame();
    expect(r.a.calls).toContain('begin');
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

  it('indoors / dungeon (outdoors() false): the whole frame is a clear and the handle reads zero for it', async () => {
    const r = rig();
    await r.enable();
    r.frame();
    expect(r.inst.handle.stats.draws).toBe(41);
    r.a.calls.length = 0; r.renders.length = 0;
    r.state.outdoors = false;
    r.frame();
    expect(r.renders).toEqual([]);
    expect(r.a.calls).not.toContain('begin');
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

  it('acgl2 throwing in drawAlpha: the frame is cleared and NOT redrawn by three', async () => {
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

  it('the landblock events record unloads before it loads (as the streamer appends them), so a reloaded id ends loaded', () => {
    const events = new LandblockEvents();
    const hub = new Acgl2FeedHub(undefined, events);
    const { calls, feed } = collect();
    hub.attach(feed);
    events.pushUnloaded([0x20, 0x30]);
    events.pushLoaded([0x10, 0x20]);
    expect(calls).toEqual([]); // nothing reaches the world until the hub follows the record (install calls sync once per frame)
    hub.sync();
    expect(calls).toEqual(['unload 20', 'unload 30', 'load 10 false', 'load 20 false']);
    hub.sync();
    expect(calls).toHaveLength(4); // drained: a second sync repeats nothing
  });

  it('attach follows the record first, so blocks loaded before acgl2 existed are replayed into the new target', () => {
    const events = new LandblockEvents();
    const hub = new Acgl2FeedHub(undefined, events);
    events.pushLoaded([0x10, 0x20]);
    const { calls, feed } = collect();
    hub.attach(feed);
    expect(calls).toEqual(['load 10 false', 'load 20 false']);
  });

  it('info().cellFrame reports what the cell bake was fed (the live light probe reads it): the last frame\'s mode, drawn and pooled cell counts, the pooled static lights and the bake counters; null before acgl2 is built and for a core without the record', async () => {
    const r = rig({ acgl2: fakeAcgl2({ cell: { mode: 0, drawn: 38, pool: 55, lights: 12, bakes: 70, rebakes: 9 } }) });
    expect(r.inst.info().cellFrame ?? null).toBeNull();
    await r.enable();
    expect(r.inst.info().cellFrame).toEqual({ mode: 0, drawn: 38, pool: 55, staticLights: 12, bakes: 70, rebakes: 9 });
    const none = rig();
    await none.enable();
    expect(none.inst.info().cellFrame ?? null).toBeNull();
  });

  it('the Distant Terrain Detail row and the grassRadius knob reach the frame, and the look\'s own radius comes back when the knob is cleared', async () => {
    const g = { eligible: grassRecord.eligible, effect: grassRecord.effect };
    Object.assign(grassRecord, { eligible: true, effect: true });
    try {
      for (const farRow of ['high', 'retail'] as const) {
        const a = fakeAcgl2(), r = rig({ acgl2: a, farRow }); expect(await r.enable()).toBe(true);
        r.frame(); const own = a.seenFrames.at(-1)!; expect(own.scheme).toBe(farRow); expect(own.radius).toBeGreaterThan(0);
        Object.assign(r.inst.handle.knobs, { grassRadius: 64 }); r.frame(); expect(a.seenFrames.at(-1)).toEqual({ scheme: farRow, radius: 64 });
        Object.assign(r.inst.handle.knobs, { grassRadius: null }); r.frame(); expect(a.seenFrames.at(-1)).toEqual(own);
      }
    } finally { Object.assign(grassRecord, g); }
  });
  it('the Distant Trees row reaches the frame and is read again every frame; the knob wins over it either way; a host without the row draws none', async () => {
    let on = true;
    const a = fakeAcgl2(), r = rig({ acgl2: a, treesRow: () => on }); expect(await r.enable()).toBe(true);
    const next = (): unknown => { r.frame(); return a.seenFar.at(-1); };
    expect(next()).toEqual(FAR_DEFAULTS);
    r.inst.handle.knobs.farScenery = false; expect(next()).toBeNull();
    r.inst.handle.knobs.farScenery = null; on = false; expect(next()).toBeNull();
    r.inst.handle.knobs.farScenery = true; expect(next()).toEqual(FAR_DEFAULTS);
    const b = fakeAcgl2(), none = rig({ acgl2: b }); expect(await none.enable()).toBe(true);
    none.frame(); expect(b.seenFar.at(-1)).toBeNull();
  });
  it('the preset\'s rain drops reach the frame, read again every frame; knobs.rain forces them either way; none without a source', async () => {
    let on = false;
    const a = fakeAcgl2(), r = rig({ acgl2: a, rainDrops: () => on }); expect(await r.enable()).toBe(true);
    const next = (): unknown => { r.frame(); return a.seenRain.at(-1); };
    expect(next()).toBeNull();
    on = true; expect(next()).toEqual(RAIN_DEFAULTS);
    r.inst.handle.knobs.rain = false; expect(next()).toBeNull();
    on = false; r.inst.handle.knobs.rain = true; expect(next()).toEqual(RAIN_DEFAULTS);
    r.inst.handle.knobs.rain = { drops: 3000 }; expect(next()).toEqual({ ...RAIN_DEFAULTS, drops: 3000 });
    r.inst.handle.knobs.rain = null; expect(next()).toBeNull();
    const b = fakeAcgl2(), none = rig({ acgl2: b }); expect(await none.enable()).toBe(true);
    none.frame(); expect(b.seenRain.at(-1)).toBeNull();
  });
  it('info().rain reports the rain drops, built on request; null for a core without them', async () => {
    const rain = { drops: 3000, draws: 1, amount: 0.5, replacing: true, failure: null };
    const r = rig({ acgl2: fakeAcgl2({ rain }) });
    expect(await r.enable()).toBe(true); r.frame();
    expect(r.inst.info().rain).toEqual(rain);
    const none = rig({ acgl2: fakeAcgl2() });
    expect(await none.enable()).toBe(true); none.frame();
    expect(none.inst.info().rain).toBeNull();
  });
  it('info().grass reports the passive grass: { drawing, instances, draws, rebuilds, failure }, built on request; null before acgl2 is built and for a core without grass', async () => {
    const g = { drawing: true, instances: 61009, draws: 1, rebuilds: 4, failure: null };
    const r = rig({ acgl2: fakeAcgl2({ grass: g }) });
    expect(r.inst.info().grass ?? null).toBeNull();
    await r.enable();
    // the dev look books ride along: a core that reports no style (this fake) reads as style 0, no target samples, no soft edge
    // the ground-read books read null, never 0, when the core did not report them: a 0 means a pack that found none, null means a core (or a served module graph) that is older than the host
    expect(r.inst.info().grass).toEqual({ ...g, recv: false, style: 0, samples: 0, edge: 'none', groundCells: null, loadedCells: null, groundArmed: null });
    // the ground-read counter rides along (acDebug.acgl2Info().grass.groundCells): the core's number reaches the books
    const withGround = rig({ acgl2: fakeAcgl2({ grass: { ...g, groundCells: 37, loadedCells: 41, groundArmed: true } }) });
    await withGround.enable();
    expect(withGround.inst.info().grass).toMatchObject({ groundCells: 37, loadedCells: 41, groundArmed: true });
    // a reported 0 stays 0 (not null): the pack ran and found none
    const zero = rig({ acgl2: fakeAcgl2({ grass: { ...g, groundCells: 0, loadedCells: 0, groundArmed: false } }) });
    await zero.enable();
    expect(zero.inst.info().grass).toMatchObject({ groundCells: 0, loadedCells: 0, groundArmed: false });
    // the compiled receiver flag rides along (the cost harness proves each arm with it)
    const withRecv = rig({ acgl2: fakeAcgl2({ grass: { ...g, recv: true } }) });
    await withRecv.enable();
    expect(withRecv.inst.info().grass).toMatchObject({ recv: true });
    const off = rig({ acgl2: fakeAcgl2({ grass: { drawing: false, instances: 0, draws: 0, rebuilds: 0, failure: 'program grass failed to link' } }) });
    await off.enable();
    expect(off.inst.info().grass).toEqual({ drawing: false, instances: 0, draws: 0, rebuilds: 0, failure: 'program grass failed to link', recv: false, style: 0, samples: 0, edge: 'none', groundCells: null, loadedCells: null, groundArmed: null });
    const none = rig();
    await none.enable();
    expect(none.inst.info().grass ?? null).toBeNull(); // a core without grass reports none
  });

  it('info().lights reports the Setup lights of server objects the way the live light census reads them (C1b-3f-4): objects carrying lights, the lights they put in the pool, the kept dynamic list; null before acgl2 is built', async () => {
    const r = rig({ acgl2: fakeAcgl2({ lights: { lit: 3, stat: 2, dyn: 4, kept: 5 } }) });
    expect(r.inst.info().lights ?? null).toBeNull();
    await r.enable();
    expect(r.inst.info().lights).toEqual({ litObjects: 3, objectStatic: 2, objectDynamic: 4, dynamicLights: 5 });
    const none = rig();
    await none.enable();
    expect(none.inst.info().lights ?? null).toBeNull(); // a core with no object-light books reports none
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

  it('a landblock the terrain streamer logged reaches the attached world on the next worldDrawHook frame (install drains the record once per frame)', async () => {
    const events = new LandblockEvents();
    const hub = new Acgl2FeedHub(undefined, events);
    const r = rig({ hub });
    expect(await r.enable()).toBe(true);
    r.frame(); // attach is done; the record is empty
    expect(r.a.feedCalls).toEqual([]);
    events.pushLoaded([0xa9b4ffff, 0xa9b5ffff]);
    expect(r.a.feedCalls).toEqual([]); // nothing reaches the world until a frame runs
    r.frame();
    expect(r.a.feedCalls).toEqual(['load a9b4ffff false', 'load a9b5ffff false']);
    events.pushUnloaded([0xa9b4ffff]);
    r.frame();
    expect(r.a.feedCalls.slice(2)).toEqual(['unload a9b4ffff']);
    expect(events.pending).toBe(0);
  });

  it('no dats yet: logged once, the world is blank (the hook stays)', async () => {
    const r = rig({ dats: null });
    expect(await r.enable()).toBe(false);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('dats');
    expect(r.host.worldDrawHook).not.toBeNull();
    expect(r.a.calls).toContain('dispose');
  });

  it('attachDats throwing: logged once, disposed, the page gets a blank world and the failure notice, never a three frame', async () => {
    const r = rig({ acgl2: fakeAcgl2({ attachThrows: true }) });
    expect(await r.enable()).toBe(false);
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('attachDats');
    expect(r.inst.info().worldFeed).toBe('none');
    expect(r.a.calls).toContain('dispose');
  });
});

describe('acgl2 camera mirror and context loss', () => {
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
});

describe('acgl2 threeOff (M6 step 5): acgl2 draws the world frame alone', () => {
  const SKY_CALLS = /^(gl:clear|begin|sky0|opaque|sky1|alpha)$/;


  it('clears colour, depth and stencil of the canvas framebuffer to the fog colour (the bytes acgl2 blends toward), before acgl2 draws', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    fogOn(0.5, 0.25, 0.75);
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
    r.bg.r = 0.1; r.bg.g = 0.2; r.bg.b = 0.3;
    expect(clearOf()).toEqual([0.1, 0.2, 0.3, 1]);
    fogOn(0.5, 0.25, 0.75);
    expect(clearOf()).toEqual([0.5, 0.25, 0.75, 1]);
    expect(r.renders).toEqual([]);
  });

  it('hides nothing from three: no hide list, the ported roots and the sky roots stay visible through the whole frame', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPresent: true });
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

  it('a Nav waypoint is acgl2\'s under threeOff: the real overlay and the real adopter hand the marker pass its beam, ring and label, and three draws nothing for it', async () => {
    // What acgl2 RECEIVES (the items), not what the adopter keeps. A recording MarkerTarget: fresh default items, kept for the check.
    class Rec implements MarkerTarget {
      active = false;
      items: MarkerItemShape[] = [];
      defineMesh(): boolean { return true; }
      removeMesh(): boolean { return true; }
      defineTexture(): boolean { return true; }
      removeTexture(): boolean { return true; }
      begin(): void { this.items = []; }
      next(): MarkerItemShape {
        const it: MarkerItemShape = { mesh: -1, x: 0, y: 0, z: 0, yaw: 0, sx: 1, sy: 1, sz: 1, r: 1, g: 1, b: 1, a: 1, blend: 0, shade: 0, tex: -1, cull: 0, far: false, depth: 0, offsetFactor: 0, offsetUnits: 0, order: 0, count: 0 };
        this.items.push(it);
        return it;
      }
    }
    const CELL = 0xa9b4001c;
    const rec = new Rec();
    const record = new MarkerRecord();
    const nav = new NavWaypointOverlay(record, (text) => ({ width: 10 + text.length * 6, height: 16 }));
    const adopter = new MarkerAdopter(record);
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPresent: true, markers: adopter, acgl2: fakeAcgl2({ markers: rec }) });
    const base = pinWorld({ cellId: CELL, x: 60, y: 60, z: 30 });
    const cam = { far: 6000, pos: [base.x, base.y + 1.7, base.z] };
    // A route 8 m away: the beam, the ground ring (within the ring range) and the label.
    nav.update({ kind: 'route', indicator: 1, current: 0, steps: [{ kind: NavStepKind.Walk, flags: 0, cell: CELL, x: 61, y: 68, z: base.y, realm: 1, distance: 8, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Reach the shrine' }] }, { x: base.x, y: base.y + 1.7, z: base.z }, false, CELL, null, cam);
    await r.enable();
    r.renders.length = 0;
    nav.emit(); // the overlay writes its items into the record, as main.ts does each frame before the frame
    r.frame();
    expect(rec.active).toBe(true);
    expect(rec.items.length).toBe(3);
    expect(rec.items.filter((i) => i.shade === 2).length).toBe(1); // the label: a sprite
    expect(rec.items.filter((i) => i.blend === 1).length).toBe(2); // the beam and the ring: additive
    // Mutation control: no waypoint, nothing for acgl2.
    nav.clear();
    nav.emit();
    r.frame();
    expect(rec.items.length).toBe(0);
    expect(rec.active).toBe(false);
  });

  it('stopAfter and gpuProbe reach the threeOff frame: the bisect ends after sky 0 / opaque / sky 1, and the probe wraps the passes', async () => {
    const run = async (stop: 'none' | 'sky' | 'opaque' | 'main', probe: 'none' | 'discard' = 'none') => {
      const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPresent: true });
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

  it('the post knob reaches the instance\'s chain every frame, and a chain with a stage on brings the frame through begin and end (the host frame is the caller)', async () => {
    const post = { debug: 'none' as 'none' | 'target' | 'identity', on: false };
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPresent: true, acgl2: fakeAcgl2({ post }) });
    await r.enable();
    const run = (): string[] => { r.a.calls.length = 0; r.frame(); return r.a.calls.filter((c) => c !== 'invalidate' && !c.startsWith('focus ')); };
    // knob 'none', no stage: the chain is asked and says no; the frame is the canvas frame
    expect(run()).toEqual(['post.active none', 'gl:clear', 'begin', 'sky0', 'opaque', 'sky1', 'alpha']);
    r.inst.handle.knobs.post = 'identity';
    post.on = true;
    const on = run();
    expect(post.debug).toBe('identity'); // the host wrote the knob into the chain before asking it
    expect(on[0]).toBe('post.active identity');
    expect(on).toContain('post.begin');
    expect(on.indexOf('post.end')).toBeGreaterThan(on.indexOf('alpha'));
    r.inst.handle.knobs.post = 'none';
    post.on = false;
    run();
    expect(post.debug).toBe('none'); // back off: the next frame says so
  });

  it('the grade record reaches the instance\'s chain every frame (post.grade): off, on, off again (E3)', async () => {
    const post = { debug: 'none' as 'none' | 'target' | 'identity', on: false, grade: undefined as boolean | undefined };
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPresent: true, acgl2: fakeAcgl2({ post }) });
    await r.enable();
    try {
      r.frame();
      expect(post.grade).toBe(false); // the shared record is off: the host wrote the switch (not left it undefined)
      gradeRecord.on = true;
      r.frame();
      expect(post.grade).toBe(true);
      gradeRecord.on = false;
      r.frame();
      expect(post.grade).toBe(false);
    } finally { gradeRecord.on = false; }
  });

  it('the god rays record reaches the instance\'s chain every frame (post.godRays), and the values the chain reads are the ones the host wrote (W4)', async () => {
    const post = { debug: 'none' as 'none' | 'target' | 'identity', on: false, godRays: undefined as unknown, godRaysAtActive: undefined as unknown, strengthAtActive: undefined as number | undefined };
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPresent: true, acgl2: fakeAcgl2({ post }) });
    await r.enable();
    try {
      godRaysRecord.strength = 0.4;
      r.frame();
      expect(post.godRays).toBe(godRaysRecord); // the chain's stage reads this object: it is the shared record
      // ... and it was in the chain BEFORE the chain was asked `active()` (the stages' `enabled()` read it there): captured inside the fake's active(), on the very first frame
      expect(post.godRaysAtActive).toBe(godRaysRecord);
      expect(post.strengthAtActive).toBe(0.4);
      godRaysRecord.strength = 0.6; godRaysRecord.x = 0.7;
      r.frame();
      expect(post.strengthAtActive).toBe(0.6);
      expect((post.godRays as { strength: number; x: number }).strength).toBe(0.6);
      expect((post.godRays as { strength: number; x: number }).x).toBe(0.7);
    } finally { godRaysRecord.strength = 0; godRaysRecord.x = 0.5; }
  });

  it('switching acgl2 off releases the post chain once (no frames run, so the chain\'s idle release cannot); switching it on again does not', async () => {
    const post = { debug: 'none' as 'none' | 'target' | 'identity', on: true, releases: 0 };
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPresent: true, acgl2: fakeAcgl2({ post }) });
    await r.enable();
    r.frame();
    expect(post.releases).toBe(0);
    r.inst.setEnabled(false);
    expect(post.releases).toBe(1);
    r.inst.setEnabled(false);
    expect(post.releases).toBe(2); // idempotent: a second off is another harmless release of nothing
    const n = post.releases;
    r.inst.setEnabled(true);
    expect(post.releases).toBe(n);
  });

  it('a threeOff frame bumps the frame counter the black-frame watcher reads, drawn or cleared (a switched-off frame is cleared)', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.enable();
    const n0 = acgl2FrameCount();
    r.frame();
    expect(acgl2FrameCount()).toBe(n0 + 1);
    r.state.outdoors = false;
    r.frame();
    expect(acgl2FrameCount()).toBe(n0 + 2);
    r.inst.setEnabled(false);
    const n1 = acgl2FrameCount();
    r.frame(); // switched off: a cleared frame, counted like any other
    expect(acgl2FrameCount()).toBe(n1 + 1);
  });

  it('the world markers are acgl2\'s on every drawn frame, with nothing kept between frames (three draws nothing)', async () => {
    const TARGET = {} as MarkerTarget;
    const obj = new TestNode();
    const seen: Array<MarkerTarget | null> = [];
    const ad = { frame: (t: MarkerTarget | null) => { seen.push(t); return t ? 1 : 0; }, release: () => {} } as unknown as MarkerAdopter;
    const r = rig({ search: '?acgl2=1', skyPresent: true, markers: ad, acgl2: fakeAcgl2({ markers: TARGET }) });
    await r.enable();
    seen.length = 0;
    for (let i = 0; i < 6; i++) r.frame();
    expect(seen).toEqual(Array(6).fill(TARGET));
    expect(obj.visible).toBe(true); // nothing is hidden: three draws nothing
    expect(r.renders).toEqual([]);
  });

  it('an adopter refusing a layer does not take the sky back: the layer is absent, the sky passes still run', async () => {
    const veil: SkyVeilAdopter = { frame: () => 'refused', release: () => {} } as unknown as SkyVeilAdopter;
    const mkRig = (search: string) => rig({
      search, skyPresent: true, skyVeil: veil,
      acgl2: Object.assign(fakeAcgl2(), { sky: { veil: {} as SkyVeilTarget } }) as ReturnType<typeof fakeAcgl2>,
    });
    const r = mkRig('?acgl2=1&acgl2threeoff=1&acgl2skyveil=1');
    await r.enable();
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => /^sky[01]$/.test(c))).toEqual(['sky0', 'sky1']);
    expect(r.renders).toEqual([]);
  });

  it.each([
    ['not outdoors and no cell feed', (r: ReturnType<typeof rig>) => { r.state.outdoors = false; }],
    ['a lost context', (r: ReturnType<typeof rig>) => { r.canvas.dispatchEvent(new Event('webglcontextlost')); }],
  ])('%s: a cleared frame, acgl2 draws nothing, three is never asked (no render, no plain)', async (_name, arrange) => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1', skyPresent: true });
    await r.enable();
    arrange(r);
    r.a.calls.length = 0;
    r.glCalls.length = 0;
    r.frame();
    expect(r.renders).toEqual([]);
    expect(r.a.calls.filter((c) => /^(begin|sky0|opaque|sky1|alpha)$/.test(c))).toEqual([]);
    expect(r.glCalls.some((c) => c.startsWith('clear '))).toBe(true);
  });

  it('the hook is in before the module arrives (the frames meanwhile are clears, not three draws)', async () => {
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

  it('turning the switch off keeps the hook (a blank world); dispose removes the hook', async () => {
    const r = rig({ search: '?acgl2=1&acgl2threeoff=1' });
    await r.enable();
    r.inst.setEnabled(false);
    expect(r.host.worldDrawHook).not.toBeNull();
    r.frame();
    expect(r.renders).toEqual([]);
    r.inst.setEnabled(true);
    r.inst.dispose();
    expect(r.host.worldDrawHook).toBeNull();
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
    r.host.cameraRecord.setPose(0xa9 * 192 + 10, 50, 0xb4 * 192 + 5, 0, 0, 0, 1); r.host.cameraRecord.update();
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
    expect(bare.inst.creatureViews.open('paperdoll')).toBeNull(); // an instance with no viewports: the view is declined (the caller keeps its own draw)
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

  it('an acgl2 frame hands the adopter the manager', async () => {
    const { ad, events } = adopterLog();
    const r = rig({ worldParticles: ad, acgl2: fakeAcgl2({ particles: MGR }) });
    await r.enable();
    r.frame();
    expect(events).toEqual(['frame mgr']);
    r.frame();
    expect(events).toEqual(['frame mgr', 'frame mgr']); // every drawn frame adopts again: there is no knob that hands the emitters back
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

  it('a frame acgl2 itself throws in (the switch turns itself off) releases its emitter copies, and nothing is handed to three', async () => {
    const { ad, events } = adopterLog();
    const r = rig({ worldParticles: ad, acgl2: fakeAcgl2({ throwIn: 'drawOpaque', particles: MGR }) });
    await r.enable();
    r.frame();
    expect(r.inst.handle.enabled).toBe(false);
    expect(last(events)).toBe('release');
  });
});

describe('acgl2 horizon ring on the installation: acgl2 draws it while it draws the frame (M6)', () => {
  const TARGET = { active: false } as unknown as HorizonRingTarget;
  /** A recording stand-in for the adopter. */
  function adopterLog(_root: null, opts: { frameThrows?: boolean } = {}) {
    const events: string[] = [];
    const ad = {
      frame: (t: HorizonRingTarget | null) => { events.push(t === null ? 'frame null' : 'frame target'); if (opts.frameThrows) throw new Error('horizon adopter broke'); },
      release: () => { events.push('release'); },
    } as unknown as HorizonAdopter;
    return { ad, events };
  }

  it('hands the adopter the instance ring on every drawn frame, and three is never asked to render', async () => {
    const { ad, events } = adopterLog(null);
    const r = rig({ horizon: ad, acgl2: fakeAcgl2({ horizon: TARGET }) });
    await r.enable();
    r.frame();
    r.frame();
    expect(events).toEqual(['frame target', 'frame target']);
    expect(r.renders).toEqual([]);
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

describe('acgl2 Enhanced sky layers on the installation: each adopter gets its target, and a layer acgl2 cannot draw is absent', () => {
  const sky = { cloud: { active: false }, veil: { active: false }, detail: { active: false }, setDisc: () => true };
  const GRAD = { active: false } as unknown as SkyGradientTarget;
  const mk = (opts: { throws?: boolean; verdict?: 'taken' | 'refused' } = {}) => {
    const seen = { grad: [] as unknown[], cloud: [] as unknown[], veil: [] as unknown[], detail: [] as unknown[] };
    const v = (k: 'cloud' | 'veil' | 'detail') => (t: unknown) => { seen[k].push(t); if (opts.throws) throw new Error(`${k} adopter broke`); return t === null ? 'off' : opts.verdict ?? 'taken'; };
    const grad = { frame: (t: unknown) => { seen.grad.push(t); return t === null ? 'off' : 'taken'; }, release: () => {} } as unknown as SkyGradientAdopter;
    const cloud = { frame: v('cloud'), release: () => {} } as unknown as SkyCloudAdopter;
    const veil = { frame: v('veil'), release: () => {} } as unknown as SkyVeilAdopter;
    const detail = { frame: v('detail'), release: () => {} } as unknown as SkyDetailAdopter;
    return { seen, grad, cloud, veil, detail };
  };
  const build = (m: ReturnType<typeof mk>, withSky = true) => rig({
    skyPresent: true, skyGradient: m.grad, skyClouds: m.cloud, skyVeil: m.veil, skyDetail: m.detail,
    acgl2: Object.assign(fakeAcgl2(), withSky ? { skyGradient: GRAD, sky } : {}) as ReturnType<typeof fakeAcgl2>,
  });

  it('the gradient and the three layer adopters get their targets, the sky passes run, and three is never asked to render', async () => {
    const m = mk();
    const r = build(m);
    await r.enable();
    r.a.calls.length = 0;
    r.frame();
    expect(m.seen.grad).toEqual([GRAD]);
    expect(m.seen.cloud).toEqual([sky.cloud]);
    expect(m.seen.veil).toEqual([sky.veil]);
    expect(m.seen.detail).toEqual([sky]);
    expect(r.a.calls.filter((c) => /^(begin|sky0|opaque|sky1|alpha)$/.test(c))).toEqual(['begin', 'sky0', 'opaque', 'sky1', 'alpha']);
    expect(r.renders).toEqual([]);
  });

  it('an instance without a layer\'s detail never calls that adopter; without a sky no sky pass runs and no adopter is called', async () => {
    const m = mk();
    const bare = build(m, false);
    await bare.enable();
    bare.frame();
    expect(m.seen.cloud).toEqual([]);
    expect(m.seen.veil).toEqual([]);
    expect(m.seen.detail).toEqual([]);
    const none = mk();
    const r = rig({ skyGradient: none.grad, skyClouds: none.cloud, skyVeil: none.veil, skyDetail: none.detail, acgl2: Object.assign(fakeAcgl2(), { skyGradient: GRAD, sky }) as ReturnType<typeof fakeAcgl2> });
    await r.enable();
    r.a.calls.length = 0;
    r.frame();
    expect([none.seen.grad, none.seen.cloud, none.seen.veil, none.seen.detail]).toEqual([[], [], [], []]);
    expect(r.a.calls.filter((c) => /^sky[01]$/.test(c))).toEqual([]);
  });

  it('a layer an adopter refuses is absent but the sky passes still run; an adopter that throws is logged and released, and the frame still draws', async () => {
    const refuse = mk({ verdict: 'refused' });
    const r = build(refuse);
    await r.enable();
    r.a.calls.length = 0;
    r.frame();
    expect(r.a.calls.filter((c) => /^sky[01]$/.test(c))).toEqual(['sky0', 'sky1']);
    const boom = mk({ throws: true });
    const t = build(boom);
    await t.enable();
    t.frame();
    expect(t.logs.some((l) => l.includes('sky cloud detail threw'))).toBe(true);
    expect(t.logs.some((l) => l.includes('sky veil threw'))).toBe(true);
    expect(t.inst.handle.enabled).toBe(true);
    expect(t.a.calls).toContain('opaque');
  });

  it('a layer taken last frame is released once when the sky goes away, then not called again', async () => {
    const m = mk();
    let on = true;
    const r = rig({
      skyPresentFn: () => on, skyGradient: m.grad, skyClouds: m.cloud, skyVeil: m.veil, skyDetail: m.detail,
      acgl2: Object.assign(fakeAcgl2(), { skyGradient: GRAD, sky }) as ReturnType<typeof fakeAcgl2>,
    });
    await r.enable();
    r.frame();
    on = false;
    r.frame(); r.frame();
    expect(m.seen.cloud).toEqual([sky.cloud, null]);
    expect(m.seen.grad).toEqual([GRAD, null]);
  });
});

describe('acgl2 world-ready source (the portal tunnel hold, C0w)', () => {
  const READY = () => ({ r: { programsReady: true, uploadDebt: 3, waitingBlocks: 0 } });

  it('reports null while acgl2 is off, the core readiness while it draws, and null again once it is switched off', async () => {
    const r = rig({ acgl2: fakeAcgl2({ ready: READY() }) });
    await r.settle();
    r.inst.setEnabled(false); // the install turns acgl2 on at boot; the switch off is a blank world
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
    off.inst.setEnabled(false);
    off.a.calls.length = 0;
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

describe('?cellbounds: the install frame step hands the switch to the core', () => {
  afterEach(() => { setCellBoundsOverride(null); });

  it('every drawn frame calls setCellBounds with the switch value of that frame', async () => {
    const seen: boolean[] = [];
    const a = fakeAcgl2();
    a.setCellBounds = (on) => { seen.push(on); };
    const r = rig({ acgl2: a });
    expect(await r.enable()).toBe(true);
    for (const on of [true, false, true]) { setCellBoundsOverride(on); r.frame(); }
    expect(seen).toEqual([true, false, true]);
    setCellBoundsOverride(null); // handed back to the page switch
    r.frame();
    expect(seen[3]).toBe(cellBoundsOn());
  });
});

describe('E7: the weapon glow adopter is called by the install hook (feed -> adopter -> acgl2 setGlow)', () => {
  const FIRE_DEF = [0, 0.6, 0, 1.0, 0.55, 0.22, 1.8, 8];
  /** A feed with one held copy (handle 7, item 99) and no pose work: the hook only asks it for its held copies. */
  const stubFeed = () => ({ attach() {}, detach() {}, release() {}, update() {}, forEachHeldCopy: (v: (h: number, g: number) => void) => { v(7, 99); }, handleOf: () => -1, counts: {} }) as unknown as NonNullable<Parameters<typeof installAcgl2>[0]['objects']>['feed'];
  function weaponRig(gain: number) {
    const calls: Array<[number, number[] | null]> = [];
    const a = fakeAcgl2();
    (a as unknown as { serverObjects: unknown }).serverObjects = { litObjects: 0, setGlow: (h: number, def: ArrayLike<number> | null) => { calls.push([h, def ? Array.from(def) : null]); return true; } };
    const record = createGlowRecord();
    record.weaponGain = gain;
    const adopter = new WeaponGlowAdopter({ ownItemUiEffects: (g) => (g === 99 ? UI_EFFECTS_FIRE : undefined), objectOf: () => undefined, liveProjectiles: () => [] }, record);
    const r = rig({ acgl2: a, objects: { feed: stubFeed() }, weaponGlow: adopter });
    return { r, calls, record, adopter };
  }

  it('a drawn frame with the weapon gain on gives the held copy\'s handle the Fire light; the same frame at gain 0 gives acgl2 nothing', async () => {
    const on = weaponRig(0.8);
    expect(await on.r.enable()).toBe(true);
    on.r.frame();
    expect(on.calls).toEqual([[7, FIRE_DEF]]);
    const off = weaponRig(0);
    expect(await off.r.enable()).toBe(true);
    off.r.frame();
    expect(off.calls).toEqual([]);
  });

  it('the gain going to 0 takes the light back on the next frame, and switching acgl2 off or a frame acgl2 cannot draw releases it too', async () => {
    const g = weaponRig(0.8);
    await g.r.enable();
    g.r.frame();
    g.record.weaponGain = 0;
    g.r.frame();
    expect(g.calls).toEqual([[7, FIRE_DEF], [7, null]]);
    // an undrawable frame (indoors with no cell feed): the adopter is released, and a lit one starts over
    g.record.weaponGain = 0.8;
    g.r.frame();
    expect(g.calls.length).toBe(3);
    g.r.state.outdoors = false;
    g.r.frame();
    expect(g.calls[3]).toEqual([7, null]);
    g.r.state.outdoors = true;
    g.r.frame();
    expect(g.calls[4]).toEqual([7, FIRE_DEF]);
    g.r.inst.setEnabled(false);
    expect(g.calls[5]).toEqual([7, null]);
  });
});

describe('the hover highlight adopter is called by the install hook (feed update -> adopter -> release)', () => {
  function hoverRig(over: { frameThrows?: boolean; noFeed?: boolean } = {}) {
    const log: string[] = [];
    const feed = { attach() {}, detach() {}, release() { log.push('feed.release'); }, update() { log.push('feed.update'); }, forEachHeldCopy() {}, handleOf: () => -1, counts: {} } as unknown as NonNullable<Parameters<typeof installAcgl2>[0]['objects']>['feed'];
    const adopter = { frame() { log.push('hover.frame'); if (over.frameThrows) throw new Error('boom'); }, release() { log.push('hover.release'); } } as unknown as HoverHighlightAdopter;
    const a = fakeAcgl2();
    (a as unknown as { serverObjects: unknown }).serverObjects = { litObjects: 0, setGlow: () => true }; // the layer the feed attaches to (as the weapon glow rig gives it)
    const r = rig({ acgl2: a, objects: over.noFeed ? undefined : { feed }, hoverHighlight: adopter });
    return { r, log };
  }
  it('frame runs after the feed update in a drawn frame', async () => {
    const h = hoverRig();
    expect(await h.r.enable()).toBe(true);
    h.log.length = 0;
    h.r.frame();
    expect(h.log.indexOf('feed.update')).toBeGreaterThan(-1);
    expect(h.log.indexOf('hover.frame')).toBeGreaterThan(h.log.indexOf('feed.update'));
  });
  it('release is called when there is no object feed', async () => {
    const h = hoverRig({ noFeed: true });
    expect(await h.r.enable()).toBe(true);
    h.log.length = 0;
    h.r.frame();
    expect(h.log).toContain('hover.release');
    expect(h.log).not.toContain('hover.frame');
  });
  it('release is called when frame throws, and the frame is not failed', async () => {
    const h = hoverRig({ frameThrows: true });
    expect(await h.r.enable()).toBe(true);
    h.log.length = 0;
    h.r.frame();
    expect(h.log.filter((x) => x.startsWith('hover.'))).toEqual(['hover.frame', 'hover.release']);
  });
});

describe('covered loading wiring (coverLoad.ts)', () => {
  const BLOCK = 0xa9b4ffff;
  /** A drawing install whose fake instance has the deferred builds, with a hub fed by a landblock events record. */
  const covered = async (opts: { throwIn?: 'drawOpaque' } = {}) => {
    const events = new LandblockEvents();
    const a = fakeAcgl2(opts);
    Object.assign(a, {
      setDeferredBuilds: (on: boolean) => { a.feedCalls.push(`deferred ${on}`); },
      stepBuild: () => false, queuedBuilds: () => 0, owedBlocks: () => 0, freeBlockSlots: 100,
    });
    const h = rig({ acgl2: a, hub: new Acgl2FeedHub(undefined, events), coverLoadOn: () => true });
    expect(await h.enable()).toBe(true);
    a.feedCalls.length = 0;
    return { h, a, events };
  };

  it('the draw and the pacer both measure from the focus the host supplies, not the camera block', async () => {
    const events = new LandblockEvents();
    const a = fakeAcgl2();
    Object.assign(a, { setDeferredBuilds: () => {}, stepBuild: () => false, queuedBuilds: () => 0, owedBlocks: () => 0, freeBlockSlots: 100 });
    // The player is at 0x01E9 (a dungeon); the camera floors to another block.
    const h = rig({ acgl2: a, hub: new Acgl2FeedHub(undefined, events), coverLoadOn: () => true, coverFocus: (out) => { out.bx = 0x01; out.by = 0xe9; } });
    expect(await h.enable()).toBe(true);
    h.host.cameraRecord.setPose(0xa9 * 192 + 10, 50, 0xb4 * 192 + 5, 0, 0, 0, 1); h.host.cameraRecord.update();
    a.calls.length = 0;
    h.frame();
    h.inst.coverLoad.step(true);
    const focus = a.calls.filter((c) => c.startsWith('focus'));
    expect(focus.length).toBeGreaterThanOrEqual(2);
    expect(new Set(focus)).toEqual(new Set(['focus 1e9ffff']));
  });

  it('the handle and the installation share the pacer, and a covered step hands the streamed blocks over while nothing is drawn', async () => {
    const { h, a, events } = await covered();
    expect(h.inst.handle.coverLoad).toBe(h.inst.coverLoad);
    events.pushLoaded([BLOCK]);
    expect(h.inst.worldReady.owed!()).toBe(1);
    h.inst.coverLoad.step(true);
    expect(a.feedCalls).toEqual(['deferred true', 'load a9b4ffff false']);
    expect(h.inst.worldReady.owed!()).toBe(0);
  });

  it('switching acgl2 off hands over what is queued and ends the deferred builds', async () => {
    const { h, a, events } = await covered();
    h.inst.coverLoad.budgetMs = 0;
    events.pushLoaded([BLOCK, 0xa9b5ffff, 0xa9b6ffff]);
    h.inst.coverLoad.step(true);
    a.feedCalls.length = 0;
    h.inst.setEnabled(false);
    expect(a.feedCalls.filter((c) => c.startsWith('load'))).toHaveLength(2);
    expect(a.feedCalls).toContain('deferred false');
    expect(h.inst.coverLoad.pacing).toBe(false);
  });

  it('a failed frame ends the pacing without calling the dead instance again', async () => {
    const { h, a, events } = await covered({ throwIn: 'drawOpaque' });
    h.inst.coverLoad.budgetMs = 0;
    events.pushLoaded([BLOCK, 0xa9b5ffff]);
    h.inst.coverLoad.step(true);
    a.feedCalls.length = 0;
    h.frame(); // the draw throws: the install fails
    h.inst.coverLoad.step(true);
    expect(h.inst.coverLoad.pacing).toBe(false);
    expect(a.feedCalls).toEqual([]);
    expect(h.inst.worldReady.owed!()).toBeUndefined();
  });
});

describe('the link queue on the host side', () => {
  /** A fake instance whose base programs are still linking until `linked()` is called. */
  const building = () => {
    let listener: ((why: string | null) => void) | null = null;
    const state = { core: false, linking: true, prepared: [] as unknown[] };
    const a = fakeAcgl2({ linkFail: 'finishPrograms must not be asked' });
    Object.defineProperties(a, {
      linksAsync: { get: () => true },
      coreReady: { get: () => state.core },
      linking: { get: () => state.linking },
    });
    Object.assign(a, {
      onCoreReady: (fn: (why: string | null) => void) => { listener = fn; },
      prepare: (plan: unknown) => { state.prepared.push(plan); },
      readiness: () => ({ programsReady: state.core, uploadDebt: 0, waitingBlocks: 0 }),
      settleUploads: () => 0,
    });
    return { a, state, linked: (why: string | null = null) => { state.core = why === null; state.linking = false; listener!(why); } };
  };

  it('a build whose programs are still linking is on, draws clear frames, and reports building (never null) until the core is up', async () => {
    const b = building();
    const r = rig({ acgl2: b.a, linkQueueOn: () => true });
    expect(await r.enable()).toBe(true);
    r.frame();
    expect(b.a.calls).toContain('attachDats');
    expect(b.a.calls).not.toContain('begin');
    expect(r.inst.info().building).toBe(true);
    expect(r.inst.info().failure).toBeNull();
    expect(r.inst.worldReady.readiness()).toEqual({ programsReady: false, uploadDebt: 0, waitingBlocks: 0 });
    const gate = createWorldReadyGate(() => r.inst.worldReady);
    gate.arm(0); gate.tick(16);
    expect(gate.hold(16)).toBe(true);
    b.linked();
    b.a.calls.length = 0;
    r.frame();
    expect(b.a.calls).toContain('begin');
    expect(r.inst.info().building).toBe(false);
    gate.tick(32);
    expect(gate.hold(32)).toBe(false);
  });

  it('a base link that fails is the usual failure: blank world, the notice, no held tunnel', async () => {
    const b = building();
    const notices: Array<string | null> = [];
    const r = rig({ acgl2: b.a, linkQueueOn: () => true, notices });
    await r.enable();
    b.linked('program link failed: land');
    expect(r.inst.info().failure).toContain('land');
    expect(r.inst.handle.enabled).toBe(false);
    expect(notices.at(-1)).not.toBeNull();
    expect(r.inst.worldReady.readiness()).toBeNull();
  });

  it('a build waits for a link in flight on the context, reporting building, then happens', async () => {
    const r = rig({ linkQueueOn: () => true });
    const pending: Array<() => void> = [];
    const queue = linkQueueFor(r.renderer.getContext() as unknown as WebGL2RenderingContext, { parallel: false, timers: { now: () => 0, set: (fn) => { pending.push(fn); return pending.length; }, clear: () => {} } });
    queue.submit({ name: 'land', issue: () => {}, linked: () => {}, abandon: () => {} });
    pending.shift()!();
    expect(queue.inFlight).toBe(true);
    expect(await r.enable()).toBe(false);
    expect(r.loads.inits).toEqual([]);
    expect(r.inst.worldReady.readiness()).toEqual({ programsReady: false, uploadDebt: 0, waitingBlocks: 0 });
    pending.shift()!();
    expect(r.loads.inits.length).toBe(1);
    expect((r.loads.inits[0] as { linkQueue?: boolean }).linkQueue).toBe(true);
    expect(r.inst.handle.enabled).toBe(true);
  });

  it('switched off while waiting, nothing is built and nothing is held', async () => {
    const r = rig({ linkQueueOn: () => true });
    const pending: Array<() => void> = [];
    const queue = linkQueueFor(r.renderer.getContext() as unknown as WebGL2RenderingContext, { parallel: false, timers: { now: () => 0, set: (fn) => { pending.push(fn); return pending.length; }, clear: () => {} } });
    queue.submit({ name: 'land', issue: () => {}, linked: () => {}, abandon: () => {} });
    pending.shift()!();
    await r.enable();
    r.inst.setEnabled(false);
    expect(r.inst.worldReady.readiness()).toBeNull();
    pending.shift()!();
    expect(r.loads.inits).toEqual([]);
  });

  it('the arrival asks the instance to start the programs the settings draw with; with the switch off it is not asked', async () => {
    const effects = { grade: false, water: true, foliage: true, godRays: true };
    for (const [on, asked] of [[true, 1], [false, 0]] as const) {
      const b = building();
      const r = rig({ acgl2: b.a, linkQueueOn: () => on, gfxEffects: () => effects });
      await r.enable();
      const gate = createWorldReadyGate(() => r.inst.worldReady);
      gate.arm(0); gate.tick(16); gate.tick(32);
      expect(b.state.prepared.length).toBe(asked);
      if (on) expect(b.state.prepared[0]).toMatchObject({ sway: true, detailFade: true, water: 1, godRays: true, softGlow: false, grass: null });
    }
  });

  it('a restored context holds the notice until the programs have linked', async () => {
    const b = building();
    const notices: Array<string | null> = [];
    const r = rig({ acgl2: b.a, linkQueueOn: () => true, notices });
    await r.enable();
    b.linked();
    r.canvas.dispatchEvent(new Event('webglcontextlost'));
    const before = notices.length;
    b.state.core = false;
    r.canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(b.a.calls).toContain('restore');
    expect(notices.length).toBe(before);
    expect(r.inst.worldReady.readiness()).toEqual({ programsReady: false, uploadDebt: 0, waitingBlocks: 0 });
    b.linked();
    expect(notices.at(-1)).toBeNull();
    r.frame();
    expect(b.a.calls).toContain('begin');
  });

  const fakeQueue = (r: ReturnType<typeof rig>) => {
    const pending: Array<() => void> = [];
    const queue = linkQueueFor(r.renderer.getContext() as unknown as WebGL2RenderingContext, { parallel: false, timers: { now: () => 0, set: (fn) => { pending.push(fn); return pending.length; }, clear: () => {} } });
    return { queue, run: () => { pending.shift()!(); }, job: { name: 'land', issue: () => {}, linked: () => {}, abandon: () => {} } };
  };

  it('a view refused during a link no world frame saw is drawn again once nothing is in flight', async () => {
    const b = building();
    let redraws = 0;
    const r = rig({ acgl2: b.a, linkQueueOn: () => true, onRestored: () => { redraws++; } });
    const q = fakeQueue(r);
    await r.enable();
    b.linked();
    const before = redraws;
    q.queue.submit(q.job);
    q.run();
    q.queue.missedRead(); // what a refused offscreen read does
    expect(redraws).toBe(before);
    q.run(); // the link is done; no world frame was drawn meanwhile
    expect(redraws).toBe(before + 1);
    r.inst.dispose();
    q.queue.submit(q.job);
    q.run();
    q.queue.missedRead();
    q.run();
    expect(redraws).toBe(before + 1);
  });

  it('a lost context drops the links in flight', async () => {
    const b = building();
    const r = rig({ acgl2: b.a, linkQueueOn: () => true });
    const q = fakeQueue(r);
    await r.enable();
    q.queue.submit(q.job);
    q.run();
    expect(q.queue.inFlight).toBe(true);
    r.canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(q.queue.busy).toBe(false);
  });

  it('the gate hears whether the CORE is still building, and the programs\' times', async () => {
    const b = building();
    Object.defineProperty(b.a, 'programReadyAt', { get: () => ({ land: 1 }) });
    const r = rig({ acgl2: b.a, linkQueueOn: () => true });
    await r.enable();
    expect(r.inst.worldReady.coreBuilding!()).toBe(true);
    b.linked();
    expect(r.inst.worldReady.coreBuilding!()).toBe(false);
    expect(r.inst.worldReady.programReadyAt!()).toEqual({ land: 1 });
  });

  it('dispose while the core is still linking tears down, and a late answer changes nothing', async () => {
    const b = building();
    const notices: Array<string | null> = [];
    const r = rig({ acgl2: b.a, linkQueueOn: () => true, notices });
    await r.enable();
    r.inst.dispose();
    const n = notices.length;
    b.linked('late');
    expect(b.a.calls).toContain('dispose');
    expect(notices.length).toBe(n);
  });
});

describe('the programs made at the front door that nobody claimed', () => {
  /** A host with one program in the bank of its context and an instance that records what `prepare` found there. */
  const banked = async (acgl2: ReturnType<typeof fakeAcgl2>) => {
    const seen: string[] = [];
    const r = rig({ acgl2, linkQueueOn: () => true, gfxEffects: () => ({ ...presetEffects('high') }) });
    const gl = r.renderer.getContext() as unknown as WebGL2RenderingContext;
    linkQueueFor(gl, { parallel: true });
    const bank = programBankFor(gl);
    bank.add({ kind: 'scene', name: 'land', vertex: 'v', fragment: 'f' });
    acgl2.prepare = () => { seen.push(`prepare ${bank.size} ${bank.closed}`); };
    await r.settle();
    return { r, bank, gl, seen };
  };

  it('are deleted after the first world frame, the feature programs claimed first', async () => {
    const { r, bank, gl, seen } = await banked(fakeAcgl2());
    expect(peekProgramBank(gl)).toBe(bank);
    expect([bank.size, bank.closed, seen.length]).toEqual([1, false, 0]);
    r.frame();
    expect(r.inst.drewFrame()).toBe(true);
    expect(seen).toEqual(['prepare 1 false']);
    expect([bank.size, bank.closed]).toEqual([0, true]);
    r.frame();
    expect(seen.length).toBe(1);
  });

  it('are kept while the world frame is a clear', async () => {
    const { r, bank } = await banked(fakeAcgl2());
    r.state.outdoors = false;
    r.frame();
    expect(r.inst.drewFrame()).toBe(false);
    expect([bank.size, bank.closed]).toEqual([1, false]);
  });

  it('are deleted when the install fails or goes away', async () => {
    const failed = await banked(fakeAcgl2({ throwIn: 'drawOpaque' }));
    failed.r.frame();
    expect(failed.bank.closed).toBe(true);
    const disposed = await banked(fakeAcgl2());
    disposed.r.inst.dispose();
    expect(disposed.bank.closed).toBe(true);
  });
});

describe('what the front door guesses is what build() passes to the instance', () => {
  const caps = { multiDraw: {}, parallelShaderCompile: false } as unknown as Parameters<typeof earlyProgramsInput>[3];
  /** The instance's program choices, read off the real install: its factory's `init` and the plan `prepare` gets. */
  const built = async (preset: GfxPreset, search: string, oneCopy: boolean) => {
    const acgl2 = fakeAcgl2();
    const plans: unknown[] = [];
    acgl2.prepare = (plan: unknown) => { plans.push(plan); };
    const r = rig({ acgl2, search, linkQueueOn: () => true, oneCopyOn: () => oneCopy, rainDrops: () => rainDropsOn(preset), gfxEffects: () => ({ ...presetEffects(preset) }) });
    await r.settle();
    r.inst.worldReady.prepare!();
    const init = r.loads.inits[0] as unknown as { textures: { filterSpace: string }; particleRecords?: boolean; executor: { multidraw: boolean }; look: string; oneCopy: boolean; linkQueue?: boolean };
    return {
      features: plans[0], look: init.look, oneCopy: init.oneCopy, params: { filter: init.textures.filterSpace, particles: init.particleRecords === true },
      multiDraw: init.executor.multidraw, queued: init.linkQueue === true,
    };
  };
  const guessed = (preset: GfxPreset, search: string, oneCopy: boolean) => earlyProgramsInput(
    { search, softwareGpu: false, oneCopyOn: () => oneCopy, storage: storageWith(preset) } as unknown as Parameters<typeof earlyProgramsInput>[0],
    { shaderParamsFor: (_caps, filter, particles) => ({ filter, particles }) as never, particleStoreGate: () => null }, {} as WebGL2RenderingContext, caps);

  for (const preset of ['classic', 'low', 'medium', 'high'] as const) {
    it(preset, async () => {
      // The second row turns every page argument away from its default (particle records are off on a plain test page, on in the second row).
      for (const [search, oneCopy] of [['', true], ['?acgl2filter=linear&acgl2exec=multidraw&acgl2grass=1', false]] as const) {
        forceRecords.on = search !== '';
        try { expect(await built(preset, search, oneCopy), search).toEqual(guessed(preset, search, oneCopy)); } finally { forceRecords.on = false; }
      }
    });
  }
});

describe('the install tells the front door when the arrival has a picture (frontdoor/doorLinks.ts)', () => {
  const gate = () => { const links = new DoorLinks(); return { links, arrived: vi.spyOn(links, 'arrived') }; };

  it('of a world frame drawn: an arrival without a tunnel', async () => {
    const g = gate();
    const r = rig({ search: '?acgl2=1', links: g.links });
    await r.settle();
    expect(g.arrived).not.toHaveBeenCalled();
    r.frame();
    expect(g.arrived).toHaveBeenCalled();
  });

  it('of a context lost, and of the tunnel closed', async () => {
    const g = gate();
    const r = rig({ search: '?acgl2=1', links: g.links });
    await r.settle();
    r.inst.portalTunnel.open(1);
    r.inst.portalTunnel.close();
    expect(g.arrived).toHaveBeenCalledTimes(1);
    r.canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(g.arrived).toHaveBeenCalledTimes(2);
  });
});
