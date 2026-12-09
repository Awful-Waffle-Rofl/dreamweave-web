/**
 * DreamWeave fork, auto-play: dreamweave/autoplay/mapCoords.ts is a planner-free copy of RoutineEngine's mapCoordsText and AgentApi's
 * MAP_COORD_ORIGIN (so the planning worker's bundle does not carry the agent stack). The copy writes what the original writes.
 */
import { describe, expect, it } from 'vitest';
import { MAP_COORD_ORIGIN as ORIGIN_AGENT } from '../packages/renderer/src/agent/AgentApi.ts';
import { mapCoordsText as mapCoordsEngine } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { MAP_COORD_ORIGIN, mapCoordsText } from '../packages/renderer/src/dreamweave/autoplay/mapCoords.ts';

describe('mapCoordsText', () => {
  it('the planner-free copy writes what RoutineEngine writes (same origin, same text over a spread of inputs)', () => {
    expect(MAP_COORD_ORIGIN).toBe(ORIGIN_AGENT);
    for (let i = 0; i < 400; i++) {
      const p = { x: (i * 7919) % 61000 - 800 + i / 7, y: (i * 104729) % 61000 - 300 + i / 11 };
      expect(mapCoordsText(p)).toBe(mapCoordsEngine(p));
    }
    expect(mapCoordsText({ x: 0, y: 0 })).toBe(mapCoordsEngine({ x: 0, y: 0 }));
  });
});
