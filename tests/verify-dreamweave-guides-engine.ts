/**
 * Guides & news in the game: the clip engine's rules (design "Moments"), the set loader and the store. Pure: no DOM.
 */
import { describe, expect, it } from 'vitest';
import { ClipEngine, MISSED_MAX, OFFER_MS, type ClipEligibility, type ClipEnv } from '../packages/renderer/src/dreamweave/guides/clipEngine.js';
import { CLIP_SET_URL, loadClipSet, type ClipFetch } from '../packages/renderer/src/dreamweave/guides/clipSet.js';
import { CLIPS_STORE_KEY, freshClipsState, loadClipsState, saveClipsState, type ClipsState } from '../packages/renderer/src/dreamweave/guides/clipStore.js';
import type { Clip, ClipMoment, ClipSet } from '../packages/renderer/src/dreamweave/guides/contract.js';

const HASH = 'a'.repeat(64);
function clip(id: string, when: ClipMoment, extra: Partial<Clip> = {}): Clip {
  return { id, lead: id, text: `about ${id}`, file: `${HASH}.mp4`, poster: `${HASH}.jpg`, seconds: 23, video: 'hd1yMHUNMFU', at: 674, when, ...extra };
}
const newPlayer = (id: string, when: ClipMoment, extra: Partial<Clip> = {}): Clip => clip(id, when, { maxLevel: 20, ...extra });
const set = (...clips: Clip[]): ClipSet => ({ v: 1, clips });

const elig = (o: Partial<ClipEligibility> = {}): ClipEligibility => ({ level: 5, newPlayerTips: true, ...o });
const env = (now: number, o: Partial<ClipEnv> = {}): ClipEnv => ({ ...elig(), now, blocked: false, hovered: false, ...o });

/** An engine in the world with its set, and what it persisted. */
function world(clips: Clip[], init?: ClipsState) {
  const saved: ClipsState[] = [];
  const e = new ClipEngine(init, (s) => saved.push(s));
  e.enter();
  e.setClips(set(...clips));
  return { e, saved };
}
const shown = (e: ClipEngine, v: ClipEnv): string | null => e.update(v)?.id ?? null;
const ids = (clips: Clip[]): string[] => clips.map((c) => c.id);

const TOWN = newPlayer('town', { on: 'town' });
const COMBAT = newPlayer('combat', { on: 'combat' });
const KT = clip('killtasks', { on: 'window', window: 'killTasks' }, { patch: '2026-12-27' });

describe('each moment offers its own clip, and only once per browser', () => {
  const cases: [string, ClipMoment, Parameters<ClipEngine['moment']>[0]][] = [
    ['academy', { on: 'academy' }, { type: 'zone', zone: 'academy' }],
    ['town', { on: 'town' }, { type: 'zone', zone: 'town' }],
    ['combat', { on: 'combat' }, { type: 'combat' }],
    ['death', { on: 'death' }, { type: 'death' }],
    ['vendor', { on: 'vendor' }, { type: 'vendor' }],
    ['levelUp', { on: 'levelUp' }, { type: 'level', oldLevel: 4, newLevel: 5 }],
    ['level', { on: 'level', level: 5 }, { type: 'level', oldLevel: 4, newLevel: 6 }],
    ['window', { on: 'window', window: 'market' }, { type: 'window', window: 'market' }],
  ];
  it.each(cases)('%s', (_n, when, moment) => {
    const { e, saved } = world([newPlayer('x', when)]);
    e.moment(moment);
    expect(shown(e, env(0))).toBe('x');
    expect(saved.at(-1)!.offeredNew).toEqual(['x']);
    e.close();
    e.moment(moment);
    expect(shown(e, env(1))).toBeNull();
    // A later page: the stored list alone keeps it away.
    const later = world([newPlayer('x', when)], saved.at(-1));
    later.e.moment(moment);
    expect(shown(later.e, env(0))).toBeNull();
    expect(later.e.rightNow(elig())).toEqual([]);
  });

  it('level fires on reaching the level, never on the login load or past it', () => {
    const { e } = world([newPlayer('ten', { on: 'level', level: 10 }), newPlayer('up', { on: 'levelUp' })]);
    e.moment({ type: 'level', oldLevel: 0, newLevel: 12 });
    expect(shown(e, env(0))).toBeNull();
    e.moment({ type: 'level', oldLevel: 10, newLevel: 11 });
    expect(shown(e, env(1))).toBe('up');
    expect(ids(e.rightNow(elig()))).toEqual([]);
  });

  it('another window, and a moment before the world or after leaving it, offer nothing', () => {
    const e = new ClipEngine();
    e.setClips(set(KT));
    e.moment({ type: 'window', window: 'killTasks' });
    e.enter();
    expect(shown(e, env(0))).toBeNull();
    e.moment({ type: 'window', window: 'quests' });
    expect(shown(e, env(0))).toBeNull();
    e.leave();
    e.moment({ type: 'window', window: 'killTasks' });
    expect(shown(e, env(0))).toBeNull();
    e.enter();
    e.moment({ type: 'window', window: 'killTasks' });
    expect(shown(e, env(0))).toBe('killtasks');
  });

  it('keeps a moment that came while the set was still loading, and drops it when there is no set', () => {
    const e = new ClipEngine();
    e.enter();
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0))).toBeNull();
    e.setClips(set(TOWN));
    expect(shown(e, env(1))).toBe('town');

    const none = new ClipEngine();
    none.enter();
    none.moment({ type: 'zone', zone: 'town' });
    none.setClips(null);
    none.moment({ type: 'zone', zone: 'town' });
    expect(shown(none, env(0))).toBeNull();
    expect(none.hasWork).toBe(false);
    expect(none.wantsZone(elig())).toBe(false);
  });
});

