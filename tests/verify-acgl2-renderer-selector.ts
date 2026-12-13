/**
 * The renderer selector (dreamweave/acgl2/switch.ts `rendererChoice`, `pageRenderer`, `acgl2SearchFor`): the one decision of which renderer draws the world frame.
 * The DEFAULT is three; flipping it is a later step. Every row below is an input the page can really see: release and diagnostics builds, every renderer parameter,
 * a 1999 world, a software GPU, a stored choice.
 */
import { describe, expect, it } from 'vitest';
import {
  RENDERER_CONTEXT_NONE, acgl2SearchFor, createAcgl2Handle, pageRenderer, rendererChoice,
  type RendererChoice, type RendererContext,
} from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { localStreamApplies, type LocalStreamPlanInput } from '../packages/renderer/src/dreamweave/localDats/config.ts';

const NONE = RENDERER_CONTEXT_NONE;
const W1999: RendererContext = { ac1999World: true, softwareGpu: false };
const SOFT: RendererContext = { ac1999World: false, softwareGpu: true };

type Row = [search: string, ctx: RendererContext, want: RendererChoice];
const ACGL2_OFF = (reason: RendererChoice['reason']): RendererChoice => ({ renderer: 'acgl2', threeOff: true, reason });

describe('rendererChoice: the input matrix (raw search, nothing filtered)', () => {
  const rows: Row[] = [
    // the default is three
    ['', NONE, { renderer: 'three', threeOff: false, reason: 'default' }],
    ['?other=1', NONE, { renderer: 'three', threeOff: false, reason: 'default' }],
    ['?renderer=', NONE, { renderer: 'three', threeOff: false, reason: 'default' }],
    ['?renderer=bogus', NONE, { renderer: 'three', threeOff: false, reason: 'default' }],
    ['?acgl2=', NONE, { renderer: 'three', threeOff: false, reason: 'default' }],
    ['?acgl2=2', NONE, { renderer: 'three', threeOff: false, reason: 'default' }],
    // ?renderer=acgl2: acgl2, three off
    ['?renderer=acgl2', NONE, ACGL2_OFF('url-renderer-acgl2')],
    ['?renderer=ACGL2', NONE, ACGL2_OFF('url-renderer-acgl2')],
    ['?x=1&renderer=%20acgl2%20', NONE, ACGL2_OFF('url-renderer-acgl2')],
    ['?renderer=acgl2&acgl2threeoff=0', NONE, ACGL2_OFF('url-renderer-acgl2')],
    ['?renderer=acgl2&acgl2=0', NONE, ACGL2_OFF('url-renderer-acgl2')],
    // ?renderer=three and ?acgl2=0: three
    ['?renderer=three', NONE, { renderer: 'three', threeOff: false, reason: 'url-renderer-three' }],
    ['?renderer=three&acgl2=1', NONE, { renderer: 'three', threeOff: false, reason: 'url-renderer-three' }],
    ['?renderer=three&acgl2=1&acgl2threeoff=1', NONE, { renderer: 'three', threeOff: false, reason: 'url-renderer-three' }],
    ['?acgl2=0', NONE, { renderer: 'three', threeOff: false, reason: 'url-acgl2-off' }],
    ['?acgl2=off', NONE, { renderer: 'three', threeOff: false, reason: 'url-acgl2-off' }],
    ['?acgl2=0&acgl2threeoff=1', NONE, { renderer: 'three', threeOff: false, reason: 'url-acgl2-off' }],
    // ?acgl2=1 keeps its exact current meaning: acgl2 hybrid, three off only with the knob
    ['?acgl2=1', NONE, { renderer: 'acgl2', threeOff: false, reason: 'url-acgl2-on' }],
    ['?acgl2=true', NONE, { renderer: 'acgl2', threeOff: false, reason: 'url-acgl2-on' }],
    ['?acgl2=ON', NONE, { renderer: 'acgl2', threeOff: false, reason: 'url-acgl2-on' }],
    ['?x=1&acgl2=yes', NONE, { renderer: 'acgl2', threeOff: false, reason: 'url-acgl2-on' }],
    ['?acgl2=1&acgl2threeoff=1', NONE, { renderer: 'acgl2', threeOff: true, reason: 'url-acgl2-on' }],
    ['?acgl2=1&acgl2threeoff=TRUE', NONE, { renderer: 'acgl2', threeOff: true, reason: 'url-acgl2-on' }],
    ['?acgl2=1&acgl2threeoff=0', NONE, { renderer: 'acgl2', threeOff: false, reason: 'url-acgl2-on' }],
    ['?acgl2=1&acgl2threeoff=2', NONE, { renderer: 'acgl2', threeOff: false, reason: 'url-acgl2-on' }],
    // a knob-only debug page (acDebug.setAcgl2 later) keeps starting in the state its URL names
    ['?acgl2threeoff=1', NONE, { renderer: 'three', threeOff: true, reason: 'default' }],
    ['?acgl2threeoff=0', NONE, { renderer: 'three', threeOff: false, reason: 'default' }],
    // a 1999 world is always three, with that reason, whatever the URL says
    ['', W1999, { renderer: 'three', threeOff: false, reason: 'ac1999-world' }],
    ['?renderer=acgl2', W1999, { renderer: 'three', threeOff: false, reason: 'ac1999-world' }],
    ['?acgl2=1', W1999, { renderer: 'three', threeOff: false, reason: 'ac1999-world' }],
    ['?acgl2=1&acgl2threeoff=1', W1999, { renderer: 'three', threeOff: false, reason: 'ac1999-world' }],
    ['?renderer=three', W1999, { renderer: 'three', threeOff: false, reason: 'ac1999-world' }],
    ['?renderer=acgl2', { ac1999World: true, softwareGpu: true, stored: 'acgl2' }, { renderer: 'three', threeOff: false, reason: 'ac1999-world' }],
    // a software GPU: three by default; an explicit URL request is honoured (?renderer=acgl2, and ?acgl2=1 keeps its meaning)
    ['', SOFT, { renderer: 'three', threeOff: false, reason: 'software-gpu' }],
    ['?acgl2threeoff=1', SOFT, { renderer: 'three', threeOff: false, reason: 'software-gpu' }],
    ['?renderer=acgl2', SOFT, ACGL2_OFF('url-renderer-acgl2')],
    ['?acgl2=1', SOFT, { renderer: 'acgl2', threeOff: false, reason: 'url-acgl2-on' }],
    ['?renderer=three', SOFT, { renderer: 'three', threeOff: false, reason: 'url-renderer-three' }],
    ['?acgl2=0', SOFT, { renderer: 'three', threeOff: false, reason: 'url-acgl2-off' }],
    // a stored choice sits between the URL and the default; a software GPU and a 1999 world beat it
    ['', { ...NONE, stored: 'acgl2' }, ACGL2_OFF('stored')],
    ['', { ...NONE, stored: 'three' }, { renderer: 'three', threeOff: false, reason: 'stored' }],
    ['', { ...NONE, stored: null }, { renderer: 'three', threeOff: false, reason: 'default' }],
    ['?renderer=three', { ...NONE, stored: 'acgl2' }, { renderer: 'three', threeOff: false, reason: 'url-renderer-three' }],
    ['?acgl2=0', { ...NONE, stored: 'acgl2' }, { renderer: 'three', threeOff: false, reason: 'url-acgl2-off' }],
    ['?renderer=acgl2', { ...NONE, stored: 'three' }, ACGL2_OFF('url-renderer-acgl2')],
    ['', { ac1999World: false, softwareGpu: true, stored: 'acgl2' }, { renderer: 'three', threeOff: false, reason: 'software-gpu' }],
    ['', { ac1999World: true, softwareGpu: false, stored: 'acgl2' }, { renderer: 'three', threeOff: false, reason: 'ac1999-world' }],
  ];
  it.each(rows)('%s with %j -> %j', (search, ctx, want) => { expect(rendererChoice(search, ctx)).toEqual(want); });
});

