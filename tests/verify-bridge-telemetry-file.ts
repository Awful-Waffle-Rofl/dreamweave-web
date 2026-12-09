/**
 * Web client telemetry, relay half: BRIDGE_TELEMETRY_FILE, the NDJSON sink for accepted first_minute events.
 * Contract with ACE's ingest: <base>.<UTC date>, one JSON object per line, keys = logged fields minus ip plus t.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server';

const dirs: string[] = [];
const closers: Array<() => Promise<unknown>> = [];
const tz0 = process.env.TZ;
afterEach(async () => {
  if (tz0 === undefined) delete process.env.TZ; else process.env.TZ = tz0;
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const baseEnv = { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none' };

async function start(env: Record<string, string | undefined>, nowRef: { ms: number }) {
  const lines: string[] = [];
  const c = resolveBridgeConfig([], { ...baseEnv, ...env });
  c.wsPort = 0;
  const bridge = createBridgeServer(c, {
    now: () => nowRef.ms,
    log: (level, event, fields) => { lines.push(JSON.stringify({ level, event, ...(fields ?? {}) })); },
  });
  const port = await bridge.listen();
  closers.push(() => bridge.shutdown());
  const post = async (body: Record<string, unknown>) =>
    (await fetch(`http://127.0.0.1:${port}/relay/client-preworld`, {
      method: 'POST', headers: { 'content-type': 'text/plain', 'x-real-ip': '192.168.1.50' }, body: JSON.stringify(body),
    })).status;
  return { lines, post };
}

describe('BRIDGE_TELEMETRY_FILE sink', () => {
  it('one NDJSON line per accepted first_minute into <base>.<UTC date>; no ip; keys = logged fields + t', async () => {
    process.env.TZ = 'Asia/Tokyo'; // local date at 23:59 UTC is already the next day: the file date must stay UTC
    const dir = mkdtempSync(join(tmpdir(), 'telem-')); dirs.push(dir);
    const base = join(dir, 'first-minute.ndjson');
    const clock = { ms: Date.parse('2026-12-09T23:59:59.999Z') };
    const { lines, post } = await start({ BRIDGE_TELEMETRY_FILE: base }, clock);
    expect(lines.some((l) => l.includes('"telemetry_file"') && l.includes('"enabled":true'))).toBe(true);
    expect(await post({ outcome: 'first_minute', exit: 'still_in', eid: 'aaaaaaaaaaaa', zoomPct: 110, entryIndex: 1, frames: 100 })).toBe(204);
    clock.ms = Date.parse('2026-12-10T00:00:00.000Z');
    expect(await post({ outcome: 'first_minute', exit: 'still_in', eid: 'bbbbbbbbbbbb' })).toBe(204);
    expect(await post({ outcome: 'world_left', exit: 'logout', eid: 'cccccccccccc' })).toBe(204); // never written
    expect(await post({ outcome: 'first_minute', exit: 'still_in' })).toBe(204); // no eid: logged, not written
    expect(await post({ outcome: 'first_minute', exit: 'still_in', eid: 'aaaaaaaaaaaa' })).toBe(204); // repeat: neither
    await vi.waitFor(() => expect(readdirSync(dir).sort()).toEqual(['first-minute.ndjson.2026-12-09', 'first-minute.ndjson.2026-12-10']));
    // A file can exist before its write lands: wait for both lines, then let any stray append land before the negative checks.
    await vi.waitFor(() => { for (const d of ['2026-12-09', '2026-12-10']) expect(readFileSync(`${base}.${d}`, 'utf8').endsWith('\n')).toBe(true); });
    await new Promise((r) => setTimeout(r, 150));
    const d1 = readFileSync(`${base}.2026-12-09`, 'utf8');
    expect(d1.endsWith('\n')).toBe(true);
    expect(d1.trim().split('\n')).toHaveLength(1);
    const l1 = JSON.parse(d1);
    expect(l1.t).toBe('2026-12-09T23:59:59.999Z');
    expect(l1).not.toHaveProperty('ip');
    expect(l1).toMatchObject({ outcome: 'first_minute', eid: 'aaaaaaaaaaaa', zoomPct: 110, entryIndex: 1 });
    const { ip: _i, level: _l, event: _e, ...logged } = JSON.parse(lines.find((l) => l.includes('aaaaaaaaaaaa') && l.includes('client_world'))!);
    expect(Object.keys(l1).sort()).toEqual([...Object.keys(logged), 't'].sort());
    const d2 = readFileSync(`${base}.2026-12-10`, 'utf8').trim().split('\n');
    expect(d2).toHaveLength(1);
    expect(JSON.parse(d2[0]).eid).toBe('bbbbbbbbbbbb');
  });

  it('append failure: every POST still 204; telemetry_file_error logged at t, not at t+1 s, again at t+61 s with suppressed: 1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'telem-')); dirs.push(dir);
    const base = join(dir, 'missing-subdir', 'first-minute.ndjson');
    const clock = { ms: Date.parse('2026-12-09T12:00:00.000Z') };
    const { lines, post } = await start({ BRIDGE_TELEMETRY_FILE: base }, clock);
    const errors = () => lines.filter((l) => l.includes('telemetry_file_error')).map((l) => JSON.parse(l));
    expect(await post({ outcome: 'first_minute', exit: 'still_in', eid: 'aaaaaaaaaaaa' })).toBe(204);
    await vi.waitFor(() => expect(errors()).toHaveLength(1));
    clock.ms += 1000;
    expect(await post({ outcome: 'first_minute', exit: 'still_in', eid: 'bbbbbbbbbbbb' })).toBe(204);
    await new Promise((r) => setTimeout(r, 150)); // the failed append's callback has run by now
    expect(errors()).toHaveLength(1);
    clock.ms += 60_000;
    expect(await post({ outcome: 'first_minute', exit: 'still_in', eid: 'cccccccccccc' })).toBe(204);
    await vi.waitFor(() => expect(errors()).toHaveLength(2));
    expect(errors()[0]).toMatchObject({ level: 'warn' });
    expect(errors()[0]).not.toHaveProperty('suppressed');
    expect(errors()[1].suppressed).toBe(1);
  });

  it('unset: no file, no telemetry_file_error; relative path throws /absolute/; "<path>" throws placeholder', async () => {
    const clock = { ms: Date.parse('2026-12-09T12:00:00.000Z') };
    const { lines, post } = await start({}, clock);
    expect(lines.some((l) => l.includes('"telemetry_file"') && l.includes('"enabled":false'))).toBe(true);
    expect(await post({ outcome: 'first_minute', exit: 'still_in', eid: 'aaaaaaaaaaaa' })).toBe(204);
    await new Promise((r) => setTimeout(r, 100));
    expect(lines.some((l) => l.includes('telemetry_file_error'))).toBe(false);
    expect(resolveBridgeConfig([], { ...baseEnv, BRIDGE_TELEMETRY_FILE: '  ' }).telemetryFile).toBeNull();
    expect(resolveBridgeConfig([], { ...baseEnv, BRIDGE_TELEMETRY_FILE: ' /var/tmp/x.ndjson ' }).telemetryFile).toBe('/var/tmp/x.ndjson');
    expect(() => resolveBridgeConfig([], { ...baseEnv, BRIDGE_TELEMETRY_FILE: 'rel/x.ndjson' })).toThrow(/absolute/);
    expect(() => resolveBridgeConfig([], { ...baseEnv, BRIDGE_TELEMETRY_FILE: '<path>' })).toThrow(/placeholder/);
  });
});
