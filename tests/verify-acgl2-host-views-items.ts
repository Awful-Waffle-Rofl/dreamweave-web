/**
 * The creature view's held items and emitters (C11b: the front door doll's held items and DefaultScript emitters), over the real `CreatureViewsHost`
 * and a recording fake viewport: an item is its own object attached to the holder at the Setup's holding location, an emitter starts on the viewport
 * object's handle, everything an item or emitter made goes with the figure, and a build the viewport or the appearance layer refuses leaves nothing behind.
 */
import { describe, expect, it } from 'vitest';
import { CreatureViewsHost, type Acgl2ViewportLike, type CreatureViewHostDeps, type ViewParticlesLike } from '../packages/renderer/src/dreamweave/acgl2/creatureViews.js';

interface Rig {
  host: CreatureViewsHost;
  log: string[];
  state: { dressOk: boolean; attachOk: boolean; createOk: boolean; hasAttach: boolean; hasParticles: boolean; live: Set<number> };
}

function rig(): Rig {
  const log: string[] = [];
  const state: Rig['state'] = { dressOk: true, attachOk: true, createOk: true, hasAttach: true, hasParticles: true, live: new Set() };
  let next = 10;
  let nextEmitter = 100;
  const objects: Acgl2ViewportLike['objects'] = {
    create: (init) => { if (!state.createOk) return -1; const h = next++; log.push(`create ${h} setup=${init.setupId.toString(16)} scale=${init.objScale}`); return h; },
    remove: (h) => { log.push(`remove ${h}`); return true; },
    setTranslucency: () => true, setLuminosity: () => true, setDiffuse: () => true,
    attach: (holder, item, location, placement) => { log.push(`attach ${holder} ${item} ${location} ${placement}`); return state.attachOk; },
  };
  const vp: Acgl2ViewportLike = {
    get objects() { return state.hasAttach ? objects : { ...objects, attach: undefined }; },
    setCamera: () => undefined, setLight: () => undefined, placeAtOrigin: () => true,
    offscreen: () => ({ target: {}, read: () => true }), render: () => null, dispose: () => undefined,
  };
  const particles: ViewParticlesLike = {
    start: (info, parent, part, offset) => { const e = nextEmitter++; state.live.add(e); log.push(`emit ${e} info=${info.toString(16)} parent=${parent} part=${part} offset=${offset ? `${offset.x},${offset.y},${offset.z}` : 'none'}`); return e; },
    stop: (e) => { log.push(`stop ${e}`); state.live.delete(e); return true; },
    destroy: (e) => { log.push(`destroy ${e}`); state.live.delete(e); return true; },
    update: (dt) => { log.push(`update ${dt}`); },
    emitterOf: (e) => (state.live.has(e) ? { isDone: false } : undefined),
  };
  const deps: CreatureViewHostDeps = {
    instance: () => ({
      viewports: { create: () => vp },
      appearance: { set: (h, input) => { log.push(`dress ${h} ${input ? 'on' : 'off'}`); return state.dressOk || input === null; }, complete: () => true },
      particles: state.hasParticles ? particles : null,
      invalidateGlState: () => undefined,
    }),
    wanted: () => true, contextLost: () => false, resetState: () => undefined, log: () => undefined,
  };
  return { host: new CreatureViewsHost(deps), log, state };
}

const FIG = { setupId: 0x02000001, objScale: 1.2 };
const SWORD = {
  setupId: 0x02000201, objScale: 1.5, desc: { animPartChanges: [{ partIndex: 1, partId: 0x01000009 }] },
  appearance: { perPartTextureOverrides: new Map([[0, new Map([[0x05000001, 0x05000002]])]]), paletteColors: [1, 2] },
};

describe('creature view: held items', () => {
  it('an item is its own object (own setup and scale), attached to the holder at the location and placement', () => {
    const r = rig();
    const v = r.host.open('chargen')!;
    expect(v.setFigure(FIG)).toBe(true);
    expect(v.attachItem(SWORD, 1, 1)).toBe(true);
    expect(r.log.filter((l) => l.startsWith('create') || l.startsWith('attach'))).toEqual([
      'create 10 setup=2000001 scale=1.2', 'create 11 setup=2000201 scale=1.5', 'attach 10 11 1 1',
    ]);
    expect(r.log).toContain('dress 11 on'); // the item is dressed from its own figure
  });

  it('items and the figure go together: a new figure removes the old items first, close removes everything', () => {
    const r = rig();
    const v = r.host.open('chargen')!;
    v.setFigure(FIG);
    v.attachItem(SWORD, 1, 1);
    r.log.length = 0;
    v.setFigure({ setupId: 0x02000002 });
    const removes = r.log.filter((l) => l.startsWith('remove'));
    expect(removes).toEqual(['remove 11', 'remove 10']); // the item before its holder
    v.attachItem(SWORD, 3, 6);
    r.log.length = 0;
    v.close();
    expect(r.log.filter((l) => l.startsWith('remove')).sort()).toEqual(['remove 12', 'remove 13']);
    expect(v.closed).toBe(true);
  });

  it('a refused attach (the holder Setup has no such location) leaves no object behind and answers false', () => {
    const r = rig();
    const v = r.host.open('chargen')!;
    v.setFigure(FIG);
    r.state.attachOk = false;
    r.log.length = 0;
    expect(v.attachItem(SWORD, 9, 0)).toBe(false);
    expect(r.log).toContain('remove 11');
    expect(r.log).toContain('dress 11 on');
  });

  it('no figure, no attach support, a refused create or a refused dress: false, and nothing is left behind', () => {
    const r = rig();
    const v = r.host.open('chargen')!;
    expect(v.attachItem(SWORD, 1, 1)).toBe(false); // no figure to hold it
    v.setFigure(FIG);
    r.state.hasAttach = false;
    expect(v.attachItem(SWORD, 1, 1)).toBe(false);
    r.state.hasAttach = true;
    r.state.dressOk = false;
    r.log.length = 0;
    expect(v.attachItem(SWORD, 1, 1)).toBe(false);
    expect(r.log.filter((l) => l.startsWith('create')).length).toBe(r.log.filter((l) => l.startsWith('remove')).length);
    r.state.dressOk = true;
    r.state.createOk = false;
    expect(v.attachItem(SWORD, 1, 1)).toBe(false);
  });
});

