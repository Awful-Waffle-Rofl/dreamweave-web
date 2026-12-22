/**
 * DreamWeave Enhanced Graphics: the settings store (GfxController).
 * No dats, no GameUI: the store takes an injected storage and software flag.
 */
import { describe, expect, it } from 'vitest';
import { GFX_PRESET_ORDER, NO_EFFECTS, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { createGfxSettings, GFX_STORAGE_KEY, gfxUiEnabled, presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';

const GFX_URL = 'https://dw.example/play?gfx';

class MemStorage implements Storage {
  m = new Map<string, string>();
  writes = 0;
  get length() { return this.m.size; }
  clear() { this.m.clear(); }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string) { this.m.delete(k); }
  setItem(k: string, v: string) { this.writes++; this.m.set(k, v); }
}
class ThrowingStorage extends MemStorage {
  getItem(): string | null { throw new Error('blocked'); }
  setItem(): void { throw new Error('quota'); }
}

const on = (e: Readonly<GfxEffects>) => Object.entries(e).filter(([, v]) => v).map(([k]) => k).sort();
const stored = (s: MemStorage) => JSON.parse(s.getItem(GFX_STORAGE_KEY)!);

describe('presets', () => {
  it('haze is off in Classic and NO_EFFECTS, on from Low up', () => {
    expect(NO_EFFECTS.haze).toBe(false);
    expect(presetEffects('classic').haze).toBe(false);
    expect(presetEffects('low').haze).toBe(true);
    expect(presetEffects('high').haze).toBe(true);
  });
  it('softGlow is off in Classic and Low, on in Medium and High (soft glow edges)', () => {
    expect(NO_EFFECTS.softGlow).toBe(false);
    for (const p of ['classic', 'low'] as const) expect(presetEffects(p).softGlow).toBe(false);
    for (const p of ['medium', 'high'] as const) expect(presetEffects(p).softGlow).toBe(true);
  });
  it('smoothAlphaTest is off in Classic and Low, on in Medium and High, and multiPassAlpha is off in every preset (the smoothed edge replaced the blended clip draw as the tier default)', () => {
    expect(NO_EFFECTS.smoothAlphaTest).toBe(false);
    for (const p of ['classic', 'low'] as const) expect(presetEffects(p).smoothAlphaTest).toBe(false);
    for (const p of ['medium', 'high'] as const) expect(presetEffects(p).smoothAlphaTest).toBe(true);
    for (const p of GFX_PRESET_ORDER) expect(presetEffects(p).multiPassAlpha, p).toBe(false);
  });
  it('both stay switchable live: an override turns smoothAlphaTest off and multiPassAlpha on at High, and the two are independent keys', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setPreset('high', { persist: false });
    expect([c.get().effects.smoothAlphaTest, c.get().effects.multiPassAlpha]).toEqual([true, false]);
    c.setEffects({ multiPassAlpha: true }, { persist: false });
    expect([c.get().effects.smoothAlphaTest, c.get().effects.multiPassAlpha]).toEqual([true, true]); // both on is allowed: acgl2 decides which draws (multiPassAlpha wins)
    c.setEffects({ smoothAlphaTest: false }, { persist: false });
    expect([c.get().effects.smoothAlphaTest, c.get().effects.multiPassAlpha]).toEqual([false, true]);
  });
  it('a stored High with a multiPassAlpha override (a player who chose it before the preset change) comes back with BOTH effects on, and a stored High without one has only smoothAlphaTest', () => {
    const s = new MemStorage();
    s.setItem(GFX_STORAGE_KEY, JSON.stringify({ chosen: 'high', overrides: { multiPassAlpha: true } }));
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    expect([c.get().chosen, c.get().effects.smoothAlphaTest, c.get().effects.multiPassAlpha]).toEqual(['high', true, true]);
    const t = new MemStorage();
    t.setItem(GFX_STORAGE_KEY, JSON.stringify({ chosen: 'high', overrides: {} }));
    const d = createGfxSettings({ storage: t, url: GFX_URL });
    expect([d.get().effects.smoothAlphaTest, d.get().effects.multiPassAlpha]).toEqual([true, false]);
  });
  it('farShading is off in Classic and NO_EFFECTS, on from Low up', () => {
    expect(NO_EFFECTS.farShading).toBe(false);
    expect(presetEffects('classic').farShading).toBe(false);
    for (const p of ['low', 'medium', 'high'] as const) expect(presetEffects(p).farShading).toBe(true);
  });
  it('grass is on in High only (owner ruling 2026-12-21): off in NO_EFFECTS, Classic, Low and Medium, on in High', () => {
    expect(NO_EFFECTS.grass).toBe(false);
    for (const p of ['classic', 'low', 'medium'] as const) expect(presetEffects(p).grass).toBe(false);
    expect(presetEffects('high').grass).toBe(true);
  });
  it('horizon is on for Medium and High only (owner): off in Classic, Low and NO_EFFECTS', () => {
    expect(NO_EFFECTS.horizon).toBe(false);
    expect(presetEffects('classic').horizon).toBe(false);
    expect(presetEffects('low').horizon).toBe(false);
    expect(presetEffects('medium').horizon).toBe(true);
    expect(presetEffects('high').horizon).toBe(true);
  });
  it('godRays is on for High only: off in Classic, Low, Medium and NO_EFFECTS, and a shed to Medium drops it', () => {
    expect(NO_EFFECTS.godRays).toBe(false);
    expect([presetEffects('classic').godRays, presetEffects('low').godRays, presetEffects('medium').godRays, presetEffects('high').godRays]).toEqual([false, false, false, true]);
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setPreset('high', { persist: false });
    expect(c.get().effects.godRays).toBe(true);
    expect(c.shed()).toBe(true);
    expect(c.get().effects.godRays).toBe(false); // the rays are the first thing a slow frame gives up with the other High-only looks
    expect(c.get().chosenEffects.godRays).toBe(true); // what the player chose is still High
  });
  it('default to classic with no effects', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    expect(c.get()).toEqual({ chosen: 'classic', active: 'classic', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS });
  });
  it('turn on the documented effect sets', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    const want: Record<GfxPreset, string[]> = {
      classic: [],
      low: ['aniso', 'clouds', 'farShading', 'foliage', 'grade', 'haze', 'hemi', 'sky', 'skydetail', 'water'],
      medium: ['aniso', 'ao', 'bloom', 'clouds', 'farShading', 'foliage', 'grade', 'haze', 'hemi', 'horizon', 'lights', 'sky', 'skydetail', 'smoothAlphaTest', 'softGlow', 'water', 'waterdetail'],
      high: ['aniso', 'ao', 'bloom', 'clouds', 'farShading', 'foliage', 'godRays', 'grade', 'grass', 'haze', 'hemi', 'horizon', 'lights', 'playerRing', 'shadows', 'sky', 'skydetail', 'smoothAlphaTest', 'smoothing', 'softGlow', 'sunGlare', 'vividGrade', 'water', 'waterdetail', 'watermirror'],
    };
    for (const p of GFX_PRESET_ORDER) {
      c.setPreset(p, { persist: false });
      expect(c.get().chosen).toBe(p);
      expect(c.get().active).toBe(p);
      expect(on(c.get().effects)).toEqual(want[p]);
      expect(on(presetEffects(p))).toEqual(want[p]);
    }
  });
});

