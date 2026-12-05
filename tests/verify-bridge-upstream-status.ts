/**
 * The relay's game-server status probe (services/ws-tcp-bridge/src/upstreamStatus.ts), which backs
 * GET /status and GET /relay/status for the front door's status pill.
 *
 * The probe datagram is checked against ACE's own reader (PacketInboundLoginRequest.cs, auth type 1: no
 * password block) and its SPP wrapper against SimpleProxyProtocolHeader.cs (38 bytes: magic 0x56EC |
 * client address | proxy address | client port | proxy port). The sockets are real: a local UDP socket
 * stands in for ACE. The state machine runs on a scripted probe and a scripted clock.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as dgram from 'dgram';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { hash32, resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { buildProbeLoginRequest, NET_AUTH_ACCOUNT } from '../services/ws-tcp-bridge/src/loginProbe';
import { BridgeMetrics, makeHttpHandler, type BridgeSnapshot } from '../services/ws-tcp-bridge/src/metrics';
import { createBridgeServer } from '../services/ws-tcp-bridge/src/server';
import { SPP_HEADER_SIZE, SPP_MAGIC, sppAddressBytes } from '../services/ws-tcp-bridge/src/spp';
import {
  MISSES_TO_OFFLINE, STATUS_CACHE_MS, TRACKER_ACCOUNT, TRACKER_VERSION, UpstreamStatus,
  buildStatusDatagram, udpStatusProbe,
} from '../services/ws-tcp-bridge/src/upstreamStatus';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of cleanups.splice(0)) await c();
});

// --- The probe datagram ---

/** The LoginRequest laid out by hand from PacketInboundLoginRequest.cs, independent of loginProbe.ts's helpers. */
function handBuiltTrackerLogin(): Buffer {
  const str16 = (s: string): Buffer => {
    const bytes = Buffer.from(s, 'latin1');
    const out = Buffer.alloc(Math.ceil((2 + bytes.length) / 4) * 4); // u16 length, bytes, zero pad to a 4-byte boundary
    out.writeUInt16LE(bytes.length, 0);
    bytes.copy(out, 2);
    return out;
  };
  const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; };
  // After the length word: NetAuthType, AuthFlags, Timestamp, Account, accountToLoginAs. No password for type 1.
  const rest = Buffer.concat([u32(1), u32(0), u32(0), str16('acservertracker:jj9h26hcsggc'), str16('')]);
  const payload = Buffer.concat([str16('1802'), u32(rest.length), rest]);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0, 0); // sequence
  header.writeUInt32LE(0x00010000, 4); // LoginRequest
  header.writeUInt16LE(0, 12); // id
  header.writeUInt16LE(0, 14); // time
  header.writeUInt16LE(payload.length, 16);
  header.writeUInt16LE(0, 18); // iteration
  header.writeUInt32LE(0xbadd70dd, 8);
  const pkt = Buffer.concat([header, payload]);
  pkt.writeUInt32LE((hash32(pkt, 0, 20) + hash32(pkt, 20, payload.length)) >>> 0, 8);
  return pkt;
}

/** The reading order of PacketInboundLoginRequest.cs; returns what it would see and the byte offset it stops at. */
function readLikeAce(payload: Buffer): { version: string; len: number; authType: number; account: string; consumed: number } {
  let pos = 0;
  const str16 = (): string => {
    const n = payload.readUInt16LE(pos);
    const s = payload.toString('latin1', pos + 2, pos + 2 + n);
    pos += Math.ceil((2 + n) / 4) * 4;
    return s;
  };
  const u32 = (): number => { const v = payload.readUInt32LE(pos); pos += 4; return v; };
  const version = str16();
  const len = u32();
  const authType = u32();
  u32(); // AuthFlags
  u32(); // Timestamp
  const account = str16();
  str16(); // accountToLoginAs
  return { version, len, authType, account, consumed: pos };
}

