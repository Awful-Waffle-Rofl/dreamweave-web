/**
 * The archive.org source: ONE full GET of the zip (the `/cors/` endpoint ignores Range), read as a stream.
 *
 * What the owner ruled (2026-12-05), and what this file enforces:
 * - No byte at or past `limit` (MEGA_ARCHIVE.forbiddenFromOffset, the start of acclient.exe) is ever copied into a
 *   buffer that is written, hashed or kept. A chunk that crosses `limit` is cut there before anything looks at it, and the
 *   body is cancelled at once. (Some bytes past it can physically arrive in the browser's network buffers before the
 *   cancel lands; this code never reads them.)
 * - The stream is cancelled as soon as every range still needed has been written, so a run that only misses the
 *   first entry stops at the end of that entry.
 *
 * It does not know about MegaDownload: the entries it fills are `StreamWork`s (an adapter over a Work), which hand
 * back finished ranges through `commit`. Ranges line up at dataStart + i * rangeSize, the same cut as the mega
 * source, so the spool, state.json and resume are shared by both sources.
 */
import type { ArchiveEntryPin } from './pins.js';
import type { FetchFn } from './megaApi.js';
import { FatalDownloadError, MirrorError, isFolderTargetError, isStorageWriteError } from './errors.js';
import { checkLocalHeaderAgainstPin, localHeaderLength, parseLocalHeader, LOCAL_HEADER_FIXED } from './zipLocalHeader.js';
import { AbortedError, StallWatch, boundedSettle, untilAborted, type PauseGate, type RateLimiter } from './throttle.js';

/** One entry the stream may fill. Supplied in archive order (ascending localOffset). */
export interface StreamWork {
  pin: ArchiveEntryPin;
  rangeSize: number;
  /** Absolute offset of the entry's compressed data when already known (a resume record), else null. */
  dataStart(): number | null;
  /** The header was read and checked: remember where the data starts (and persist it). */
  setDataStart(offset: number): Promise<void> | void;
  isDone(index: number): boolean;
  /** Ranges not yet written to the spool. */
  remaining(): number;
  /** Bytes of a not-yet-committed range received so far (signed: a failed attempt takes them back). */
  addInflight(n: number): void;
  /** Write range `index` (its `bytes` are the whole range) into the spool, flush it and record it. Releases its in-flight bytes. */
  commit(index: number, bytes: Uint8Array): Promise<void>;
}

export interface StreamOptions {
  fetch: FetchFn;
  url: string;
  /** The pinned size of the whole zip: a Content-Length that differs is refused. */
  size: number;
  /** First archive byte never to read (MEGA_ARCHIVE.forbiddenFromOffset). */
  limit: number;
  works: readonly StreamWork[];
  signal: AbortSignal;
  gate: PauseGate;
  limiter: RateLimiter;
  /** Abort the attempt when no body bytes arrive for this long (not counted while paused). */
  stallMs: number;
  /** How long a cancel of the body may take before we stop waiting for it. */
  cleanupMs: number;
  /** Every body chunk's size as it arrives (all of it, including bytes dropped or cut). */
  onNetworkBytes(n: number): void;
  /** Archive offset of the next byte to read (0 at the start of an attempt). */
  onOffset?(offset: number): void;
  /** Test seam: called once per body chunk with the number of bytes the code actually looked at (<= the chunk, cut at `limit`). */
  onConsumed?(bytes: number): void;
}

