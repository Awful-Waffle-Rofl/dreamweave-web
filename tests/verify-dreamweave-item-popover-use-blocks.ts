/**
 * splitUseText: the item Use string split into the item's own text and the server's detail blocks.
 * The writer's shape is ACE AppraiseInfo.WritePropertyDetails: [own + "\n\n"] + "Property Details:\n" + lines,
 * then optionally "\n\n" + "Weapon Mods:\n" + lines, with every line starting "- ".
 */
import { describe, expect, it } from 'vitest';
import { splitUseText, type SplitUse } from '../packages/renderer/src/dreamweave/ui/itemPopover/useBlocks.js';

/** What the server would send for these parts. */
function write(own: string | null, details: string[] | null, mods: string[] | null): string {
  const blocks: string[] = [];
  if (details) blocks.push('Property Details:\n' + details.join('\n'));
  if (mods) blocks.push('Weapon Mods:\n' + mods.join('\n'));
  const body = blocks.join('\n\n');
  if (body === '') return own ?? '';
  return own ? own + '\n\n' + body : body;
}

/** Re-joins a split the way the writer would, adding "- " back on every bullet. */
function rejoin(s: SplitUse): string {
  const body = s.blocks.map((b) => `${b.title}:\n` + b.bullets.map((l) => '- ' + l).join('\n')).join('\n\n');
  if (body === '') return s.own ?? '';
  return s.own ? s.own + '\n\n' + body : body;
}

function nonWs(text: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const ch of text) if (!/\s/.test(ch)) m.set(ch, (m.get(ch) ?? 0) + 1);
  return m;
}

