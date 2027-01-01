import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  flipAway, LEFT_OFF_BANNER, markerPath, readMarker, recoverMarker, restoreCommand, RUN_ID, serverId, startCheck, type Server, restoreByRoutes, serialized, switchRoutes, takeCrashes, writeMarker, type RouteOps, type Found, recoverThenOpen, secondPassword, setWhereKnown,
} from '../tools/lib/rynthlink-restore-lib.js';
import { takeSignals } from '../tools/lib/rynthlink-live-lib.js';
import { closeOwnPageWithBrowser } from '../tools/lib/game-session.js';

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

const HERE: Server = { host: 'local', port: '9090', world: 'Alpha' };
const recover = (path: string, world: ReturnType<typeof server>, o: Partial<Parameters<typeof recoverMarker>[1]> = {}) => {
  const { said, say } = lines();
  return { said, done: recoverMarker(path, { here: async () => HERE, routesFor: world.routes, say, ...o }) };
};
/** A marker as another run left it. */
const left = (over: Partial<{ at: string; server: Server | null; pid: number; original: boolean }> = {}): string => {
  const path = fresh();
  writeMarker(path, true, HERE);
  writeFileSync(path, JSON.stringify({ original: true, at: new Date().toISOString(), server: HERE, pid: 0, run: 'earlier', ...over }));
  return path;
};

/** A process that is not this one: a marker with our own pid is our own, whatever number the worker got. */
const OTHER_PID = process.pid + 1;

describe('the marker', () => {
  it('is on disk, with the command to restore by hand said, before the switch is changed; the next start restores', async () => {
    const path = fresh();
    const world = server(true);
    const { said, say } = lines();
    let markerAtFlip: boolean | null = null;
    // The run dies right after the server has taken the change.
    await expect(flipAway(path, true, HERE, say, async () => {
      markerAtFlip = existsSync(path);
      world.s.value = false;
      throw new Error('killed');
    })).rejects.toThrow('killed');
    expect(markerAtFlip).toBe(true);
    expect(said.join('\n')).toContain('@modifybool web_rynth_enabled true');
    expect(said.join('\n')).toContain(`delete the marker file ${path}`);
    expect(readMarker(path)).toMatchObject({ original: true, server: HERE, pid: process.pid, run: RUN_ID });

    const next = recover(path, world);
    expect(await next.done).toBe('restored');
    expect([world.s.value, existsSync(path)]).toEqual([true, false]);
    expect(next.said[0]).toMatch(/AN EARLIER RUN .* RESTORING IT BEFORE ANYTHING ELSE/);
  });

  it('keeps the first value when flipped again, and does nothing where there is none', async () => {
    const path = fresh();
    const world = server(true);
    expect(await recover(path, world).done).toBe('none');
    expect(world.s.calls).toEqual([]);
    await flipAway(path, true, HERE, lines().say, async () => {});
    await flipAway(path, false, HERE, lines().say, async () => {});
    expect(readMarker(path)?.original).toBe(true);
  });

  it('stays until the switch reads back, and says so loudly, with the file to delete', async () => {
    const path = left();
    const world = server(false, { page: true, second: true });
    const run = recover(path, world);
    expect(await run.done).toBe('left-off');
    expect([world.s.value, existsSync(path)]).toEqual([false, true]);
    expect(run.said.at(-1)).toContain(LEFT_OFF_BANNER(true, path));
    expect(restoreCommand(true, path)).toContain(`then delete the marker file ${path}`);
  });

  it('names no server or time where it cannot be read, and can be pointed elsewhere', () => {
    const path = fresh();
    writeMarker(path, false, HERE);
    expect(readMarker(path)?.original).toBe(false);
    writeFileSync(path, '{"orig');
    expect(readMarker(path)).toMatchObject({ original: true, at: '', server: null });
    expect(markerPath({ RL_SWITCH_MARKER: path })).toBe(path);
    expect(markerPath({})).toMatch(/rynth-switch-off\.json$/);
  });

  it('names a server by where the page connects', () => {
    expect(serverId('http://localhost:3000/?ace&bridge=ws://127.0.0.1:9090&account=a', 'Alpha')).toEqual(HERE);
    expect(serverId('http://localhost:3000/?ace', null)).toEqual({ host: 'local', port: '3000', world: null });
    expect(serverId('http://localhost:3000/?bridge=ws://play.example.com:9090', null).host).not.toBe('local');
  });
});

