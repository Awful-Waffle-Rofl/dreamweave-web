/**
 * Is the pinned game server answering? GET /status and GET /relay/status
 * (metrics.ts) report it to the front door's status pill. Design:
 * dw-web-server-status-design.md (2026-12-04), "Relay side".
 *
 * The probe is ACE's own silent launcher ping: a LoginRequest with auth type
 * 1 (no password block) from the account "acservertracker:jj9h26hcsggc"
 * and the version literal "1802". ACE answers ConnectRequest +
 * CharacterError ServerCrash1 and ends the session as
 * PongSentClosingConnection, the one end reason it does not log at info
 * (AuthenticationHandler.cs AccountSelectCallback, Session.cs). Any datagram
 * back from the server counts as online; the reply is never parsed.
 *
 * Cost control: lazy (only an HTTP request starts a probe, never a timer),
 * one UDP socket and one datagram per probe, a 20 s cache, and concurrent
 * requests share one in-flight probe, so N open tabs cost at most one ping
 * per 20 s. A server that trusts the bridge (SPP) drops datagrams without
 * the header, so the probe carries one whose client and proxy address are
 * the relay's own address toward the server (the local address of a socket
 * connect()ed to it).
 *
 * States: unknown until the first result; online; offline only after
 * MISSES_TO_OFFLINE misses in a row (one dropped datagram must not flip the
 * pill). A relay restart reads as unknown, not offline, and so does a state
 * older than two cache windows: after an idle gap the first result starts over.
 */
import * as dgram from 'dgram';
import type { Logger } from './log.js';
import { NET_AUTH_ACCOUNT, buildProbeLoginRequest } from './loginProbe.js';
import { encodeSppHeader } from './spp.js';

/** ACE's launcher ping account (AuthenticationHandler.cs): answered with ServerCrash1, no account lookup result needed. */
export const TRACKER_ACCOUNT = 'acservertracker:jj9h26hcsggc';
/** The login version ACE accepts (AuthenticationHandler.cs checks "1802" before the ping branch). */
export const TRACKER_VERSION = '1802';

export const STATUS_PROBE_DEADLINE_MS = 3_000;
export const STATUS_CACHE_MS = 20_000;
export const MISSES_TO_OFFLINE = 2;

export type UpstreamState = 'online' | 'offline' | 'unknown';

/** The GET /status body (the wire contract shared with the front door's poller). */
export interface StatusBody {
  server: UpstreamState;
  /** When the last probe finished, ISO; null before the first. */
  checkedAt: string | null;
  /** When the current state began, ISO; null while unknown. */
  since: string | null;
}

/** One probe; true when the server answered. Never rejects. */
export type StatusProbe = () => Promise<boolean>;

/** The datagram the probe sends: the tracker LoginRequest, behind the SPP header when the server trusts the bridge. */
export function buildStatusDatagram(spp: { address: string; port: number } | null): Buffer {
  const login = buildProbeLoginRequest(TRACKER_VERSION, TRACKER_ACCOUNT, NET_AUTH_ACCOUNT);
  return spp ? Buffer.concat([encodeSppHeader({ address: spp.address, port: 0 }, spp), login]) : login;
}

export interface UdpStatusProbeOptions {
  host: string;
  port: number;
  /** The server trusts the bridge (BRIDGE_SPP=1): prepend the SPP header. */
  spp: boolean;
  deadlineMs?: number;
  /** Test seam: where the datagram goes (default `dgram.createSocket('udp4')`). */
  createSocket?: () => dgram.Socket;
}

/**
 * One UDP socket per probe, one send, closed on the first reply, the deadline
 * or any error. connect() makes the kernel drop datagrams from anyone but the
 * target and report ECONNREFUSED as a socket error (a miss, without waiting
 * out the deadline). ACE answers a login from the socket it received it on
 * (NetworkSession.cs SendPacketRaw: connectionC2S until the client has used
 * the +1 port), which is the one connect() filters on.
 */
export function udpStatusProbe(opts: UdpStatusProbeOptions): StatusProbe {
  const createSocket = opts.createSocket ?? (() => dgram.createSocket('udp4'));
  const deadlineMs = opts.deadlineMs ?? STATUS_PROBE_DEADLINE_MS;
  return () => new Promise<boolean>((resolve) => {
    let sock: dgram.Socket;
    try { sock = createSocket(); } catch { resolve(false); return; }
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.close(); } catch { /* already closed */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), deadlineMs);
    timer.unref?.();
    sock.on('error', () => finish(false));
    sock.on('message', () => finish(true));
    try {
      sock.connect(opts.port, opts.host, () => {
        if (done) return;
        try {
          const self = sock.address();
          const datagram = buildStatusDatagram(opts.spp ? { address: self.address, port: self.port } : null);
          sock.send(datagram, (err) => { if (err) finish(false); });
        } catch {
          finish(false);
        }
      });
    } catch {
      finish(false);
    }
  });
}

export interface UpstreamStatusOptions {
  probe: StatusProbe;
  now?: () => number;
  cacheMs?: number;
  missesToOffline?: number;
  log?: Logger;
}

/** The cached, shared view of the server's state. `get()` is the only thing that ever probes. */
export class UpstreamStatus {
  private state: UpstreamState = 'unknown';
  private since: number | null = null;
  private checkedAt: number | null = null;
  private misses = 0;
  private inflight: Promise<StatusBody> | null = null;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly missesToOffline: number;
  private readonly log: Logger;

  constructor(private readonly opts: UpstreamStatusOptions) {
    this.now = opts.now ?? Date.now;
    this.cacheMs = opts.cacheMs ?? STATUS_CACHE_MS;
    this.missesToOffline = opts.missesToOffline ?? MISSES_TO_OFFLINE;
    this.log = opts.log ?? (() => {});
  }

  /** The cached answer while it is fresh; otherwise one probe, shared by every caller waiting on it. Never rejects. */
  get(): Promise<StatusBody> {
    if (this.inflight) return this.inflight;
    if (this.checkedAt !== null && this.now() - this.checkedAt < this.cacheMs) return Promise.resolve(this.body());
    const p = this.run().finally(() => { if (this.inflight === p) this.inflight = null; });
    this.inflight = p;
    return p;
  }

  private async run(): Promise<StatusBody> {
    let ok = false;
    try { ok = await this.opts.probe(); } catch { ok = false; }
    const t = this.now();
    // After a long idle gap (nobody asked for more than two cache windows) the old state says nothing about now:
    // start over, so one miss reads unknown instead of keeping a stale online. Before the transition check,
    // so the reset itself logs nothing.
    if (this.checkedAt !== null && t - this.checkedAt > 2 * this.cacheMs) {
      this.state = 'unknown';
      this.misses = 0;
      this.since = null;
    }
    this.checkedAt = t;
    const before = this.state;
    if (ok) {
      this.misses = 0;
      this.state = 'online';
    } else {
      this.misses++;
      if (this.misses >= this.missesToOffline) this.state = 'offline';
    }
    if (this.state !== before) {
      this.since = t;
      this.log('info', 'upstream_status', { from: before, to: this.state });
    }
    return this.body();
  }

  private body(): StatusBody {
    return {
      server: this.state,
      checkedAt: this.checkedAt === null ? null : new Date(this.checkedAt).toISOString(),
      since: this.state === 'unknown' || this.since === null ? null : new Date(this.since).toISOString(),
    };
  }
}
