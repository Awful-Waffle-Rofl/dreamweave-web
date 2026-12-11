/**
 * perf-pixel-retry - the retry rule shared by the pixel probes (probe-indoor-shots headings, perf-pixel-twin samples).
 *
 * A heading whose POSITIVE control could not hide its target proves nothing: the capture cannot see what a wrong hide would change. That is often the scene at that
 * moment (no creature on screen, the victim behind the camera), not the capture, so the probe asks again before it gives up: up to `retries` more attempts
 * (`--retries N`; the standalone CLIs default to 0, the old behaviour, so their verdicts do not change; the step runner (perf-steps) defaults its probe steps to
 * DEFAULT_PROBE_RETRIES), each a fresh synchronous page task a moment later. ONLY that one reason retries: a repeat control that differs (the frame
 * was not still), a frame that rendered twice or a failed task are reported as they are, so a retry never papers over a capture that is actually wrong.
 * The attempts are part of the output: the row says how many it took and why each earlier one was untrusted. The last attempt is the answer.
 */

/** What a probe step in a perf-steps list retries by default (an explicit `--retries` in the step's args wins). */
export const DEFAULT_PROBE_RETRIES = 2;
/** What the standalone CLIs (probe-indoor-shots, perf-pixel-twin) retry by default: nothing, as before the retry existed. */
export const STANDALONE_PROBE_RETRIES = 0;
/** The wait before an attempt after the first (ms): the scene moves a little, so the positive control may find a victim now. */
export const RETRY_WAIT_MS = 1000;

/** The text both probes give when the positive control hid nothing visible (probe-indoor-shots untrustedReasons, pixel-twin-lib judgeSample). */
export const POSITIVE_CONTROL_UNOBSERVED_RE = /^the positive control was not observed/;

/** Whether an untrusted verdict is worth another attempt: it has reasons, and every one of them is the unobserved positive control. */
export function isRetriableUntrusted(reasons: readonly string[]): boolean {
  return reasons.length > 0 && reasons.every((r) => POSITIVE_CONTROL_UNOBSERVED_RE.test(r));
}

export interface AttemptRecord { attempt: number; reasons: string[] }
export interface Retried<T> {
  /** The last attempt's result (the answer). */
  value: T;
  /** The reasons of the untrusted verdict at the end ([] = trusted). */
  reasons: string[];
  /** How many attempts ran (1 = no retry). */
  attempts: number;
  /** The untrusted attempts before the last one, with their reasons. */
  earlier: AttemptRecord[];
}

/**
 * Run `attempt` until `reasonsOf` says the result is trusted, or the reasons are not retriable, or `retries` more attempts were spent. `wait` runs between attempts.
 * An attempt that throws is not retried (it propagates).
 */
export async function withProbeRetries<T>(
  attempt: () => Promise<T>, reasonsOf: (v: T) => string[], retries: number, wait: () => Promise<void> = async () => undefined,
): Promise<Retried<T>> {
  const earlier: AttemptRecord[] = [];
  let n = 1;
  let value = await attempt();
  let reasons = reasonsOf(value);
  while (reasons.length > 0 && n <= retries && isRetriableUntrusted(reasons)) {
    earlier.push({ attempt: n, reasons });
    await wait();
    n++;
    value = await attempt();
    reasons = reasonsOf(value);
  }
  return { value, reasons, attempts: n, earlier };
}

/** `--retries N` from probe argv: a whole number 0..10, `fallback` (STANDALONE_PROBE_RETRIES) when absent. Throws a one-line message otherwise. */
export function parseRetries(raw: string | undefined, fallback: number = STANDALONE_PROBE_RETRIES): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) > 10) throw new Error(`--retries must be a whole number 0 to 10, got '${raw}'`);
  return Number(raw);
}

/** One summary line: how many rows were retried and how many of those ended trusted. `rows`: each row's attempts and whether it ended untrusted. */
export function retrySummary(rows: ReadonlyArray<{ attempts: number; untrusted: boolean }>): string {
  const retried = rows.filter((r) => r.attempts > 1);
  if (retried.length === 0) return 'retries: none needed';
  const recovered = retried.filter((r) => !r.untrusted).length;
  return `retries: ${retried.length} of ${rows.length} retried (${retried.reduce((a, r) => a + r.attempts - 1, 0)} extra attempts), ${recovered} recovered, ${retried.length - recovered} still untrusted`;
}
