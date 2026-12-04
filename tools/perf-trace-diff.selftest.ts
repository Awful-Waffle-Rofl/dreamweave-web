/**
 * Self-test for tools/perf-trace-diff.ts (pure functions on synthetic trace events).
 * Usage: npx tsx tools/perf-trace-diff.selftest.ts   (exit 1 on a failed check)
 */
import { pickMainProfile, profilesOf } from './perf-trace-diff.ts';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown): void => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) { fail++; console.error(`FAIL ${name}\n  got  ${g}\n  want ${w}`); } else console.log(`ok   ${name}`);
};
const prof = (pid: number, tid: number, fnName: string, idleSamples: number, busySamples: number) => [
  { name: 'Profile', ph: 'P', id: '0x1', pid, tid, ts: 1000, args: { data: { startTime: 1000 } } },
  { name: 'thread_name', pid, tid, args: { name: 'CrRendererMain' } },
  { name: 'ProfileChunk', ph: 'P', id: '0x1', pid, tid: 1, args: { data: {
    cpuProfile: { nodes: [{ id: 1, callFrame: { functionName: '(root)' } }, { id: 2, callFrame: { functionName: fnName, url: 'u.js', lineNumber: 0 }, parent: 1 }, { id: 3, callFrame: { functionName: '(idle)' }, parent: 1 }],
      samples: [...Array(busySamples).fill(2), ...Array(idleSamples).fill(3)] },
    timeDeltas: Array(busySamples + idleSamples).fill(1000) } } },
  { name: 'FireAnimationFrame', ph: 'X', pid, tid, ts: 2000 },
];
// Two renderer processes, both with a profile id 0x1 (node ids collide too): the busier one wins, with its own nodes.
const ev = [...prof(10, 100, 'quiet', 90, 10), ...prof(20, 200, 'busy', 10, 90)];
eq('profilesOf keeps both pids\' 0x1 profiles apart', profilesOf(ev as never).map((p) => [p.pid, p.id, p.profile.samples.length, p.profile.nodes.length]), [[10, '0x1', 100, 3], [20, '0x1', 100, 3]]);
const pick = pickMainProfile(ev as never);
eq('pickMainProfile takes the busiest main-thread profile, with that pid\'s nodes only', [pick.pid, pick.id, pick.profile.nodes[1].callFrame.functionName, pick.profile.samples.length, pick.frames], [20, '0x1', 'busy', 100, 1]);
eq('fps and busy ms/s are reported', [pick.spanSec > 0, pick.fps > 0, Math.round(pick.busyMsPerSec)], [true, true, 900]);
if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');
