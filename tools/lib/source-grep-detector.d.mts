export const TESTS_DIR: string;
export const BASELINE_PATH: string;
export const SELF: string;
export interface ScanResult { code: string; strings: string[]; }
export interface Baseline { comment: string; files: string[]; }
export function scanSource(src: string): ScanResult;
export function importSpecifiers(src: string): Set<string>;
export function classifyTestFile(src: string): string | null;
export function currentOffenders(testsDir?: string): Map<string, string>;
export function readBaseline(path?: string): Baseline;
export function freshOffenders(offenders: Map<string, string>, baseline: Baseline): string[];
export function staleBaselineEntries(offenders: Map<string, string>, baseline: Baseline): string[];
export const FRESH_MESSAGE_HEAD: string;
export function freshMessage(fresh: string[]): string;
export function staleMessage(stale: string[]): string;