describe('overrides', () => {
  it('sit on top of the active preset and survive a preset change', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setPreset('low');
    c.setEffects({ hemi: false, shadows: true });
    expect(on(c.get().effects)).toEqual(['aniso', 'clouds', 'farShading', 'foliage', 'grade', 'haze', 'shadows', 'sky', 'skydetail', 'water']);
    c.setPreset('high');
    expect(c.get().effects.hemi).toBe(false);
    expect(c.get().effects.ao).toBe(true);
  });
  it('are all off while active is classic, overrides included', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setEffects({ bloom: true });
    expect(on(c.get().effects)).toEqual([]);
    c.setPreset('low');
    expect(c.get().effects.bloom).toBe(true);
    expect(c.shed()).toBe(false);     // shed floor is low: a shed never reaches classic
    expect(c.get().effects.bloom).toBe(true);
    c.setPreset('classic');
    expect(on(c.get().effects)).toEqual([]);
    c.setPreset('low');
    expect(c.get().effects.bloom).toBe(true);
  });
  it('persist unless persist is false', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setEffects({ ao: true }, { persist: false });
    expect(s.writes).toBe(0);
    c.setEffects({ ao: true });
    expect(stored(s)).toEqual({ chosen: 'classic', overrides: { ao: true } });
  });
});

