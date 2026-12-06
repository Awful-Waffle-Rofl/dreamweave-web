import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseCombatChatLine } from '../packages/renderer/src/dreamweave/combat/combatChatParser.js';

// Lines captured from a live local ACE server (2026-12-05) as `<chatType>\t<text>`, one per line, verbatim.
// The capture run produced no spell-hit, heal or resist lines (the test character had no spell components and every
// melee swing was evaded), so DAMAGE_HEAL_RESIST below is empty for now: append real lines to the fixture to extend it.
const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'ace-combat-chat-lines-captured.txt');
const lines = readFileSync(FIXTURE, 'utf8').split('\n').filter((l) => l.length > 0).map((l) => {
  const i = l.indexOf('\t');
  return { type: Number(l.slice(0, i)), text: l.slice(i + 1) };
});
const DAMAGE_HEAL_RESIST = /points|restore|heal|resist/i;

describe('captured ACE combat chat lines', () => {
  it('the fixture is ASCII and well formed', () => {
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) { expect(Number.isInteger(l.type)).toBe(true); expect(/^[\x20-\x7e]+$/.test(l.text)).toBe(true); }
  });
  it('every captured damage/heal/resist line yields a non-null event', () => {
    for (const l of lines.filter((x) => DAMAGE_HEAL_RESIST.test(x.text))) {
      expect(parseCombatChatLine(l.text, l.type), `${l.type}: ${l.text}`).not.toBeNull();
    }
  });
});
