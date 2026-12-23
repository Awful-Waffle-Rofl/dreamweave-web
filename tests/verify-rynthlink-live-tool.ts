import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  angleDiff, armedKeptVerdict, castVerdict, cleanupVerdict, compassOfPose, containsAscii, exitCode, groundDistance, loginOrder, oddChunks, oneResult, payload,
  iconDisconnectVerdict, iconLogOutVerdict, iconNotFoundVerdict, iconOffVerdict, lookOnlyVerdict, pickCreated, queryHealthVerdict, readServerMessage, readWholeFrame, ROW_TEXT, rowTextVerdict, stillAfterStop, streamFrame, takeSignals, withoutSecrets,
} from '../tools/lib/rynthlink-live-lib.js';

/** A message of u32 words, as the server frames them. */
const words = (...w: number[]): Uint8Array => {
  const out = new Uint8Array(w.length * 4);
  const view = new DataView(out.buffer);
  w.forEach((n, i) => view.setUint32(i * 4, n, true));
  return out;
};
/** The quaternion about Z for a counter-clockwise turn of `deg` degrees. */
const turn = (deg: number) => ({ qw: Math.cos((deg * Math.PI) / 360), qz: Math.sin((deg * Math.PI) / 360) });

describe('rynthlink live tool helpers', () => {
  it('packs action payloads little-endian', () => {
    expect([...payload(['u32', 0x01020304], ['f32', 1])]).toEqual([4, 3, 2, 1, 0, 0, 0x80, 0x3f]);
  });

  it('reads the login order and the server sequence', () => {
    const list = readServerMessage(words(0xf658, 0));
    const create = readServerMessage(words(0xf746, 0x50000001));
    const event = (seq: number) => readServerMessage(words(0xf7b0, 0x50000001, seq, 0x13));
    const me = readServerMessage(words(0xf745, 0x50000001));
    expect(loginOrder([list, create, event(1), me, event(2)])).toMatchObject({ ok: true, sequenceBreaks: 0, gameEvents: 2 });
    expect(loginOrder([create, list, me]).ok).toBe(false);
    expect(loginOrder([list, create, me, event(2), event(1)]).sequenceBreaks).toBe(1);
    expect(readServerMessage(words(0xf7b0, 1, 2, 0x01c0, 0x70000009, 0)).healthOf).toBe(0x70000009);
    expect(readServerMessage(words(0xf7b0, 1, 2, 0x01c7, 0x400)).useError).toBe(0x400);
  });

  it('finds a prefix anywhere in a frame', () => {
    const bytes = new TextEncoder().encode('xx[WEB] code');
    expect(containsAscii(bytes, '[WEB] ')).toBe(true);
    expect(containsAscii(bytes, '[WEB]  ')).toBe(false);
  });

  it('reads a compass heading and a distance from poses', () => {
    expect(compassOfPose(turn(0))).toBeCloseTo(0, 5);
    expect(compassOfPose(turn(-90))).toBeCloseTo(90, 5);
    expect(compassOfPose(turn(90))).toBeCloseTo(270, 5);
    expect(angleDiff(359, 1)).toBe(2);
    expect(groundDistance({ cell: 0xa9b40001, x: 191, y: 5 }, { cell: 0xaab40001, x: 2, y: 5 })).toBeCloseTo(3, 5);
  });

  it('wants exactly one result and ranks a failed step above a rig fault', () => {
    const results = [{ id: 1, status: 0, code: 0 }, { id: 2, status: 0, code: 0 }, { id: 2, status: 0, code: 0 }];
    expect(oneResult(results, 1, 0).ok).toBe(true);
    expect(oneResult(results, 2, 0)).toMatchObject({ ok: false, count: 2 });
    expect(oneResult(results, 3, 0).count).toBe(0);
    expect(exitCode([{ verdict: 'PASS' }, { verdict: 'SKIPPED' }], false)).toBe(0);
    expect(exitCode([{ verdict: 'FAIL' }], true)).toBe(1);
    expect(exitCode([{ verdict: 'PASS' }], true)).toBe(2);
  });
});

describe('the stand-in bridge framing', () => {
  it('frames a body and reads a whole message back', () => {
    const frame = streamFrame(0x81, Uint8Array.of(7, 8));
    expect([...frame]).toEqual([3, 0, 0, 0, 0x81, 7, 8]);
    expect(readWholeFrame(frame)).toEqual({ type: 0x81, body: Uint8Array.of(7, 8) });
    expect(readWholeFrame(frame.subarray(0, 6))).toBeNull();
    expect(readWholeFrame(Uint8Array.of(...frame, 0))).toBeNull();
  });

  it('cuts a frame into pieces that add up to it', () => {
    const bytes = Uint8Array.from({ length: 40 }, (_, i) => i);
    const pieces = oddChunks(bytes);
    expect(pieces.map((p) => p.length)).toEqual([1, 2, 3, 5, 7, 22]);
    expect(pieces.flatMap((p) => [...p])).toEqual([...bytes]);
    expect(oddChunks(bytes.subarray(0, 4)).map((p) => p.length)).toEqual([1, 2, 1]);
  });
});

