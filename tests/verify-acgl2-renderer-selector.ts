/**
 * The URL filter (dreamweave/acgl2/switch.ts `acgl2SearchFor`) and what hangs on it. acgl2 draws the world frame for every player of every build, whatever the URL says: there is no
 * opt-out spelling, no stored choice, no 1999-world or software-GPU exception and no diagnostics hybrid (`?acgl2threeoff=0` is a no-op like any other junk parameter).
 */
import { describe, expect, it } from 'vitest';
import { acgl2SearchFor, createAcgl2Handle } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { localStreamApplies, type LocalStreamPlanInput } from '../packages/renderer/src/dreamweave/localDats/config.ts';

describe('acgl2SearchFor: a release build keeps nothing of the URL', () => {
  it.each([
    '', '?other=1', '?acgl2=1', '?acgl2=0', '?renderer=three', '?renderer=acgl2', '?acgl2threeoff=0', '?acgl2sky=0&acgl2threeoff=0&acgl2shadow=1', '?renderer=three&acgl2=0&acgl2exec=both',
  ])('release %s -> empty', (search) => { expect(acgl2SearchFor(search, false)).toBe(''); });

  it('the diagnostics build with its debug tools on passes the search through untouched', () => {
    for (const search of ['', '?renderer=three', '?acgl2threeoff=0&acgl2sky=0', '?acgl2=1&acgl2threeoff=1&acgl2shadow=1']) expect(acgl2SearchFor(search, true)).toBe(search);
  });
});

describe('the streaming check', () => {
  it('local dat streaming no longer depends on the renderer (acgl2 follows the miss rule), so it applies on every page', () => {
    const plan = (acgl2Enabled: boolean): LocalStreamPlanInput => ({
      search: '', flags: { urlOverrides: false, agentBuild: false }, hostedSet: false, separateWorld: false, dreamweave: true,
      sources: { portal: { kind: 'local' }, cell: { kind: 'local' }, local: { kind: 'local' }, highres: { kind: 'local' } }, acgl2Enabled,
    });
    expect(localStreamApplies(plan(false))).toBe(true);
    expect(localStreamApplies(plan(true))).toBe(true); // acgl2 follows the miss rule, so it streams with acgl2 drawing too
  });
});

describe('the handle default', () => {
  it('createAcgl2Handle has no switch back to three: its knobs are the diagnostics set, whatever its search says', () => {
    for (const search of ['', '?renderer=three', '?acgl2threeoff=0', '?acgl2threeoff=off', '?acgl2threeoff=FALSE&acgl2=0']) {
      expect(Object.keys(createAcgl2Handle(search).knobs).sort()).toEqual(['farDetail', 'farScenery', 'gpuProbe', 'grass', 'grassBand', 'grassRadius', 'grassShadow', 'grassStyle', 'objects', 'post', 'shadow', 'stopAfter']);
    }
  });
});