describe('who is offered nothing', () => {
  it('an account past maxLevel gets no new-player clip, however low the character; patch clips still come', () => {
    const { e, saved } = world([TOWN, KT]);
    e.moment({ type: 'zone', zone: 'town' });
    // The host gives the higher of the account's and the character's level (verify-dreamweave-guides-ingame.ts).
    expect(shown(e, env(0, { level: 126 }))).toBeNull();
    expect(e.rightNow(elig({ level: 126 }))).toEqual([]);
    expect(e.wantsZone(elig({ level: 126 }))).toBe(false);
    expect(saved.flatMap((s) => s.offeredNew)).toEqual([]);
    e.moment({ type: 'window', window: 'killTasks' });
    expect(shown(e, env(1, { level: 126 }))).toBe('killtasks');
  });

  it('maxLevel itself is still offered', () => {
    const { e } = world([TOWN]);
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0, { level: 20 }))).toBe('town');
  });

  it('a level learned late is checked when the clip would appear', () => {
    const { e } = world([TOWN]);
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0, { level: null }))).toBeNull();
    expect(e.hasWork).toBe(true);
    expect(shown(e, env(1, { level: 5 }))).toBe('town');

    const veteran = world([TOWN]);
    veteran.e.moment({ type: 'zone', zone: 'town' });
    expect(shown(veteran.e, env(0, { level: null }))).toBeNull();
    expect(shown(veteran.e, env(1, { level: 200 }))).toBeNull();
    expect(shown(veteran.e, env(2, { level: 5 }))).toBeNull();
  });

  it('tips off: no new-player clip, patch clips as before; switched off between the moment and the appearance too', () => {
    const { e } = world([TOWN, KT]);
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0, { newPlayerTips: false }))).toBeNull();
    e.moment({ type: 'window', window: 'killTasks' });
    expect(shown(e, env(1, { newPlayerTips: false }))).toBe('killtasks');
  });

  it('a strip on screen goes away when its option is switched off', () => {
    const { e } = world([TOWN]);
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0))).toBe('town');
    expect(shown(e, env(1, { newPlayerTips: false }))).toBeNull();
    expect(e.rightNow(elig({ newPlayerTips: false }))).toEqual([]);
  });

  it('patch option off: no patch clip, new-player clips as before, and it is remembered', () => {
    const { e, saved } = world([TOWN, KT]);
    e.setPatchOff(true);
    e.moment({ type: 'window', window: 'killTasks' });
    expect(shown(e, env(0))).toBeNull();
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(1))).toBe('town');
    expect(saved.at(-1)!.patchOff).toBe(true);
    expect(saved.at(-1)!.offered).toEqual([]);
  });

  it('a clip with tips never comes as a strip', () => {
    const { e } = world([newPlayer('tipped', { on: 'combat' }, { tips: ['combat-melee'] })]);
    e.moment({ type: 'combat' });
    expect(shown(e, env(0))).toBeNull();
    expect(e.hasWork).toBe(false);
  });
});

