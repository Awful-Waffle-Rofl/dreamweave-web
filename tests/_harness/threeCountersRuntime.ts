/**
 * The three-counters runtime (tools/lib/three-counters-runtime.js) evaluated on its own, with a fake window, a manual requestAnimationFrame and a fake clock,
 * so a test drives the real hook functions the injected three.module.js calls. Shared by tests/verify-three-counters.ts and tests/verify-three-census.ts.
 */
import { threeCountersRuntime } from '../../tools/lib/three-counters.ts';

export interface Runtime { [k: string]: (...a: never[]) => unknown }
export interface FakeRuntime { g: Record<string, unknown>; rt: Runtime; tick(): void; clock: { t: number } }

export function loadRuntime(): FakeRuntime {
  const runtime = threeCountersRuntime();
  const names = [...runtime.matchAll(/^function (__tc\w+)/gm)].map((m) => m[1]);
  const queue: Array<() => void> = [];
  const clock = { t: 0 };
  const g: Record<string, unknown> = { requestAnimationFrame: (fn: () => void) => { queue.push(fn); return queue.length; } };
  const fn = new Function('window', 'performance', `${runtime}\nreturn { ${names.join(', ')} };`);
  const rt = fn(g, { now: () => clock.t }) as Runtime;
  return { g, rt, clock, tick: () => { const f = queue.shift(); if (!f) throw new Error('no frame callback queued'); f(); } };
}