describe('creature view: a refused figure leaves the previous one', () => {
  it('a new figure the viewport refuses keeps the old figure, its items and its emitters (nothing is removed or destroyed); a good one replaces them', () => {
    const r = rig();
    const v = r.host.open('chargen')!;
    v.setFigure(FIG);
    v.attachItem(SWORD, 1, 1);
    const e = v.startEmitter(0x32000001, 0, null);
    r.log.length = 0;
    r.state.createOk = false;
    expect(v.setFigure({ setupId: 0x02000002 })).toBe(false);
    expect(r.log.filter((l) => l.startsWith('remove') || l.startsWith('destroy'))).toEqual([]);
    expect(v.emitterLive(e)).toBe(true);
    expect(v.setPose(null, 0)).toBe(true); // still posable: the old handle is still the figure
    r.state.createOk = true;
    expect(v.setFigure({ setupId: 0x02000002 })).toBe(true);
    expect(r.log.filter((l) => l.startsWith('remove') || l.startsWith('destroy')).length).toBe(3); // emitter, item, figure
    expect(v.emitterLive(e)).toBe(false);
  });

  it('a dress the appearance layer refuses is the same: the old figure stays', () => {
    const r = rig();
    const v = r.host.open('chargen')!;
    v.setFigure(FIG);
    r.state.dressOk = false;
    r.log.length = 0;
    expect(v.setFigure({ setupId: 0x02000002, appearance: SWORD.appearance })).toBe(false);
    expect(r.log.filter((l) => l.startsWith('remove') && !l.startsWith('remove 11'))).toEqual([]); // only the half-built new object (11) goes
    expect(v.setPose(null, 0)).toBe(true);
  });
});

describe('creature view: emitters', () => {
  it('startEmitter starts on the figure object\'s handle (outside the land cell) and answers the emitter; no figure answers 0', () => {
    const r = rig();
    const v = r.host.open('chargen')!;
    expect(v.startEmitter(0x32000001, 3, null)).toBe(0);
    v.setFigure(FIG);
    const e = v.startEmitter(0x320009d0, 3, { x: 0.5, y: 1, z: 2 });
    expect(e).toBeGreaterThan(0);
    expect(r.log).toContain('emit 100 info=320009d0 parent=10 part=3 offset=0.5,1,2');
    expect(v.emitterLive(e)).toBe(true);
    expect(v.stopEmitter(e)).toBe(true);
    expect(v.emitterLive(e)).toBe(false);
  });

  it('stepParticles advances the layer; a core with no particle manager makes every emitter call a no-op', () => {
    const r = rig();
    const v = r.host.open('chargen')!;
    v.setFigure(FIG);
    v.stepParticles(0.5);
    expect(r.log).not.toContain('update 0.5'); // no emitter yet: nothing to step
    v.startEmitter(0x32000001, 0, null);
    v.stepParticles(0.25);
    expect(r.log).toContain('update 0.25');
    r.state.hasParticles = false;
    expect(v.startEmitter(0x32000001, 0, null)).toBe(0);
    expect(v.emitterLive(1)).toBe(false);
    expect(v.stopEmitter(1)).toBe(false);
    expect(v.destroyEmitter(1)).toBe(false);
  });

  it('a figure change destroys the emitters the old figure made, before it removes the figure', () => {
    const r = rig();
    const v = r.host.open('chargen')!;
    v.setFigure(FIG);
    const a = v.startEmitter(0x32000001, 0, null);
    const b = v.startEmitter(0x32000002, 1, null);
    r.log.length = 0;
    v.setFigure({ setupId: 0x02000003 });
    const order = r.log.filter((l) => l.startsWith('destroy') || l.startsWith('remove'));
    expect(order.slice(0, 2).sort()).toEqual([`destroy ${a}`, `destroy ${b}`].sort());
    expect(order[2]).toBe('remove 10');
    expect(v.emitterLive(a)).toBe(false);
  });
});