describe('a marker is acted on only from here and now', () => {
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
  it.each([
    ['another host', { server: { ...HERE, host: 'play.example.com' } }, /play\.example\.com/],
    ['another port', { server: { ...HERE, port: '9097' } }, /9097/],
    ['another world', { server: { ...HERE, world: 'Beta' } }, /world Beta/],
    ['two hours old', { at: ago(2 * 3_600_000 + 1000) }, /not within the last 2 hours/],
    ['from the future', { at: ago(-3_600_000) }, /not within the last 2 hours/],
    ['no server', { server: null }, /does not say which server/],
  ])('%s: nothing is touched and the reason is said', async (_name, over, reason) => {
    const path = left(over);
    const world = server(false);
    const run = recover(path, world);
    expect(await run.done).toBe('refused');
    expect([world.s.calls, world.s.value, existsSync(path)]).toEqual([[], false, true]);
    expect(run.said.join('\n')).toMatch(reason);
    expect(run.said.join('\n')).toContain(`delete the marker file ${path}`);
  });

  it.each([
    ['nearly two hours old', { at: ago(2 * 3_600_000 - 60_000) }],
    ['a world it does not name', { server: { ...HERE, world: null } }],
  ])('%s is restored', async (_name, over) => {
    expect(await recover(left(over), server(false)).done).toBe('restored');
  });

  it('leaves a marker whose run is alive to that run, after login as before it', async () => {
    const path = left({ pid: OTHER_PID });
    const world = server(false);
    const run = recover(path, world, { alive: (pid) => pid === OTHER_PID });
    expect(await run.done).toBe('refused');
    expect([world.s.calls, existsSync(path)]).toEqual([[], true]);
    expect(run.said.join('\n')).toContain(`still running (process ${OTHER_PID}`);
    expect(await recover(path, world, { alive: () => false }).done).toBe('restored');
  });

  it('keeps the restore at start within its time', async () => {
    const world = server(false, { page: 'hangs', none: true });
    world.ops.reload = () => new Promise<never>(() => {});
    const run = recover(left(), world, { ms: 60 });
    expect(await run.done).toBe('left-off');
  }, 2000);

  it('opens nothing and goes no further where the marker is refused', async () => {
    const order: string[] = [];
    const found = await recoverThenOpen({ wantOpen: true, recover: async () => { order.push('recover'); return 'refused'; }, open: async () => { order.push('open'); } });
    expect([found, order]).toEqual(['refused', ['recover']]);
  });
});

describe('before anything logs in', () => {
  it('says a marker, and does not start beside the run that wrote it', () => {
    const { said, say } = lines();
    expect(startCheck(fresh(), say, () => true)).toBeNull();
    expect(said).toEqual([]);
    const path = left({ pid: OTHER_PID });
    expect(startCheck(path, say, (pid) => pid === OTHER_PID)).toContain(`still running (process ${OTHER_PID}`);
    expect(said[0]).toContain('A MARKER EXISTS');
    expect(startCheck(path, say, () => false)).toBeNull();
    expect(startCheck(left({ pid: process.pid }), say, () => true)).toBeNull();
    expect(said.length).toBe(3);
  });

  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  /** The tool itself, pointed at a page nobody serves: what it says and how it ends before it would log in. */
  const tool = (script: string, args: string[], url: string, marker: string): { code: number | null; out: string } => {
    const r = spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
      cwd: repo, encoding: 'utf8', timeout: 45_000, env: { ...process.env, AC_URL: url, RL_SWITCH_MARKER: marker },
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const local = 'http://localhost:1/?ace&bridge=ws://localhost:9090&account=Tested';
  const real = (args: string[], marker: string) => tool('tools/rynthlink-real.ts', ['--real', 'package.json', ...args], local, marker);

  it('rynthlink-live says a marker exists before it logs in', () => {
    const r = tool('tools/rynthlink-live.ts', [], 'http://play.example.com/?ace&account=Tested', left());
    expect(r.out).toContain('A MARKER EXISTS');
  }, 60_000);

  it('neither tool starts while the marker\'s run is alive', () => {
    const alive = left({ pid: process.pid });
    for (const r of [real([], alive), tool('tools/rynthlink-live.ts', [], local, alive)]) {
      expect([r.code, /is still running/.test(r.out)]).toEqual([2, true]);
    }
  }, 120_000);

  it('refuses the tested account as the second one', () => {
    const r = real(['--second-admin', 'tested'], fresh());
    expect([r.code, /must be another account/.test(r.out)]).toEqual([2, true]);
  }, 60_000);
});

describe('a crash with the session library\'s own handler there', () => {
  it('reaches finish with the pages still open, before and after another session', async () => {
    const host = new EventEmitter() as EventEmitter & { exit(code: number): void };
    host.exit = () => {};
    const pages = [{ closed: false }, { closed: false }].map((p) => Object.assign(p, {
      isClosed: () => p.closed, close: async () => { p.closed = true; },
    }));
    const open: boolean[][] = [];
    const arm = (): void => takeCrashes(host, async () => { open.push(pages.map((p) => !p.closed)); });
    const session = (page: (typeof pages)[number]): void => { closeOwnPageWithBrowser({ close: async () => {} } as never, page as never, host as never); };
    session(pages[0]);
    arm();
    session(pages[1]);
    arm();
    host.emit('uncaughtException', new Error('boom'));
    await new Promise((r) => setTimeout(r, 5));
    expect(open).toEqual([[true, true]]);
  });
});

describe('the restore routes', () => {
  const restore = async (world: ReturnType<typeof server>, deadline?: () => number) => {
    const { said, say } = lines();
    return { ...(await restoreByRoutes(true, world.routes(true), { say, path: 'marker.json', deadline })), said };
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