describe('blocked, waiting, and "Right now"', () => {
  it('a combat stance holds the offer and releases it at the end', () => {
    const { e, saved } = world([COMBAT]);
    e.moment({ type: 'combat' });
    expect(shown(e, env(0, { blocked: true }))).toBeNull();
    expect(shown(e, env(60_000, { blocked: true }))).toBeNull();
    expect(saved.length).toBe(0);
    expect(shown(e, env(60_001))).toBe('combat');
  });

  it('a stance entered while the strip is up takes it down, and it comes back with the time it had left', () => {
    const { e } = world([TOWN]);
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0))).toBe('town');
    expect(shown(e, env(10_000, { blocked: true }))).toBeNull();
    expect(shown(e, env(30_000))).toBe('town');
    expect(shown(e, env(30_000 + OFFER_MS - 10_001))).toBe('town');
    expect(shown(e, env(30_000 + OFFER_MS - 10_000))).toBeNull();
  });

  it('death holds the offer until the revive', () => {
    const { e } = world([newPlayer('death', { on: 'death' })]);
    e.died();
    e.moment({ type: 'death' });
    expect(shown(e, env(0))).toBeNull();
    e.revived();
    expect(shown(e, env(1))).toBe('death');
  });

  it('goes after 15 seconds into "Right now"; the pointer over it stops the clock', () => {
    const { e } = world([TOWN]);
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0))).toBe('town');
    expect(shown(e, env(5_000, { hovered: true }))).toBe('town');
    expect(shown(e, env(65_000, { hovered: false }))).toBe('town');
    expect(shown(e, env(65_000 + OFFER_MS - 5_000 - 1))).toBe('town');
    expect(ids(e.rightNow(elig()))).toEqual([]);
    expect(shown(e, env(65_000 + OFFER_MS - 5_000))).toBeNull();
    expect(ids(e.rightNow(elig()))).toEqual(['town']);
  });

  it('closing is not a refusal of later clips', () => {
    const { e } = world([TOWN, KT]);
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0))).toBe('town');
    e.close();
    expect(ids(e.rightNow(elig()))).toEqual(['town']);
    e.moment({ type: 'window', window: 'killTasks' });
    expect(shown(e, env(1))).toBe('killtasks');
  });

  it('of several waiting, the newest moment wins and the rest go to "Right now"', () => {
    const { e } = world([TOWN, COMBAT, KT]);
    e.moment({ type: 'zone', zone: 'town' });
    e.moment({ type: 'window', window: 'killTasks' });
    e.moment({ type: 'combat' });
    e.update(env(0, { blocked: true }));
    expect(shown(e, env(1))).toBe('combat');
    expect(ids(e.rightNow(elig())).sort()).toEqual(['killtasks', 'town']);
  });

  it('one offer on screen: a later moment waits for the strip to go', () => {
    const { e } = world([TOWN, KT]);
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0))).toBe('town');
    e.moment({ type: 'window', window: 'killTasks' });
    expect(shown(e, env(1))).toBe('town');
    expect(shown(e, env(OFFER_MS))).toBe('killtasks');
  });

  it('two moments for one clip offer it once', () => {
    const { e } = world([TOWN]);
    e.moment({ type: 'zone', zone: 'town' });
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(0))).toBe('town');
    e.close();
    expect(shown(e, env(1))).toBeNull();
    expect(e.hasWork).toBe(false);
  });

  it('"Right now" holds the newest three, and watching takes one off', () => {
    const windows = ['quests', 'abilities', 'market', 'map'] as const;
    const clips = windows.map((w) => clip(w, { on: 'window', window: w }));
    const { e } = world(clips);
    let now = 0;
    for (const w of windows) {
      e.moment({ type: 'window', window: w });
      e.update(env(now++));
      e.close();
    }
    expect(MISSED_MAX).toBe(3);
    expect(ids(e.rightNow(elig()))).toEqual(['map', 'market', 'abilities']);
    e.watched(clips[2]);
    expect(ids(e.rightNow(elig()))).toEqual(['map', 'abilities', 'quests']);
  });
});