describe('acgl2SearchFor: what a release build keeps', () => {
  it.each([
    ['', ''], ['?other=1', ''], ['?acgl2particles=0', ''], ['?acgl2sky=0&acgl2threeoff=1&acgl2shadow=1', ''],
    ['?acgl2=1', '?acgl2=1'], ['?acgl2=true&acgl2particles=0', '?acgl2=1'], ['?acgl2=ON&acgl2threeoff=1', '?acgl2=1'],
    ['?acgl2=0&acgl2sky=1', '?acgl2=0'], ['?acgl2=off', '?acgl2=0'], ['?acgl2=2', ''], ['?acgl2=', ''],
    ['?renderer=acgl2', '?renderer=acgl2'], ['?renderer=ACGL2&acgl2skip=creature', '?renderer=acgl2'], ['?renderer=three', '?renderer=three'], ['?renderer=bogus', ''],
    ['?renderer=three&acgl2=1&acgl2exec=both', '?renderer=three&acgl2=1'],
  ])('release %s -> %s', (search, want) => { expect(acgl2SearchFor(search, false)).toBe(want); });

  it('the diagnostics build with its debug tools on passes the search through untouched', () => {
    for (const search of ['', '?renderer=acgl2&acgl2sky=0', '?acgl2=1&acgl2threeoff=1&acgl2shadow=1']) expect(acgl2SearchFor(search, true)).toBe(search);
  });

  it('a release page never gets a hybrid knob from the URL: `?renderer=acgl2` is three-off from the selector, `?acgl2=1&acgl2threeoff=1` is not three-off at all', () => {
    expect(pageRenderer('?acgl2=1&acgl2threeoff=1', false, NONE).choice).toEqual({ renderer: 'acgl2', threeOff: false, reason: 'url-acgl2-on' });
    expect(pageRenderer('?renderer=acgl2&acgl2threeoff=0', false, NONE).choice).toEqual(ACGL2_OFF('url-renderer-acgl2'));
  });
});

