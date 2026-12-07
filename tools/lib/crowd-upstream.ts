/**
 * crowd-upstream - the alt PC's rule for crowd spawning: a loopback bridge may forward to a LAN ACE, but only to one the operator named.
 *
 * Crowd spawning (crowd-spawn.ts) sends @createliveops / @teleloc / @delete to the server behind the page's bridge, and refuses unless the bridge host the page holds
 * is loopback (assertLocalCrowdTarget / assertLocalCrowdPage; no override). That judges the BRIDGE, not what the bridge forwards to: a loopback bridge pinned to a
 * remote ACE passes it. On the main PC the ACE and the bridge are both local, and nothing changes. On the alt PC (PERF_HOST=alt) the ACE is on the main PC across the
 * LAN, so the bridge's upstream is non-loopback by design, and the owner approved (2026-12-07) allowing exactly that:
 *
 *   the bridge is loopback to the browser (the existing check) AND its upstream is a PRIVATE-LAN IPv4 literal listed in PERF_CROWD_ALLOW_UPSTREAM.
 *
 * Everything else still refuses: a public address, a private one that is not listed, a hostname (never resolved), IPv6, a multi-server bridge (its target is chosen
 * per session by the page), and an upstream that cannot be determined. The upstream cannot be read from the page, so it is read from the bridge process itself:
 * the listener on the bridge's port (`ss -ltnp`), its command line and `BRIDGE_TARGET`, with the bridge's own precedence (resolveBridgeConfig: argv[1], then
 * BRIDGE_TARGET, then 127.0.0.1). A bridge this machine cannot inspect (one running on the Windows side) is therefore refused in alt mode, not trusted.
 * The allowance is logged every time it is used, with the reading it rested on.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { targetOfHost } from './account-lock.ts';
import { perfHostFrom } from './perf-host.ts';

export const CROWD_ALLOW_UPSTREAM_ENV = 'PERF_CROWD_ALLOW_UPSTREAM';

/** A dotted-quad IPv4 literal (no leading zeros, each part 0-255) in 10/8, 172.16/12 or 192.168/16. Nothing else: not loopback, link-local, CGNAT, a hostname or IPv6. */
export function isPrivateLanIPv4(s: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  const p = m.slice(1).map((x) => (x.length > 1 && x.startsWith('0') ? NaN : Number(x)));
  if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return p[0] === 10 || (p[0] === 172 && p[1]! >= 16 && p[1]! <= 31) || (p[0] === 192 && p[1] === 168);
}

/**
 * `PERF_CROWD_ALLOW_UPSTREAM`: a comma list of private-LAN IPv4 literals. Unset or empty is the empty list (nothing allowed). ANY entry that is not a private-LAN
 * IPv4 literal (a public address, a hostname, a CIDR range, a wildcard) throws: a half-valid list must not quietly allow the valid half while the operator believes
 * the rest applies.
 */
export function parseUpstreamAllowlist(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const e = part.trim();
    if (!isPrivateLanIPv4(e)) throw new Error(`${CROWD_ALLOW_UPSTREAM_ENV} entry ${JSON.stringify(e)} is not a private-LAN IPv4 address (10.x.x.x, 172.16-31.x.x or 192.168.x.x, one literal per entry; no hostnames, ranges or public addresses)`);
    out.push(e);
  }
  return out;
}

export interface BridgeUpstream {
  /** The host the bridge forwards to; null when the bridge is multi-server (the page picks the target per session). */
  host: string | null;
  /** Where the reading came from, for the log. */
  source: string;
}

/**
 * The upstream a bridge started with `argv` (the arguments after its script: `[wsPort, aceHost, authPort, worldPort]`) and `env` forwards to. This mirrors
 * resolveBridgeConfig (services/ws-tcp-bridge/src/bridgeUtil.ts:381-385): pinned when an operator gave argv[1] or a parseable BRIDGE_TARGET, else multi-server when
 * BRIDGE_MODE=multi, else the 127.0.0.1 default. tests/verify-perf-lab-altpc.ts checks this against the real resolver.
 */
