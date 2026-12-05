/**
 * The world map set's wire format (dreamweave/map/worldMapFormat.ts): the
 * pointer round-trips, and every malformed or foreign pointer is refused.
 */
import { describe, expect, it } from 'vitest';
import {
  FULL_SIZE, OVERVIEW_SIZE, WorldMapSetError, imageUrl, parseWorldMapPointer, pointerUrl, serializeWorldMapPointer,
  type WorldMapPointer,
} from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';

const H = (c: string): string => c.repeat(64);
const PINS = { cell: H('a'), portal: H('b') };
const good: WorldMapPointer = {
  v: 1, cell: PINS.cell, portal: PINS.portal, bake: 1,
  full: { hash: H('c'), bytes: 3_654_990, size: 4080 },
  overview: { hash: H('d'), bytes: 300_000, size: 1020 },
};
const mutate = (f: (p: Record<string, unknown>) => void): string => {
  const p = JSON.parse(serializeWorldMapPointer(good)) as Record<string, unknown>;
  f(p);
  return JSON.stringify(p);
};

describe('world map format', () => {
  it('has the approved geometry: 4080 full, 1020 overview', () => {
    expect(FULL_SIZE).toBe(4080);
    expect(OVERVIEW_SIZE).toBe(1020);
  });

  it('round-trips a pointer', () => {
    expect(parseWorldMapPointer(serializeWorldMapPointer(good), PINS)).toEqual(good);
  });

  it('builds URLs under worldmap/v1', () => {
    expect(pointerUrl('/x/')).toBe('/x/worldmap/v1/pointer.json');
    expect(pointerUrl('/x')).toBe('/x/worldmap/v1/pointer.json');
    expect(imageUrl(H('c'), '/x/')).toBe(`/x/worldmap/v1/${H('c')}.jpg`);
    expect(() => imageUrl('../etc/passwd')).toThrow(WorldMapSetError);
  });

  it.each([
    ['not JSON', 'nope'],
    ['wrong version', mutate((p) => { p.v = 2; })],
    ['other cell.dat', mutate((p) => { p.cell = H('e'); })],
    ['other portal.dat', mutate((p) => { p.portal = H('e'); })],
    ['bad bake', mutate((p) => { p.bake = 0; })],
    ['bad full hash', mutate((p) => { (p.full as Record<string, unknown>).hash = 'ABC'; })],
    ['wrong full size', mutate((p) => { (p.full as Record<string, unknown>).size = 2040; })],
    ['huge overview', mutate((p) => { (p.overview as Record<string, unknown>).bytes = 1e9; })],
    ['missing overview', mutate((p) => { delete p.overview; })],
  ])('refuses %s', (_name, json) => {
    expect(() => parseWorldMapPointer(json, PINS)).toThrow(WorldMapSetError);
  });
});
