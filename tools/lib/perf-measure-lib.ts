/**
 * perf-measure-lib - shared guards and a pure helper for the Phase 0 measurement tools
 * (perf-login-hitch, perf-material-census, perf-park, perf-profile-full).
 *
 * - refuseAttach: these tools launch their own muted Chromium; the CDP attach path
 *   (tools/lib/game-session.ts openSession) does not add --mute-audio, so attach is refused.
 * - assertLocalTarget: the page URL host and its bridge= value must be loopback, so a measurement
 *   tool (which sends admin commands) can never be pointed at a hosted or live environment by an
 *   AC_URL / AC_BASE / AC_BRIDGE environment override. AC_ALLOW_REMOTE=1 overrides.
 * - tagLongFrame: pairs each long frame with the portal-space state before and after it.
 * - isTunnelVisible / PORTAL_RECORDER_JS: the one tunnel-visible predicate and the one per-rAF
 *   state recorder (perf-login-hitch and hitch-probe both use them).
 * - tunnelCadence: frame cadence while the tunnel is visible, from main-thread rAF ticks and, when
 *   the page exposes it, from window.__ac.portalTunnel.frames (a later phase moves the tunnel to a worker).
 * - perFrameDeltas: per-animation-frame counter deltas (perf-chat-layout).
 */

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Exit non-zero when --attach or AC_ATTACH is present (unmuted CDP path). */
export function refuseAttach(tool: string, argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): void {
  if (argv.includes('--attach') || env.AC_ATTACH) {
    console.error(`[${tool}] --attach / AC_ATTACH is not supported: an attached Chrome is not launched with --mute-audio. This tool launches its own muted Chromium.`);
    process.exit(1);
  }
}

/** Returns an error message when the URL or its bridge= value is not loopback, else null. Pure. */
export function localTargetError(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return `unparseable URL: ${url.replace(/password=[^&]*/, 'password=...')}`; }
  if (!LOOPBACK.has(u.hostname)) return `page host ${u.hostname} is not localhost / 127.0.0.1 / [::1]`;
  const bridge = u.searchParams.get('bridge');
  if (bridge) {
    let b: URL;
    try { b = new URL(bridge); } catch { return `unparseable bridge= value: ${bridge}`; }
    if (!LOOPBACK.has(b.hostname)) return `bridge host ${b.hostname} is not localhost / 127.0.0.1 / [::1]`;
  }
  return null;
}

/** Exit 2 unless the target is local (override: AC_ALLOW_REMOTE=1). Call before any navigation. */
export function assertLocalTarget(tool: string, url: string, env: NodeJS.ProcessEnv = process.env): void {
  const err = localTargetError(url);
  if (err && env.AC_ALLOW_REMOTE !== '1') {
    console.error(`[${tool}] refusing non-local target: ${err}. These tools send admin commands; set AC_ALLOW_REMOTE=1 only if you mean it.`);
    process.exit(2);
  }
}

export interface StateRecord { t: number; tunnel: boolean }
export type TunnelTransition = 'in' | 'out' | 'inside' | 'none';
export interface FrameTag { before: boolean; after: boolean; tunnel: boolean; transition: TunnelTransition }

/**
 * Tag a long frame [start, end] (page ms) with the portal-space state BEFORE it and AFTER it.
 * `records` are per-rAF-tick samples sorted by t; the record at tick t_k holds the state after the
 * work of the frame that ended at t_k. before = last record with t <= start; after = first record
 * with t >= end (the last record when none is later). A frame is tunnel when before || after.
 * With no earlier record, `before` is false.
 */
export function tagLongFrame(records: StateRecord[], start: number, end: number): FrameTag {
  let before = false;
  for (let i = records.length - 1; i >= 0; i--) if (records[i].t <= start) { before = records[i].tunnel; break; }
  const next = records.find((r) => r.t >= end) ?? records[records.length - 1];
  const after = !!next && next.tunnel;
  const transition: TunnelTransition = before && after ? 'inside' : after ? 'in' : before ? 'out' : 'none';
  return { before, after, tunnel: before || after, transition };
}