/** What `fetch` gets: no Range (the endpoint would ignore it), nothing cached, no cookies, no referrer. */
export const ARCHIVE_FETCH_INIT = { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' } as const satisfies RequestInit;

interface RangeBuf { index: number; buf: Uint8Array; filled: number }
interface EntryState {
  w: StreamWork;
  hdr: Uint8Array;
  hdrFilled: number;
  dataStart: number | null;
  range: RangeBuf | null;
  passed: boolean;
}

const archiveName = 'archive.org';

/** Read the zip once from byte 0 and fill every range the works still need. Resolves when none is missing. */
export async function streamArchiveOnce(o: StreamOptions): Promise<void> {
  const satisfied = (): boolean => o.works.every((w) => w.remaining() === 0);
  if (satisfied()) return;
  const states: EntryState[] = o.works.map((w) => ({ w, hdr: new Uint8Array(LOCAL_HEADER_FIXED), hdrFilled: 0, dataStart: null, range: null, passed: false }));
  const attemptCtl = new AbortController();
  const onOuter = () => attemptCtl.abort();
  o.signal.addEventListener('abort', onOuter, { once: true });
  if (o.signal.aborted) attemptCtl.abort();
  let stalled = false;
  const watch = new StallWatch(o.gate, o.stallMs, () => { stalled = true; attemptCtl.abort(); });
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let current = 0;
  try {
    watch.start();
    o.onOffset?.(0);
    const res = await untilAborted(o.fetch(o.url, { ...ARCHIVE_FETCH_INIT, signal: attemptCtl.signal }), attemptCtl.signal, (late) => { void late.body?.cancel().catch(() => {}); });
    if (res.status !== 200 || !res.body) {
      if (res.body) await boundedSettle(res.body.cancel(), o.cleanupMs);
      // 5xx and 429 are worth another attempt; anything else (a 206 we never asked for, 403, 404) will not change.
      if (res.status >= 500 || res.status === 429 || (res.status === 200 && !res.body)) throw new Error(`${archiveName} answered HTTP ${res.status}`);
      throw new MirrorError(`${archiveName} answered HTTP ${res.status} instead of sending the file, so the download from it cannot continue.`);
    }
    const len = res.headers.get('content-length');
    if (len !== null && Number(len) !== o.size) {
      await boundedSettle(res.body.cancel(), o.cleanupMs);
      throw new MirrorError(`The file on ${archiveName} is ${len} bytes, expected ${o.size}: it has changed, so DreamWeave will not use it.`);
    }
    reader = res.body.getReader();
    let pos = 0;
    let capped = false;
    for (;;) {
      await o.gate.wait(o.signal);
      // Raced against the attempt: a body that ignores the abort must not outlive the stall watchdog or a cancel.
      const { done, value } = await untilAborted(reader.read(), attemptCtl.signal);
      if (done) break;
      watch.hold();
      o.onNetworkBytes(value.length);
      // THE HARD CAP: nothing at or past `limit` is looked at. Cut the chunk here, before any code below can see the rest.
      const start = pos;
      let chunk = value;
      if (start + chunk.length >= o.limit) {
        chunk = chunk.subarray(0, Math.max(0, o.limit - start));
        capped = true;
      }
      pos = start + chunk.length;
      o.onConsumed?.(chunk.length);
      await consume(chunk, start);
      o.onOffset?.(pos);
      await o.limiter.take(value.length, o.signal);
      watch.release();
      if (satisfied() || capped) break;
    }
    if (!satisfied()) {
      if (capped) throw new MirrorError(`The file on ${archiveName} ends its game data before every part of the download was found. It has changed, so DreamWeave will not use it.`);
      throw new Error(`${archiveName} closed the connection early`);
    }
  } catch (e) {
    if (o.signal.aborted) throw new AbortedError();
    if (stalled) throw new Error(`no data from ${archiveName} for ${Math.round(o.stallMs / 1000)} s`);
    throw e;
  } finally {
    watch.stop();
    o.signal.removeEventListener('abort', onOuter);
    // A range that did not fill: its bytes were never written, so they are not "in flight" any more.
    for (const s of states) if (s.range) { s.w.addInflight(-s.range.filled); s.range = null; }
    // Bounded: cancelling a body whose source never answers can wait forever.
    if (reader) await boundedSettle(reader.cancel(), o.cleanupMs);
    attemptCtl.abort();
  }

  /** Route `chunk` (archive bytes starting at `start`, already cut at the limit) to headers, ranges, or nowhere. */
  async function consume(chunk: Uint8Array, start: number): Promise<void> {
    let off = 0;
    while (off < chunk.length) {
      if (o.signal.aborted) throw new AbortedError();
      const abs = start + off;
      while (current < states.length && states[current].passed) current++;
      if (current >= states.length) return; // past the last entry: nothing wants these bytes
      const s = states[current];
      const w = s.w;
      if (abs < w.pin.localOffset) { off += Math.min(chunk.length - off, w.pin.localOffset - abs); continue; }
      if (s.dataStart === null) {
        // The entry's local header: it decides where the data starts, and must still describe the pinned entry.
        const need = s.hdrFilled < LOCAL_HEADER_FIXED ? LOCAL_HEADER_FIXED : s.hdr.length;
        const take = Math.min(chunk.length - off, need - s.hdrFilled);
        s.hdr.set(chunk.subarray(off, off + take), s.hdrFilled);
        s.hdrFilled += take;
        off += take;
        if (s.hdrFilled === LOCAL_HEADER_FIXED && s.hdr.length === LOCAL_HEADER_FIXED) {
          const total = localHeaderLength(s.hdr)!;
          if (total > LOCAL_HEADER_FIXED) { const bigger = new Uint8Array(total); bigger.set(s.hdr); s.hdr = bigger; continue; }
        }
        if (s.hdrFilled === s.hdr.length) {
          let dataOffset: number;
          try {
            const h = parseLocalHeader(s.hdr);
            checkLocalHeaderAgainstPin(h, w.pin);
            dataOffset = h.dataOffset;
          } catch (e) {
            throw new MirrorError(`The file on ${archiveName} does not match the expected one (${(e as Error).message}).`);
          }
          const dataStart = w.pin.localOffset + dataOffset;
          const known = w.dataStart();
          if (known !== null && known !== dataStart) throw new MirrorError(`The file on ${archiveName} lays out ${w.pin.name} differently from the copy already downloaded, so DreamWeave will not mix them.`);
          s.dataStart = dataStart;
          if (known === null) await w.setDataStart(dataStart);
        }
        continue;
      }
      const csize = w.pin.compressedSize;
      const rel = abs - s.dataStart;
      if (rel >= csize) { s.passed = true; continue; }
      const index = Math.floor(rel / w.rangeSize);
      const rangeStart = index * w.rangeSize;
      const rangeEnd = Math.min(csize, rangeStart + w.rangeSize);
      const take = Math.min(chunk.length - off, rangeEnd - rel);
      if (w.isDone(index)) { off += take; continue; } // already in the spool (the mega run wrote it): drop these bytes
      if (!s.range || s.range.index !== index) s.range = { index, buf: new Uint8Array(rangeEnd - rangeStart), filled: 0 };
      const r = s.range;
      r.buf.set(chunk.subarray(off, off + take), rel - rangeStart);
      r.filled += take;
      off += take;
      w.addInflight(take);
      if (r.filled === r.buf.length) {
        s.range = null;
        await w.commit(index, r.buf);
        if (satisfied()) return;
      }
    }
  }
}

/** True for failures a new attempt cannot fix (a changed file, a full disk, a folder refusal). */
export const isFinalStreamError = (e: unknown): boolean => e instanceof FatalDownloadError || isStorageWriteError(e) || isFolderTargetError(e);

export interface ProbeOptions {
  fetch: FetchFn;
  url: string;
  limit: number;
  signal: AbortSignal;
  /** Stop after this long, or after this many bytes, whichever comes first. */
  maxMs: number;
  maxBytes: number;
  cleanupMs: number;
  now?: () => number;
}

export interface ProbeResult { bytes: number; ms: number; bytesPerSecond: number }

/**
 * Measure archive.org's speed: read the start of the zip for at most `maxMs` or `maxBytes`, throw every byte away
 * and cancel. The bytes are far below `limit` by construction; the cap is applied anyway. A failure is a rate of 0
 * (the mirror is not usable now); only the caller's own abort throws.
 */
export async function probeArchive(o: ProbeOptions): Promise<ProbeResult> {
  const now = o.now ?? (() => performance.now());
  const ctl = new AbortController();
  const onOuter = () => ctl.abort();
  o.signal.addEventListener('abort', onOuter, { once: true });
  if (o.signal.aborted) ctl.abort();
  const timer = setTimeout(() => ctl.abort(), o.maxMs);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let bytes = 0;
  let t0 = now();
  let t1 = t0;
  try {
    const res = await untilAborted(o.fetch(o.url, { ...ARCHIVE_FETCH_INIT, signal: ctl.signal }), ctl.signal, (late) => { void late.body?.cancel().catch(() => {}); });
    if (res.status !== 200 || !res.body) {
      if (res.body) await boundedSettle(res.body.cancel(), o.cleanupMs);
      return { bytes: 0, ms: 0, bytesPerSecond: 0 };
    }
    reader = res.body.getReader();
    t0 = now();
    for (;;) {
      const { done, value } = await untilAborted(reader.read(), ctl.signal);
      if (done) break;
      bytes += Math.max(0, Math.min(value.length, o.limit - bytes));
      t1 = now();
      if (bytes >= o.maxBytes || bytes >= o.limit) break;
    }
  } catch (e) {
    if (o.signal.aborted) throw new AbortedError();
    // Our own time limit ends the read like a normal stop; any other failure leaves whatever was measured.
    if (!ctl.signal.aborted) return { bytes: 0, ms: 0, bytesPerSecond: 0 };
  } finally {
    clearTimeout(timer);
    o.signal.removeEventListener('abort', onOuter);
    if (reader) await boundedSettle(reader.cancel(), o.cleanupMs);
    ctl.abort();
  }
  const ms = Math.max(1, t1 - t0);
  return { bytes, ms, bytesPerSecond: bytes > 0 ? (bytes / ms) * 1000 : 0 };
}