describe('step verdicts', () => {
  const health = { queries: [{ ok: true }, { ok: true }, { ok: true }], before: { selected: 2, queried: 0 }, queriedSinceFirstQuery: 3, selectedAfter: 2, stillSelected: true };

  it('passes the health query only when every query was accepted and the health arrived after one', () => {
    expect(queryHealthVerdict(health)).toBe('PASS');
    expect(queryHealthVerdict({ ...health, queries: [{ ok: true }, { ok: false }, { ok: true }] })).toBe('FAIL');
    expect(queryHealthVerdict({ ...health, queries: [] })).toBe('FAIL');
    expect(queryHealthVerdict({ ...health, queriedSinceFirstQuery: 0 })).toBe('FAIL');
    // Health that was already arriving says nothing about the query.
    expect(queryHealthVerdict({ ...health, before: { selected: 2, queried: 1 } })).toBe('FAIL');
    expect(queryHealthVerdict({ ...health, selectedAfter: 0 })).toBe('FAIL');
    expect(queryHealthVerdict({ ...health, stillSelected: false })).toBe('FAIL');
  });

  const kit = { cursor: { idle: 'a', armed: 'b', afterRynth: 'b' }, picked: 5, targetBefore: 1, targetAfter: 5, usesDuringRynth: 0, attackAccepted: true, spentByPlayer: 1 };

  it('passes the armed item only when the SELECT took and the item was really armed', () => {
    expect(armedKeptVerdict(kit)).toBe('PASS');
    // No SELECT: nothing was spent, and nothing was shown either.
    expect(armedKeptVerdict({ ...kit, targetAfter: 1 })).toBe('FAIL');
    expect(armedKeptVerdict({ ...kit, targetBefore: 5 })).toBe('FAIL');
    expect(armedKeptVerdict({ ...kit, usesDuringRynth: 1 })).toBe('FAIL');
    expect(armedKeptVerdict({ ...kit, cursor: { idle: 'a', armed: 'b', afterRynth: 'a' } })).toBe('FAIL');
    expect(armedKeptVerdict({ ...kit, cursor: { idle: 'a', armed: 'a', afterRynth: 'a' } })).toBe('FAIL');
    expect(armedKeptVerdict({ ...kit, attackAccepted: false })).toBe('FAIL');
    expect(armedKeptVerdict({ ...kit, spentByPlayer: 0 })).toBe('FAIL');
  });

  it('skips a cast with no spell and wants the enchantment event', () => {
    const cast = { knowsSpell: true, accepted: true, manaSpent: 0, enchantmentEvents: 0 };
    expect(castVerdict({ ...cast, knowsSpell: false })).toBe('SKIPPED');
    expect(castVerdict(cast)).toBe('FAIL');
    expect(castVerdict({ ...cast, manaSpent: 15 })).toBe('FAIL');
    expect(castVerdict({ ...cast, enchantmentEvents: 1 })).toBe('PASS');
    expect(castVerdict({ ...cast, accepted: false, enchantmentEvents: 1 })).toBe('FAIL');
  });

  it('fails a cleanup that threw or left anything, and the run with it', () => {
    expect(cleanupVerdict({ left: [] })).toBe('PASS');
    expect(cleanupVerdict({ left: ['Book 7'] })).toBe('FAIL');
    expect(cleanupVerdict(null)).toBe('FAIL');
    expect(exitCode([{ verdict: 'PASS' }, { verdict: cleanupVerdict(null) }], false)).toBe(1);
  });

  it('wants the row text light grey and not faded', () => {
    expect(ROW_TEXT).toBe('rgb(229, 229, 229) opacity 1');
    const row = { status: ROW_TEXT, hint: ROW_TEXT, statusChars: 10, hintChars: 40 };
    expect(rowTextVerdict(row)).toBe('PASS');
    expect(rowTextVerdict({ ...row, statusChars: 0 })).toBe('FAIL');
    expect(rowTextVerdict({ ...row, hintChars: 0 })).toBe('FAIL');
    expect(rowTextVerdict({ ...row, status: 'rgb(0, 0, 0) opacity 1' })).toBe('FAIL');
    expect(rowTextVerdict({ ...row, hint: 'rgb(229, 229, 229) opacity 0.75' })).toBe('FAIL');
    expect(rowTextVerdict({})).toBe('FAIL');
  });

  it('passes each step of the strip icon only with every part of it', () => {
    const each = <T,>(verdict: (v: T) => string, good: T, breaks: ReadonlyArray<Partial<T>>): void => {
      expect(verdict(good)).toBe('PASS');
      for (const b of breaks) expect(verdict({ ...good, ...b }), JSON.stringify(b)).toBe('FAIL');
    };
    each(lookOnlyVerdict, { connections: 1, messages: 0, open: 0 }, [{ connections: 0 }, { messages: 1 }, { open: 1 }]);
    each(iconOffVerdict, { light: 'dull' as string | null, connections: 0 }, [{ light: 'ready' }, { light: null }, { connections: 1 }]);
    each(iconLogOutVerdict, { asked: true, stayedOnNo: true, atSelectOnYes: true, hellos: 1, light: 'connected' as string | null },
      [{ asked: false }, { stayedOnNo: false }, { atSelectOnYes: false }, { hellos: 0 }, { light: 'ready' }]);
    each(iconDisconnectVerdict, { asked: true, open: 0, light: 'dull' as string | null, setting: null as string | null },
      [{ asked: false }, { open: 1 }, { light: 'connected' }, { setting: '1' }]);
    each(iconNotFoundVerdict, { light: 'dull' as string | null, hover: 'Rynth was not found on this PC.' as string | null },
      [{ light: 'ready' }, { hover: 'Not connected.' }, { hover: null }]);
  });

  it('compares only samples that all held still', () => {
    const at = (x: number, deg = 0) => ({ t: 0, cell: 0xa9b40001, x, y: 0, z: 0, onGround: true, ...turn(deg) });
    expect(stillAfterStop([at(1), at(1.01)]).ok).toBe(true);
    expect(stillAfterStop([at(1)]).ok).toBe(false);
    expect(stillAfterStop([]).ok).toBe(false);
    expect(stillAfterStop([at(1), at(1), at(2)]).ok).toBe(false);
    expect(stillAfterStop([at(1), at(1, 30)]).ok).toBe(false);
  });

  it('takes a created object only by name, and only when there is one', () => {
    const chest = { guid: 1, name: 'Chest' };
    expect(pickCreated([{ guid: 2, name: 'Drudge' }, chest], 'Chest')).toEqual({ guid: 1, candidates: 1 });
    expect(pickCreated([{ guid: 2, name: 'Drudge' }], 'Chest')).toEqual({ guid: null, candidates: 0 });
    expect(pickCreated([chest, { guid: 3, name: 'Chest' }], 'Chest')).toEqual({ guid: null, candidates: 2 });
  });
});

