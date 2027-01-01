/**
 * DreamWeave fork, auto-play in a hidden tab: a run keeps its pace when the browser stops showing the game.
 *
 * The frame step already goes on there (scene/BackgroundTicker.ts), but the run's own waits (a cast's poll, a loot's steps)
 * are page timers, and a hidden page's timers are slowed. Measured 2026-12-31 in Chrome 159 and Edge 159, a hidden tab: a
 * 200 ms wait took 1 s, and a poll that sets itself again ran once a MINUTE after about a minute. On a worker's clock both
 * kept their pace. That clock exists (scene/workerTimers.ts), but only Claude's switch installed it.
 *
 * It is installed at the first turn-on, so a player who never uses auto-play keeps the browser's own timers, and it stays for
 * the page's life (installWorkerTimers installs once). No workers in this browser: the timers stay as they are.
 */
import { installWorkerTimers, makeTimersWorker, type TimerHost } from '../../scene/workerTimers.js';

/** `start` with the page's timers moved to the worker's clock first, so the waits it begins with are on it too. */
export function withWorkerTimers(
  start: () => void,
  host: TimerHost = window,
  makeWorker: Parameters<typeof installWorkerTimers>[1] = makeTimersWorker,
): () => void {
  return () => {
    installWorkerTimers(host, makeWorker);
    start();
  };
}