/**
 * The full datagram, pinned as hex. Read field by field against PacketInboundLoginRequest.cs:
 * header (20): sequence 0 | flags 0x00010000 | checksum | id 0 | time 0 | size 60 | iteration 0;
 * payload (60): "1802" String16L (4, pad 2) | length word 48 | NetAuthType 1 | AuthFlags 0 | Timestamp 0 |
 * account String16L (28, pad 2) | accountToLoginAs String16L "" (0, pad 2); no password block for type 1.
 */
const GOLDEN_LOGIN_HEX =
  '00000000' + '00000100' + '4d4823ad' + '0000' + '0000' + '3c00' + '0000' +
  '0400' + '31383032' + '0000' +
  '30000000' + '01000000' + '00000000' + '00000000' +
  '1c00' + '6163736572766572747261636b65723a6a6a396832366863736767' + '63' + '0000' +
  '0000' + '0000';

describe('the tracker LoginRequest', () => {
  it('is byte-for-byte the hand-built layout ACE reads (auth type 1, no password block)', () => {
    const built = buildStatusDatagram(null);
    expect(built.length).toBe(80);
    expect(built.equals(handBuiltTrackerLogin())).toBe(true);
    expect(built.equals(buildProbeLoginRequest(TRACKER_VERSION, TRACKER_ACCOUNT, NET_AUTH_ACCOUNT))).toBe(true);
  });

  it('matches the pinned golden bytes', () => {
    expect(buildStatusDatagram(null).toString('hex')).toBe(GOLDEN_LOGIN_HEX);
    expect(Buffer.from(GOLDEN_LOGIN_HEX, 'hex').toString('latin1')).toContain('acservertracker:jj9h26hcsggc');
  });

  it('parses the way PacketInboundLoginRequest.cs reads it, and leaves no unread bytes', () => {
    const built = buildStatusDatagram(null);
    expect(built.readUInt32LE(4)).toBe(0x00010000); // PacketHeaderFlags.LoginRequest
    const payloadLen = built.readUInt16LE(16);
    expect(payloadLen).toBe(built.length - 20);
    const seen = readLikeAce(built.subarray(20));
    expect(seen).toMatchObject({ version: '1802', authType: 1, account: 'acservertracker:jj9h26hcsggc' });
    expect(seen.consumed).toBe(payloadLen); // type 1 has no Password String32L after accountToLoginAs
    expect(seen.len).toBe(payloadLen - 12); // "data length left in packet": everything after the version string and the length word
  });

  it('is unchanged for auth type 2 (the era probe keeps its empty-password block)', () => {
    const t2 = buildProbeLoginRequest('1802', 'probeabc');
    const t1 = buildProbeLoginRequest('1802', 'probeabc', NET_AUTH_ACCOUNT);
    expect(t2.length - t1.length).toBe(8);
    expect(t2.readUInt32LE(20 + 8 + 4)).toBe(2);
    expect(t1.readUInt32LE(20 + 8 + 4)).toBe(1);
  });

  it('with SPP, 38 bytes of header (client and proxy = the relay itself, client port 0) come first and the login follows untouched', () => {
    const d = buildStatusDatagram({ address: '10.1.2.3', port: 40123 });
    expect(d.length).toBe(SPP_HEADER_SIZE + 80);
    expect(d.readUInt16BE(0)).toBe(SPP_MAGIC);
    expect(d.subarray(2, 18).equals(sppAddressBytes('10.1.2.3'))).toBe(true); // ::ffff:10.1.2.3
    expect(d.subarray(2, 18).toString('hex')).toBe('00000000000000000000ffff0a010203');
    expect(d.subarray(18, 34).equals(d.subarray(2, 18))).toBe(true);
    expect(d.readUInt16BE(34)).toBe(0);
    expect(d.readUInt16BE(36)).toBe(40123);
    expect(d.subarray(SPP_HEADER_SIZE).equals(buildStatusDatagram(null))).toBe(true);
  });
});

// --- The UDP probe against a local stand-in for ACE ---

