/** Where a health bar's value comes from: selection reply, then fellow, then feed; and who the feed speaks for. */
import { describe, expect, it } from 'vitest';
import {
  HealthBarModel, healthFeedCovers, resolveHealthFraction, type FellowVitals, type HealthBarDeps,
} from '../packages/renderer/src/dreamweave/combat/healthBars.js';
import { HealthStore } from '../packages/renderer/src/dreamweave/combat/healthStore.js';

const fellow = (healthCurrent?: number, healthMax?: number): FellowVitals => ({ guid: 7, healthCurrent, healthMax });

describe('resolveHealthFraction', () => {
  it('selection reply, then fellow, then feed', () => {
    expect(resolveHealthFraction(false, 0.5, fellow(20, 80), 90)).toBe(0.5);
    expect(resolveHealthFraction(false, undefined, fellow(20, 80), 90)).toBe(0.25);
    expect(resolveHealthFraction(false, undefined, undefined, 90)).toBe(0.9);
    expect(resolveHealthFraction(false, undefined, fellow(), 90)).toBe(0.9);
    expect(resolveHealthFraction(false, undefined, fellow(0, 0), 90)).toBe(0.9);
  });
  it('0 or unknown draws nothing, and a 0 from a better source wins', () => {
    expect(resolveHealthFraction(false, undefined, undefined, undefined)).toBe(0);
    expect(resolveHealthFraction(false, 0, fellow(20, 80), 90)).toBe(0);
    expect(resolveHealthFraction(false, undefined, fellow(0, 80), 90)).toBe(0);
    expect(resolveHealthFraction(false, undefined, undefined, 0)).toBe(0);
    expect(resolveHealthFraction(false, NaN, undefined, undefined)).toBe(0);
  });
  it('never over 1', () => expect(resolveHealthFraction(false, undefined, fellow(90, 80), undefined)).toBe(1));
  it('the player\'s own guid never gets a bar, whatever the sources say', () => {
    expect(resolveHealthFraction(true, 0.5, fellow(20, 80), 90)).toBe(0);
  });
});

describe('healthFeedCovers', () => {
  const creature = 0x10;
  it('attackable creatures and pets, never players, vendors or items', () => {
    expect(healthFeedCovers({ itemType: creature, objectDescFlags: 0x10 })).toBe(true);
    expect(healthFeedCovers({ itemType: creature, objectDescFlags: 0, petOwner: 5 })).toBe(true);
    expect(healthFeedCovers({ itemType: creature, objectDescFlags: 0x18 })).toBe(false);
    expect(healthFeedCovers({ itemType: creature, objectDescFlags: 0x200 })).toBe(false);
    expect(healthFeedCovers({ itemType: 0x1, objectDescFlags: 0x10 })).toBe(false);
    expect(healthFeedCovers(null)).toBe(false);
  });
});

describe('HealthBarModel', () => {
  const make = () => {
    const store = new HealthStore();
    const state = { selected: 0, reply: new Map<number, number>(), fellows: null as FellowVitals[] | null, pets: new Set<number>(), covered: new Set<number>([1, 2]) };
    const deps: HealthBarDeps = {
      selectionHealth: (g) => state.reply.get(g),
      fellows: () => state.fellows,
      isPet: (g) => state.pets.has(g),
      feedCovers: (g) => state.covered.has(g),
      wantFellowVitals: () => {},
    };
    return { store, state, model: new HealthBarModel(store, deps, () => 100, () => state.selected) };
  };
  it('"no entry means full" only for a covered creature, after a Snapshot, and not while Disabled', () => {
    const { store, state, model } = make();
    state.selected = 1;
    expect(model.fractionOf(1)).toBe(0); // no reply yet, no feed
    store.apply({ version: 1, kind: 'snapshot', entries: [] });
    expect(model.fractionOf(1)).toBe(1);
    expect(model.fractionOf(3)).toBe(0); // not covered: an item or a vendor
    store.apply({ version: 1, kind: 'disabled', entries: [] });
    expect(model.fractionOf(1)).toBe(0);
    state.reply.set(1, 0.4); // the selection still works without a feed
    expect(model.fractionOf(1)).toBe(0.4);
  });
  it('the selection reply is read only for the selection; self gets nothing', () => {
    const { store, state, model } = make();
    state.reply.set(1, 0.4);
    store.apply({ version: 1, kind: 'snapshot', entries: [{ guid: 1, percent: 80 }, { guid: 100, percent: 50 }] });
    expect(model.fractionOf(1)).toBe(0.8);
    state.selected = 100;
    state.reply.set(100, 0.5);
    expect(model.fractionOf(100)).toBe(0);
  });
  it('friendly: fellows and pets; hurt candidates are feed entries and fellows, each once', () => {
    const { store, state, model } = make();
    state.fellows = [{ guid: 7, healthCurrent: 1, healthMax: 2 }, { guid: 1 }];
    state.pets.add(2);
    store.apply({ version: 1, kind: 'snapshot', entries: [{ guid: 1, percent: 80 }, { guid: 2, percent: 50 }] });
    expect([model.friendly(7), model.friendly(2), model.friendly(5)]).toEqual([true, true, false]);
    const seen: number[] = [];
    model.forEachHurt((g) => seen.push(g));
    expect(seen.sort()).toEqual([1, 2, 7]);
  });
  it('the signature changes when who is hurt changes, not when a hurt value moves', () => {
    const { store, state, model } = make();
    state.fellows = [{ guid: 7, healthCurrent: 2, healthMax: 2 }];
    store.apply({ version: 1, kind: 'snapshot', entries: [{ guid: 1, percent: 80 }] });
    const a = model.signature();
    store.apply({ version: 1, kind: 'delta', entries: [{ guid: 1, percent: 20 }] });
    expect(model.signature()).toBe(a);
    state.fellows[0].healthCurrent = 1;
    const b = model.signature();
    expect(b).not.toBe(a);
    state.selected = 2; // covered and full: a bar may now appear
    expect(model.signature()).not.toBe(b);
  });
});