describe('shed and restore', () => {
  it('step along the order within [low, chosen] and report whether they moved', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setPreset('high', { persist: false });
    expect(c.restore()).toBe(false);
    const seen: GfxPreset[] = [];
    while (c.shed()) seen.push(c.get().active);
    expect(seen).toEqual(['medium', 'low']);
    expect(c.shed()).toBe(false);
    expect(c.get().chosen).toBe('high');
    const back: GfxPreset[] = [];
    while (c.restore()) back.push(c.get().active);
    expect(back).toEqual(['medium', 'high']);
    expect(c.restore()).toBe(false);
  });
  it('never persist, and setPreset resets active to the new choice', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setPreset('medium');
    const writes = s.writes;
    c.shed(); c.shed(); c.restore();
    expect(s.writes).toBe(writes);
    expect(stored(s).chosen).toBe('medium');
    c.shed();
    c.setPreset('low');
    expect(c.get().active).toBe('low');
    // A fresh controller reads chosen, never the shed level.
    c.setPreset('high'); c.shed();
    expect(createGfxSettings({ storage: s, url: GFX_URL }).get().active).toBe('high');
  });
});

describe('persistence', () => {
  it('does not leak a persist:false effects override into a later persisted setEffects', () => {
    const st = new MemStorage();
    const c = createGfxSettings({ storage: st, url: GFX_URL });
    c.setEffects({ bloom: true }, { persist: false });
    c.setEffects({ ao: false });
    expect(stored(st).overrides).toEqual({ ao: false });
  });
  it('keeps stored overrides when a closed-gate page persists another effect', () => {
    const st = new MemStorage();
    createGfxSettings({ storage: st, url: GFX_URL }).setEffects({ bloom: false });
    createGfxSettings({ storage: st, url: 'http://x/' }).setEffects({ ao: false });
    expect(stored(st).overrides).toEqual({ bloom: false, ao: false });
  });
  it('round-trips chosen and overrides', () => {
    const s = new MemStorage();
    const a = createGfxSettings({ storage: s, url: GFX_URL });
    a.setPreset('medium');
    a.setEffects({ bloom: false });
    const b = createGfxSettings({ storage: s, url: GFX_URL });
    expect(b.get().chosen).toBe('medium');
    expect(b.get().effects.bloom).toBe(false);
    expect(b.get().effects.ao).toBe(true);
  });
  it('skips the write with persist: false', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setPreset('high', { persist: false });
    expect(s.writes).toBe(0);
    expect(c.get().chosen).toBe('high');
  });
  it('does not leak a persist:false preset into a later persisted setEffects (F6)', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setPreset('medium');
    c.setPreset('high', { persist: false });
    c.setEffects({ ao: false });
    expect(stored(s)).toEqual({ chosen: 'medium', overrides: { ao: false } });
    expect(c.get().chosen).toBe('high');
  });
  it('does not leak persist:false overrides into a later persisted setPreset (F6)', () => {
    const s = new MemStorage();
    const c = createGfxSettings({ storage: s, url: GFX_URL });
    c.setEffects({ ao: true });
    c.setEffects({ bloom: true }, { persist: false });
    c.setPreset('high');
    expect(stored(s)).toEqual({ chosen: 'high', overrides: { ao: true } });
    expect(c.get().effects.bloom).toBe(true);
  });
  it.each([
    ['not json', '{nope'], ['null', 'null'], ['array', '[]'], ['unknown preset', '{"chosen":"extreme","overrides":{}}'],
    ['numeric preset', '{"chosen":2}'], ['bad overrides', '{"chosen":"high","overrides":[]}'],
    ['unknown effect', '{"chosen":"high","overrides":{"fog":true}}'], ['non-boolean effect', '{"chosen":"high","overrides":{"ao":1}}'],
  ])('falls back to classic on garbage: %s', (_n, raw) => {
    const s = new MemStorage();
    s.m.set(GFX_STORAGE_KEY, raw);
    expect(createGfxSettings({ storage: s, url: GFX_URL }).get()).toEqual({ chosen: 'classic', active: 'classic', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS });
  });
  describe('a blob saved while the Ultra preset existed (withdrawn)', () => {
    const load = (raw: string): { c: ReturnType<typeof createGfxSettings>; s: MemStorage } => {
      const s = new MemStorage();
      s.m.set(GFX_STORAGE_KEY, raw);
      return { c: createGfxSettings({ storage: s, url: GFX_URL }), s };
    };
    it('chosen ultra loads as High, with High\'s effects, and a read does not rewrite the blob', () => {
      const raw = '{"chosen":"ultra","overrides":{}}';
      const { c, s } = load(raw);
      expect(c.get()).toEqual({ chosen: 'high', active: 'high', effects: presetEffects('high'), chosenEffects: presetEffects('high') });
      expect(s.getItem(GFX_STORAGE_KEY)).toBe(raw);
      expect(s.writes).toBe(0);
    });
    it('keeps the other overrides and drops overrides of the three retired keys', () => {
      const { c } = load('{"chosen":"ultra","overrides":{"ao":false,"linearLight":true,"pixelLight":false,"bump":true,"grass":true}}');
      expect(c.get().chosen).toBe('high');
      expect(c.get().effects).toEqual({ ...presetEffects('high'), ao: false, grass: true });
      expect(Object.keys(c.get().effects)).toEqual(Object.keys(NO_EFFECTS));
    });
    it('a retired key stored under another preset is dropped the same way; a non-boolean value of one is still garbage', () => {
      expect(load('{"chosen":"medium","overrides":{"bump":true}}').c.get()).toMatchObject({ chosen: 'medium', effects: presetEffects('medium') });
      expect(load('{"chosen":"ultra","overrides":{"bump":1}}').c.get().chosen).toBe('classic');
    });
    it('the next write stores High and no retired key', () => {
      const { c, s } = load('{"chosen":"ultra","overrides":{"linearLight":true,"ao":false}}');
      c.setEffects({ bloom: false });
      expect(stored(s)).toEqual({ chosen: 'high', overrides: { ao: false, bloom: false } });
    });
    it('a software renderer still pins it to classic, and the neighbours of the retired names stay unknown', () => {
      const s = new MemStorage();
      s.m.set(GFX_STORAGE_KEY, '{"chosen":"ultra","overrides":{}}');
      expect(createGfxSettings({ storage: s, isSoftware: () => true }).get().chosen).toBe('classic');
      expect(load('{"chosen":"ultra2","overrides":{}}').c.get().chosen).toBe('classic');
      expect(load('{"chosen":"toString","overrides":{}}').c.get().chosen).toBe('classic');
    });
  });
  it('works with storage that throws on read and write, and with none', () => {
    for (const storage of [new ThrowingStorage(), null]) {
      const c = createGfxSettings({ storage });
      expect(c.get().chosen).toBe('classic');
      expect(() => c.setPreset('low')).not.toThrow();
      expect(() => c.setEffects({ ao: true })).not.toThrow();
      expect(c.get().chosen).toBe('low');
      expect(c.get().effects.ao).toBe(true);
    }
  });
});

