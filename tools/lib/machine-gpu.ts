/**
 * machine-gpu - where the floor key's GPU part comes from, and the refusal to write a floor key without one.
 *
 * A floor key (perf-floor machineFingerprint) holds the real GPU names and driver versions so that a driver update invalidates the floors. Its GPU part used to
 * come only from `Get-CimInstance Win32_VideoController`; when CIM is denied (the alt PC's standard user) the query printed nothing, the key silently became
 * `unknown-gpu` with no drivers, and a driver update would have kept using the old floors.
 *
 * Sources, first one that names a real GPU wins:
 *   1. cim         Win32_VideoController through powershell.exe. FIRST so the main PC's key is exactly what it was before this file existed: its floors on disk keep matching.
 *   2. cdp         the attached browser's own answer (CDP SystemInfo.getInfo `gpu.devices`): the adapters and driver versions Edge itself sees, which is the GPU the sessions use.
 *   3. nvidia-smi  `nvidia-smi.exe --query-gpu=name,driver_version`; its driver number is NOT the Windows driver version (610.88 against 32.0.16.1088), so a run that
 *                  falls back here gets a different key than a CDP run of the same machine. That costs a floor rebuild, never a wrong comparison.
 * No source names a real GPU: NoGpuError (the CLI exits 2), never `unknown-gpu`. A software rasteriser (SwiftShader, llvmpipe) is not a GPU for a floor either.
 */
import { realGpuNames } from './perf-floor.ts';

export interface GpuReading { gpus: string[]; drivers: string[] }
export type GpuSource = 'cim' | 'cdp' | 'nvidia-smi';
export interface GpuResolved extends GpuReading { source: GpuSource }
export interface GpuSourceDef {
  name: GpuSource;
  read: () => Promise<GpuReading | null>;
  /** Accept the reading only when every GPU it names has a driver version (the cdp and nvidia-smi sources: a key without a driver would not change on a driver update). */
  requireDrivers?: boolean;
}

export class NoGpuError extends Error {
  constructor(message: string) { super(message); this.name = 'NoGpuError'; }
}
/** No browser version for the floor key: `unknown-edge` would not change on a browser update, so the key is refused instead. */
export class NoEdgeError extends Error {
  constructor(message: string) { super(message); this.name = 'NoEdgeError'; }
}
/** The same refusal for a Firefox run (the Firefox lane): no version from `session.new` or from firefox.exe, so no floor key. A NoEdgeError, so every caller that maps it to exit 2 maps this one too. */
export class NoFirefoxError extends NoEdgeError {
  constructor(message: string) { super(message); this.name = 'NoFirefoxError'; }
}

const SOFTWARE_RE = /swiftshader|llvmpipe|softpipe|software/i;

/** Keep only adapters that are real hardware GPUs (perf-floor realGpuNames drops virtual, remote and Microsoft adapters; software rasterisers go too). Pairs each name with its driver. */
export function realGpuPairs(pairs: ReadonlyArray<{ name: string; driver: string }>): GpuReading {
  const real = new Set(realGpuNames(pairs.map((p) => p.name).filter((n) => !SOFTWARE_RE.test(n))));
  const gpus: string[] = [], drivers: string[] = [];
  for (const p of pairs) {
    const n = p.name.trim();
    if (!real.has(n) || gpus.includes(n)) continue;
    gpus.push(n);
    if (p.driver.trim()) drivers.push(p.driver.trim());
  }
  return { gpus, drivers };
}

/** The CDP `SystemInfo.getInfo` reply (the whole message or just its `result`) -> the real GPUs and their driver versions. A reply without `gpu.devices` is an error. */
export function parseCdpGpuInfo(reply: unknown): GpuReading {
  const r = (reply as { result?: unknown } | null)?.result ?? reply;
  const devices = (r as { gpu?: { devices?: unknown } } | null)?.gpu?.devices;
  if (!Array.isArray(devices)) throw new Error('SystemInfo.getInfo: no gpu.devices in the reply');
  return realGpuPairs(devices.map((d) => {
    const o = (d ?? {}) as { deviceString?: unknown; driverVersion?: unknown };
    return { name: typeof o.deviceString === 'string' ? o.deviceString : '', driver: typeof o.driverVersion === 'string' ? o.driverVersion : '' };
  }));
}

