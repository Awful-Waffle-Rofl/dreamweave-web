/**
 * Test harness for the auto-play planning worker (dreamweave/autoplay/planner): a fake worker scope that answers the core's
 * `need` messages from a dat source, the way the page does, and a MessageChannel-backed worker for the page-side client.
 */
import type { GraphLoader, PlannerCore, PlannerScope } from '../../packages/renderer/src/dreamweave/autoplay/planner/plannerCore.ts';
import { PlannerCore as Core } from '../../packages/renderer/src/dreamweave/autoplay/planner/plannerCore.ts';
import type { PlannerWorkerLike } from '../../packages/renderer/src/dreamweave/autoplay/planner/plannerClient.ts';
import type { PlannerReply, PlannerRequest } from '../../packages/renderer/src/dreamweave/autoplay/planner/protocol.ts';

export interface DatReads { cell(id: number): ArrayBuffer | null; portal(id: number): ArrayBuffer | null }

export interface Harness {
  core: PlannerCore;
  /** Every message the core posted, in order. */
  out: PlannerReply[];
  /** The `need` rounds seen per request id. */
  rounds: Map<number, number>;
  /** Resolves with the next non-`need` reply for `req`. */
  reply(req: number): Promise<PlannerReply>;
  send(msg: PlannerRequest): void;
}

/**
 * A core on a fake scope. Each `need` is answered (asynchronously, as a worker message would be) from `dats`, unless `answer`
 * returns false for it (the page never answers, or answers late).
 */
export function harness(dats: DatReads, opts: {
  maxRounds?: number;
  /** Replaces cellPath.loadCellGraph (a scripted loader, so the core runs with no dats at all). */
  loadGraph?: GraphLoader;
  /** Answers each `need` in this many `bytes` slices (default 1), the last marked `last`. */
  slices?: number;
  answer?: (m: Extract<PlannerReply, { type: 'need' }>) => boolean;
} = {}): Harness {
  const out: PlannerReply[] = [];
  const rounds = new Map<number, number>();
  const waiters = new Map<number, Array<(m: PlannerReply) => void>>();
  const seen = new Map<number, PlannerReply[]>();
  const scope: PlannerScope = {
    onmessage: null,
    postMessage(msg) {
      out.push(msg);
      if (msg.type === 'need') {
        rounds.set(msg.req, (rounds.get(msg.req) ?? 0) + 1);
        if (opts.answer && !opts.answer(msg)) return;
        const all: Array<['cell' | 'portal', number]> = [...msg.cell.map((id): ['cell', number] => ['cell', id]), ...msg.portal.map((id): ['portal', number] => ['portal', id])];
        const n = Math.max(1, opts.slices ?? 1);
        const per = Math.max(1, Math.ceil(all.length / n));
        for (let k = 0; k < n; k++) {
          const part = all.slice(k * per, (k + 1) * per);
          queueMicrotask(() => h.core.handle({
            type: 'bytes', req: msg.req,
            cell: part.filter(([t]) => t === 'cell').map(([, id]): [number, ArrayBuffer | null] => [id, dats.cell(id)]),
            portal: part.filter(([t]) => t === 'portal').map(([, id]): [number, ArrayBuffer | null] => [id, dats.portal(id)]),
            last: k === n - 1,
          }));
        }
        return;
      }
      const w = waiters.get(msg.req)?.shift();
      if (w) w(msg); else (seen.get(msg.req) ?? seen.set(msg.req, []).get(msg.req)!).push(msg);
    },
  };
  const h: Harness = {
    core: new Core(scope, { maxRounds: opts.maxRounds, loadGraph: opts.loadGraph }),
    out, rounds,
    reply: (req) => new Promise<PlannerReply>((resolve) => {
      const q = seen.get(req);
      if (q?.length) { resolve(q.shift()!); return; }
      (waiters.get(req) ?? waiters.set(req, []).get(req)!).push(resolve);
    }),
    send: (m) => h.core.handle(m),
  };
  scope.onmessage = (e) => h.core.handle(e.data);
  return h;
}

/**
 * A worker (page side) whose far end is a PlannerCore on the other port of a REAL MessageChannel, so structured clone and
 * transfer semantics are the platform's: what the page posts is cloned (or, in a transfer list, detached) exactly as for a Worker.
 */
export function channelWorker(opts: { maxRounds?: number; loadGraph?: GraphLoader } = {}): PlannerWorkerLike & { core: PlannerCore; posted: PlannerRequest[]; terminated: number } {
  const { port1, port2 } = new MessageChannel();
  const scope: PlannerScope = { onmessage: null, postMessage: (m, t) => port2.postMessage(m, t ?? []) };
  const core = new Core(scope, { maxRounds: opts.maxRounds, loadGraph: opts.loadGraph });
  scope.onmessage = (e) => core.handle(e.data);
  port2.onmessage = (e) => scope.onmessage?.({ data: e.data as PlannerRequest });
  const w = {
    core, posted: [] as PlannerRequest[], terminated: 0,
    onmessage: null as PlannerWorkerLike['onmessage'], onerror: null as PlannerWorkerLike['onerror'], onmessageerror: null as PlannerWorkerLike['onmessageerror'],
    postMessage(m: PlannerRequest, t?: Transferable[]) { w.posted.push(m); port1.postMessage(m, t ?? []); },
    terminate() { w.terminated++; port1.close(); port2.close(); },
  };
  port1.onmessage = (e) => w.onmessage?.({ data: e.data as PlannerReply });
  return w;
}
