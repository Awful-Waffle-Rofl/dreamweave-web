/**
 * The renderer selector (dreamweave/acgl2/switch.ts `rendererChoice`, `pageRenderer`, `acgl2SearchFor`): the one decision of who draws the world frame. The answer is acgl2 with
 * three off, for every player of every build, whatever the URL says: there is no opt-out spelling, no stored choice, no 1999-world or software-GPU exception and no diagnostics
 * hybrid (`?acgl2threeoff=0` is a no-op like any other junk parameter).
 */
import { describe, expect, it } from 'vitest';
import { acgl2SearchFor, createAcgl2Handle, pageRenderer, rendererChoice, type RendererChoice } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { localStreamApplies, type LocalStreamPlanInput } from '../packages/renderer/src/dreamweave/localDats/config.ts';

const PLAYER: RendererChoice = { renderer: 'acgl2', threeOff: true };

describe('rendererChoice: one answer, whatever the page says', () => {
  it('is acgl2 with three off', () => { expect(rendererChoice()).toEqual(PLAYER); });
  it('takes no input: a diagnostics page cannot ask for three back', () => { expect(rendererChoice.length).toBe(0); });
  // The page-level proof that no URL spelling reaches the choice: pageRenderer (below) and createAcgl2Handle (the last block) run every spelling through the real call sites.
});

describe('acgl2SearchFor: a release build keeps nothing of the URL', () => {
  it.each([
    '', '?other=1', '?acgl2=1', '?acgl2=0', '?renderer=three', '?renderer=acgl2', '?acgl2threeoff=0', '?acgl2sky=0&acgl2threeoff=0&acgl2shadow=1', '?renderer=three&acgl2=0&acgl2exec=both',
  ])('release %s -> empty', (search) => { expect(acgl2SearchFor(search, false)).toBe(''); });

  it('the diagnostics build with its debug tools on passes the search through untouched', () => {
    for (const search of ['', '?renderer=three', '?acgl2threeoff=0&acgl2sky=0', '?acgl2=1&acgl2threeoff=1&acgl2shadow=1']) expect(acgl2SearchFor(search, true)).toBe(search);
  });
});

describe('pageRenderer: the fields main.ts reads (streaming check, page setup, install)', () => {
  const CASES: Array<[string, boolean, { search: string; choice: RendererChoice }]> = [
    ['', false, { search: '', choice: PLAYER }],
    ['?renderer=three&acgl2=0', false, { search: '', choice: PLAYER }],
    ['?acgl2threeoff=0', false, { search: '', choice: PLAYER }], // a release build keeps nothing of the URL
    ['', true, { search: '', choice: PLAYER }],
    ['?renderer=three&acgl2=0', true, { search: '?renderer=three&acgl2=0', choice: PLAYER }],
    ['?acgl2threeoff=0&acgl2sky=0', true, { search: '?acgl2threeoff=0&acgl2sky=0', choice: PLAYER }], // no spelling brings three back, even in a diagnostics build
    ['?acgl2threeoff=off&acgl2=0&renderer=three', true, { search: '?acgl2threeoff=off&acgl2=0&renderer=three', choice: PLAYER }],
  ];
  it.each(CASES)('%s (diag %s) -> %j', (raw, diag, want) => {
    const p = pageRenderer(raw, diag);
    expect({ search: p.search, choice: p.choice }).toEqual(want);
    expect(p.drawsWorld).toBe(true);
    expect(p.page).toBe(true);
  });

  it('the streaming check: local dat streaming is refused on every page, because acgl2 draws every page', () => {
    const plan = (acgl2Enabled: boolean): LocalStreamPlanInput => ({
      search: '', flags: { urlOverrides: false, agentBuild: false }, hostedSet: false, separateWorld: false, dreamweave: true,
      sources: { portal: { kind: 'local' }, cell: { kind: 'local' }, local: { kind: 'local' }, highres: { kind: 'local' } }, acgl2Enabled,
    });
    expect(localStreamApplies(plan(false))).toBe(true); // discriminates: the plan streams when acgl2 is not drawing
    for (const raw of ['', '?renderer=three', '?acgl2=0', '?acgl2threeoff=0']) {
      for (const diag of [false, true]) expect(localStreamApplies(plan(pageRenderer(raw, diag).drawsWorld))).toBe(false);
    }
  });
});

describe('the handle default', () => {
  it('createAcgl2Handle starts threeOff from the choice it is handed, else from the selector, whatever its search says', () => {
    expect(createAcgl2Handle().knobs.threeOff).toBe(true);
    for (const search of ['?renderer=three', '?acgl2threeoff=0', '?acgl2threeoff=off', '?acgl2threeoff=FALSE&acgl2=0']) expect(createAcgl2Handle(search).knobs.threeOff).toBe(true);
    expect(createAcgl2Handle('', { renderer: 'acgl2', threeOff: false }).knobs.threeOff).toBe(false); // the seam a test rig uses
  });
});
