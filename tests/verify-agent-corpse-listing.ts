/**
 * planCorpseListing (agent/corpseListing.ts): what a loot does with a just-opened container's listing when item names
 * arrive after the guids (ViewContents 0x196 carries guids only; each name comes in its own CreateObject). The clock is
 * the caller's `now`: nothing here waits in real time.
 */
import { describe, expect, it } from 'vitest';
import { LOOT_NAME_WAIT_MS, planCorpseListing, type ListedItem } from '../packages/renderer/src/agent/corpseListing.ts';
import { isUnresolvedItemName } from '../packages/renderer/src/world/OpenContainerTracker.ts';

const item = (guid: number, name: string): ListedItem => ({ guid, name });
const KEY = /^Key$/i;
const KEY_ANY = /Key/i;
const filter = (re: RegExp | null, decide = false) => ({ re, decide });

describe('isUnresolvedItemName', () => {
  it('is the "???" placeholder (any run of question marks), an empty name or none', () => {
    expect(isUnresolvedItemName('???')).toBe(true);
    expect(isUnresolvedItemName('?')).toBe(true);
    expect(isUnresolvedItemName('')).toBe(true);
    expect(isUnresolvedItemName(undefined)).toBe(true);
    expect(isUnresolvedItemName('Key')).toBe(false);
    expect(isUnresolvedItemName('What?')).toBe(false);
  });
});

describe('planCorpseListing: the name filter path', () => {
  it('waits while the only name is missing, then takes on the first tick it resolves (no extra delay after)', () => {
    const t0 = 10_000;
    for (const dt of [0, 100, 400, 1500, LOOT_NAME_WAIT_MS - 1]) {
      expect(planCorpseListing([item(1, '???')], filter(KEY), { now: t0 + dt, since: t0 }).kind).toBe('wait');
    }
    // The name lands at +400 ms: the very next call (same clock reading, nowhere near the cap) takes it.
    const plan = planCorpseListing([item(1, 'Key')], filter(KEY), { now: t0 + 400, since: t0 });
    expect(plan).toMatchObject({ kind: 'take', unnamed: 0 });
    expect(plan.kind === 'take' && plan.queue.map((i) => i.guid)).toEqual([1]);
  });

  it('names that never resolve give unnamed exactly at the cap, not before', () => {
    const t0 = 5000;
    const items = [item(1, '???'), item(2, '???')];
    expect(planCorpseListing(items, filter(KEY), { now: t0 + LOOT_NAME_WAIT_MS - 1, since: t0 }).kind).toBe('wait');
    expect(planCorpseListing(items, filter(KEY), { now: t0 + LOOT_NAME_WAIT_MS, since: t0 })).toEqual({ kind: 'unnamed', unnamed: 2 });
  });

  it('a resolved listing with no match is none on the first call; an empty listing is none at once', () => {
    expect(planCorpseListing([item(1, 'Wasp Wing'), item(2, 'Pea')], filter(KEY), { now: 0, since: 0 })).toEqual({ kind: 'none', unnamed: 0 });
    expect(planCorpseListing([], filter(KEY), { now: 0, since: 0 })).toEqual({ kind: 'none', unnamed: 0 });
    expect(planCorpseListing([], filter(null, true), { now: 0, since: 0 })).toEqual({ kind: 'none', unnamed: 0 });
  });

  it('waits for every name when a filter is set, even with one match already: a later name can be another match (Key, then Gold Key)', () => {
    const t0 = 0;
    expect(planCorpseListing([item(1, 'Key'), item(2, '???')], filter(KEY_ANY), { now: t0 + 500, since: t0 }).kind).toBe('wait');
    const landed = planCorpseListing([item(1, 'Key'), item(2, 'Gold Key')], filter(KEY_ANY), { now: t0 + 500, since: t0 });
    expect(landed).toMatchObject({ kind: 'take', unnamed: 0 });
    expect(landed.kind === 'take' && landed.queue.map((i) => i.guid)).toEqual([1, 2]);
    // The cap passed with one name still missing: the named match goes on, and the one left behind is counted.
    const capped = planCorpseListing([item(1, 'Key'), item(2, '???')], filter(KEY_ANY), { now: t0 + LOOT_NAME_WAIT_MS, since: t0 });
    expect(capped).toMatchObject({ kind: 'take', unnamed: 1 });
    expect(capped.kind === 'take' && capped.queue.map((i) => i.guid)).toEqual([1]);
  });

  it('without a filter every item is taken at once, unnamed or not (the names only label the report)', () => {
    const plan = planCorpseListing([item(1, '???'), item(2, 'Pea')], filter(null), { now: 0, since: 0 });
    expect(plan.kind === 'take' && plan.queue.map((i) => i.guid)).toEqual([1, 2]);
    // Nothing was left behind for want of a name, so nothing is counted as unnamed.
    expect(plan).toMatchObject({ unnamed: 0 });
  });
});

describe('planCorpseListing: the decide (rule) path', () => {
  it('waits while any name is missing, even with other items named, and hands the rule only real names after the wait', () => {
    const items = [item(1, 'Pea'), item(2, '???')];
    expect(planCorpseListing(items, filter(null, true), { now: 100, since: 0 }).kind).toBe('wait');
    const resolved = planCorpseListing([item(1, 'Pea'), item(2, 'Key')], filter(null, true), { now: 100, since: 0 });
    expect(resolved.kind === 'take' && resolved.queue.map((i) => i.name)).toEqual(['Pea', 'Key']);
  });

  it('at the cap the named ones go on and the rule never sees a "???"; with none named it is unnamed', () => {
    const mixed = planCorpseListing([item(1, 'Pea'), item(2, '???')], filter(null, true), { now: LOOT_NAME_WAIT_MS, since: 0 });
    expect(mixed).toMatchObject({ kind: 'take', unnamed: 1 });
    expect(mixed.kind === 'take' && mixed.queue.map((i) => i.name)).toEqual(['Pea']);
    expect(planCorpseListing([item(2, '???')], filter(null, true), { now: LOOT_NAME_WAIT_MS, since: 0 })).toEqual({ kind: 'unnamed', unnamed: 1 });
  });
});
