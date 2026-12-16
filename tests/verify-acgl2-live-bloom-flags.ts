/**
 * The live tool's post-effect mode (E1): `--effect bloom --with grade` sets exactly the effect under test and keeps the `with` keys on in BOTH arms, never persisted, and the tool will not
 * turn into a timing tool for it (cost is pending F0, PR #734: no timing rounds, no walk). The page-side snippets are evaluated against a fake `window.__ac.gfx`; no browser is involved.
 */
import { describe, expect, it } from 'vitest';
import { SET_EFFECT_JS, SET_LIGHTS_JS, effectArgsRefusal } from '../tools/acgl2-live-weapon-glow.ts';

type Call = { effects: Record<string, boolean>; opts: unknown };
function fakePage(initial: Record<string, boolean> = {}) {
  const calls: Call[] = [];
  let state: Record<string, boolean> = { ...initial };
  const win = { __ac: { gfx: { setEffects: (e: Record<string, boolean>, opts: unknown) => { calls.push({ effects: { ...e }, opts }); state = { ...state, ...e }; }, get: () => ({ effects: state }) } } };
  const run = (js: string): unknown => new Function('window', `return ${js}`)(win);
  return { calls, run, state: () => ({ ...state }) };
}

describe('the live tool\'s post-effect arms', () => {
  it('bloom on with the grade on: one setEffects call with exactly those two keys, not persisted, and the answer is the bloom value', () => {
    const p = fakePage({ bloom: false, grade: false });
    expect(p.run(SET_EFFECT_JS('bloom', true, ['grade']))).toBe(true);
    expect(p.calls).toEqual([{ effects: { grade: true, bloom: true }, opts: { persist: false } }]);
    expect(p.state()).toMatchObject({ grade: true, bloom: true });
  });
  it('bloom off leaves the grade ON: the two arms differ by the effect under test only', () => {
    const p = fakePage({ bloom: true, grade: true });
    expect(p.run(SET_EFFECT_JS('bloom', false, ['grade']))).toBe(false);
    expect(p.calls[0]).toEqual({ effects: { grade: true, bloom: false }, opts: { persist: false } });
    expect(p.state()).toMatchObject({ grade: true, bloom: false });
  });
  it('the lights arm is still the old one-key call', () => {
    const p = fakePage({ lights: false });
    p.run(SET_LIGHTS_JS(true));
    expect(p.calls).toEqual([{ effects: { lights: true }, opts: { persist: false } }]);
  });
});

describe('the post-effect mode is a picture check, never a timing tool', () => {
  it('lights keeps its rounds and its walk', () => {
    expect(effectArgsRefusal('lights', 8, false)).toBeNull();
    expect(effectArgsRefusal('lights', 0, true)).toBeNull();
  });
  it('bloom with no rounds and no walk is accepted', () => { expect(effectArgsRefusal('bloom', 0, false)).toBeNull(); });
  it('bloom with any timing round, or with the walk, is refused and the text points at F0', () => {
    for (const rounds of [1, 2, 8, 100]) expect(effectArgsRefusal('bloom', rounds, false)).toMatch(/F0/);
    expect(effectArgsRefusal('bloom', 0, true)).toMatch(/walk/);
    expect(effectArgsRefusal('bloom', Number.NaN, false)).not.toBeNull(); // a mangled --rounds is refused, not read as zero
  });
});
