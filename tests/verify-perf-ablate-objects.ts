/**
 * The perf-ablate object rows (tools/lib/ablations.ts: objects.hidden and its record-gate helpers), run as page source in node:vm against a small fake window. No three: a server object
 * is its ObjectRecord (C1b-3f-5) and acgl2's object feed draws it while `record.drawn` holds (or `record.hidden`, which the real feed files frozen whatever `drawn` says).
 * C14z deleted the three-based fake world and tests/verify-perf-ablate.ts; this re-homes what the PR (#695) added to the object rows and nothing else of that file:
 *  - the record gate is closed, the local player and partless objects are left alone, and revert has the game re-derive the gate;
 *  - the Hidden-state branch of the feed is closed too; a record recycled mid-slice is not reopened; a record with no boolean `geometry` throws instead of reading nothing;
 *  - the control counts what the feed drew (feed.drewRecord), refuses a page without the feed, and fails with the gate removed (the control).
 */
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { REMOTE_OBJECTS_JS, ablationByName } from '../tools/lib/ablations.ts';

interface Rec { geometry: boolean; drawn: boolean; hidden: boolean; epoch: number; drawnFrame: number }
interface Obj { guid: number; hiddenByGame: boolean; record: Rec | null }
const ME = 0x50000001;
const newRec = (o: Partial<Rec> = {}): Rec => ({ geometry: true, drawn: true, hidden: false, epoch: 1, drawnFrame: -1, ...o });

/** A page: the manager (applyVisibility on its PROTOTYPE, as the real one), the feed, and a rAF that runs one game frame (re-derive every gate, then the feed stamps what it files). */
function makePage(n = 6, withFeed = true) {
  let frame = 0;
  const objects = new Map<number, Obj>();
  objects.set(ME, { guid: ME, hiddenByGame: false, record: newRec() });
  for (let i = 0; i < n; i++) objects.set(0x80000001 + i, { guid: 0x80000001 + i, hiddenByGame: false, record: newRec() });
  class Som {
    localPlayerGuid = ME;
    getAllObjects(): Map<number, Obj> { return objects; }
    applyVisibility(o: Obj): void { if (o.record) o.record.drawn = !o.hiddenByGame; }
  }
  const som = new Som();
  const feed = { drewRecord: (r: Rec): boolean => r.drawnFrame === frame, handleOf: (): number => -1 };
  const win: Record<string, unknown> = { __ac: { serverObjectManager: som, ...(withFeed ? { acgl2: { objectFeed: () => feed } } : {}) } };
  const tick = (): void => {
    frame++;
    for (const o of objects.values()) som.applyVisibility(o); // the frame loop: through the property, so an own-property stub is what runs
    for (const o of objects.values()) if (o.record && (o.record.drawn || o.record.hidden)) o.record.drawnFrame = frame; // the feed's rule: drawn, or the Hidden-state branch
  };
  const ctx = vm.createContext({ window: win, requestAnimationFrame: (cb: () => void) => { setTimeout(() => { tick(); cb(); }, 0); return 0; }, Math, Promise, Object, Map, Set, Error, console, setTimeout });
  const evaluate = (js: string): Promise<unknown> => Promise.resolve(vm.runInContext(js, ctx));
  const remote = (): Obj[] => [...objects.values()].filter((o) => o.guid !== ME);
  return { evaluate, objects, som, remote, tick, win };
}

describe('perf-ablate objects.hidden (record gate, no three)', () => {
  const a = ablationByName('objects.hidden');

  it('apply closes every remote record gate and lists them as rec:<guid>; the local player and a partless object are untouched; revert has the game re-derive the gate', async () => {
    const p = makePage();
    p.objects.set(0x7fff0001, { guid: 0x7fff0001, hiddenByGame: false, record: newRec({ geometry: false }) });
    const info = (await p.evaluate(a.apply)) as { touched: string[] };
    expect(p.remote().filter((o) => o.guid !== 0x7fff0001 && o.record!.drawn)).toHaveLength(0);
    expect(p.objects.get(ME)!.record!.drawn).toBe(true);
    expect(p.objects.get(0x7fff0001)!.record!.drawn).toBe(true);
    expect(info.touched).toContain('rec:80000001');
    expect(info.touched).not.toContain('rec:7fff0001');
    p.tick(); // the frame loop runs with the stub installed: the gates stay closed
    expect(p.remote().filter((o) => o.guid !== 0x7fff0001 && o.record!.drawn)).toHaveLength(0);
    p.remote()[1].hiddenByGame = true; // the game culls one while the row is applied
    const rev = (await p.evaluate(a.revert)) as { replacedByGame: boolean };
    expect(rev.replacedByGame).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(p.som, 'applyVisibility')).toBe(false); // the stub is gone, the prototype method is the game's again
    expect(p.remote()[0].record!.drawn).toBe(true);
    expect(p.remote()[1].record!.drawn).toBe(false); // the culled one stays hidden: restored by the game's own rule, not by the saved value
  });

  it('the control counts what the feed drew: base reads the remote objects, applied reads 0, a page without the feed refuses by name', async () => {
    const p = makePage(6);
    expect(await p.evaluate(a.control.observe)).toBe(6);
    await p.evaluate(a.apply);
    expect(await p.evaluate(a.control.observe)).toBe(0);
    await p.evaluate(a.revert);
    expect(await p.evaluate(a.control.observe)).toBe(6);
    const bare = makePage(6, false);
    await expect(bare.evaluate(a.control.observe)).rejects.toThrow(/objectFeed\(\) is missing/);
  });

  it('the Hidden-state branch: an object the feed files whatever drawn says is closed too, because apply holds record.hidden false', async () => {
    const p = makePage();
    const x = p.remote()[0];
    x.record!.hidden = true;
    p.tick();
    expect(await p.evaluate(a.control.observe)).toBe(6); // drawn through the hidden branch
    await p.evaluate(a.apply);
    expect(x.record!.hidden).toBe(false);
    expect(await p.evaluate(a.control.observe)).toBe(0); // with only `drawn` closed this still read 1
    await p.evaluate(a.revert);
  });

  it('a record recycled mid-slice (epoch bumped, old owner released) is not reopened by revert', async () => {
    const p = makePage();
    const x = p.remote()[0];
    const r = x.record!;
    await p.evaluate(a.apply);
    r.epoch++; // the pool handed this record to another object: its gate belongs to that object now
    x.record = null; // and the old owner no longer re-derives it
    await p.evaluate(a.revert);
    expect(r.drawn).toBe(false); // restoring the saved `true` would open the new owner's record
  });

  it('an object record whose geometry field is not a boolean (a renamed or missing field) makes the row throw instead of passing vacuously', async () => {
    const p = makePage();
    p.objects.set(0x7fff0003, { guid: 0x7fff0003, hiddenByGame: false, record: { drawn: true } as unknown as Rec });
    await expect(p.evaluate(a.apply)).rejects.toThrow(/geometry is not a boolean/);
  });

  it('REMOTE_OBJECTS_JS answers the remote objects with parts, never the local player', async () => {
    const p = makePage(4);
    p.objects.set(0x7fff0001, { guid: 0x7fff0001, hiddenByGame: false, record: newRec({ geometry: false }) });
    const list = (await p.evaluate(`(${REMOTE_OBJECTS_JS})()`)) as Obj[];
    expect(list).toHaveLength(4);
    expect(list.some((o) => o.guid === ME)).toBe(false);
  });
});
