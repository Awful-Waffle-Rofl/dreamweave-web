/**
 * DreamWeave auto-play Loot: loading a player's own .utl file, one case per row of the spec's "Loading a file" table
 * (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md). The row "Browser storage unavailable" is the store's.
 * Every filter here is written by hand for the test.
 */
import { describe, expect, it, vi } from 'vitest';
import { LOOT_FILTER_MAX_BYTES, loadLootFilterFile, parseLootFilter } from '../packages/renderer/src/dreamweave/autoplay/lootFilter.ts';

/** A requirement as version 1 writes it: its length in characters, then its lines. */
const req = (...lines: string[]): string => { const data = lines.map((l) => `${l}\r\n`).join(''); return `${data.length}\r\n${data}`; };
const rule = (name: string, types: number[], ...reqs: string[]): string => `${name}\r\n\r\n${['0', '1', ...types.map(String)].join(';')}\r\n${reqs.join('')}`;
const file = (...rules: string[]): string => `UTL\r\n1\r\n${rules.length}\r\n${rules.join('')}`;

const GOOD = rule('Swords', [1], req('Sword', '1'));
const OFF = rule('Off and untestable', [6, 9999], req('5'), req('true'));
const BAD = rule('Untestable', [6], req('5'));

const message = (name: string, text: string): string => {
  const r = parseLootFilter(name, text);
  expect(r.ok).toBe(false);
  return r.ok ? '' : r.message;
};