/** `nvidia-smi.exe --query-gpu=name,driver_version --format=csv,noheader,nounits` -> GPUs and drivers. A line that is not `name, version` throws. */
export function parseNvidiaSmiIdentity(out: string): GpuReading {
  const pairs: Array<{ name: string; driver: string }> = [];
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.lastIndexOf(',');
    if (i < 1) throw new Error(`nvidia-smi: unusable identity line ${JSON.stringify(line)}`);
    pairs.push({ name: line.slice(0, i).trim(), driver: line.slice(i + 1).trim() });
  }
  return realGpuPairs(pairs);
}

/**
 * The first source that names at least one real GPU. A source that throws or names none is recorded and the next is tried; when none succeeds the error says what
 * each one answered (so "CIM denied, no browser attached, nvidia-smi missing" is readable at once). `log` gets one line naming the winning source.
 */
export async function resolveGpus(sources: readonly GpuSourceDef[], log: (line: string) => void = () => undefined): Promise<GpuResolved> {
  const notes: string[] = [];
  for (const s of sources) {
    try {
      const r = await s.read();
      if (r && r.gpus.length > 0 && s.requireDrivers && r.drivers.length < r.gpus.length) { notes.push(`${s.name}: named ${r.gpus.join(', ')} without a driver version for each`); continue; }
      if (r && r.gpus.length > 0) { log(`gpu fingerprint source: ${s.name} (${r.gpus.join(', ')}; driver ${r.drivers.join(', ') || '?'})`); return { ...r, source: s.name }; }
      notes.push(`${s.name}: no real GPU named`);
    } catch (e) { notes.push(`${s.name}: ${(e as Error).message}`); }
  }
  throw new NoGpuError(`no GPU could be identified for the floor key (${notes.join('; ')}). A floor key without a GPU would not change on a driver update, so no floor is written; attach the browser (--attach) or make nvidia-smi.exe runnable`);
}

/** Call one CDP browser-level method on the browser at a CDP http endpoint (`/json/version` names its browser websocket). Resolves to the whole reply message; rejects on any failure or after `timeoutMs`. */
export async function cdpCall(endpoint: string, method: string, timeoutMs = 10_000): Promise<unknown> {
  const v = (await (await fetch(new URL('/json/version', endpoint), { signal: AbortSignal.timeout(timeoutMs) })).json()) as { webSocketDebuggerUrl?: string };
  if (!v.webSocketDebuggerUrl) throw new Error(`${endpoint}/json/version names no webSocketDebuggerUrl`);
  const { WebSocket } = await import('ws');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(v.webSocketDebuggerUrl!);
    let done = false;
    const finish = (f: () => void): void => { if (!done) { done = true; clearTimeout(t); try { ws.terminate(); } catch { /* closed */ } f(); } };
    const t = setTimeout(() => finish(() => reject(new Error(`${method} timed out after ${timeoutMs} ms`))), timeoutMs);
    ws.on('open', () => ws.send(JSON.stringify({ id: 1, method })));
    ws.on('message', (d) => {
      let m: { id?: number; error?: { message?: string } };
      try { m = JSON.parse(d.toString()) as typeof m; } catch { return; }
      if (m.id !== 1) return;
      finish(() => (m.error ? reject(new Error(`${method}: ${m.error.message ?? 'error'}`)) : resolve(m)));
    });
    ws.on('error', (e) => finish(() => reject(e)));
    ws.on('close', () => finish(() => reject(new Error('the browser closed the CDP socket before answering'))));
  });
}

/** Ask the attached browser for SystemInfo.getInfo (its GPU devices and driver versions). */
export const cdpSystemInfo = (endpoint: string, timeoutMs = 10_000): Promise<unknown> => cdpCall(endpoint, 'SystemInfo.getInfo', timeoutMs);