/**
 * The tunnel-visible predicate, shared by every tool that tags frames. A frame is tunnel-visible when
 * the teleport animation state is anything but Off (TeleportAnimState in
 * packages/renderer/src/effects/PortalSpaceModel.ts: 1 WorldFadeOut, 2 TunnelFadeIn, 3 Tunnel,
 * 4 TunnelContinue, 5 TunnelFadeOut, 6 WorldFadeIn), OR the portal-space cover is up
 * (gameUI.portalSpaceCovering), OR the world draw is hidden under it (gameUI.worldHiddenByPortalSpace).
 * An unknown state (null: the page had not exposed gameUI yet) is not tunnel.
 */
export function isTunnelVisible(f: { st: unknown; cover: boolean | null; hid: boolean | null }): boolean {
  return (f.st !== null && f.st !== undefined && f.st !== 0 && f.st !== 'off' && f.st !== 'Off') || f.cover === true || f.hid === true;
}

/** A per-rAF record as the page recorder writes it (window.__fr). `phase` is window.__phase when a tool sets one. */
export interface RafRecord { t: number; d: number; st: unknown; cover: boolean | null; hid: boolean | null; phase?: string }

/**
 * Page script: records one RafRecord per animation frame into window.__fr (the record at tick t holds
 * the state AFTER that frame's work). Install it before the page loads (addInitScript) or on a running
 * page (evaluate). Idempotent. Clock = performance.now(), the same clock as Long Animation Frames.
 */
export const PORTAL_RECORDER_JS = `(() => {
  if (window.__frRec) return; window.__frRec = true; window.__fr = window.__fr || [];
  let last = -1;
  requestAnimationFrame(function tick(t) {
    const ui = window.__ac && window.__ac.gameUI;
    if (last >= 0) window.__fr.push({ t, d: t - last, st: ui ? ui.portalSpaceState : null, cover: ui ? !!ui.portalSpaceCovering : null, hid: ui ? !!ui.worldHiddenByPortalSpace : null, phase: window.__phase });
    last = t; requestAnimationFrame(tick);
  });
})()`;

/** Page expression: window.__ac.portalTunnel.frames copied to plain objects, or null when the page does not expose it. */
export const PORTAL_TUNNEL_FRAMES_JS = `(() => { const p = window.__ac && window.__ac.portalTunnel; return p && Array.isArray(p.frames) ? p.frames.map((f) => ({ t: f.t, source: f.source })) : null; })()`;

/** One tunnel frame as the worker/main tunnel renderer reports it: t in main-clock ms (performance.now()). */
export interface TunnelFrame { t: number; source: 'worker' | 'main' }

/** Validate the page's portalTunnel.frames payload; null when absent or not an array. Malformed entries are dropped. */
export function normalizeTunnelFrames(raw: unknown): TunnelFrame[] | null {
  if (!Array.isArray(raw)) return null;
  const out: TunnelFrame[] = [];
  for (const f of raw) {
    const r = f as { t?: unknown; source?: unknown } | null;
    if (r && typeof r.t === 'number' && Number.isFinite(r.t) && (r.source === 'worker' || r.source === 'main')) out.push({ t: r.t, source: r.source });
  }
  return out;
}

export interface TunnelCadence {
  /** Frames inside tunnel-visible spans. */
  frames: number;
  maxGapMs: number;
  gapsOver50: number;
  gapsOver100: number;
  /** Nearest-rank 95th percentile of the gaps (0 with no gap). */
  p95GapMs: number;
  /** 'main-raf' (main-thread rAF ticks), or 'portalTunnel:worker' / 'portalTunnel:main' / 'portalTunnel:mixed' (window.__ac.portalTunnel.frames). */
  source: string;
  /** Number of separate tunnel-visible spans (one per teleport). */
  spans: number;
}

/**
 * Tunnel-visible spans: maximal runs of consecutive per-rAF records whose `tunnel` flag is true. A
 * span is [t of the run's first tunnel record, t of its last tunnel record]. The frame that ENDED
 * with the tunnel appearing is the span's first record, so the gap leading INTO it (the "in" frame)
 * is not counted as a tunnel gap; tagLongFrame reports it as transition 'in'.
 */
export function tunnelSpans(records: StateRecord[]): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let open: { start: number; end: number } | null = null;
  for (const r of records) {
    if (r.tunnel) { if (open) open.end = r.t; else { open = { start: r.t, end: r.t }; spans.push(open); } } else open = null;
  }
  return spans;
}

