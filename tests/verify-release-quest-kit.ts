// The pure parts of the release check's quest and mule helpers (tools/playtest/release/quest-kit.ts).
import { describe, expect, it } from 'vitest';
import { CASES } from '../tools/playtest/release/cases/index.ts';
import { guidArg, MULE_LINE, outdoorCell, questSteps } from '../tools/playtest/release/quest-kit.ts';

describe('outdoorCell', () => {
  it('gives the 24 m cell of a landblock-local point', () => {
    expect(outdoorCell(0xa9b4, 82.8, 11.8)).toBe(0xa9b40019);
    expect(outdoorCell(0x1bc2, 143.2, 68.3)).toBe(0x1bc2002b);
    expect(outdoorCell(0x21b7, 112.0, 161.7)).toBe(0x21b70027);
  });
  it('stays inside the landblock at its edges', () => {
    expect(outdoorCell(0x0001, 192, -1)).toBe(0x00010039);
  });
});

describe('questSteps', () => {
  it('splits the current and the finished steps of a /quest next answer', () => {
    const lines = ['(system) Nexus Crawl', '(system)   [x] Speak with Ned', '(system) [>] Take the Nexus Portal', '  [ ] Use the gateway'];
    expect(questSteps(lines)).toEqual({ current: ['[>] Take the Nexus Portal'], done: ['[x] Speak with Ned'] });
  });
});

describe('shared text', () => {
  it('writes a guid as the number the agent API takes', () => {
    expect(guidArg(0x80001234)).toBe('2147488308');
  });
  it('matches the refusal line the server sends a mule', () => {
    expect(MULE_LINE.test('A mule cannot make quest progress.')).toBe(true);
    expect(MULE_LINE.test('A mule cannot fight.')).toBe(false);
  });
});

describe('the quest cases', () => {
  it('are in the registry with the clients they drive', () => {
    const needs = Object.fromEntries(CASES.map((c) => [c.id, c.needs.clients]));
    expect(needs['C-1']).toEqual(['staff', { role: 'plain', as: 'mule' }, { role: 'plain', as: 'control' }]);
    expect(needs['Q-1']).toEqual(['staff', { role: 'plain', level: 150 }]);
    expect(needs['Q-3']).toEqual(['staff', 'plain']);
    expect(needs['I-6']).toEqual(['staff', { role: 'staff', as: 'mage' }]);
  });
});