describe('URL gate lifted (owner sign-off 2026-12-01)', () => {
  it('applies a stored preset with or without a gfx parameter', () => {
    for (const url of ['https://dw.example/play', GFX_URL, null]) {
      const s = new MemStorage();
      s.m.set(GFX_STORAGE_KEY, JSON.stringify({ chosen: 'high', overrides: { ao: false } }));
      const c = createGfxSettings({ storage: s, url });
      expect(c.get().chosen).toBe('high');
      expect(c.get().effects.ao).toBe(false);
    }
  });
});

describe('software renderer pin', () => {
  it('reads classic whatever was stored, ignores setters and never writes', () => {
    const s = new MemStorage();
    s.m.set(GFX_STORAGE_KEY, JSON.stringify({ chosen: 'high', overrides: {} }));
    const c = createGfxSettings({ storage: s, url: GFX_URL, isSoftware: () => true });
    expect(c.get()).toEqual({ chosen: 'classic', active: 'classic', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS });
    const seen: GfxState[] = [];
    c.subscribe((x) => seen.push(x));
    c.setPreset('high'); c.setEffects({ ao: true });
    expect(c.shed()).toBe(false);
    expect(c.restore()).toBe(false);
    expect(c.get().chosen).toBe('classic');
    expect(s.writes).toBe(0);
    expect(seen).toEqual([]);
  });
  it('is read on every call, so a late probe result takes effect', () => {
    let soft = false;
    const c = createGfxSettings({ storage: new MemStorage(), isSoftware: () => soft });
    c.setPreset('low');
    soft = true;
    expect(c.get().active).toBe('classic');
    soft = false;
    expect(c.get().active).toBe('low');
  });
});

