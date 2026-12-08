/**
 * perf-host - which machine the perf lab runs on, and the readings the ALT PC needs instead of the main PC's.
 *
 * The lab was written for the owner's main PC: a Windows session with the owner's own login, WSL beside it, and unrestricted PowerShell, so the preflight
 * reads idle time with GetLastInputInfo, lists acclient.exe with tasklist, and lists listeners with Get-NetTCPConnection. The alt PC runs the lab as a STANDARD
 * user in Windows session 0 over SSH (docs/perf-lab.md, "Running on the alt PC"): there Get-CimInstance, tasklist.exe and Get-NetTCPConnection are denied,
 * GetLastInputInfo answers session 0's own idle time (never the console user's), and the console-session check throws. `PERF_HOST=alt` selects the readings that
 * do work there: the altpc probe's `idle_input_s`, `netstat.exe -ano`, and `nvidia-smi.exe` (a GPU-busy gate, because games and video use the GPU without any input).
 *
 * The mode is NEVER detected: an unset PERF_HOST is the main PC, `alt` is the alt PC, anything else is an error. A machine that guessed its own mode could
 * quietly run the weaker alt checks on the main PC.
 *
 * Every parser here is pure and takes the raw stdout of the real command (fixtures in tests/fixtures/perf-lab-altpc are copies of real output).
 */

export type PerfHost = 'main' | 'alt';
export const PERF_HOST_ENV = 'PERF_HOST';

/** The mode in force: `PERF_HOST` unset (or `main`) is the main PC, `alt` the alt PC. Anything else throws, because a typo must not silently pick a mode. */
export function perfHostFrom(env: NodeJS.ProcessEnv = process.env): PerfHost {
  const raw = env[PERF_HOST_ENV];
  if (raw === undefined || raw === 'main') return 'main';
  if (raw === 'alt') return 'alt';
  throw new Error(`${PERF_HOST_ENV}=${JSON.stringify(raw)} is not a valid perf host: use alt (the alt PC), main, or leave it unset (the main PC)`);
}
/** Why PERF_HOST is unusable (the message perfHostFrom throws), or null. A CLI calls this once at start so a bad value stops the run before any lock or login. */
export function perfHostProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  try { perfHostFrom(env); return null; } catch (e) { return (e as Error).message; }
}

// -- The alt PC's probe (C:\altpc\probe.ps1, written by the altpc tool) -----------------------------------------------------

/** Where the altpc setup puts the probe script on the alt PC. */
export const ALT_PROBE_PS1 = 'C:\\altpc\\probe.ps1';
/** The powershell.exe arguments that run it: the alt PC's execution policy blocks an unsigned script without the Bypass. */
export const ALT_PROBE_ARGS: readonly string[] = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ALT_PROBE_PS1];

export interface AltProbe {
  /** Seconds since the CONSOLE user's last keyboard or mouse input; null when the probe could not read it (nobody to measure). */
  idleInputS: number | null;
  /** Mean CPU over the last 30 s, percent. A fact for the record. */
  cpuPct30s: number | null;
  freeRamGb: number | null;
}

/**
 * The probe prints one JSON line (more lines may precede it: powershell noise). The last line that starts with `{` is the reading. `idle_input_s` must be present
 * as a finite number >= 0 or an explicit null; anything else (missing key, a string, NaN, negative, no JSON at all) throws, so an unparsable probe is never read as
 * "nobody is there". A null is returned as null for the caller to refuse: a missing reading is not a green light either.
 */
export function parseAltProbe(stdout: string): AltProbe {
  const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{'));
  if (lines.length === 0) throw new Error(`alt probe: no JSON line in ${JSON.stringify(stdout.trim().slice(0, 80))}`);
  let o: Record<string, unknown>;
  try { o = JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>; } catch (e) { throw new Error(`alt probe: bad JSON (${(e as Error).message})`); }
  if (!('idle_input_s' in o)) throw new Error('alt probe: the reply has no idle_input_s');
  const idle = o.idle_input_s;
  if (idle !== null && (typeof idle !== 'number' || !Number.isFinite(idle) || idle < 0)) throw new Error(`alt probe: idle_input_s ${JSON.stringify(idle)} is not a non-negative number or null`);
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return { idleInputS: idle as number | null, cpuPct30s: num(o.cpu_pct_30s), freeRamGb: num(o.free_ram_gb) };
}

// -- netstat.exe -ano (Get-NetTCPConnection is denied) ----------------------------------------------------------------------

/**
 * `netstat.exe -ano` output -> the listening TCP ports (IPv4 and IPv6 rows alike; UDP rows and every other state are ignored). It must carry the `Proto Local
 * Address` header and at least one LISTENING row: a Windows host always has listeners (135, 445), so none means a localized or failed run, which is an error and
 * never "nothing is listening". (A localized Windows prints the state in its own language; that fails this check rather than reading as quiet.)
 */
export function parseNetstatListeners(out: string): number[] {
  if (!/^\s*Proto\s+Local Address\s+Foreign Address\s+State\s+PID/m.test(out)) throw new Error(`netstat: no Proto/Local Address header in ${JSON.stringify(out.trim().slice(0, 80))}`);
  const ports = new Set<number>();
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+\d+\s*$/.exec(line);
    if (!m) continue;
    const p = /:(\d+)$/.exec(m[1]!);
    if (p) ports.add(Number(p[1]));
  }
  if (ports.size === 0) throw new Error('netstat: no LISTENING rows (a Windows host always has some; a localized or failed netstat reads as an error, not as quiet)');
  return [...ports].sort((a, b) => a - b);
}

// -- nvidia-smi.exe (the GPU-busy gate) -------------------------------------------------------------------------------------

/** `nvidia-smi.exe --query-gpu=utilization.gpu --format=csv,noheader,nounits` -> one percent per GPU. Any line that is not an integer 0..100 (e.g. `[N/A]`) throws. */
export function parseGpuUtil(out: string): number[] {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  if (lines.length === 0) throw new Error('nvidia-smi: no utilization reading');
  return lines.map((l) => {
    if (!/^\d{1,3}$/.test(l) || Number(l) > 100) throw new Error(`nvidia-smi: unusable utilization ${JSON.stringify(l)}`);
    return Number(l);
  });
}

export const GPU_BUSY_MAX_ENV = 'PERF_GPU_BUSY_MAX_PCT';
export const DEFAULT_GPU_BUSY_MAX_PCT = 15;
/** The GPU utilization (percent) above which the alt PC counts as busy: `PERF_GPU_BUSY_MAX_PCT`, else 15. A number from 0 to 100; anything else throws (a mistyped value must not switch the gate off). */
export function gpuBusyMaxPctFrom(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[GPU_BUSY_MAX_ENV];
  if (raw === undefined) return DEFAULT_GPU_BUSY_MAX_PCT;
  const n = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`${GPU_BUSY_MAX_ENV}=${JSON.stringify(raw)} is not a valid GPU busy threshold: give a percent from 0 to 100, or unset it for the default ${DEFAULT_GPU_BUSY_MAX_PCT}`);
  return n;
}
/** Why the GPU counts as busy (a skip reason), or null. The PEAK over the samples and GPUs decides: a game or a video that is running shows in at least one sample. Strictly above the threshold is busy. */
export function gpuBusyReason(samples: readonly number[], maxPct: number): string | null {
  const peak = Math.max(...samples);
  return peak > maxPct ? `GPU ${peak}% busy over ${samples.length} reading(s) (max ${maxPct}%): a game or video may be running without any input` : null;
}
