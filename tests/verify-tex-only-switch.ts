/**
 * The DreamWeave switch for the three-texonly patch (packages/renderer/src/dreamweave/perf/texOnly.ts): the mode parser, what it does to a renderer
 * with and without the patch, and the report acDebug exposes. The patch itself is tested in tests/verify-three-texonly*.ts.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { TEX_ONLY_DREAMWEAVE_DEFAULT, resetTexOnlyWarning, setTexOnlyMode, texOnlyMode, texOnlyPatched, texOnlyReport, type TexOnlyRenderer } from '../packages/renderer/src/dreamweave/perf/texOnly.ts';

const inputs = (search: string, over: Partial<{ dreamWeave: boolean; urlOverrides: boolean; dreamWeaveDefault: boolean }> = {}) =>
  ({ search, dreamWeave: true, urlOverrides: true, dreamWeaveDefault: TEX_ONLY_DREAMWEAVE_DEFAULT, ...over });

function patched(): TexOnlyRenderer & { resets: number } {
  const r: TexOnlyRenderer & { resets: number } = {
    textureOnlySwitch: false, textureOnlyVerify: false, resets: 0,
    textureOnlyStats: { skipped: 3, full: 5, eligibleVerified: 1, violations: 0, reasons: { digest: 2 }, log: [] },
    resetTextureOnlyStats() { this.resets++; },
  };
  return r;
}

beforeEach(() => resetTexOnlyWarning());

describe('texOnlyMode', () => {
  it('is off by default (the DreamWeave default stays false until the A/B passes)', () => {
    expect(TEX_ONLY_DREAMWEAVE_DEFAULT).toBe(false);
    expect(texOnlyMode(inputs(''))).toBe('off');
    expect(texOnlyMode(inputs('?other=1'))).toBe('off');
  });
  it('takes 0, 1 and verify from the URL where overrides are honoured', () => {
    expect(texOnlyMode(inputs('?texonly=1'))).toBe('on');
    expect(texOnlyMode(inputs('?texonly=on'))).toBe('on');
    expect(texOnlyMode(inputs('?texonly=verify'))).toBe('verify');
    expect(texOnlyMode(inputs('?texonly=VERIFY'))).toBe('verify');
    expect(texOnlyMode(inputs('?texonly=0'))).toBe('off');
  });
  it('without URL overrides only the edition default counts: 1 and verify do nothing', () => {
    expect(texOnlyMode(inputs('?texonly=1', { urlOverrides: false }))).toBe('off');
    expect(texOnlyMode(inputs('?texonly=verify', { urlOverrides: false }))).toBe('off');
    expect(texOnlyMode(inputs('?texonly=1', { urlOverrides: false, dreamWeaveDefault: true }))).toBe('on');
    expect(texOnlyMode(inputs('?texonly=0', { urlOverrides: false, dreamWeaveDefault: true }))).toBe('off');
  });
  it('the upstream edition never turns it on', () => {
    expect(texOnlyMode(inputs('?texonly=1', { dreamWeave: false }))).toBe('off');
    expect(texOnlyMode(inputs('?texonly=verify', { dreamWeave: false }))).toBe('off');
  });
});

describe('setTexOnlyMode', () => {
  it('sets the two renderer flags for each mode', () => {
    const r = patched();
    expect(setTexOnlyMode(r, 'on')).toBe(true);
    expect([r.textureOnlySwitch, r.textureOnlyVerify]).toEqual([true, false]);
    setTexOnlyMode(r, 'verify');
    expect([r.textureOnlySwitch, r.textureOnlyVerify]).toEqual([true, true]);
    setTexOnlyMode(r, 'off');
    expect([r.textureOnlySwitch, r.textureOnlyVerify]).toEqual([false, false]);
  });
  it('an unpatched three is left alone and warns once, only when something was asked for', () => {
    const r: TexOnlyRenderer = {};
    const w: string[] = [];
    expect(texOnlyPatched(r)).toBe(false);
    expect(setTexOnlyMode(r, 'off', (m) => w.push(m))).toBe(false);
    expect(w).toEqual([]);
    expect(setTexOnlyMode(r, 'on', (m) => w.push(m))).toBe(false);
    expect(setTexOnlyMode(r, 'verify', (m) => w.push(m))).toBe(false);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('not patched');
    expect(Object.keys(r)).toEqual([]);
  });
});

describe('texOnlyReport', () => {
  it('reports the mode and the counters, copies the reasons, and zeroes them on request only', () => {
    const r = patched();
    setTexOnlyMode(r, 'on');
    const a = texOnlyReport(r);
    expect(a).toMatchObject({ patched: true, mode: 'on', skipped: 3, full: 5, eligibleVerified: 1, violations: 0, reasons: { digest: 2 } });
    expect(r.resets).toBe(0);
    a.reasons.digest = 99;
    expect(r.textureOnlyStats!.reasons.digest).toBe(2);
    texOnlyReport(r, true);
    expect(r.resets).toBe(1);
    setTexOnlyMode(r, 'verify');
    expect(texOnlyReport(r).mode).toBe('verify');
  });
  it('an unpatched renderer reports patched false and zeros', () => {
    expect(texOnlyReport({})).toMatchObject({ patched: false, mode: 'off', skipped: 0, violations: 0 });
  });
});
