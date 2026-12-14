// Declarations for tools/lib/gate-cache-trace.mjs (the tests drive it in a child process).
export function startTrace(o: { root: string; datDir?: string | null; env?: Record<string, string | undefined> }): {
  finish(testRel: string): { v: number; test: string; node: number; reads: Array<{ t: string; p: string; h?: string }>; dats: Array<{ p: string; size: number; h: string }>; flags: string[]; envReads: string[] };
  stop(): void;
};
