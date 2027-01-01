/**
 * DreamWeave fork, auto-play in a hidden tab: a run keeps its pace when the browser stops showing the game.
 *
 * The frame step already goes on there (scene/BackgroundTicker.ts), but the run's own waits (a cast's poll, a loot's steps)
 * are page timers, and a hidden page's timers are slowed. Measured 2026-12-31 in Chrome 159 and Edge 159, a hidden tab: a
 * 200 ms wait took 1 s, and a poll that sets itself again ran once a MINUTE after about a minute. On a worker's clock both
 * kept their pace. That clock exists (scene/workerTimers.ts), but only Claude's switch installed it.
 *
 * It is installed at the first turn-on, so a player who never uses auto-play keeps the browser's own timers, and it stays for
 * the page's life (installWorkerTimers installs once). The timers move only once the worker has answered: a worker whose script
 * does not load throws nothing, and every timer given to it would be lost. Until then, or with no workers, they stay as they are.
 */
import { installWorkerTimers, makeTimersWorker, type TimerHost } from '../../scene/workerTimers.js';

type MakeWorker = Parameters<typeof installWorkerTimers>[1];

/** `start`, with the page's timers moved to a worker's clock as soon as the worker answers; a worker that failed is asked for again at the next start. */
export function withWorkerTimers(start: () => void, host: TimerHost = window, makeWorker: MakeWorker = makeTimersWorker): () => void {
  let asked = false;
  const ask = (): void => {
    asked = true;
    try {
      const worker: ReturnType<MakeWorker> & { onerror?: (() => void) | null } = makeWorker();
      worker.onerror = () => { asked = false; };
      worker.onmessage = () => { installWorkerTimers(host, () => worker); }; // takes onmessage over
      worker.postMessage({ op: 'set', id: 0, ms: 0 }); // answered at once by a live worker
    } catch { asked = false; }
  };
  return () => {
    if (!asked) ask();
    start();
  };
}
