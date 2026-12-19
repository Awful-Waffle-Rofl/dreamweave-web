// The same-frame doorway twin (tools/acgl2-doorway-twin.ts) and the runtime overrides it flips (perfSwitch.setDoorwayCullOverride / setDoorwayPlanesOverride).
import { afterEach, describe, expect, it } from 'vitest';
import {
  DOORWAY_CULL_DREAMWEAVE_DEFAULT, DOORWAY_PLANES_DREAMWEAVE_DEFAULT, perfSwitchOn,
  doorwayCullOn, doorwayCullOverrideValue, doorwayPlanesOn, doorwayPlanesOverrideValue, setDoorwayCullOverride, setDoorwayPlanesOverride,
} from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { ARMS, COMPARISONS, armPngTask, diffPngTask, judgeHeading, sampleDoorwayTask, type DwSample } from '../tools/acgl2-doorway-twin.ts';

const px = (n: number) => ({ n, maxD: n ? 9 : 0, bbox: n ? ([1, 2, 3, 4] as [number, number, number, number]) : null });
function sample(over: { cmp?: Partial<Record<string, number>>; renders?: number } = {}): DwSample {
  const cmp: DwSample['cmp'] = {};
  for (const [name] of COMPARISONS) cmp[name] = px(over.cmp?.[name] ?? 0);
  const renders: DwSample['renders'] = {}; for (const a of ARMS) renders[a] = over.renders ?? 1;
  return { ok: true, w: 4, h: 4, draws: { OFF: 10, ON: 8 }, renders, cmp, camPinDelta: 0 };
}

describe('the runtime doorway overrides', () => {
  afterEach(() => { setDoorwayCullOverride(null); setDoorwayPlanesOverride(null); });

  it('an override wins over the page switch in both directions, null hands it back, and the planes override is independent of the cull one', () => {
    const page = doorwayCullOn(), pagePlanes = doorwayPlanesOn(); // the page switch as the edition and URL give it (node: no location)
    setDoorwayCullOverride(false);
    expect(doorwayCullOn()).toBe(false); expect(doorwayCullOverrideValue()).toBe(false); expect(doorwayPlanesOn()).toBe(pagePlanes);
    setDoorwayPlanesOverride(false);
    expect(doorwayPlanesOn()).toBe(false); expect(doorwayPlanesOverrideValue()).toBe(false);
    setDoorwayCullOverride(true); setDoorwayPlanesOverride(true);
    expect(doorwayCullOn()).toBe(true); expect(doorwayPlanesOn()).toBe(true);
    setDoorwayCullOverride(null); setDoorwayPlanesOverride(null);
    expect(doorwayCullOverrideValue()).toBeNull(); expect(doorwayPlanesOverrideValue()).toBeNull();
    expect(doorwayCullOn()).toBe(page); expect(doorwayPlanesOn()).toBe(pagePlanes);
  });
});

describe('the doorway cull page switches: the cull is on by default, the planes stage off', () => {
  const at = (name: string, search: string, dreamWeaveDefault: boolean, urlOverrides: boolean, dreamWeave = true): boolean => perfSwitchOn(name, { search, dreamWeave, urlOverrides, dreamWeaveDefault });
  it('the DreamWeave defaults: cull on, planes off', () => {
    expect(DOORWAY_CULL_DREAMWEAVE_DEFAULT).toBe(true);
    expect(DOORWAY_PLANES_DREAMWEAVE_DEFAULT).toBe(false);
    expect(at('doorwaycull', '', DOORWAY_CULL_DREAMWEAVE_DEFAULT, false)).toBe(true);
    expect(at('doorwayplanes', '', DOORWAY_PLANES_DREAMWEAVE_DEFAULT, true)).toBe(false);
    expect(at('doorwayplanes', '', DOORWAY_PLANES_DREAMWEAVE_DEFAULT, false, false)).toBe(false); // the upstream edition
  });
  it('?doorwayplanes=1 turns the planes stage back on (URL overrides honoured); ?doorwaycull=0 stands the cull down', () => {
    expect(at('doorwayplanes', '?doorwayplanes=1', DOORWAY_PLANES_DREAMWEAVE_DEFAULT, true)).toBe(true);
    expect(at('doorwayplanes', '?doorwayplanes=1', DOORWAY_PLANES_DREAMWEAVE_DEFAULT, false)).toBe(false); // a build that ignores URL overrides
    expect(at('doorwaycull', '?doorwaycull=0', DOORWAY_CULL_DREAMWEAVE_DEFAULT, true)).toBe(false);
  });
});

describe('the doorway twin: heading verdicts and page tasks', () => {
  it('a heading is identical and trusted when every comparison is zero', () => {
    expect(judgeHeading(sample())).toEqual({ trusted: true, differs: false, why: [] });
  });

  it('a few dither pixels are within the floor; ON vs OFF beyond the floor by more than the tolerance DIFFERS (either pair); a floor over the tolerance is untrusted, never a pass', () => {
    expect(judgeHeading(sample({ cmp: { onVsOff: 26, offFloor: 5, on2VsOff2: 21 } }))).toEqual({ trusted: true, differs: false, why: [] });
    expect(judgeHeading(sample({ cmp: { onVsOff: 600, offFloor: 5 } }))).toMatchObject({ trusted: true, differs: true });
    expect(judgeHeading(sample({ cmp: { on2VsOff2: 600 } }))).toMatchObject({ trusted: true, differs: true });
    expect(judgeHeading(sample({ cmp: { onVsOff: 100, onFloor: 40 } }))).toMatchObject({ trusted: true, differs: false }); // 100 <= 40 + 64
    expect(judgeHeading(sample({ cmp: { onVsOff: 105, onFloor: 40 } }))).toMatchObject({ trusted: true, differs: true });
    expect(judgeHeading(sample({ cmp: { noPlanesVsOff: 600, offFloor: 5 } }))).toMatchObject({ trusted: true, differs: true }); // the shipped config (cull on, planes off) alone differs
    expect(judgeHeading(sample({ cmp: { noPlanesVsOff: 20, offFloor: 5 } }))).toMatchObject({ trusted: true, differs: false });
    expect(judgeHeading(sample({ cmp: { onVsOff: 1 } }), 0)).toMatchObject({ differs: true }); // a stricter bar: any pixel
    const noisy = judgeHeading(sample({ cmp: { offFloor: 65 } }));
    expect(noisy.trusted).toBe(false); expect(noisy.why.join(' ')).toContain('offFloor');
    expect(judgeHeading(sample({ cmp: { onFloor: 65 } })).trusted).toBe(false);
    expect(judgeHeading(sample({ renders: 2 })).trusted).toBe(false);
    expect(judgeHeading({ ...sample(), ok: false, why: 'boom' })).toMatchObject({ trusted: false });
  });

  it('every page task compiles, and the sample task names the five arms and flips the two debug setters', () => {
    for (const src of [sampleDoorwayTask(3), armPngTask('ON'), diffPngTask('ON', 'OFF')]) expect(() => new Function(`return ${src}`)).not.toThrow();
    const task = sampleDoorwayTask(3);
    for (const a of ARMS) expect(task).toContain(`'${a}'`);
    expect(task).toContain('dbg.setDoorwayCull(cull)');
    expect(task).toContain('dbg.setDoorwayPlanes(planes)');
  });
});