export function upstreamFromBridgeArgs(argv: readonly string[], env: Record<string, string | undefined>): BridgeUpstream {
  const t = env.BRIDGE_TARGET ? /^\s*([^\s:]+):(\d{1,5})\s*$/.exec(env.BRIDGE_TARGET) : null;
  const envHost = t && Number(t[2]) >= 1 && Number(t[2]) <= 65534 ? t[1]! : null;
  if (env.BRIDGE_TARGET && !envHost) return { host: null, source: `BRIDGE_TARGET ${JSON.stringify(env.BRIDGE_TARGET)} is not host:port` };
  const pinnedByOperator = argv[1] !== undefined || envHost !== null;
  if (!pinnedByOperator && env.BRIDGE_MODE === 'multi') return { host: null, source: 'BRIDGE_MODE=multi (the page picks the server per session)' };
  if (argv[1]) return { host: argv[1], source: `argv[1] ${argv[1]}` };
  if (envHost) return { host: envHost, source: `BRIDGE_TARGET ${env.BRIDGE_TARGET}` };
  return { host: '127.0.0.1', source: 'the 127.0.0.1 default (no argv[1], no BRIDGE_TARGET)' };
}

/** The pid of the process listening on `port`, from `ss -ltnpH` output (`users:(("node",pid=1234,fd=20))`); null when no row names one. */
export function listenerPidOf(ssOutput: string, port: number): number | null {
  for (const line of ssOutput.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== 'LISTEN') continue;
    if (!new RegExp(`:${port}$`).test(cols[3] ?? '')) continue;
    const m = /pid=(\d+)/.exec(line);
    if (m) return Number(m[1]);
  }
  return null;
}

/** The arguments after the bridge script in a process command line (the element ending bridge.ts / .js / .mjs / .cjs); null when the process is not running one. */
export function bridgeScriptArgs(cmdline: readonly string[]): string[] | null {
  const i = cmdline.findIndex((a) => /(^|[\\/])bridge\.(ts|js|mjs|cjs)$/.test(a));
  return i < 0 ? null : cmdline.slice(i + 1);
}

/** What discovery needs from the machine (a test passes fakes). All three read the LOCAL machine only. */
export interface UpstreamProbe {
  /** `ss -ltnpH "sport = :<port>"` stdout, or null when ss could not run. */
  ss(port: number): string | null;
  /** /proc/<pid>/cmdline split on NUL, or null when unreadable. */
  cmdline(pid: number): string[] | null;
  /** /proc/<pid>/environ as a map, or null when unreadable. */
  environ(pid: number): Record<string, string> | null;
}
export const realUpstreamProbe: UpstreamProbe = {
  ss(port) {
    const r = spawnSync('ss', ['-ltnpH', `sport = :${port}`], { encoding: 'utf8', timeout: 5000 });
    return r.status === 0 ? r.stdout : null;
  },
  cmdline(pid) {
    try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter((x) => x !== ''); } catch { return null; }
  },
  environ(pid) {
    try {
      const env: Record<string, string> = {};
      for (const kv of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) { const i = kv.indexOf('='); if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1); }
      return env;
    } catch { return null; }
  },
};

/** Why the bridge on `port` could not be inspected, as the upstream's `source` with host null. */
function unreadable(why: string): BridgeUpstream { return { host: null, source: why }; }

