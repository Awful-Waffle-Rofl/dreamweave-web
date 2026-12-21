/**
 * boot-timeline: where the URL-login boot spends its time, as a PAIRED A/B in one job.
 *
 *   AC_BASE=http://localhost:3000/ npx tsx tools/boot-timeline.ts [--runs 4] [--settle-ms 9000] [--label x]
 *   (live: bash tools/boot-timeline.sh, submitted with --no-page; the wrapper serves this worktree on the plain dev edition)
 *
 * One browser session (one persistent OPFS), so the DAT cache is warm for every measured run. Arm A is the page as a player's boot runs
 * it (`?fastboot=0`), arm B is the TEST-ONLY fast boot (the default on a URL-login page; boot/fastTestBoot.ts). The two arms alternate
 * (A B A B ...) after one warm-up load that fills the cache, so background load hits both equally. Each run reads `window.__bootTimeline`
 * (marks in page ms; main.ts bootMark) once the `in_world` mark is there, prints the stage table, and the summary gives the median per stage.
 *
 * `--stay-checks` also loads the page with `?autoenter=false` and with a `?character=` that matches nothing and requires character select to be
 * built and EnterWorld not sent (the fast boot's negative cases; exit 4 when one fails).
 *
 * Exit codes: 0 ok; 3 a run never reached the world; 4 a stay check failed; 2 bad arguments.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gameUrl, openSession, redactSecrets, sessionArgs } from './lib/game-session.ts';

interface Row { name: string; ms: number; deltaMs: number }
type Arm = 'A' | 'B';

const argv = process.argv.slice(2);
const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d; };
const runs = Math.floor(Number(flag('runs', '4')));
const settleMs = Number(flag('settle-ms', '9000'));
const label = flag('label', 'boot-timeline');
const runsDir = resolve(flag('runs-dir', 'runs-boot-timeline'));
if (!(runs >= 1 && runs <= 12) || !(settleMs >= 0)) { console.error('boot-timeline: --runs wants 1..12 and --settle-ms a number'); process.exit(2); }

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length ? (s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2)) : NaN; };

async function oneRun(page: import('playwright').Page, arm: Arm): Promise<Row[] | null> {
  const url = gameUrl({ params: [['fastboot', arm === 'A' ? '0' : '1']] });
  await page.goto('about:blank');
  await page.waitForTimeout(settleMs); // the server releases the previous session
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const until = Date.now() + 120_000;
  while (Date.now() < until) {
    const rows = await page.evaluate(`(window.__bootTimeline || null)`).catch(() => null) as Row[] | null;
    if (rows && rows.some((r) => r.name === 'in_world')) return rows;
    await page.waitForTimeout(250);
  }
  return null;
}

/**
 * The fast boot's negative cases, live: with `?autoenter=false`, and with a `?character=` that matches nothing, the page must still build
 * character select (the `charselect_shown` mark) and must not send EnterWorld (no `enter_sent` mark) within `holdMs`.
 */
async function staysAtCharSelect(page: import('playwright').Page, extra: Array<[string, string]>, holdMs = 12_000): Promise<{ ok: boolean; names: string[] }> {
  const url = gameUrl({ params: [['fastboot', '1'], ...extra] });
  await page.goto('about:blank');
  await page.waitForTimeout(settleMs);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const until = Date.now() + 120_000;
  let names: string[] = [];
  while (Date.now() < until) {
    const rows = await page.evaluate(`(window.__bootTimeline || null)`).catch(() => null) as Row[] | null;
    names = rows?.map((r) => r.name) ?? [];
    if (names.includes('charselect_shown')) break;
    if (names.includes('enter_sent')) return { ok: false, names };
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(holdMs);
  const rows = await page.evaluate(`(window.__bootTimeline || null)`).catch(() => null) as Row[] | null;
  names = rows?.map((r) => r.name) ?? [];
  return { ok: names.includes('charselect_shown') && !names.includes('enter_sent') && !names.includes('in_world'), names };
}

async function main(): Promise<number> {
  const { browser, page } = await openSession({ ...sessionArgs(), timing: true, consoleFilter: /^\[AC:(DatCache|boot)\]/ });
  const results: Record<Arm, Row[][]> = { A: [], B: [] };
  let stayFailed = false;
  try {
    console.log(`[boot-timeline] ${redactSecrets(gameUrl({ params: [] }))}`);
    console.log('[boot-timeline] warm-up load (fills the DAT cache; not measured)');
    if (!(await oneRun(page, 'A'))) { console.error('[boot-timeline] the warm-up never reached the world'); return 3; }
    await page.waitForTimeout(20_000); // the cache write runs in the background after the first download
    for (let i = 0; i < runs; i++) {
      for (const arm of ['A', 'B'] as const) {
        const rows = await oneRun(page, arm);
        if (!rows) { console.error(`[boot-timeline] run ${i + 1} arm ${arm} never reached the world`); return 3; }
        results[arm].push(rows);
        console.log(`[boot-timeline] run ${i + 1} arm ${arm}: in_world at ${rows.find((r) => r.name === 'in_world')!.ms} ms`);
      }
    }
    if (argv.includes('--stay-checks')) {
      const cases: Array<[string, Array<[string, string]>]> = [['autoenter=false', [['autoenter', 'false']]], ['character=NoSuchCharacterXyz', [['character', 'NoSuchCharacterXyz']]]];
      for (const [name, extra] of cases) {
        const r = await staysAtCharSelect(page, extra);
        console.log(`[boot-timeline] stays at character select with ?${name}: ${r.ok ? 'YES' : 'NO'} (marks: ${r.names.join(',')})`);
        if (!r.ok) stayFailed = true;
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
  if (stayFailed) return 4;
  const names: string[] = [];
  for (const rs of [...results.A, ...results.B]) for (const r of rs) if (!names.includes(r.name)) names.push(r.name);
  const at = (rs: Row[][], n: string): number[] => rs.flatMap((rows) => rows.filter((r) => r.name === n).map((r) => r.ms));
  const dl = (rs: Row[][], n: string): number[] => rs.flatMap((rows) => rows.filter((r) => r.name === n).map((r) => r.deltaMs));
  const lines = ['stage                 A at   A +ms |  B at   B +ms', '---------------------------------------------'];
  for (const n of names) {
    const f = (x: number): string => (Number.isNaN(x) ? '-' : String(x)).padStart(6);
    lines.push(`${n.padEnd(20)} ${f(median(at(results.A, n)))} ${f(median(dl(results.A, n)))} | ${f(median(at(results.B, n)))} ${f(median(dl(results.B, n)))}`);
  }
  console.log(`\n[boot-timeline] median of ${runs} paired runs (A = player boot, B = fast test boot)\n${lines.join('\n')}`);
  mkdirSync(join(runsDir, label), { recursive: true });
  writeFileSync(join(runsDir, label, 'boot-timeline.json'), JSON.stringify({ runs, settleMs, results }, null, 2));
  return 0;
}

main().then((c) => process.exit(c), (e) => { console.error(redactSecrets(String(e?.stack ?? e))); process.exit(3); });