describe('the tool\'s guards', () => {
  it('takes account and password values out of a message', () => {
    expect(withoutSecrets('http://localhost/?account=abc&password=REDACTED&x=1')).toBe('http://localhost/?account=...&password=...&x=1');
  });

  it('cleans up once on a signal, over whatever listened before, and exits 130', async () => {
    const host = new EventEmitter() as EventEmitter & { exit(code: number): void };
    const exits: number[] = [];
    host.exit = (code) => { exits.push(code); };
    let earlier = 0;
    host.on('SIGTERM', () => { earlier++; });
    let finished = 0;
    let done = (): void => {};
    takeSignals(host, () => { finished++; return new Promise<void>((r) => { done = r; }); });
    host.emit('SIGTERM');
    expect([earlier, finished, exits.length]).toEqual([0, 1, 0]);
    done();
    await new Promise((r) => setTimeout(r, 0));
    expect(exits).toEqual([130]);
    host.emit('SIGINT');
    host.emit('SIGTERM');
    expect([finished, exits.length]).toEqual([1, 1]);
  });

  it('finishes its cleanup when the whole process group is signalled twice', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-signal-'));
    const marker = join(dir, 'cleaned');
    const script = join(dir, 'tool.mjs');
    const lib = pathToFileURL(resolve(__dirname, '../tools/lib/rynthlink-live-lib.ts')).href;
    writeFileSync(script, `import { writeFileSync } from 'node:fs'; import { takeSignals } from ${JSON.stringify(lib)};
takeSignals(process, () => new Promise((done) => setTimeout(() => { writeFileSync(${JSON.stringify(marker)}, 'done'); done(); }, 800)));
console.log('ready'); setInterval(() => {}, 1000);`);
    const child = spawn(process.execPath, ['--import', 'tsx', script], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((r) => child.stdout!.on('data', (d) => { if (String(d).includes('ready')) r(); }));
      const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
      process.kill(-child.pid!, 'SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      process.kill(-child.pid!, 'SIGTERM');
      expect(await exited).toBe(130);
      expect(readFileSync(marker, 'utf8')).toBe('done');
    } finally {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  /** Runs the tool itself against `base`; it must stop at the refusal, before any browser. */
  const runAgainst = (base: string, extra: Record<string, string> = {}) => spawnSync(
    process.execPath, ['--import', 'tsx', resolve(__dirname, '../tools/rynthlink-live.ts')],
    { env: { ...process.env, AC_BASE: base, AC_ATTACH: '', ...extra }, encoding: 'utf8', timeout: 60_000 },
  );

  it('exits 2 for a server that is not local', () => {
    const run = runAgainst('http://example.invalid/');
    expect(run.stderr).toContain('refusing non-local target');
    expect(run.status).toBe(2);
  }, 90_000);

  it('has no override for a game server (the bridge) that is not local', () => {
    const run = runAgainst('http://localhost:3000/', { AC_ALLOW_REMOTE: '1', AC_BRIDGE: 'ws://example.invalid:9090' });
    expect(run.stderr).toContain('refusing non-local target');
    expect(run.status).toBe(2);
  }, 90_000);
});