async function fakeAce(reply: ((d: Buffer) => Buffer | null) | null): Promise<{ port: number; got: Buffer[]; from: Array<{ address: string; port: number }> }> {
  const got: Buffer[] = [];
  const from: Array<{ address: string; port: number }> = [];
  const sock = dgram.createSocket('udp4');
  sock.on('message', (d, rinfo) => {
    got.push(Buffer.from(d));
    from.push({ address: rinfo.address, port: rinfo.port });
    const out = reply?.(d);
    if (out) sock.send(out, rinfo.port, rinfo.address);
  });
  await new Promise<void>((r) => sock.bind(0, '127.0.0.1', () => r()));
  cleanups.push(() => sock.close());
  return { port: (sock.address() as AddressInfo).port, got, from };
}

/** A createSocket that remembers every socket it made. */
function recordingSockets() {
  const made: dgram.Socket[] = [];
  return {
    made,
    createSocket: () => { const s = dgram.createSocket('udp4'); made.push(s); return s; },
  };
}

/** True when the socket has been closed (address() on a closed dgram socket throws ERR_SOCKET_DGRAM_NOT_RUNNING). */
function isClosed(s: dgram.Socket): boolean {
  try { s.address(); return false; } catch { return true; }
}

describe('udpStatusProbe', () => {
  it('without SPP sends exactly the login datagram, once, and a reply means online; the socket is closed', async () => {
    const ace = await fakeAce((d) => d);
    const rec = recordingSockets();
    const ok = await udpStatusProbe({ host: '127.0.0.1', port: ace.port, spp: false, createSocket: rec.createSocket })();
    expect(ok).toBe(true);
    expect(ace.got.length).toBe(1);
    expect(ace.got[0].equals(buildStatusDatagram(null))).toBe(true);
    expect(rec.made.length).toBe(1);
    expect(isClosed(rec.made[0])).toBe(true);
  });

  it('with SPP sends the header whose addresses are the probe socket\'s own local address and port, then the login', async () => {
    const ace = await fakeAce((d) => d);
    const ok = await udpStatusProbe({ host: '127.0.0.1', port: ace.port, spp: true })();
    expect(ok).toBe(true);
    expect(ace.got.length).toBe(1);
    const d = ace.got[0];
    expect(d.readUInt16BE(0)).toBe(SPP_MAGIC);
    expect(d.subarray(2, 18).toString('hex')).toBe('00000000000000000000ffff7f000001'); // ::ffff:127.0.0.1 (the relay's address toward 127.0.0.1)
    expect(d.subarray(18, 34).toString('hex')).toBe('00000000000000000000ffff7f000001');
    expect(d.readUInt16BE(34)).toBe(0);
    expect(d.readUInt16BE(36)).toBe(ace.from[0].port); // the proxy port is the sending socket's port
    expect(d.subarray(SPP_HEADER_SIZE).equals(buildStatusDatagram(null))).toBe(true);
  });

  it('a silent server is a miss when the deadline timer fires: one datagram, never resent, socket closed, no timer left', async () => {
    const ace = await fakeAce(null);
    const rec = recordingSockets();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const p = udpStatusProbe({ host: '127.0.0.1', port: ace.port, spp: false, deadlineMs: 3000, createSocket: rec.createSocket })();
    for (let i = 0; i < 500 && ace.got.length === 0; i++) await new Promise((r) => setImmediate(r));
    expect(ace.got.length).toBe(1);
    expect(isClosed(rec.made[0])).toBe(false); // still waiting
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(3000);
    expect(await p).toBe(false);
    expect(isClosed(rec.made[0])).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(ace.got.length).toBe(1);
  });

  it('the deadline itself fires and closes the socket (short real deadline)', async () => {
    const ace = await fakeAce(null);
    const rec = recordingSockets();
    const t0 = Date.now();
    const ok = await udpStatusProbe({ host: '127.0.0.1', port: ace.port, spp: false, deadlineMs: 150, createSocket: rec.createSocket })();
    expect(ok).toBe(false);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    expect(rec.made.length).toBe(1);
    expect(isClosed(rec.made[0])).toBe(true);
    expect(ace.got.length).toBe(1);
  });

  it('a reply cancels the deadline timer (no timer left behind)', async () => {
    const ace = await fakeAce((d) => d);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ok = await udpStatusProbe({ host: '127.0.0.1', port: ace.port, spp: false, deadlineMs: 3000 })();
    expect(ok).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a closed port (ICMP refused) is a miss well before the deadline, and the socket is closed', async () => {
    const holder = dgram.createSocket('udp4');
    await new Promise<void>((r) => holder.bind(0, '127.0.0.1', () => r()));
    const port = (holder.address() as AddressInfo).port;
    await new Promise<void>((r) => holder.close(() => r()));
    const rec = recordingSockets();
    const t0 = Date.now();
    const ok = await udpStatusProbe({ host: '127.0.0.1', port, spp: false, deadlineMs: 5000, createSocket: rec.createSocket })();
    expect(ok).toBe(false);
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(isClosed(rec.made[0])).toBe(true);
  });

  it('an unresolvable host is a miss, not a rejection, and the socket is closed', async () => {
    const rec = recordingSockets();
    const ok = await udpStatusProbe({ host: 'no-such-host.invalid', port: 9000, spp: false, deadlineMs: 4000, createSocket: rec.createSocket })();
    expect(ok).toBe(false);
    expect(isClosed(rec.made[0])).toBe(true);
  });

  it('a socket that cannot even be created is a miss', async () => {
    const ok = await udpStatusProbe({ host: '127.0.0.1', port: 9, spp: false, createSocket: () => { throw new Error('EMFILE'); } })();
    expect(ok).toBe(false);
  });

  it('opens one socket per probe: three probes, three sockets, all closed', async () => {
    const ace = await fakeAce((d) => d);
    const rec = recordingSockets();
    const probe = udpStatusProbe({ host: '127.0.0.1', port: ace.port, spp: false, createSocket: rec.createSocket });
    for (let i = 0; i < 3; i++) expect(await probe()).toBe(true);
    expect(rec.made.length).toBe(3);
    expect(rec.made.every(isClosed)).toBe(true);
    expect(ace.got.length).toBe(3);
  });
});

