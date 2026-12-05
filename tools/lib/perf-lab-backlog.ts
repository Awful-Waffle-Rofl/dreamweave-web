/**
 * perf-lab backlog (perf-lab/backlog.json): one entry per hypothesis the overnight runner may test.
 * validateBacklog is pure: it takes the parsed JSON plus the names that exist and returns one message per problem.
 */
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { listScenarioNames, PERF_LAB_DIR } from './perf-scenario.ts';
import { ABLATION_NAMES } from './ablations.ts';
import { join } from 'node:path';

export const BACKLOG_FILE = join(PERF_LAB_DIR, 'backlog.json');
export const BACKLOG_SCHEMA = 1;
export const MAX_ENTRY_SCENARIOS = 2;
export const FIDELITIES = ['transparent', 'tradeoff'] as const;
export const STATUSES = ['idea', 'queued', 'done', 'shelved'] as const;
const KNOWN_KEYS = ['id', 'statement', 'evidence', 'fidelity', 'scenarios', 'screen', 'status', 'branch', 'base', 'pr', 'retryWhy'];

export interface BacklogEntry {
  id: string;
  statement: string;
  evidence: string[];
  fidelity: (typeof FIDELITIES)[number];
  scenarios: string[];
  screen?: string;
  status: (typeof STATUSES)[number];
  branch?: string;
  base?: string;
  pr?: string;
  /** A queued entry that was shelved or rejected before runs again only with a reason here (the `ledger check --retry --why` path). */
  retryWhy?: string;
}
export interface BacklogFile { schema: number; entries: BacklogEntry[] }

const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

export function validateBacklog(raw: unknown, names: { scenarios: readonly string[]; ablations: readonly string[] }): string[] {
  const p: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return ['backlog: not an object'];
  const f = raw as Record<string, unknown>;
  if (f.schema !== BACKLOG_SCHEMA) p.push(`backlog: schema must be ${BACKLOG_SCHEMA}`);
  if (!Array.isArray(f.entries)) { p.push('backlog: entries must be an array'); return p; }
  const seen = new Set<string>();
  f.entries.forEach((e: unknown, i) => {
    if (typeof e !== 'object' || e === null || Array.isArray(e)) { p.push(`entries[${i}]: not an object`); return; }
    const r = e as Record<string, unknown>;
    const w = `entries[${i}]${isStr(r.id) ? ` (${r.id})` : ''}`;
    for (const k of Object.keys(r)) if (!KNOWN_KEYS.includes(k)) p.push(`${w}: unknown key '${k}'`);
    if (!isStr(r.id) || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(r.id)) p.push(`${w}: id must be kebab-case`);
    else if (seen.has(r.id)) p.push(`${w}: duplicate id`);
    else seen.add(r.id);
    if (!isStr(r.statement)) p.push(`${w}: statement must be a non-empty string`);
    if (!Array.isArray(r.evidence) || r.evidence.length === 0 || !r.evidence.every(isStr)) p.push(`${w}: evidence must be a non-empty array of non-empty strings`);
    if (!(FIDELITIES as readonly unknown[]).includes(r.fidelity)) p.push(`${w}: fidelity must be ${FIDELITIES.join(' or ')}`);
    if (!Array.isArray(r.scenarios) || r.scenarios.length === 0 || !r.scenarios.every(isStr)) p.push(`${w}: scenarios must be a non-empty array of names`);
    else {
      if (r.scenarios.length > MAX_ENTRY_SCENARIOS) p.push(`${w}: at most ${MAX_ENTRY_SCENARIOS} scenarios (the lean cap), got ${r.scenarios.length}`);
      for (const s of r.scenarios as string[]) if (!names.scenarios.includes(s)) p.push(`${w}: unknown scenario '${s}'`);
    }
    if (r.screen !== undefined && (!isStr(r.screen) || !names.ablations.includes(r.screen))) p.push(`${w}: screen must be an ablation name (${names.ablations.join(', ')})`);
    if (!(STATUSES as readonly unknown[]).includes(r.status)) p.push(`${w}: status must be ${STATUSES.join(', ')}`);
    if (r.status === 'queued') {
      if (!isStr(r.branch)) p.push(`${w}: queued needs a branch`);
      if (!isStr(r.base)) p.push(`${w}: queued needs a base`);
    }
    for (const k of ['branch', 'base', 'pr', 'retryWhy']) if (r[k] !== undefined && !isStr(r[k])) p.push(`${w}: ${k} must be a non-empty string when present`);
  });
  return p;
}

export function realNames(): { scenarios: string[]; ablations: readonly string[] } {
  return { scenarios: listScenarioNames(), ablations: ABLATION_NAMES };
}

export function readBacklog(file = BACKLOG_FILE): BacklogFile {
  return JSON.parse(readFileSync(file, 'utf8')) as BacklogFile;
}

export function writeBacklogAtomic(b: BacklogFile, file = BACKLOG_FILE): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, formatBacklog(b) + '\n');
  renameSync(tmp, file);
}

const SHORT_ARRAY = 80;
/** JSON with 2-space indent, but an array of strings that fits in SHORT_ARRAY characters stays on one line, so a status flip rewrites one line. */
export function formatBacklog(v: unknown, indent = ''): string {
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]';
    if (v.every((x) => typeof x === 'string')) {
      const one = `[${v.map((x) => JSON.stringify(x)).join(', ')}]`;
      if (one.length <= SHORT_ARRAY) return one;
    }
    return `[\n${v.map((x) => `${indent}  ${formatBacklog(x, indent + '  ')}`).join(',\n')}\n${indent}]`;
  }
  if (typeof v === 'object' && v !== null) {
    const ks = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    if (ks.length === 0) return '{}';
    return `{\n${ks.map(([k, x]) => `${indent}  ${JSON.stringify(k)}: ${formatBacklog(x, indent + '  ')}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(v);
}
