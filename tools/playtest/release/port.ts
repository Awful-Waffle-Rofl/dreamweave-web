/** Release check: the Vite port of a job. */
import { vitePortFor } from '../session.ts';

/** Throws when something already listens there: a leftover server would answer for this worktree's build, and the run would test another client. */
export async function refuseBusyPort(port: number, free?: (port: number) => Promise<boolean>): Promise<void> {
  await vitePortFor(port, true, free);
}
/**
 * The port Vite serves this job's page on. Two jobs can run on one PC at once (one per browser slot), and the slot's browser profile keeps the
 * 1.8 GB of game files per origin, so the port is the slot's own: AC_ATTACH names the slot (edge port 9401 + i, 9501 + i through a relay,
 * 9400 / 9500 the exclusive slot) and the queue's page port of that slot (3300 + i, 3290) is free in a --no-page job.
 */
export function slotVitePort(attach: string | undefined): number {
  if (!attach) return LOCAL_PORT;
  const n = Number(/:(\d+)\/?$/.exec(attach)?.[1] ?? NaN) % 100;
  if (n === 0) return 3290;
  return n >= 1 && n <= 40 ? 3300 + n - 1 : LOCAL_PORT;
}
/** Outside the queue (no AC_ATTACH). */
export const LOCAL_PORT = 3251;