describe('tip cards, and the reset', () => {
  const MELEE = newPlayer('fight', { on: 'combat' }, { tips: ['combat-melee', 'combat-magic'] });

  it('a card carries its clip once per browser, and keeps it when the same card is drawn again', () => {
    const { e, saved } = world([MELEE]);
    expect(e.forTip('welcome', elig())).toBeNull();
    const c = e.forTip('combat-melee', elig())!;
    expect(c.id).toBe('fight');
    e.offeredOnTip(c, 'combat-melee');
    expect(saved.at(-1)!.offeredNew).toEqual(['fight']);
    expect(e.forTip('combat-melee', elig())?.id).toBe('fight');
    expect(e.forTip('combat-magic', elig())).toBeNull();
    expect(world([MELEE], saved.at(-1)).e.forTip('combat-melee', elig())).toBeNull();
  });

  it('a veteran, an unknown level and tips off get no button', () => {
    const { e } = world([MELEE]);
    expect(e.forTip('combat-melee', elig({ level: 100 }))).toBeNull();
    expect(e.forTip('combat-melee', elig({ level: null }))).toBeNull();
    expect(e.forTip('combat-melee', elig({ newPlayerTips: false }))).toBeNull();
  });

  it('closing the card lists the clip; a watched one is not listed', () => {
    const closed = world([MELEE]);
    closed.e.offeredOnTip(MELEE, 'combat-melee');
    closed.e.tipClosed('combat-melee');
    expect(ids(closed.e.rightNow(elig()))).toEqual(['fight']);

    const watched = world([MELEE]);
    watched.e.offeredOnTip(MELEE, 'combat-melee');
    watched.e.watched(MELEE);
    watched.e.tipClosed('combat-melee');
    expect(watched.e.rightNow(elig())).toEqual([]);
  });

  it('"Show new-player tips again" forgets the new-player clips offered, not the patch clips', () => {
    const { e, saved } = world([TOWN, KT]);
    e.moment({ type: 'zone', zone: 'town' });
    e.update(env(0));
    e.close();
    e.moment({ type: 'window', window: 'killTasks' });
    e.update(env(1));
    e.close();
    e.resetNewPlayer();
    expect(saved.at(-1)!.offeredNew).toEqual([]);
    expect(saved.at(-1)!.offered).toEqual(['killtasks']);
    e.moment({ type: 'window', window: 'killTasks' });
    e.moment({ type: 'zone', zone: 'town' });
    expect(shown(e, env(2))).toBe('town');
  });
});

function memory(init: Record<string, string> = {}): () => Storage {
  const m = new Map(Object.entries(init));
  const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } } as unknown as Storage;
  return () => s;
}

describe('the store', () => {
  it('round-trips, and reads corrupt, foreign or blocked storage as nothing offered with patch clips on', () => {
    const storage = memory();
    const state: ClipsState = { v: 1, patchOff: true, offered: ['a'], offeredNew: ['b'] };
    for (const change of [{ patchOff: true }, { offered: 'a' }, { offeredNew: 'b' }] as const) saveClipsState(storage, change);
    expect(loadClipsState(storage)).toEqual(state);
    for (const bad of ['{', 'null', '7', '{"v":2,"offered":["a"]}']) expect(loadClipsState(memory({ [CLIPS_STORE_KEY]: bad }))).toEqual(freshClipsState());
    expect(loadClipsState(memory({ [CLIPS_STORE_KEY]: '{"v":1,"offered":"a","offeredNew":[1,"b"]}' }))).toEqual({ v: 1, patchOff: false, offered: [], offeredNew: ['b'] });
    const blocked = () => { throw new Error('blocked'); };
    expect(loadClipsState(blocked)).toEqual(freshClipsState());
    expect(() => saveClipsState(blocked, { offered: 'a' })).not.toThrow();
  });
});

const answering = (body: unknown, ok = true): ClipFetch => async () => ({ ok, json: async () => body });

