/** `realm.ts fan`: the plan, the command per group, the worst exit code and the merged report. Pure. */

/** "C-1,Q-1;M-1,M-3" is two groups; each group gets a private server of its own. */
export function parsePlan(plan: string): string[] {
  const groups = plan.split(';').map((g) => g.split(',').map((s) => s.trim()).filter(Boolean).join(',')).filter(Boolean);
  if (!groups.length) throw new Error('--plan needs at least one group, e.g. "C-1,Q-1;M-1,M-3"');
  if (groups.length > 8) throw new Error(`--plan has ${groups.length} groups; at most 8`);
  return groups;
}

/** A command without both would run every group on the same cases or into the same folder. */
export function checkFanCommand(command: readonly string[]): void {
  for (const mark of ['{cases}', '{out}']) {
    if (!command.some((w) => w.includes(mark))) throw new Error(`a fan command needs ${mark}, e.g. -- npx tsx tools/playtest/release-check.ts --cases {cases} --out {out}`);
  }
}

/** `{cases}` and `{out}` in the command's words. */
export function groupCommand(command: readonly string[], cases: string, out: string): string[] {
  return command.map((w) => w.split('{cases}').join(cases).split('{out}').join(out));
}

/** The release check's codes, best first: 0 pass, 3 blocked, 2 setup, anything else (a crash, a time limit), 1 fail. */
const rank = (code: number): number => code === 0 ? 0 : code === 3 ? 1 : code === 2 ? 2 : code === 1 ? 4 : 3;
export const worstExit = (codes: readonly number[]): number => codes.reduce((w, c) => rank(c) > rank(w) ? c : w, 0);

/** Server 1 keeps the ready-made names; the others add a word, so no two tabs in the shared browser carry one name. */
export const NAME_SUFFIX: readonly string[] = ['', ' Two', ' Three', ' Four', ' Five', ' Six', ' Seven', ' Eight'];

interface Case { id: string; status: string; reason?: string | null; title?: string; durationMs?: number; checks?: Array<{ state: string }> }
export interface GroupResult {
  n: number;
  cases: string;
  exit: number | null;
  seconds: number;
  /** The group's report.json, when it wrote one. */
  report: { startedAt?: string; clientCommit?: string; serverBuild?: string; cases?: Case[] } | null;
  summary: string | null;
}

const cell = (s: string): string => s.replace(/\s+/g, ' ').replace(/\|/g, '/');

/** One report.json and summary.md over the groups. A planned case no report names is listed as blocked, never dropped. */
export function mergeReports(groups: readonly GroupResult[]): { exitCode: number; report: Record<string, unknown>; summary: string } {
  const cases: Array<Case & { group: number }> = [];
  for (const g of groups) {
    const got = g.report?.cases ?? [];
    cases.push(...got.map((c) => ({ ...c, group: g.n })));
    const named = new Set(got.map((c) => c.id.toUpperCase()));
    for (const id of g.cases.split(',')) {
      if (id.toLowerCase() === 'all' || named.has(id.toUpperCase())) continue;
      const why = g.exit === null ? 'the group had not finished' : `the group ended with exit ${g.exit} without reporting it`;
      cases.push({ id, status: 'blocked', reason: why, checks: [], group: g.n });
    }
  }
  const count = (s: string): number => cases.filter((c) => c.status === s).length;
  const first = groups.find((g) => g.report)?.report;
  // The process exits alone cannot pass a run: the cases count too, and a group that reported nothing is not a pass.
  const exitCode = worstExit([
    ...groups.map((g) => g.exit ?? 2),
    ...groups.map((g) => g.report?.cases?.length ? 0 : 2),
    ...cases.map((c) => c.status === 'pass' ? 0 : c.status === 'fail' ? 1 : 3),
  ]);
  const lines = [
    '# Release check (fan)',
    '',
    `${groups.length} private servers side by side. Client commit ${first?.clientCommit ?? '?'}. Server build: ${first?.serverBuild ?? '?'}.`,
    `${count('pass')} pass, ${count('fail')} fail, ${count('blocked')} blocked. Exit ${exitCode}.`,
    '',
    '| Group | Cases | Exit | Seconds |',
    '|---|---|---|---|',
    ...groups.map((g) => `| g${g.n} | ${g.cases} | ${g.exit ?? 'running'} | ${g.seconds} |`),
    '',
    '| Group | Case | Result | Checks | Seconds | Title | Why |',
    '|---|---|---|---|---|---|---|',
    ...cases.map((c) => `| g${c.group} | ${c.id} | ${c.status.toUpperCase()} | ${(c.checks ?? []).filter((x) => x.state === 'pass').length}/${(c.checks ?? []).length} | ${Math.round((c.durationMs ?? 0) / 1000)} | ${cell(c.title ?? '')} | ${cell(c.reason ?? '')} |`),
    '',
    'Each group\'s own report and evidence are in its folder, g<number>.',
  ];
  return { exitCode, report: { schema: 1, exitCode, groups: groups.map(({ n, cases: c, exit, seconds }) => ({ n, cases: c, exit, seconds })), cases }, summary: `${lines.join('\n')}\n` };
}
