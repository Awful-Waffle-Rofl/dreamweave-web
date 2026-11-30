/**
 * DreamWeave character-select: look.held (held items on the select doll), the summaries contract v1's additive optional
 * field (ACE Docs/WebClient/character-summaries-v1.md). Absent stays absent; anything malformed becomes [] and never
 * voids the look or the summary.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HELD_MAX_ITEMS, HELD_MAX_LIST, parseHeld, parseSummariesJson, type CharacterSummary } from '../packages/renderer/src/dreamweave/select/summaries.js';

const GOLDEN = readFileSync(resolve(__dirname, 'fixtures/dreamweave-character-summaries-v1-golden.json'), 'utf8');

const SWORD = {
  loc: 1, placement: 1, setup: 0x02000a1b, scale: 1.2, palette: 0x0400007e,
  sub_palettes: [{ id: 0x04000bef, offset: 0, length: 24 }],
  texture_changes: [{ part: 0, old: 0x05000001, new: 0x05000002 }],
  anim_parts: [{ part: 0, model: 0x01000123 }],
};
const SHIELD = { loc: 8, placement: 3, setup: 0x02000b00, scale: 1, palette: 0, sub_palettes: [], texture_changes: [], anim_parts: [] };

/** The golden answer with the first character's look carrying `held` (raw JSON value; undefined = no key). */
function withHeld(held: unknown): CharacterSummary {
  const root = JSON.parse(GOLDEN) as { characters: Array<Record<string, unknown> & { look: Record<string, unknown> }> };
  if (held !== undefined) root.characters[0]!.look.held = held;
  const r = parseSummariesJson(JSON.stringify(root));
  if (!r.ok) throw new Error(`expected ok, got ${r.error.reason}`);
  const c = r.summaries.characters.find((x) => x.guid === root.characters[0]!.guid as number);
  if (!c) throw new Error('the character was dropped');
  return c;
}

describe('look.held', () => {
  it('valid: every field of every entry, in order', () => {
    const c = withHeld([SWORD, SHIELD]);
    expect(c.look?.held).toEqual([SWORD, SHIELD]);
    // The rest of the look is untouched.
    expect(c.look?.setup).toBe(withHeld(undefined).look?.setup);
  });

  it('absent: no held key at all (the golden answer parses exactly as before)', () => {
    const c = withHeld(undefined);
    expect(c.look).not.toBeNull();
    expect('held' in c.look!).toBe(false);
    expect(parseHeld(undefined)).toBeUndefined();
  });

  it('an empty list and exactly HELD_MAX_ITEMS entries are kept', () => {
    expect(withHeld([]).look?.held).toEqual([]);
    const four = [SWORD, SHIELD, { ...SWORD, loc: 2 }, { ...SHIELD, loc: 9 }];
    expect(HELD_MAX_ITEMS).toBe(4);
    expect(withHeld(four).look?.held).toEqual(four);
  });

  it('malformed variants become [] and the look and summary survive', () => {
    const over = (n: number) => Array.from({ length: n }, (_, i) => ({ part: i, model: 0x01000001 }));
    const variants: Array<[string, unknown]> = [
      ['not an array', { 0: SWORD }],
      ['a string', 'sword'],
      ['null', null],
      ['a number', 7],
      [`more than ${HELD_MAX_ITEMS}`, [SWORD, SHIELD, SWORD, SHIELD, SWORD]],
      ['an entry that is not an object', [SWORD, 'x']],
      ['an entry that is null', [null]],
      ['loc missing', [{ ...SWORD, loc: undefined }]],
      ['loc negative', [{ ...SWORD, loc: -1 }]],
      ['placement fractional', [{ ...SWORD, placement: 1.5 }]],
      ['setup over u32', [{ ...SWORD, setup: 0x1_0000_0000 }]],
      ['palette a string', [{ ...SWORD, palette: '0x0400007e' }]],
      ['scale 0', [{ ...SWORD, scale: 0 }]],
      ['scale negative', [{ ...SWORD, scale: -1 }]],
      ['scale null', [{ ...SWORD, scale: null }]],
      ['scale a string', [{ ...SWORD, scale: '1' }]],
      ['scale missing', [{ ...SWORD, scale: undefined }]],
      ['sub_palettes not a list', [{ ...SWORD, sub_palettes: {} }]],
      ['a bad sub_palette', [{ ...SWORD, sub_palettes: [{ id: 1, offset: 'a', length: 2 }] }]],
      ['a bad texture_change', [{ ...SWORD, texture_changes: [{ part: 0, old: 1 }] }]],
      ['a bad anim_part', [{ ...SWORD, anim_parts: [null] }]],
      [`anim_parts over ${HELD_MAX_LIST}`, [{ ...SWORD, anim_parts: over(HELD_MAX_LIST + 1) }]],
      [`texture_changes over ${HELD_MAX_LIST}`, [{ ...SWORD, texture_changes: Array.from({ length: HELD_MAX_LIST + 1 }, () => ({ part: 0, old: 1, new: 2 })) }]],
      ['one bad entry among good ones', [SWORD, { ...SHIELD, setup: -5 }]],
    ];
    const base = withHeld(undefined);
    for (const [name, held] of variants) {
      const c = withHeld(held);
      expect(c.look?.held, name).toEqual([]);
      const { held: _h, ...rest } = c.look!;
      expect(rest, name).toEqual(base.look);
      expect(c.name, name).toBe(base.name);
    }
  });

  it(`a list of exactly ${HELD_MAX_LIST} entries is kept`, () => {
    const anim_parts = Array.from({ length: HELD_MAX_LIST }, (_, i) => ({ part: i, model: 0x01000001 + i }));
    expect(withHeld([{ ...SWORD, anim_parts }]).look?.held?.[0]?.anim_parts).toHaveLength(HELD_MAX_LIST);
  });

  it('unknown keys in an entry are ignored, not carried', () => {
    expect(withHeld([{ ...SWORD, extra: 1 }]).look?.held).toEqual([SWORD]);
  });
});
