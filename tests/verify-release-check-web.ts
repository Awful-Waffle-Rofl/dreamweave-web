/**
 * The pure rules of the release check's web client cases (tools/playtest/release/web.ts): material names, the Quest List's amounts and
 * order, and the order of its sections.
 */
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RESTORE_LIMIT_MS } from '../tools/playtest/release/lib.ts';
import { amountValue, inSectionOrder, materialName, materialNameProblem, orderProblem, corpseNames, killTabProblem, orderByProblem, routeVerdict, LOADED, PAGE_RESTORE_MS, picturesDir, WORLD_FRAME } from '../tools/playtest/release/web.ts';

describe('material names', () => {
  it('puts the material in front of a name without it', () => {
    expect(materialName('Salvage (100)', 'Green Garnet')).toBe('Green Garnet Salvage (100)');
    expect(materialNameProblem('Green Garnet Salvage (100)', 'Salvage (100)', 'Green Garnet')).toBeNull();
  });
  it('moves a material the name already holds', () => {
    expect(materialName('Salvaged Linen', 'Linen')).toBe('Linen Salvaged');
    expect(materialNameProblem('Linen Salvaged', 'Salvaged Linen', 'Linen')).toBeNull();
  });
  it('refuses a name with no material, the stored name and a doubled material', () => {
    expect(materialNameProblem('Salvage (100)', 'Salvage (100)', 'Green Garnet')).toContain('does not read');
    expect(materialNameProblem('Salvaged Linen', 'Salvaged Linen', 'Linen')).toContain('does not read');
    expect(materialNameProblem('Linen Salvaged Linen', 'Salvaged Linen', 'Linen')).toContain('2 times');
    expect(materialNameProblem('Green Garnet Green Garnet Salvage (100)', 'Salvage (100)', 'Green Garnet')).toContain('2 times');
  });
});

describe('Quest List amounts', () => {
  it('reads the number of each kind of amount', () => {
    expect(amountValue('up to 1.2M XP')).toBe(1_200_000);
    expect(amountValue('3,000M XP')).toBe(3_000_000_000);
    expect(amountValue('750,000 luminance')).toBe(750_000);
    expect(amountValue('1 stamp')).toBe(1);
    expect(amountValue('up to 135 MMDs')).toBe(135);
    expect(amountValue('under 0.1 MMD')).toBe(0.05);
    expect(amountValue(null)).toBeNull();
    expect(amountValue('Ready to start')).toBeNull();
  });
  it('accepts highest first with the unnumbered rows last', () => {
    expect(orderProblem([5, 5, 2, null, null])).toBeNull();
    expect(orderProblem([])).toBeNull();
  });
  it('names a row out of order', () => {
    expect(orderProblem([2, 5])).toContain('5 below 2');
    expect(orderProblem([null, 1])).toContain('below a row with no number');
  });
});

describe('Quest List sections', () => {
  it('keeps the fixed order, with sections left out', () => {
    expect(inSectionOrder(['progress', 'onCooldown', 'notStarted'])).toBe(true);
    expect(inSectionOrder(['onCooldown', 'progress'])).toBe(false);
    expect(inSectionOrder(['progress', 'other'])).toBe(false);
  });
});

// Each of these is the broken input a code review of 2026-12-31 named: the rule must say no to it.
describe('Order by judges the order that was chosen', () => {
  const xp = [{ label: 'Not started', amounts: ['up to 1.2M XP', 'up to 3K XP', null] }];
  it('fails when the list stays in XP order after another choice', () => {
    for (const order of ['luminance', 'stamps', 'mmds']) expect(orderByProblem(order, xp)).toContain('another unit');
  });
  it('passes the chosen unit and fails it out of order, or with no number at all', () => {
    expect(orderByProblem('xp', xp)).toBeNull();
    expect(orderByProblem('stamps', [{ label: 'Complete', amounts: ['3 stamps', '1 stamp'] }])).toBeNull();
    expect(orderByProblem('xp', [{ label: 'Complete', amounts: ['up to 3K XP', 'up to 1.2M XP'] }])).toContain('Complete');
    expect(orderByProblem('mmds', [{ label: 'Complete', amounts: [null] }])).toBe('no row shows a number');
  });
});

