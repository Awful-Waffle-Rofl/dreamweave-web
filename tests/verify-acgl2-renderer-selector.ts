/**
 * The renderer selector (dreamweave/acgl2/switch.ts `rendererChoice`, `pageRenderer`, `acgl2SearchFor`): the one decision of who draws the world frame. The answer is acgl2 with
 * three off, for every player, whatever the URL says: there is no opt-out spelling, no stored choice, and no 1999-world or software-GPU exception. The only input that changes
 * anything is `?acgl2threeoff=0`, which a diagnostics build passes through to keep three in the frame beside acgl2 (the hybrid the A/B tools compare against).
 */
import { describe, expect, it } from 'vitest';
import { acgl2SearchFor, createAcgl2Handle, pageRenderer, rendererChoice, type RendererChoice } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { localStreamApplies, type LocalStreamPlanInput } from '../packages/renderer/src/dreamweave/localDats/config.ts';

const PLAYER: RendererChoice = { renderer: 'acgl2', threeOff: true, reason: 'default' };
const HYBRID: RendererChoice = { renderer: 'acgl2', threeOff: false, reason: 'diag-hybrid' };

describe('rendererChoice: the input matrix (a search as a diagnostics build passes it)', () => {
  const rows: Array<[string, RendererChoice]> = [
    // no input: acgl2, three off
    ['', PLAYER], ['?other=1', PLAYER],
    // the retired spellings do nothing: there is no way back to three
    ['?renderer=three', PLAYER], ['?renderer=THREE', PLAYER], ['?renderer=acgl2', PLAYER], ['?renderer=', PLAYER], ['?renderer=bogus', PLAYER],
    ['?acgl2=0', PLAYER], ['?acgl2=off', PLAYER], ['?acgl2=1', PLAYER], ['?acgl2=', PLAYER], ['?acgl2=2', PLAYER],
    ['?renderer=three&acgl2=0', PLAYER], ['?renderer=three&acgl2=0&acgl2threeoff=1', PLAYER],
    // the threeoff knob: on spellings and junk keep three off; only the off words give the diagnostics hybrid
    ['?acgl2threeoff=1', PLAYER], ['?acgl2threeoff=TRUE', PLAYER], ['?acgl2threeoff=on', PLAYER], ['?acgl2threeoff=', PLAYER], ['?acgl2threeoff=2', PLAYER],
    ['?acgl2threeoff=0', HYBRID], ['?acgl2threeoff=off', HYBRID], ['?acgl2threeoff=FALSE', HYBRID], ['?x=1&acgl2threeoff=no', HYBRID], ['?acgl2=1&acgl2threeoff=0', HYBRID],
    // the other knobs are not the selector's business
    ['?acgl2sky=0&acgl2particles=0&acgl2shadow=1', PLAYER],
  ];
  it.each(rows)('%s -> %j', (search, want) => { expect(rendererChoice(search)).toEqual(want); });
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
    ['?acgl2threeoff=0', false, { search: '', choice: PLAYER }], // a release build never reaches the hybrid
    ['', true, { search: '', choice: PLAYER }],
    ['?renderer=three&acgl2=0', true, { search: '?renderer=three&acgl2=0', choice: PLAYER }],
    ['?acgl2threeoff=0&acgl2sky=0', true, { search: '?acgl2threeoff=0&acgl2sky=0', choice: HYBRID }],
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
  it('createAcgl2Handle starts threeOff from the choice it is handed, else from the selector on its search', () => {
    expect(createAcgl2Handle().knobs.threeOff).toBe(true);
    expect(createAcgl2Handle('?renderer=three').knobs.threeOff).toBe(true);
    expect(createAcgl2Handle('?acgl2threeoff=0').knobs.threeOff).toBe(false);
    expect(createAcgl2Handle('?acgl2threeoff=0', PLAYER).knobs.threeOff).toBe(true); // the handed choice wins over the search
    expect(createAcgl2Handle('', HYBRID).knobs.threeOff).toBe(false);
  });
});
