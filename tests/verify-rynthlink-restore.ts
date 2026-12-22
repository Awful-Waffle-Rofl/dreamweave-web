import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  flipAway, markerPath, readMarker, recoverMarker, restoreByRoutes, serialized, switchRoutes, takeCrashes, writeMarker, type RouteOps, type Found, recoverThenOpen, secondPassword, setWhereKnown,
} from '../tools/lib/rynthlink-restore-lib.js';
import { takeSignals } from '../tools/lib/rynthlink-live-lib.js';

const dir = mkdtempSync(join(tmpdir(), 'rl-restore-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = (): string => join(dir, `${++n}`, 'marker.json');

/** A server value and the three routes to it; `broken` names the pages that cannot type. */
function server(value: boolean, broken: { page?: boolean | 'until reloaded' | 'hangs'; second?: boolean; none?: boolean } = {}) {
  const s = { value, calls: [] as string[] };
  let reloaded = false;
  const ops: RouteOps = {
    page: async (v) => {
      s.calls.push('page');
      if (broken.page === 'hangs') return new Promise<never>(() => {});
      if (broken.page === true || (broken.page === 'until reloaded' && !reloaded)) throw new Error('the page is gone');
      s.value = v;
      return s.value;
    },
    ...(broken.none ? {} : { second: async (v: boolean) => { s.calls.push('second'); if (broken.second) return s.value; s.value = v; return s.value; } }),
    reload: async () => { s.calls.push('reload'); reloaded = true; },
  };
  return { s, ops, routes: (original: boolean) => switchRoutes(original, ops) };
}
const lines = (): { said: string[]; say: (line: string) => void } => { const said: string[] = []; return { said, say: (l) => { said.push(l); } }; };

describe('the marker', () => {
  it('is on disk, with the command to restore by hand said, before the switch is changed; the next start restores', async () => {
    const path = fresh();
    const world = server(true);
    const { said, say } = lines();
    let markerAtFlip: boolean | null = null;
    // The run dies right after the server has taken the change.
    await expect(flipAway(path, true, say, async () => {
      markerAtFlip = existsSync(path);
      world.s.value = false;
      throw new Error('killed');
    })).rejects.toThrow('killed');
    expect(markerAtFlip).toBe(true);
    expect(said.join('\n')).toContain('@modifybool web_rynth_enabled true');
    expect(readMarker(path)?.original).toBe(true);

    const next = lines();
    expect(await recoverMarker(path, world.routes, next.say)).toBe('restored');
    expect([world.s.value, existsSync(path)]).toEqual([true, false]);
    expect(next.said[0]).toMatch(/AN EARLIER RUN .* RESTORING IT BEFORE ANYTHING ELSE/);
  });

  it('keeps the first value when flipped again, and does nothing where there is none', async () => {
    const path = fresh();
    const world = server(true);
    expect(await recoverMarker(path, world.routes, lines().say)).toBe('none');
    expect(world.s.calls).toEqual([]);
    await flipAway(path, true, lines().say, async () => {});
    await flipAway(path, false, lines().say, async () => {});
    expect(readMarker(path)?.original).toBe(true);
  });

  it('stays until the switch reads back, and says so loudly', async () => {
    const path = fresh();
    writeMarker(path, true);
    const world = server(false, { page: true, second: true });
    const { said, say } = lines();
    expect(await recoverMarker(path, world.routes, say)).toBe('left-off');
    expect([world.s.value, existsSync(path)]).toEqual([false, true]);
    expect(said.at(-1)).toContain('MAY STILL BE OFF FOR EVERYBODY');
  });

  it('counts a marker that cannot be read as a switch to turn on, and can be pointed elsewhere', () => {
    const path = fresh();
    writeMarker(path, false);
    expect(readMarker(path)?.original).toBe(false);
    writeFileSync(path, '{"orig');
    expect(readMarker(path)?.original).toBe(true);
    expect(markerPath({ RL_SWITCH_MARKER: path })).toBe(path);
    expect(markerPath({})).toMatch(/rynth-switch-off\.json$/);
  });
});

describe('the restore routes', () => {
  const restore = async (world: ReturnType<typeof server>, deadline?: () => number) => {
    const { said, say } = lines();
    return { ...(await restoreByRoutes(true, world.routes(true), { say, deadline })), said };
  };

  it('goes by the tested page, with the command said first', async () => {
    const world = server(false);
    const r = await restore(world);
    expect([r.via, world.s.value, world.s.calls]).toEqual(['the tested page', true, ['page']]);
    expect(r.said[0]).toContain('@modifybool web_rynth_enabled true');
  });

  it('goes by the second Admin session when the tested page cannot', async () => {
    const world = server(false, { page: true });
    const r = await restore(world);
    expect([r.via, world.s.value, world.s.calls]).toEqual(['the second Admin session', true, ['page', 'second']]);
  });

  it('reloads the tested page and logs in again when neither can', async () => {
    const world = server(false, { page: 'until reloaded', second: true });
    const r = await restore(world);
    expect([r.via, world.s.value, world.s.calls]).toEqual(['the tested page, reloaded', true, ['page', 'second', 'reload', 'page']]);
    const alone = server(false, { page: 'until reloaded', none: true });
    expect((await restore(alone)).via).toBe('the tested page, reloaded');
    expect(alone.s.calls).toEqual(['page', 'reload', 'page']);
  });

  it('leaves a hung page for the next route within the time it has', async () => {
    const world = server(false, { page: 'hangs' });
    const r = await restore(world, () => Date.now() + 40);
    expect([r.via, world.s.value]).toEqual(['the second Admin session', true]);
    expect(r.tried[0]).toMatchObject({ route: 'the tested page', error: 'no answer in 40 ms' });
  }, 2000);

  it('starts no route when the time is up', async () => {
    const world = server(false);
    const r = await restore(world, () => 0);
    expect([r.via, world.s.calls, r.tried.length]).toEqual([null, [], 3]);
  });
});

describe('the start of a run', () => {
  const start = async (results: Found[], wantOpen: boolean) => {
    const order: string[] = [];
    const found = await recoverThenOpen({ wantOpen, recover: async () => { order.push('recover'); return results.shift()!; }, open: async () => { order.push('open'); } });
    return [found, order];
  };

  it('restores before the second session is opened, whose refused login would end the process', async () => {
    expect(await start(['restored'], true)).toEqual(['restored', ['recover', 'open']]);
    expect(await start(['none'], true)).toEqual(['none', ['recover', 'open']]);
    expect(await start(['restored'], false)).toEqual(['restored', ['recover']]);
  });

  it('opens the second session for a switch the page could not put back, and tries again', async () => {
    expect(await start(['left-off', 'restored'], false)).toEqual(['restored', ['recover', 'open', 'recover']]);
    expect(await start(['left-off', 'left-off'], true)).toEqual(['left-off', ['recover', 'open', 'recover']]);
  });

  it('takes the second password from where the account came', () => {
    const queue = { AC_ACCOUNT_2: 'Second', AC_PASSWORD_2: '<granted>' };
    expect([secondPassword(queue, 'second'), secondPassword(queue, 'another'), secondPassword({ ...queue, RL_SECOND_PASSWORD: '<named>' }, 'second'),
      secondPassword({}, 'second')]).toEqual(['<granted>', undefined, '<named>', undefined]);
  });
});

describe('a server without the setting', () => {
  it.each([[true, 1], [false, 0], [null, 0]])('is sent a change only when it has the setting (%s)', async (known, sends) => {
    let sent = 0;
    const set = setWhereKnown({ known: async () => known, send: async () => { sent++; }, read: async () => true });
    if (sends) await expect(set).resolves.toBe(true);
    else await expect(set).rejects.toThrow('nothing was sent');
    expect(sent).toBe(sends);
  });
});

describe('a run that is cut short', () => {
  it('lets a flip that is being typed finish before a restore types', async () => {
    const order: string[] = [];
    const flips = serialized();
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    const off = flips.run(async () => { await gate; order.push('off'); });
    const restore = flips.idle(1000).then(() => { order.push('restore'); });
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual([]);
    release();
    await Promise.all([off, restore]);
    expect(order).toEqual(['off', 'restore']);
    // A flip that fails does not stop the next, and one that hangs holds a restore only so long.
    await expect(flips.run(async () => { throw new Error('no chat box'); })).rejects.toThrow('no chat box');
    void flips.run(() => new Promise<never>(() => {}));
    await flips.idle(20);
  }, 2000);

  it.each(['uncaughtException', 'unhandledRejection'])('finishes once on %s and exits 2', async (event) => {
    const host = new EventEmitter() as EventEmitter & { exit(code: number): void };
    const exits: number[] = [];
    host.exit = (code) => { exits.push(code); };
    const reasons: unknown[] = [];
    takeCrashes(host, async (reason) => { reasons.push(reason); });
    host.emit(event, 'first');
    host.emit('uncaughtException', 'second');
    await new Promise((r) => setTimeout(r, 0));
    expect([reasons, exits]).toEqual([['first'], [2]]);
  });

  it('takes a hang-up as it takes the other signals', async () => {
    const host = new EventEmitter() as EventEmitter & { exit(code: number): void };
    host.exit = () => {};
    let finished = 0;
    takeSignals(host, async () => { finished++; });
    host.emit('SIGHUP');
    expect(finished).toBe(1);
  });
});