describe('pageRenderer: the fields main.ts reads (streaming check, page setup, install)', () => {
  const CASES: Array<[string, boolean, RendererContext, { drawsWorld: boolean; page: boolean; search: string; reason: RendererChoice['reason'] }]> = [
    ['', false, NONE, { drawsWorld: false, page: false, search: '', reason: 'default' }],
    ['', true, NONE, { drawsWorld: false, page: true, search: '', reason: 'default' }],
    ['?renderer=acgl2', false, NONE, { drawsWorld: true, page: true, search: '?renderer=acgl2', reason: 'url-renderer-acgl2' }],
    ['?renderer=acgl2&acgl2sky=0', false, NONE, { drawsWorld: true, page: true, search: '?renderer=acgl2', reason: 'url-renderer-acgl2' }],
    ['?renderer=acgl2&acgl2sky=0', true, NONE, { drawsWorld: true, page: true, search: '?renderer=acgl2&acgl2sky=0', reason: 'url-renderer-acgl2' }],
    ['?acgl2=1', false, NONE, { drawsWorld: true, page: true, search: '?acgl2=1', reason: 'url-acgl2-on' }],
    ['?acgl2=1', false, W1999, { drawsWorld: false, page: false, search: '?acgl2=1', reason: 'ac1999-world' }],
    ['?renderer=acgl2', false, W1999, { drawsWorld: false, page: false, search: '?renderer=acgl2', reason: 'ac1999-world' }],
    ['?renderer=acgl2', true, W1999, { drawsWorld: false, page: true, search: '?renderer=acgl2', reason: 'ac1999-world' }],
    ['?renderer=three', false, NONE, { drawsWorld: false, page: false, search: '?renderer=three', reason: 'url-renderer-three' }],
    ['?acgl2=0', false, NONE, { drawsWorld: false, page: false, search: '?acgl2=0', reason: 'url-acgl2-off' }],
    ['', false, SOFT, { drawsWorld: false, page: false, search: '', reason: 'software-gpu' }],
    ['?renderer=acgl2', false, SOFT, { drawsWorld: true, page: true, search: '?renderer=acgl2', reason: 'url-renderer-acgl2' }],
  ];
  it.each(CASES)('%s (diag %s) with %j -> %j', (raw, diag, ctx, want) => {
    const p = pageRenderer(raw, diag, ctx);
    expect({ drawsWorld: p.drawsWorld, page: p.page, search: p.search, reason: p.choice.reason }).toEqual(want);
  });

  it('the streaming check: local dat streaming applies on a default boot and is refused exactly when the page draws with acgl2', () => {
    const plan = (acgl2Enabled: boolean): LocalStreamPlanInput => ({
      search: '', flags: { urlOverrides: false, agentBuild: false }, hostedSet: false, separateWorld: false, dreamweave: true,
      sources: { portal: { kind: 'local' }, cell: { kind: 'local' }, local: { kind: 'local' }, highres: { kind: 'local' } }, acgl2Enabled,
    });
    const streams = (raw: string, ctx: RendererContext): boolean => localStreamApplies(plan(pageRenderer(raw, false, ctx).drawsWorld));
    expect(streams('', NONE)).toBe(true);
    expect(streams('?renderer=acgl2', NONE)).toBe(false);
    expect(streams('?acgl2=1', NONE)).toBe(false);
    expect(streams('?renderer=three', NONE)).toBe(true);
    expect(streams('?acgl2=0', NONE)).toBe(true);
    expect(streams('?renderer=acgl2', W1999)).toBe(true); // a 1999 world is three: nothing to protect from acgl2's absent-file caching
  });
});

describe('the handle default', () => {
  it('createAcgl2Handle starts threeOff from the choice it is handed, else from the selector on its search', () => {
    expect(createAcgl2Handle('?renderer=acgl2').knobs.threeOff).toBe(true);
    expect(createAcgl2Handle('?acgl2=1').knobs.threeOff).toBe(false);
    expect(createAcgl2Handle('?acgl2=1&acgl2threeoff=1').knobs.threeOff).toBe(true);
    expect(createAcgl2Handle('?acgl2=1&acgl2threeoff=1', rendererChoice('?acgl2=1&acgl2threeoff=1', W1999)).knobs.threeOff).toBe(false);
    expect(createAcgl2Handle('', { renderer: 'acgl2', threeOff: true, reason: 'stored' }).knobs.threeOff).toBe(true);
    expect(createAcgl2Handle().knobs.threeOff).toBe(false);
  });
});