// --- The cached state machine ---

function scripted() {
  let t = Date.parse('2026-12-04T12:00:00Z');
  const results: boolean[] = [];
  let calls = 0;
  const status = new UpstreamStatus({
    probe: async () => { calls++; return results.length ? results.shift()! : true; },
    now: () => t,
  });
  return { status, results, calls: () => calls, advance: (ms: number) => { t += ms; }, iso: () => new Date(t).toISOString() };
}

describe('UpstreamStatus', () => {
  it('is unknown with no probe until asked; a reply is online with checkedAt = since', async () => {
    const s = scripted();
    expect(s.calls()).toBe(0); // lazy: constructing it probes nothing
    const b = await s.status.get();
    expect(b).toEqual({ server: 'online', checkedAt: s.iso(), since: s.iso() });
    expect(s.calls()).toBe(1);
  });

  it('one miss keeps online; MISSES_TO_OFFLINE in a row is offline; since moves only when the state does', async () => {
    const s = scripted();
    const t0 = s.iso();
    await s.status.get();
    expect(MISSES_TO_OFFLINE).toBe(2);
    s.results.push(false);
    s.advance(STATUS_CACHE_MS);
    const one = await s.status.get();
    expect(one).toEqual({ server: 'online', checkedAt: s.iso(), since: t0 });
    s.results.push(false);
    s.advance(STATUS_CACHE_MS);
    const offlineAt = s.iso();
    const two = await s.status.get();
    expect(two).toEqual({ server: 'offline', checkedAt: offlineAt, since: offlineAt });
    s.results.push(false);
    s.advance(STATUS_CACHE_MS);
    expect(await s.status.get()).toEqual({ server: 'offline', checkedAt: s.iso(), since: offlineAt });
    s.advance(STATUS_CACHE_MS);
    const backAt = s.iso();
    expect(await s.status.get()).toEqual({ server: 'online', checkedAt: backAt, since: backAt }); // one reply is enough
  });

  it('after an idle gap of more than two cache windows the old state is discarded: a miss reads unknown, a second miss offline', async () => {
    const s = scripted();
    await s.status.get(); // online
    s.results.push(false, false);
    s.advance(60 * 60 * 1000); // an hour with nobody asking
    expect(await s.status.get()).toEqual({ server: 'unknown', checkedAt: s.iso(), since: null });
    s.advance(STATUS_CACHE_MS); // a normal 20 s gap again: the count carries on
    expect((await s.status.get()).server).toBe('offline');
  });

  it('after an idle gap a reply is online again, with since = that check', async () => {
    const s = scripted();
    await s.status.get();
    s.advance(10 * STATUS_CACHE_MS);
    expect(await s.status.get()).toEqual({ server: 'online', checkedAt: s.iso(), since: s.iso() });
  });

  it('the idle reset is exact: a gap of exactly two cache windows still keeps online through one miss', async () => {
    const s = scripted();
    await s.status.get();
    s.results.push(false);
    s.advance(2 * STATUS_CACHE_MS);
    expect((await s.status.get()).server).toBe('online');
  });

  it('the idle reset logs no transition of its own', async () => {
    let t = 0;
    const lines: string[] = [];
    const results = [true, false];
    const st = new UpstreamStatus({ probe: async () => results.shift()!, now: () => t, log: (_l, event, f) => { lines.push(`${event}:${f?.from}>${f?.to}`); } });
    await st.get();
    t += 3600_000;
    await st.get();
    expect(lines).toEqual(['upstream_status:unknown>online']); // online -> (silent reset) -> unknown is not a transition
  });

  it('a miss between replies resets the count: miss, reply, miss stays online', async () => {
    const s = scripted();
    s.results.push(true, false, true, false);
    for (let i = 0; i < 4; i++) { expect((await s.status.get()).server).toBe('online'); s.advance(STATUS_CACHE_MS); }
  });

  it('the first result being a miss stays unknown (since null) until the second miss makes it offline', async () => {
    const s = scripted();
    s.results.push(false, false);
    expect(await s.status.get()).toEqual({ server: 'unknown', checkedAt: s.iso(), since: null });
    s.advance(STATUS_CACHE_MS);
    expect((await s.status.get()).server).toBe('offline');
  });

  it('a probe that throws counts as a miss and get() never rejects', async () => {
    let t = 0;
    const st = new UpstreamStatus({ probe: async () => { throw new Error('boom'); }, now: () => t });
    expect((await st.get()).server).toBe('unknown');
    t += STATUS_CACHE_MS;
    expect((await st.get()).server).toBe('offline');
  });

  it('honours the 20 s cache: no probe inside it, one at its edge', async () => {
    const s = scripted();
    await s.status.get();
    s.advance(STATUS_CACHE_MS - 1);
    await s.status.get();
    await s.status.get();
    expect(s.calls()).toBe(1);
    s.advance(1);
    await s.status.get();
    expect(s.calls()).toBe(2);
    expect(STATUS_CACHE_MS).toBe(20_000);
  });

  it('50 concurrent get() calls share ONE probe, and the cache then answers the next one', async () => {
    let release!: () => void;
    let calls = 0;
    const gate = new Promise<void>((r) => { release = r; });
    const st = new UpstreamStatus({ probe: async () => { calls++; await gate; return true; }, now: () => 0 });
    const all = Array.from({ length: 50 }, () => st.get());
    expect(calls).toBe(1);
    release();
    const bodies = await Promise.all(all);
    expect(calls).toBe(1);
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    await st.get();
    expect(calls).toBe(1);
  });

  it('after a shared probe settles, the next stale request starts a fresh one', async () => {
    let t = 0;
    let calls = 0;
    const st = new UpstreamStatus({ probe: async () => { calls++; return true; }, now: () => t });
    await Promise.all([st.get(), st.get()]);
    t += STATUS_CACHE_MS;
    await Promise.all([st.get(), st.get()]);
    expect(calls).toBe(2);
  });
});

