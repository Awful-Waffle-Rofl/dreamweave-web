/**
 * DreamWeave fork: the buff and loot assists' settings (agent/macro/assist.ts). A misspelt VTank option name is ignored
 * by the macro without a word, so every name the assists set must be one it reads.
 */
import { describe, expect, it } from 'vitest';
import { vtOption } from '../packages/shared/src/routines/index.ts';
import { BEYOND_MACRO_DEFAULTS } from '../packages/renderer/src/agent/beyondVtank.ts';
import {
  BUFF_ASSIST, BUFF_ASSIST_WAND, LOOT_ASSIST, assistOn, assistWand, buffAssistSettings, lootAssistSettings,
} from '../packages/renderer/src/agent/macro/assist.ts';

const OWN = new Set<string>([BUFF_ASSIST, BUFF_ASSIST_WAND, LOOT_ASSIST]);

describe('assist settings', () => {
  it('every setting is one of ours, a VTank option or a beyond-VTank one, of the type that option takes', () => {
    for (const set of [buffAssistSettings(true, 5), buffAssistSettings(false), lootAssistSettings(true), lootAssistSettings(false)]) {
      for (const [name, value] of Object.entries(set)) {
        if (OWN.has(name)) continue;
        const known = vtOption(name)?.default ?? (BEYOND_MACRO_DEFAULTS as Record<string, unknown>)[name];
        expect(known, name).toBeDefined();
        expect(typeof value, name).toBe(typeof known);
      }
    }
  });

  it('the owner\'s two thresholds: 5 minutes before a fight, 10 when idle', () => {
    const s = buffAssistSettings(true);
    expect(s.RebuffTimeRemainingSeconds).toBe(300);
    expect(s.IdleBuffTopoff).toBe(true);
    expect(s.IdleBuffTopoffTimeSeconds).toBe(600);
  });

  it('assistOn and assistWand read any case, and are off for anything but an explicit value', () => {
    expect(assistOn({ dreamweavebuffassist: true }, BUFF_ASSIST)).toBe(true);
    expect(assistOn({}, BUFF_ASSIST)).toBe(false);
    expect(assistOn(buffAssistSettings(false), BUFF_ASSIST)).toBe(false);
    expect(assistOn(lootAssistSettings(true), LOOT_ASSIST)).toBe(true);
    expect(assistWand(buffAssistSettings(true, 0x80001234))).toBe(0x80001234);
    expect(assistWand(buffAssistSettings(true))).toBeNull();
    expect(assistWand({})).toBeNull();
  });
});