describe('the Kill tasks tab holds kill tasks', () => {
  it('fails on an empty tab body, whatever the tab row says', () => {
    expect(killTabProblem({ pressed: 'killTasks', body: '', rows: 0 })).not.toBeNull();
    expect(killTabProblem({ pressed: 'quest', body: 'No kill tasks yet.', rows: 0 })).toContain('pressed tab is quest');
  });
  it('takes the empty line or a row', () => {
    expect(killTabProblem({ pressed: 'killTasks', body: 'No kill tasks yet.', rows: 0 })).toBeNull();
    expect(killTabProblem({ pressed: 'killTasks', body: 'Drudge Prowler 0 / 10', rows: 1 })).toBeNull();
  });
});

describe('corpse names are judged by the item material', () => {
  const materials = { 1: 'Brass', 2: 'Leather' };
  const items = [{ guid: 7, name: 'Helm', materialType: 2 }, { guid: 8, name: 'Leather Helm' }, { guid: 9, name: 'Mace', materialType: 1 }];
  it('fails a cell that reads only the stored name', () => {
    expect(corpseNames([{ guid: 9, text: 'Mace' }], items, materials).problems).toEqual(['"Mace" does not read "Brass Mace"']);
  });
  it('does not count a stored name that merely starts with a material, and sees one lost material beside a kept one', () => {
    expect(corpseNames([{ guid: 8, text: 'Leather Helm' }], items, materials).checked).toEqual([]);
    const both = corpseNames([{ guid: 7, text: 'Leather Helm' }, { guid: 9, text: 'Mace' }], items, materials);
    expect(both.checked).toHaveLength(2);
    expect(both.problems).toHaveLength(1);
  });
});

describe('Directions is judged by its route box, not by the button', () => {
  it('is not passed without route rows', () => {
    expect(routeVerdict(null).state).toBe('blocked');
    expect(routeVerdict({ note: true, text: 'Planning route...', rows: 0 }).state).toBe('blocked');
    expect(routeVerdict({ note: false, text: '', rows: 0 }).state).toBe('blocked');
    expect(routeVerdict({ note: true, text: 'No known route by portal.', rows: 0 }).state).toBe('fail');
  });
  it('passes a route', () => {
    expect(routeVerdict({ note: false, text: 'Walk to Shopkeeper Renald the Elder32 m', rows: 1 }).state).toBe('pass');
  });
});

describe('where pictures go', () => {
  it('is beside the report named by --out, so a fan group keeps its own', () => {
    expect(picturesDir(['node', 'release-check.ts', '--cases', 'B-4', '--out', 'out/realm/fan/g2'], '/repo')).toBe(join(resolve('out/realm/fan/g2'), 'pictures'));
  });
  it('is the usual report folder without --out', () => {
    expect(picturesDir(['node', 'release-check.ts'], '/repo')).toBe(join(resolve('/repo', 'verification', 'release-check'), 'pictures'));
  });
});

describe('a loaded page', () => {
  const inWorld = (extra: Record<string, unknown>) => ({ ...extra, __acAgent: { self: () => ({}), status: () => ({ screen: 'world' }) } });
  const loaded = (window: unknown): boolean => new Function('window', `return ${LOADED}`)(window) as boolean;
  it('is not the document the load left, which is in the world too', () => {
    expect(loaded(inWorld({ __rcOld: true }))).toBe(false);
    expect(loaded(inWorld({}))).toBe(true);
    expect(loaded({})).toBe(false);
  });
  it('has longer to come back in a restore than a restore usually gets', () => {
    expect(PAGE_RESTORE_MS).toBeGreaterThan(5000 + 180_000);
    expect(PAGE_RESTORE_MS).toBeGreaterThan(RESTORE_LIMIT_MS);
  });
});

describe('a drawn frame of the world', () => {
  const page = (frames: number, over: Record<string, unknown> = {}) => {
    const window = { __ac: { gameUI: { portalSpaceCovering: false, worldHiddenByPortalSpace: false, ...over }, frameStats: () => ({ frames }) } } as Record<string, any>;
    return window;
  };
  const drawn = (window: unknown, hidden = false): boolean => new Function('window', 'document', `return ${WORLD_FRAME}`)(window, { visibilityState: hidden ? 'hidden' : 'visible' }) as boolean;
  it('needs the frame count to move between two asks, with the world uncovered and the tab shown', () => {
    const w = page(10);
    expect(drawn(w)).toBe(false);
    expect(drawn(w)).toBe(false);
    w.__ac.frameStats = () => ({ frames: 11 });
    expect(drawn(w)).toBe(true);
    for (const [covered, hidden] of [[{ portalSpaceCovering: true }, false], [{ worldHiddenByPortalSpace: true }, false], [{}, true]] as const) {
      const c = page(12, covered);
      c.__rcFrames = 11;
      expect(drawn(c, hidden)).toBe(false);
    }
  });
});