describe('subscribe', () => {
  it('notifies on real changes only, and stops after unsubscribe', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    let n = 0;
    const off = c.subscribe(() => { n++; });
    c.setPreset('classic');           // no-op
    c.setEffects({});                 // no-op
    c.setEffects({ ao: false });      // override on a classic state: nothing visible changes
    expect(n).toBe(0);
    c.setPreset('low'); expect(n).toBe(1);
    c.setPreset('low'); expect(n).toBe(1);
    c.setEffects({ hemi: true }); expect(n).toBe(1); // already on in Low
    c.setEffects({ hemi: false }); expect(n).toBe(2);
    c.shed(); expect(n).toBe(2);      // shed floor is low: nothing to shed from low
    c.setPreset('medium'); expect(n).toBe(3);
    c.shed(); expect(n).toBe(4);
    c.shed(); expect(n).toBe(4);      // already at the floor
    c.restore(); expect(n).toBe(5);
    off();
    c.setPreset('high'); expect(n).toBe(5);
  });
  it('hands the new state to the listener', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    let last: GfxState | null = null;
    c.subscribe((s) => { last = s; });
    c.setPreset('medium');
    expect(last!.chosen).toBe('medium');
    expect(last!.effects.ao).toBe(true);
  });
});

describe('gfxUiEnabled (gate lifted)', () => {
  it('is open for every page', () => {
    for (const u of ['https://dw.example/play?gfx', 'https://dw.example/play', null, undefined, '']) expect(gfxUiEnabled(u)).toBe(true);
  });
});

describe('chosenEffects (Wave C: what compiles)', () => {
  it('is the chosen preset plus overrides; NO_EFFECTS at Classic; a shed leaves it while effects drop', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    expect(c.get().chosenEffects).toEqual(NO_EFFECTS);
    c.setEffects({ shadows: true }, { persist: false });
    expect(c.get().chosenEffects).toEqual(NO_EFFECTS); // Classic compiles nothing, overrides or not
    c.setPreset('high', { persist: false });
    expect(on(c.get().chosenEffects)).toEqual(on(presetEffects('high')));
    c.setEffects({ smoothing: false }, { persist: false });
    expect(on(c.get().chosenEffects)).toEqual(['aniso', 'ao', 'bloom', 'clouds', 'farShading', 'foliage', 'godRays', 'grade', 'grass', 'haze', 'hemi', 'horizon', 'lights', 'playerRing', 'shadows', 'sky', 'skydetail', 'smoothAlphaTest', 'softGlow', 'sunGlare', 'vividGrade', 'water', 'waterdetail', 'watermirror']);
    expect(c.shed()).toBe(true);
    expect(c.get().active).toBe('medium');
    expect(on(c.get().effects)).toEqual(['aniso', 'ao', 'bloom', 'clouds', 'farShading', 'foliage', 'grade', 'haze', 'hemi', 'horizon', 'lights', 'shadows', 'sky', 'skydetail', 'smoothAlphaTest', 'softGlow', 'water', 'waterdetail']); // override still applies on top; the shed drops watermirror
    c.shed();
    expect(on(c.get().effects)).toEqual(['aniso', 'clouds', 'farShading', 'foliage', 'grade', 'haze', 'hemi', 'shadows', 'sky', 'skydetail', 'water']);
    expect(on(c.get().chosenEffects)).toEqual(['aniso', 'ao', 'bloom', 'clouds', 'farShading', 'foliage', 'godRays', 'grade', 'grass', 'haze', 'hemi', 'horizon', 'lights', 'playerRing', 'shadows', 'sky', 'skydetail', 'smoothAlphaTest', 'softGlow', 'sunGlare', 'vividGrade', 'water', 'waterdetail', 'watermirror']);
    expect(Object.isFrozen(c.get().chosenEffects)).toBe(true);
  });

  it('is part of the change key: an override that changes only chosenEffects (while shed) still notifies', () => {
    const c = createGfxSettings({ storage: new MemStorage() });
    c.setPreset('high', { persist: false });
    c.setEffects({ shadows: false }, { persist: false });
    c.shed(); // medium: effects lack shadows either way
    const seen: GfxState[] = [];
    c.subscribe((x) => seen.push(x));
    c.setEffects({ smoothing: false }, { persist: false });
    // effects do not change (medium has no smoothing), chosenEffects does
    expect(seen).toHaveLength(1);
    expect(seen[0].effects.smoothing).toBe(false);
    expect(seen[0].chosenEffects.smoothing).toBe(false);
    c.setEffects({ smoothing: false }, { persist: false }); // nothing changed
    expect(seen).toHaveLength(1);
  });

  it('pinned to software: NO_EFFECTS', () => {
    const c = createGfxSettings({ storage: new MemStorage(), isSoftware: () => true });
    c.setPreset('high');
    expect(c.get().chosenEffects).toEqual(NO_EFFECTS);
  });
});
