/**
 * acgl2 grass PoC, W4: the four grass scenarios (perf-lab/scenarios/grass-*.json), the grass set, and the screenshot tool's time argument.
 * No browser, no dats: the cell id of each teleloc must be the outdoor cell its own x / y fall in (1 + 8 * floor(x / 24) + floor(y / 24)), every scene is High at noon with the
 * sky emitters hidden, and the committed 0xA9B3 ground table must agree with the z the scenes stand on (the probe's own reading: tools/probe-grass-terrain.ts).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadScenario, SETS_FILE, validateScenario } from '../tools/lib/perf-scenario.ts';
import { groundZAt } from '../tools/lib/perf-terrain.ts';
import { DEFAULT_SCENES, DUSK, MIN_DIFF_PCT, parseKnob, parseTimes, shotVerdict } from '../tools/acgl2-grass-live.ts';

const SCENES = ['grass-holtburg-field', 'grass-holtburg-edge', 'grass-holtburg-road', 'grass-open-flat', 'grass-holtburg-rock', 'grass-holtburg-portal-net', 'grass-holtburg-portal-spire', 'grass-eastham-west', 'grass-holtburg-saved', 'grass-holtburg-owner', 'grass-holtburg-owner-n'];

function parts(teleport: string): { lb: number; cell: number; x: number; y: number; z: number } {
  const m = /^@teleloc 0x([0-9A-F]{4})([0-9A-F]{4}) \[(\S+) (\S+) (\S+)\]/.exec(teleport);
  if (!m) throw new Error(`not a teleloc: ${teleport}`);
  return { lb: parseInt(m[1]!, 16), cell: parseInt(m[2]!, 16), x: Number(m[3]), y: Number(m[4]), z: Number(m[5]) };
}

describe('grass scenarios', () => {
  for (const name of SCENES) {
    it(`${name}: validates, High, noon, sky emitters hidden`, () => {
      const sc = loadScenario(name);
      expect(sc.name).toBe(name);
      expect(sc.preset).toBe('high');
      expect(sc.pins.timeOfDay).toBe(0.5);
      expect(sc.pins.dayGroup).toBe(0);
      expect(sc.pins.skyEmitters).toBe('hidden');
      expect(validateScenario(JSON.parse(readFileSync(new URL(`../perf-lab/scenarios/${name}.json`, import.meta.url), 'utf8')))).toEqual([]);
    });
    it(`${name}: the teleloc cell is the outdoor cell its x / y fall in`, () => {
      const p = parts(loadScenario(name).teleport);
      expect(p.cell).toBe(1 + 8 * Math.floor(p.x / 24) + Math.floor(p.y / 24));
      expect(p.x).toBeGreaterThan(0); expect(p.x).toBeLessThan(192);
      expect(p.y).toBeGreaterThan(0); expect(p.y).toBeLessThan(192);
    });
  }
  it('the 0xA9B3 scenes stand on the ground the committed table gives (within 0.5 m)', () => {
    for (const name of ['grass-holtburg-field', 'grass-holtburg-edge', 'grass-holtburg-road']) {
      const p = parts(loadScenario(name).teleport);
      expect(p.lb).toBe(0xa9b3);
      expect(Math.abs(p.z - groundZAt(p.lb, p.x, p.y))).toBeLessThan(0.5);
    }
  });
  it('the grass set lists exactly the five scenes, and the screenshot tool defaults to the three 0xA9B3 Holtburg ones', () => {
    const sets = JSON.parse(readFileSync(SETS_FILE, 'utf8')).sets as Record<string, string[]>;
    expect(sets.grass).toEqual(SCENES);
    expect(DEFAULT_SCENES).toEqual(SCENES.slice(0, 3));
  });
});

describe('acgl2-grass-live arguments', () => {
  it('parseTimes takes noon, dusk and night and nothing else', () => {
    expect(parseTimes('noon,dusk')).toEqual(['noon', 'dusk']);
    expect(parseTimes(' dusk ')).toEqual(['dusk']);
    expect(parseTimes('noon,night')).toEqual(['noon', 'night']);
    expect(() => parseTimes('midnight')).toThrow();
    expect(() => parseTimes('')).toThrow();
  });
  it('dusk is the haze tool\'s dusk pin (0.78, Clear)', () => {
    expect(DUSK).toEqual({ timeOfDay: 0.78, dayGroup: 'Clear' });
  });
});

describe('acgl2-grass-live exit decision', () => {
  it('passes a clear difference with draws 1 or no books', () => {
    expect(shotVerdict(4, 0.1, { draws: 1 })).toEqual({ ok: true, reasons: [], draws: 1 });
    expect(shotVerdict(4, 0.1, null)).toEqual({ ok: true, reasons: [], draws: 'unknown' });
    expect(shotVerdict(4, 0.1, { drawing: true })).toMatchObject({ ok: true, draws: 'unknown' });
  });
  it('fails a difference at or under max(3 x control, the floor)', () => {
    expect(shotVerdict(MIN_DIFF_PCT, 0, null).ok).toBe(false);
    expect(shotVerdict(0.2, 0, null).ok).toBe(false);
    expect(shotVerdict(3, 1, null).ok).toBe(false); // bar 3 x 1 = 3, equal is not above
    expect(shotVerdict(3.01, 1, null).ok).toBe(true);
    expect(shotVerdict(0.6, 0.1, null).ok).toBe(true); // the floor 0.5 beats 3 x 0.1
  });
  it('fails draws other than 1 on the ON shot, even with a clear difference', () => {
    for (const d of [0, 2]) expect(shotVerdict(10, 0, { draws: d })).toMatchObject({ ok: false, draws: d });
  });
});

describe('acgl2-grass-live --knob', () => {
  it('parses a density, the on forms, and a leading ?', () => {
    expect(parseKnob('acgl2grass=14')).toBe(14);
    expect(parseKnob('?acgl2grass=0.5')).toBe(0.5);
    expect(parseKnob('acgl2grass=1')).toBe(true);
  });
  it('refuses off, junk and other parameters', () => {
    for (const q of ['acgl2grass=0', 'acgl2grass=lots', 'acgl2shadow=1', '']) expect(() => parseKnob(q)).toThrow();
  });
});