function cadenceOf(spans: Array<{ times: number[] }>, source: string): TunnelCadence {
  const gaps: number[] = [];
  let frames = 0;
  for (const s of spans) {
    frames += s.times.length;
    for (let i = 1; i < s.times.length; i++) gaps.push(s.times[i] - s.times[i - 1]);
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)] : 0;
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return {
    frames, maxGapMs: r1(sorted.length ? sorted[sorted.length - 1] : 0), gapsOver50: gaps.filter((g) => g > 50).length,
    gapsOver100: gaps.filter((g) => g > 100).length, p95GapMs: r1(p95), source, spans: spans.length,
  };
}

/**
 * Frame cadence while the tunnel is visible.
 *  - main: the main-thread rAF ticks whose record is tunnel-visible (tunnelSpans); gaps are between
 *    consecutive ticks of one span only, never across two spans.
 *  - portalTunnel (null unless `frames` is given): the timestamps the tunnel renderer reports, kept when
 *    inside a tunnel-visible span of the SAME records (so the window is defined by the main-thread
 *    state recorder, the renderer's own timestamps only fill it). Gaps as above. With the tunnel on a
 *    worker, main-thread gaps can stay long (main is busy) while these stay short, or the reverse.
 * Thresholds are strictly greater than 50 / 100 ms.
 */
export function tunnelCadence(records: StateRecord[], frames?: TunnelFrame[] | null): { main: TunnelCadence; portalTunnel: TunnelCadence | null } {
  const spans = tunnelSpans(records);
  const sortedRecs = [...records].sort((a, b) => a.t - b.t);
  const main = cadenceOf(spans.map((s) => ({ times: sortedRecs.filter((r) => r.tunnel && r.t >= s.start && r.t <= s.end).map((r) => r.t) })), 'main-raf');
  if (!frames) return { main, portalTunnel: null };
  const fs = [...frames].sort((a, b) => a.t - b.t);
  const inSpans = spans.map((s) => fs.filter((f) => f.t >= s.start && f.t <= s.end));
  const kinds = new Set(inSpans.flat().map((f) => f.source));
  const source = kinds.size === 0 ? 'portalTunnel:none' : kinds.size === 1 ? `portalTunnel:${[...kinds][0]}` : 'portalTunnel:mixed';
  return { main, portalTunnel: cadenceOf(inSpans.map((a) => ({ times: a.map((f) => f.t) })), source) };
}

/** One CDP sample taken right after an animation frame: the page's rAF counter and the cumulative counters. */
export interface CounterSample { frame: number; layout: number; style: number }
export interface PerFrameDeltas { samples: number; frames: number; layoutTotal: number; styleTotal: number; layoutMaxPerFrame: number; styleMaxPerFrame: number; layoutMeanPerFrame: number; styleMeanPerFrame: number; maxFramesSpanned: number }

/**
 * Per-animation-frame deltas of cumulative counters. Consecutive samples are normally one frame apart;
 * when a CDP round trip skipped frames (frame counter jumped by k), that interval's delta is spread over
 * its k frames, so max-per-frame is delta/k for the worst interval and mean = total delta / total frames.
 * Samples whose frame counter did not advance are ignored. maxFramesSpanned shows how often that happened.
 */
export function perFrameDeltas(samples: CounterSample[]): PerFrameDeltas {
  let frames = 0, layoutTotal = 0, styleTotal = 0, lMax = 0, sMax = 0, used = 0, span = 0;
  for (let i = 1; i < samples.length; i++) {
    const k = samples[i].frame - samples[i - 1].frame;
    if (k <= 0) continue;
    const dl = samples[i].layout - samples[i - 1].layout, ds = samples[i].style - samples[i - 1].style;
    frames += k; layoutTotal += dl; styleTotal += ds; used++; span = Math.max(span, k);
    lMax = Math.max(lMax, dl / k); sMax = Math.max(sMax, ds / k);
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return { samples: used, frames, layoutTotal, styleTotal, layoutMaxPerFrame: r2(lMax), styleMaxPerFrame: r2(sMax),
    layoutMeanPerFrame: r2(frames ? layoutTotal / frames : 0), styleMeanPerFrame: r2(frames ? styleTotal / frames : 0), maxFramesSpanned: span };
}