/** The upstream of the bridge listening on `bridgeUrl`'s port on THIS machine, read from its process; host null (with the reason in `source`) when it cannot be determined. */
export function discoverBridgeUpstream(bridgeUrl: string, probe: UpstreamProbe = realUpstreamProbe): BridgeUpstream {
  let port: number;
  try { const u = new URL(bridgeUrl); port = Number(u.port || (u.protocol === 'wss:' ? 443 : 80)); } catch { return unreadable(`the bridge URL ${JSON.stringify(bridgeUrl)} is not parseable`); }
  const ss = probe.ss(port);
  if (ss === null) return unreadable('ss could not run, so the bridge listener cannot be found');
  const pid = listenerPidOf(ss, port);
  if (pid === null) return unreadable(`no process on this machine listens on port ${port} (a bridge running on the Windows side cannot be inspected from WSL)`);
  const cmd = probe.cmdline(pid);
  if (!cmd) return unreadable(`the command line of pid ${pid} is unreadable`);
  const args = bridgeScriptArgs(cmd);
  if (!args) return unreadable(`pid ${pid} on port ${port} is not a ws-tcp-bridge process (${cmd.join(' ').slice(0, 80)})`);
  const env = probe.environ(pid);
  if (!env) return unreadable(`the environment of pid ${pid} is unreadable`);
  const u = upstreamFromBridgeArgs(args, env);
  return { host: u.host, source: `pid ${pid}: ${u.source}` };
}

export type UpstreamVerdict = { ok: true; how: 'loopback' | 'allowlisted'; detail: string } | { ok: false; reason: string };

/** Judge a discovered upstream against the allowlist. Pure. A loopback upstream is the alt PC's own ACE; a listed private-LAN literal is the owner-approved allowance; all else refuses. */
export function judgeUpstream(up: BridgeUpstream, allow: readonly string[]): UpstreamVerdict {
  if (up.host === null) return { ok: false, reason: `the bridge's upstream cannot be determined (${up.source})` };
  if (targetOfHost(up.host) === 'local') return { ok: true, how: 'loopback', detail: `${up.host} (loopback; ${up.source})` };
  if (isPrivateLanIPv4(up.host)) {
    if (allow.includes(up.host)) return { ok: true, how: 'allowlisted', detail: `${up.host} (listed in ${CROWD_ALLOW_UPSTREAM_ENV}; ${up.source})` };
    return { ok: false, reason: `the bridge's upstream ${up.host} is a private-LAN address that ${CROWD_ALLOW_UPSTREAM_ENV} does not list (${up.source})` };
  }
  return { ok: false, reason: `the bridge's upstream ${JSON.stringify(up.host)} is neither loopback nor a private-LAN IPv4 literal (${up.source}); names are never resolved` };
}

export interface CrowdUpstreamOpts {
  env?: NodeJS.ProcessEnv;
  probe?: UpstreamProbe;
  log?: (line: string) => void;
}

/**
 * The alt PC's upstream gate. A no-op unless PERF_HOST=alt (the main PC is judged by the bridge host alone, as before). In alt mode it returns a refusal message (the
 * caller wraps it in CrowdTargetError) unless the bridge's upstream is loopback or on the allowlist, and logs the allowance each time it is used. `bridgeUrl` is the
 * bridge the browser connects to (the page-held bridgeUrl, or the URL's bridge= parameter), already judged loopback by the caller.
 */
export function crowdUpstreamError(bridgeUrl: string | null, opts: CrowdUpstreamOpts = {}): string | null {
  const env = opts.env ?? process.env;
  if (perfHostFrom(env) !== 'alt') return null;
  if (!bridgeUrl) return 'alt mode: the bridge URL is unknown, so its upstream cannot be checked';
  let allow: string[];
  try { allow = parseUpstreamAllowlist(env[CROWD_ALLOW_UPSTREAM_ENV]); } catch (e) { return (e as Error).message; }
  const v = judgeUpstream(discoverBridgeUpstream(bridgeUrl, opts.probe), allow);
  if (!v.ok) return `${v.reason}; alt-PC crowd spawning needs a loopback bridge whose upstream is loopback or a private-LAN IPv4 named in ${CROWD_ALLOW_UPSTREAM_ENV}`;
  (opts.log ?? ((l: string) => { console.error(l); }))(`[crowd-upstream] ${v.how === 'allowlisted' ? 'LAN allowance used' : 'loopback upstream'}: bridge ${bridgeUrl} forwards to ${v.detail}`);
  return null;
}
