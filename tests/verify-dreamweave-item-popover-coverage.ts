/**
 * Item popover coverage and provenance, run over EVERY fixture (no category is exempt).
 *
 * - Coverage: every non-blank examine line is named by exactly one rule, claimed exactly once, and used by at
 *   least one row; no fixture line falls to `notes`. A builder line that is reworded (an upstream sync) or a rule
 *   that is removed therefore fails here, loudly, instead of silently moving a line to the notes section.
 * - Provenance: every string a line-sourced row shows is a substring of the examine line it points at.
 * - Additions: only the five approved kinds exist, each in its one place.
 */
import { describe, expect, it } from 'vitest';
import { LINE_RULES, describeLines, matchingRules } from '../packages/renderer/src/dreamweave/ui/itemPopover/lineRules.js';
import { allSourcedRows, buildItemPopoverModel, type RowSource } from '../packages/renderer/src/dreamweave/ui/itemPopover/popoverModel.js';
import { FIXTURES, fixtureAdditions, fixtureModel, fixtureText } from './_harness/itemPopoverFixtures.js';

/** Fields that name a category or a join key, not text the row shows. */
const METADATA = new Set(['kind', 'role', 'element', 'mark', 'src', 'reqKey', 'tagKey', 'group', 'title', 'verb']);

/** Every string a row shows, skipping metadata and nested addition cells (they carry their own source). */
function shownStrings(row: unknown): string[] {
  const out: string[] = [];
  if (row === null || typeof row !== 'object') return out;
  for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
    if (METADATA.has(k)) continue;
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object' && !('src' in (v as object))) out.push(...shownStrings(v));
  }
  return out;
}

const nonBlank = (t: string) => t.trim() !== '';
const lineOf = (s: RowSource): number | null => ('line' in s ? s.line : null);

describe.each(FIXTURES.map((f) => [f.name, f] as const))('coverage: %s', (_name, f) => {
  const { text, model } = fixtureModel(f);
  const blank = (i: number) => !nonBlank(text.lines[i].text);

  it('every non-blank line maps to a builder function', () => {
    const { lines } = describeLines(text);
    expect(lines).toHaveLength(text.lines.length);
    for (const l of lines) if (nonBlank(l.text)) expect(l.section, `line ${l.index} ${JSON.stringify(l.text)}`).not.toBe('');
  });

  it('exactly one rule names each non-blank line', () => {
    for (const l of describeLines(text).lines) {
      if (!nonBlank(l.text)) continue;
      const hits = matchingRules(l.section, l.text).map((h) => h.rule.id);
      expect(hits, `line ${l.index} ${JSON.stringify(l.text)} (${l.section})`).toHaveLength(1);
    }
  });

  it('each non-blank line is claimed exactly once, by a real rule', () => {
    const claimed = model.claims.map((c) => c.line);
    expect(new Set(claimed).size).toBe(claimed.length);
    const expected = text.lines.map((l, i) => (nonBlank(l.text) ? i : -1)).filter((i) => i >= 0);
    expect([...claimed].sort((a, b) => a - b)).toEqual(expected);
    expect(model.claims.filter((c) => c.rule === 'notes')).toEqual([]);
    expect(model.notes).toEqual([]);
  });

  it('each claimed line is used by at least one row, and every row line is claimed', () => {
    const claimed = new Set(model.claims.map((c) => c.line));
    const used = new Set<number>();
    for (const { row } of allSourcedRows(model)) {
      const line = lineOf(row.src);
      if (line === null) continue;
      expect(claimed.has(line), `row points at unclaimed line ${line}`).toBe(true);
      expect(blank(line), `row points at blank line ${line}`).toBe(false);
      used.add(line);
    }
    expect([...claimed].filter((i) => !used.has(i))).toEqual([]);
  });

  it('provenance: every string a line-sourced row shows is a substring of its line', () => {
    for (const { section, row } of allSourcedRows(model)) {
      const line = lineOf(row.src);
      if (line === null) continue;
      const src = text.lines[line].text;
      for (const s of shownStrings(row)) expect(src.includes(s), `${section}: ${JSON.stringify(s)} not in ${JSON.stringify(src)}`).toBe(true);
    }
  });

  it('additions: only the approved kinds, each in its one place', () => {
    const place: Record<string, string[]> = {
      title: ['header.title'], icon: ['header.icon'], tagNumber: ['tags.number'], reqStatus: ['requirements.status'], label: ['headline.label'],
    };
    for (const { section, row } of allSourcedRows(model)) {
      if (!('addition' in row.src)) continue;
      expect(place[row.src.addition], `${section} carries addition ${row.src.addition}`).toContain(section);
    }
  });
});

describe('coverage across the fixture set', () => {
  it('every rule names at least one fixture line, so a dead rule cannot hide', () => {
    const used = new Set(FIXTURES.flatMap((f) => fixtureModel(f).model.claims.map((c) => c.rule)));
    const dead = LINE_RULES.map((r) => r.id).filter((id) => !used.has(id));
    expect(dead).toEqual([]);
  });

  it('rule ids are unique', () => {
    const ids = LINE_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('mutation proof: deleting any one rule makes the coverage checks fail', () => {
  // The coverage checks above assert `notes` is empty and no claim names the notes rule. With a rule removed, every line
  // that rule named has to land there for at least one fixture, or the rule was not load-bearing.
  for (const rule of LINE_RULES) {
    it(`without "${rule.id}", some fixture line falls to notes`, () => {
      const rules = LINE_RULES.filter((r) => r !== rule);
      const stranded = FIXTURES.flatMap((f) => {
        const m = buildItemPopoverModel(fixtureText(f), fixtureAdditions(f), rules);
        return m.notes.map((n) => `${f.name}: ${n.text}`).concat(m.claims.filter((c) => c.rule === 'notes').map((c) => `${f.name}: claim ${c.line}`));
      });
      expect(stranded.length).toBeGreaterThan(0);
    });
  }
});
