interface TestResultLike { name?: string; startTime?: number; endTime?: number; status?: string; assertionResults?: { status: string }[] }
export function fileStatus(t: TestResultLike): string;
export function fileRows(report: { testResults: TestResultLike[] }, shard: number, root?: string): { file: string; shard: number; seconds: number; status: string }[];
export function fmt(s: number | null | undefined): string;
type ReportLike = { testResults: TestResultLike[] };
export function planProblems(reports: Record<number, ReportLike>, plans: Record<number, { total: number; mine: number }> | undefined, shards: number): string[];
export function analyse(args: { reports: Record<number, ReportLike>; plans?: Record<number, { total: number; mine: number }>; jobs: unknown[]; shards: number; budget: number; top?: number; root?: string }): { duplicates: string[]; planProblems: string[]; fileCount: number; totalTests: number };