/** Small deterministic generator, so a failure replays. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DETAILS = ['- Cast on Strike: Flame Bolt', '- Resist: 5%'];
const MODS = ['- Paragon: +1 Crit', '- Mod two'];

describe('splitUseText shapes', () => {
  it('own text only', () => {
    const r = splitUseText('Restores health.');
    expect(r).toEqual({ own: 'Restores health.', blocks: [], raw: 'Restores health.' });
  });

  it('details only', () => {
    const r = splitUseText(write(null, DETAILS, null));
    expect(r.own).toBeNull();
    expect(r.blocks).toEqual([{ title: 'Property Details', bullets: ['Cast on Strike: Flame Bolt', 'Resist: 5%'] }]);
  });

  it('mods only starts the string', () => {
    const r = splitUseText(write(null, null, MODS));
    expect(r.own).toBeNull();
    expect(r.blocks).toEqual([{ title: 'Weapon Mods', bullets: ['Paragon: +1 Crit', 'Mod two'] }]);
  });

  it('own text then details', () => {
    const r = splitUseText(write('Use me.', DETAILS, null));
    expect(r.own).toBe('Use me.');
    expect(r.blocks.map((b) => b.title)).toEqual(['Property Details']);
  });

  it('own text then mods', () => {
    const r = splitUseText(write('Use me.', null, MODS));
    expect(r.own).toBe('Use me.');
    expect(r.blocks.map((b) => b.title)).toEqual(['Weapon Mods']);
    expect(r.blocks[0].bullets).toEqual(['Paragon: +1 Crit', 'Mod two']);
  });

  it('own text, details and mods in the writer order', () => {
    const r = splitUseText(write('Use me.', DETAILS, MODS));
    expect(r.own).toBe('Use me.');
    expect(r.blocks).toEqual([
      { title: 'Property Details', bullets: ['Cast on Strike: Flame Bolt', 'Resist: 5%'] },
      { title: 'Weapon Mods', bullets: ['Paragon: +1 Crit', 'Mod two'] },
    ]);
  });

  it('details and mods without own text', () => {
    const r = splitUseText(write(null, DETAILS, MODS));
    expect(r.own).toBeNull();
    expect(r.blocks.map((b) => b.title)).toEqual(['Property Details', 'Weapon Mods']);
  });

  it('empty and undefined', () => {
    expect(splitUseText('')).toEqual({ own: null, blocks: [], raw: '' });
    expect(splitUseText(undefined)).toEqual({ own: null, blocks: [], raw: '' });
  });

  it('a header phrase inside own text that is not the last occurrence stays in own', () => {
    const own = 'Lore.\n\nProperty Details:\nthis is prose, not the block';
    const r = splitUseText(write(own, DETAILS, null));
    expect(r.own).toBe(own);
    expect(r.blocks).toHaveLength(1);
    expect(r.blocks[0].bullets).toEqual(['Cast on Strike: Flame Bolt', 'Resist: 5%']);
    expect(rejoin(r)).toBe(r.raw);
  });

  it('a Weapon Mods phrase inside own text does not swallow the real Property Details block', () => {
    const own = 'Lore.\n\nWeapon Mods:\nprose';
    const withDetails = splitUseText(write(own, DETAILS, null));
    expect(withDetails.own).toBe(own);
    expect(withDetails.blocks).toEqual([{ title: 'Property Details', bullets: ['Cast on Strike: Flame Bolt', 'Resist: 5%'] }]);
    const all = splitUseText(write(own, DETAILS, MODS));
    expect(all.own).toBe(own);
    expect(all.blocks.map((b) => b.title)).toEqual(['Property Details', 'Weapon Mods']);
    expect(rejoin(all)).toBe(all.raw);
  });

  it('own text that starts with a Weapon Mods phrase, then real details', () => {
    const own = 'Weapon Mods:\nprose';
    const r = splitUseText(write(own, DETAILS, null));
    expect(r.own).toBe(own);
    expect(r.blocks.map((b) => b.title)).toEqual(['Property Details']);
    expect(rejoin(r)).toBe(r.raw);
  });

  it('a mods-only string still splits after own text', () => {
    const r = splitUseText(write('Use me.', null, MODS));
    expect(r.blocks.map((b) => b.title)).toEqual(['Weapon Mods']);
  });

  it('a header phrase not on its own line is not a header', () => {
    const t = 'See Property Details:\nbelow';
    expect(splitUseText(t)).toEqual({ own: t, blocks: [], raw: t });
  });

  it('a line without the dash prefix stays a bullet as sent', () => {
    const r = splitUseText('Property Details:\n- first\nplain line\n- third');
    expect(r.blocks[0].bullets).toEqual(['first', 'plain line', 'third']);
  });

  it('an unknown header-like line inside a block stays a bullet', () => {
    const r = splitUseText('Property Details:\n- a\nOther Section:\n- b');
    expect(r.blocks[0].bullets).toEqual(['a', 'Other Section:', 'b']);
  });

  it('blank lines are skipped and a dash-only bullet is kept', () => {
    const r = splitUseText('Property Details:\n- a\n\n- \n- b');
    expect(r.blocks[0].bullets).toEqual(['a', '- ', 'b']);
  });

  it('raw is the input, byte for byte', () => {
    const t = write('Own.', DETAILS, MODS);
    expect(splitUseText(t).raw).toBe(t);
  });
});

describe('splitUseText round trip', () => {
  const words = ['Cast on Strike', 'Biting Strike', 'x3', '5%', 'Flame Bolt', 'Paragon', 'a:b', '+12', 'Resist'];
  const ownBits = ['Restores health.', 'Use on a target.', 'Line one.\nLine two.', 'Ends with colon:', 'Property Details: in prose', 'Weapon Mods:\nprose', 'Weapon Mods:\nprose\nmore prose'];

  function pick<T>(r: () => number, xs: T[]): T { return xs[Math.floor(r() * xs.length)]; }
  function lines(r: () => number): string[] {
    const n = 1 + Math.floor(r() * 5);
    return Array.from({ length: n }, () => '- ' + pick(r, words) + (r() < 0.5 ? ' ' + pick(r, words) : ''));
  }

  it('writer-shaped inputs re-join to the input exactly (500 seeded cases)', () => {
    const r = rng(20261206);
    for (let i = 0; i < 500; i++) {
      const details = r() < 0.7 ? lines(r) : null;
      // Own text that merely LOOKS like a mods block is indistinguishable from a real mods-only string unless a details
      // block follows it, so those phrases are only drawn when details are present.
      const pool = details ? ownBits : ownBits.filter((o) => !o.startsWith('Weapon Mods:'));
      const own = r() < 0.5 ? pick(r, pool) : null;
      const mods = r() < 0.5 ? lines(r) : null;
      if (!own && !details && !mods) continue;
      const text = write(own, details, mods);
      const split = splitUseText(text);
      expect(rejoin(split), JSON.stringify(text)).toBe(text);
      expect(split.blocks.map((b) => b.title)).toEqual([...(details ? ['Property Details'] : []), ...(mods ? ['Weapon Mods'] : [])]);
    }
  });

  it('arbitrary inputs lose no non-whitespace character (2000 seeded cases)', () => {
    const r = rng(7);
    const atoms = ['Property Details:\n', 'Weapon Mods:\n', '\n\n', '\n', '- ', '-', ' ', 'abc', 'x3', ':', 'Property Details:', 'Weapon Mods:', '5%', '\r\n', '\t'];
    for (let i = 0; i < 2000; i++) {
      const n = Math.floor(r() * 14);
      let text = '';
      for (let k = 0; k < n; k++) text += pick(r, atoms);
      const split = splitUseText(text);
      expect(split.raw).toBe(text);
      const have = nonWs(rejoin(split));
      for (const [ch, count] of nonWs(text)) {
        expect(have.get(ch) ?? 0, `${JSON.stringify(text)} lost ${JSON.stringify(ch)}`).toBeGreaterThanOrEqual(count);
      }
      // rejoin() adds "- " back to every bullet, so it cannot see a lost leading dash: check each bullet against the
      // input lines directly. A bullet is either a whole input line or a whole input line minus its "- " prefix.
      const inputLines = new Set(text.split('\n'));
      for (const block of split.blocks) {
        for (const bullet of block.bullets) {
          expect(inputLines.has(bullet) || inputLines.has('- ' + bullet), `${JSON.stringify(text)} bullet ${JSON.stringify(bullet)} is not an input line`).toBe(true);
        }
      }
    }
  });
});
