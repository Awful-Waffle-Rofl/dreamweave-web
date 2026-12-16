/**
 * acgl2 grass PoC, W4: the four grass scenarios (perf-lab/scenarios/grass-*.json), the grass set, and the screenshot tool's time argument.
 * No browser, no dats: the cell id of each teleloc must be the outdoor cell its own x / y fall in (1 + 8 * floor(x / 24) + floor(y / 24)), every scene is High at noon with the
 * sky emitters hidden, and the committed 0xA9B3 ground table must agree with the z the scenes stand on (the probe's own reading: tools/probe-grass-terrain.ts).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadScenario, SETS_FILE, validateScenario } from '../tools/lib/perf-scenario.ts';
import { groundZAt } from '../tools/lib/perf-terrain.ts';
import { DEFAULT_SCENES, DUSK, parseTimes } from '../tools/acgl2-grass-live.ts';

const SCENES = ['grass-holtburg-field', 'grass-holtburg-edge', 'grass-holtburg-road', 'grass-open-flat'];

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
  it('the grass set lists exactly the four scenes, and the screenshot tool defaults to the three Holtburg ones', () => {
    const sets = JSON.parse(readFileSync(SETS_FILE, 'utf8')).sets as Record<string, string[]>;
    expect(sets.grass).toEqual(SCENES);
    expect(DEFAULT_SCENES).toEqual(SCENES.slice(0, 3));
  });
});

describe('acgl2-grass-live arguments', () => {
  it('parseTimes takes noon and dusk and nothing else', () => {
    expect(parseTimes('noon,dusk')).toEqual(['noon', 'dusk']);
    expect(parseTimes(' dusk ')).toEqual(['dusk']);
    expect(() => parseTimes('midnight')).toThrow();
    expect(() => parseTimes('')).toThrow();
  });
  it('dusk is the haze tool\'s dusk pin (0.78, Clear)', () => {
    expect(DUSK).toEqual({ timeOfDay: 0.78, dayGroup: 'Clear' });
  });
});
