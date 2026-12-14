// Declarations for tools/gate-cache.mjs (the tests import it).
export interface GatePlan {
  v: number; sha: string; set: string | null; nodeMajor: number; filters: string[]; noCache: boolean;
  tests: Record<string, { st: 'hit' | 'miss' | 'uncacheable'; why: string; key: string | null }>;
  skip: string[]; milestoneExcluded: string[]; milestone: { total: number; stale: string[] } | null; warn: string[];
  counts: { hits: number; miss: number; uncacheable: number; stale: number; total?: number };
  noRecord?: boolean;
}
export function makePlan(o: { repo: string; rev: string; filters: string[]; set?: string | null; noCache?: boolean; nodeMajor?: number; env?: Record<string, string | undefined>; esbuild?: unknown }): Promise<GatePlan>;
export function recordResults(o: { repo: string; plan: GatePlan; results: unknown; env?: Record<string, string | undefined>; noRecord?: boolean }): { hits: number; runs: number; uncacheable: number; recorded: number; rejected: string[]; warn: string[] };
export function summaryLine(sum: { hits: number; runs: number; uncacheable: number }): string;
export function readSets(repo: string, rev: string): any;