// --- The HTTP route, on a real bridge ---

interface Got { status: number; headers: http.IncomingHttpHeaders; body: string }

function httpGet(port: number, urlPath: string): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: urlPath, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function pinnedBridge(acePort: number, env: Record<string, string | undefined> = {}) {
  const config = resolveBridgeConfig([], { BRIDGE_TARGET: `127.0.0.1:${acePort}`, ...env });
  config.wsPort = 0;
  const bridge = createBridgeServer(config, { log: () => {} });
  const port = await bridge.listen();
  cleanups.push(() => bridge.shutdown());
  return { config, port };
}

describe('GET /status and /relay/status on a pinned bridge', () => {
  it('answers 200 with the contract body and headers, and pings ACE once for both paths inside the cache window', async () => {
    const ace = await fakeAce((d) => d);
    const { port } = await pinnedBridge(ace.port);
    const a = await httpGet(port, '/status');
    expect(a.status).toBe(200);
    expect(a.headers['content-type']).toBe('application/json');
    expect(a.headers['cache-control']).toBe('no-store');
    expect(a.headers['access-control-allow-origin']).toBe('*');
    const body = JSON.parse(a.body);
    expect(Object.keys(body)).toEqual(['server', 'checkedAt', 'since']);
    expect(body.server).toBe('online');
    expect(new Date(body.checkedAt).toISOString()).toBe(body.checkedAt);
    expect(body.since).toBe(body.checkedAt);
    const b = await httpGet(port, '/relay/status');
    expect(b.status).toBe(200);
    expect(JSON.parse(b.body)).toEqual(body); // cached: same answer
    expect(ace.got.length).toBe(1);
    expect(ace.got[0].equals(buildStatusDatagram(null))).toBe(true); // BRIDGE_SPP unset: no header
  });

  it('with BRIDGE_SPP=1 the ping carries the SPP header', async () => {
    const ace = await fakeAce((d) => d);
    const { port } = await pinnedBridge(ace.port, { BRIDGE_SPP: '1', BRIDGE_TRUST_PROXY: '1', BRIDGE_CLIENT_IP_HEADER: 'x-real-ip', BRIDGE_METRICS_TOKEN: 'm'.repeat(40), BRIDGE_ROUTINES_DIR: 'none' });
    expect((await httpGet(port, '/relay/status')).status).toBe(200);
    expect(ace.got.length).toBe(1);
    expect(ace.got[0].readUInt16BE(0)).toBe(SPP_MAGIC);
    expect(ace.got[0].subarray(SPP_HEADER_SIZE).equals(buildStatusDatagram(null))).toBe(true);
  });

  it('a refused first probe reads unknown (one miss) with since null', async () => {
    const holder = dgram.createSocket('udp4');
    await new Promise<void>((r) => holder.bind(0, '127.0.0.1', () => r()));
    const dead = (holder.address() as AddressInfo).port;
    await new Promise<void>((r) => holder.close(() => r()));
    const { port } = await pinnedBridge(dead);
    const first = JSON.parse((await httpGet(port, '/status')).body);
    expect(first).toMatchObject({ server: 'unknown', since: null });
    expect(typeof first.checkedAt).toBe('string');
  });

  it('BRIDGE_STATUS_PROBE=off: both paths 404 and no datagram ever reaches ACE', async () => {
    const ace = await fakeAce((d) => d);
    const { config, port } = await pinnedBridge(ace.port, { BRIDGE_STATUS_PROBE: 'off' });
    expect(config.statusProbe).toBe(false);
    expect((await httpGet(port, '/status')).status).toBe(404);
    expect((await httpGet(port, '/relay/status')).status).toBe(404);
    await new Promise((r) => setTimeout(r, 100));
    expect(ace.got.length).toBe(0);
  });

  it('is a lazy probe: nothing is sent until a request asks', async () => {
    const ace = await fakeAce((d) => d);
    const { port } = await pinnedBridge(ace.port);
    await httpGet(port, '/healthz');
    await new Promise((r) => setTimeout(r, 150));
    expect(ace.got.length).toBe(0);
  });

  it('a handler with no status source (multi mode, or the switch off) answers 404 on both paths, and a status source answers only GET', async () => {
    const snap = (): BridgeSnapshot => ({ mode: 'multi', sessions: 0, perServer: [], serversList: null, uptimeSeconds: 1 });
    const serve = async (status: (() => Promise<unknown>) | null): Promise<number> => {
      const server = http.createServer(makeHttpHandler(new BridgeMetrics(), snap, { metricsToken: null, status }));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
      return (server.address() as AddressInfo).port;
    };
    const none = await serve(null);
    expect((await httpGet(none, '/status')).status).toBe(404);
    expect((await httpGet(none, '/relay/status')).status).toBe(404);
    const some = await serve(async () => ({ server: 'unknown', checkedAt: null, since: null }));
    expect(JSON.parse((await httpGet(some, '/status')).body)).toEqual({ server: 'unknown', checkedAt: null, since: null });
    expect((await httpGet(some, '/status/')).status).toBe(404); // exact paths only
    expect((await httpGet(some, '/relay/statuses')).status).toBe(404);
  });

  it('logs the switch once at startup: enabled, off, and a named warning for an unrecognised value (which reads as on)', async () => {
    const ace = await fakeAce((d) => d);
    const lines: Array<{ level: string; event: string; fields: Record<string, unknown> }> = [];
    const start = async (env: Record<string, string>) => {
      lines.length = 0;
      const config = resolveBridgeConfig([], { BRIDGE_TARGET: `127.0.0.1:${ace.port}`, ...env });
      config.wsPort = 0;
      const bridge = createBridgeServer(config, { log: (level, event, fields) => { lines.push({ level, event, fields: fields ?? {} }); } });
      cleanups.push(() => bridge.shutdown());
      await bridge.listen();
      return lines.filter((l) => l.event === 'status_probe');
    };
    expect(await start({})).toEqual([{ level: 'info', event: 'status_probe', fields: { enabled: true, mode: 'pinned' } }]);
    expect(await start({ BRIDGE_STATUS_PROBE: 'off' })).toEqual([{ level: 'info', event: 'status_probe', fields: { enabled: false, mode: 'pinned' } }]);
    const typo = await start({ BRIDGE_STATUS_PROBE: 'of' });
    expect(typo.length).toBe(1);
    expect(typo[0].level).toBe('warn');
    expect(typo[0].fields).toMatchObject({ enabled: true, unrecognised: 'of' });
  });

  it('the switch defaults on and reads off/0/false/no (any case) as off', () => {
    const base = { BRIDGE_TARGET: '127.0.0.1:9000' };
    expect(resolveBridgeConfig([], base).statusProbe).toBe(true);
    expect(resolveBridgeConfig([], { ...base, BRIDGE_STATUS_PROBE: 'on' }).statusProbe).toBe(true);
    expect(resolveBridgeConfig([], { ...base, BRIDGE_STATUS_PROBE: '' }).statusProbe).toBe(true);
    for (const v of ['off', 'OFF', ' off ', '0', 'false', 'no']) expect(resolveBridgeConfig([], { ...base, BRIDGE_STATUS_PROBE: v }).statusProbe, v).toBe(false);
    for (const v of [undefined, '', 'on', 'ON', '1', 'true', 'yes', 'off', ' no ']) expect(resolveBridgeConfig([], { ...base, BRIDGE_STATUS_PROBE: v }).statusProbeRaw, String(v)).toBeNull();
    for (const v of ['of', 'disabled', 'none']) expect(resolveBridgeConfig([], { ...base, BRIDGE_STATUS_PROBE: v }).statusProbeRaw, v).toBe(v);
  });
});