describe('the clip set', () => {
  const good = set(TOWN, clip('tipped', { on: 'none' }, { tips: ['welcome'] }), clip('lv', { on: 'level', level: 10 }), KT);

  it('loads a valid set from its folder', async () => {
    const asked: string[] = [];
    const loaded = await loadClipSet(async (url) => { asked.push(url); return { ok: true, json: async () => JSON.parse(JSON.stringify(good)) }; });
    expect(asked).toEqual([CLIP_SET_URL]);
    expect(CLIP_SET_URL).toBe('/guides/v1/clips.json');
    expect(loaded).toEqual(good);
  });

  it('is null when missing, unreadable or of another shape', async () => {
    expect(await loadClipSet(answering(good, false))).toBeNull();
    expect(await loadClipSet(async () => { throw new Error('offline'); })).toBeNull();
    expect(await loadClipSet(async () => ({ ok: true, json: async () => JSON.parse('<!doctype html>') }))).toBeNull();
    for (const body of [null, [], { v: 2, clips: [] }, { v: 1 }]) expect(await loadClipSet(answering(body))).toBeNull();
    expect(await loadClipSet(answering({ v: 1, clips: [null, KT] }))).toEqual(set(KT));
  });

  const breakages: [string, Record<string, unknown>][] = [
    ['a file that is not a hash', { file: 'town.mp4' }],
    ['a path out of the folder', { file: `../${HASH}.mp4` }],
    ['a short hash', { file: `${'a'.repeat(63)}.mp4` }],
    ['a picture as the video', { file: `${HASH}.jpg` }],
    ['a poster elsewhere', { poster: `https://example.com/${HASH}.jpg` }],
    ['an empty id', { id: '' }],
    ['no text', { text: undefined }],
    ['no length', { seconds: 0 }],
    ['a negative start', { at: -1 }],
    ['a video id with a query in it', { video: 'abc&list=x' }],
    ['an unknown moment', { when: { on: 'fishing' } }],
    ['an unknown window', { when: { on: 'window', window: 'chat' } }],
    ['a level moment with no level', { when: { on: 'level' } }],
    ['tips that are not ids', { tips: [1] }],
    ['a maxLevel in words', { maxLevel: 'twenty' }],
    ['a patch that is not a day', { patch: 'Dec 27' }],
  ];
  it.each(breakages)('a clip with %s is dropped and the rest stay', async (_name, broken) => {
    expect(await loadClipSet(answering({ v: 1, clips: [{ ...TOWN, ...broken }, KT] }))).toEqual(set(KT));
  });

  it('of a repeated id the first stays', async () => {
    expect(await loadClipSet(answering({ v: 1, clips: [TOWN, { ...TOWN, lead: 'second' }] }))).toEqual(set(TOWN));
  });
});

describe('G6: two tabs', () => {
  it('merge: ids are added, the option changes only by its switch, the new-player list only clears by the reset', () => {
    const storage = memory();
    const first = new ClipEngine(loadClipsState(storage), (_s, change) => saveClipsState(storage, change));
    const second = new ClipEngine(loadClipsState(storage), (_s, change) => saveClipsState(storage, change));
    first.setPatchOff(true);
    saveClipsState(storage, { offeredNew: 'a' });
    second.watched({ id: 'b', maxLevel: 20 } as never);
    second.watched({ id: 'k' } as never);
    expect(loadClipsState(storage)).toEqual({ v: 1, patchOff: true, offered: ['k'], offeredNew: ['a', 'b'] });
    second.resetNewPlayer();
    expect(loadClipsState(storage)).toEqual({ v: 1, patchOff: true, offered: ['k'], offeredNew: [] });
  });

  it('a clip that waits here and was offered in the other tab is not offered again; an interrupted one comes back', () => {
    const storage = memory();
    const tab = () => {
      const e = new ClipEngine(loadClipsState(storage), (_s, change) => saveClipsState(storage, change));
      e.enter(); e.setClips(set(newPlayer('vendor', { on: 'vendor' })));
      return e;
    };
    const a = tab(); const b = tab();
    b.moment({ type: 'vendor' });
    expect(shown(b, env(0, { blocked: true }))).toBeNull();
    a.moment({ type: 'vendor' });
    expect(shown(a, env(0))).toBe('vendor');
    b.adopt(loadClipsState(storage));
    expect(shown(b, env(1))).toBeNull();
    expect(shown(a, env(1, { blocked: true }))).toBeNull();
    a.adopt(loadClipsState(storage));
    expect(shown(a, env(2))).toBe('vendor');
  });
});

describe('the store\'s change type', () => {
  it('refuses a whole state (checked by tsc)', () => {
    const storage = memory();
    const whole: ClipsState = { v: 1, patchOff: true, offered: ['a'], offeredNew: [] };
    // @ts-expect-error one change at a time
    const save = (): void => saveClipsState(storage, whole);
    expect(save).toBeTypeOf('function');
  });
});