describe('loading a loot filter', () => {
  it('a good file gives its rules, its text and its counts', () => {
    const text = file(GOOD, BAD, OFF);
    const r = parseLootFilter('mine.utl', text);
    expect(r).toMatchObject({ ok: true, filter: { name: 'mine.utl', text, total: 2, unusable: 1 } });
    if (r.ok) expect(r.filter.rules.map((x) => x.label)).toEqual(['Swords', 'Untestable', 'Off and untestable']);
  });

  it('a file with a byte order mark, bare line feeds or a SalvageCombine block still loads', () => {
    expect(parseLootFilter('a', `\uFEFF${file(GOOD)}`).ok).toBe(true);
    expect(parseLootFilter('a', file(GOOD).replace(/\r\n/g, '\n').replace('Sword\n1\n', 'Sword\n1\n')).ok).toBe(true);
    const block = 'SalvageCombine\r\n10\r\n1\r\n1-6\r\n0\r\n';
    expect(parseLootFilter('a', file(GOOD) + block).ok).toBe(true);
  });

  it('a picked UTF-8 file with a byte order mark loads, read as UTF-8', async () => {
    const text = file(GOOD).replace('Swords', 'Sw\u00f6rds');
    const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
    const r = await loadLootFilterFile({ name: 'b.utl', size: bytes.length, arrayBuffer: async () => bytes.buffer });
    expect(r).toMatchObject({ ok: true, filter: { text, rules: [{ label: 'Sw\u00f6rds' }] } });
  });

  it('a version 0 file (no header, no lengths) loads', () => {
    const r = parseLootFilter('old.utl', '1\r\nSwords\r\n0;1;1\r\nSword\r\n1\r\n');
    expect(r).toMatchObject({ ok: true, filter: { total: 1, unusable: 0 } });
  });

  it('a known requirement is read by its lines, as VTClassic reads it, whatever its length code says', () => {
    // VTClassic's reader ignores the length for every type it knows; a length of 0 before "true" occurs in real files.
    const off = rule('Off', [1, 9999], req('Gem', '1'), '0\r\ntrue\r\n');
    const r = parseLootFilter('len.utl', file(off, GOOD));
    expect(r).toMatchObject({ ok: true, filter: { total: 1, unusable: 0 } });
    if (r.ok) expect(r.filter.rules.map((x) => [x.label, !!x.disabled, x.match.name])).toEqual([['Off', true, 'Gem'], ['Swords', false, 'Sword']]);
  });

  it('empty, or a valid header with 0 rules: "has no loot rules"', () => {
    for (const text of ['', '\r\n', '  \n', 'UTL\r\n1\r\n0\r\n', '0\r\n']) expect(message('e.utl', text)).toBe('e.utl has no loot rules');
  });

  it('rules that are all switched off: nothing to loot by', () => {
    expect(message('off.utl', file(rule('a', [1, 9999], req('x', '1'), req('true'))))).toBe('off.utl has no loot rules switched on');
  });

  it('text, JSON or binary: "is not a VTank loot filter"', () => {
    const binary = String.fromCharCode(...Array.from({ length: 300 }, (_, i) => (i * 37) % 256));
    for (const text of ['hello there', '{ "loot": [] }', '\nshopping list\n', '42\nanswers\nbelow\n', 'uTank2 NAV 1.2\r\n1\r\n0\r\n', binary]) {
      expect(message('n.utl', text)).toBe('n.utl is not a VTank loot filter');
    }
  });

  it('cut short anywhere: refused as damaged, never loaded with fewer tests', () => {
    const text = file(rule('Keys', [1], req('Key', '1')), rule('Swords', [1], req('Sword', '1')));
    // Every cut after the header: inside a rule's name, its action line, a length or a requirement's data.
    for (let n = 'UTL\r\n'.length; n < text.length - 1; n++) {
      const r = parseLootFilter('cut.utl', text.slice(0, n));
      expect({ n, r }).toEqual({ n, r: { ok: false, message: 'cut.utl is damaged' } });
    }
  });

  it('every switched-on rule untestable: refused, with the reason', () => {
    expect(message('dead.utl', file(BAD, OFF))).toBe('dead.utl can\'t be used: its only switched-on rule can\'t be tested here (damage percent (5))');
    expect(message('dead.utl', file(BAD, BAD))).toBe('dead.utl can\'t be used: none of its 2 switched-on rules can be tested here (the first: damage percent (5))');
  });

  it('a newer version of the format is said so', () => {
    expect(message('new.utl', 'UTL\r\n2\r\n0\r\n')).toBe('new.utl is from a newer VTank and can\'t be read');
  });

  const picked = (name: string, bytes: Uint8Array, size = bytes.length) => ({
    name, size, arrayBuffer: vi.fn(async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer),
  });

  it('reads the file as Windows-1252, as VTank writes it', async () => {
    const text = file(rule('Caf\u00e9 \u201cgold\u201d', [1], req('Sword', '1')));
    const byte: Record<string, number> = { '\u00e9': 0xe9, '\u201c': 0x93, '\u201d': 0x94 };
    const r = await loadLootFilterFile(picked('w.utl', Uint8Array.from([...text].map((c) => byte[c] ?? c.charCodeAt(0)))));
    expect(r).toMatchObject({ ok: true, filter: { text } });
    if (r.ok) expect(r.filter.rules[0]!.label).toBe('Caf\u00e9 \u201cgold\u201d');
  });

  it('5 MB is read; one byte more is refused without being read', async () => {
    const head = file(GOOD);
    const block = (n: number): string => `Padding\r\n${n}\r\n${' '.repeat(n - 2)}\r\n`;
    let n = LOOT_FILTER_MAX_BYTES - head.length;
    while (head.length + block(n).length > LOOT_FILTER_MAX_BYTES) n--;
    const bytes = new Uint8Array(LOOT_FILTER_MAX_BYTES).fill(10);
    bytes.set(new TextEncoder().encode(head + block(n)));
    const ok = picked('big.utl', bytes);
    expect((await loadLootFilterFile(ok)).ok).toBe(true);
    expect(ok.arrayBuffer).toHaveBeenCalledTimes(1);
    const over = picked('over.utl', new Uint8Array(0), LOOT_FILTER_MAX_BYTES + 1);
    expect(await loadLootFilterFile(over)).toEqual({ ok: false, message: 'over.utl is over 5 MB' });
    expect(over.arrayBuffer).not.toHaveBeenCalled();
  });

  it('a file that cannot be read says so and does not throw', async () => {
    const gone = { name: 'gone.utl', size: 10, arrayBuffer: () => Promise.reject(new Error('gone')) };
    expect(await loadLootFilterFile(gone)).toEqual({ ok: false, message: 'gone.utl couldn\'t be read' });
  });
});
