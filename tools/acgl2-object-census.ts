/**
 * The acgl2-only object census: every server object the host says is live, in range and in the frustum must appear in acgl2's feed with a drawn stamp, or carry an expected reason
 * (NoDraw, no setup, not live, held item judged by its holder, outside or on the edge of the frustum, culled by cell). The reference is the host's own object records and a plain
 * frustum test of their positions against the world camera's matrices; three is never asked, and `knobs.threeOff` is ON for the whole run (no three arm). Pure parts and the
 * redaction rules: tools/lib/acgl2-object-census-lib.ts; method and limits: docs/acgl2-verify.md. Needs a debug build, so run it through the live wrapper:
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-object-census.ts --scenario eastham-square --preset high --label census-eastham [--runs-dir runs-acgl2] [--warm 30] [--edge-margin 0.1] [--range-m N] [--min-judged 1]
 *
 * Output: <runs-dir>/<label>/object-census.json (placeholders only: a player's guid and name are `player#N` / `<player N>`, the own character `<own-player>`; no account, no URL) and the tables on stdout.
 * Exit: 0 pass, 4 an object that is live, in range and in the frustum is missing from the feed, 3 a control failed (acgl2 off, three-off knob not on, camera unreadable, nothing judged).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ItemType, ObjectDescriptionFlag } from '@ac/shared';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { knobsJs, scenarioAtPreset } from './lib/acgl2-missing-census-lib.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { formatCensus, judgeCensus, objectCensusJs, savedCensus, type CensusCapture } from './lib/acgl2-object-census-lib.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'eastham-square');
  const wantPreset = arg('preset', '');
  if (wantPreset && wantPreset !== 'high' && wantPreset !== 'classic') { console.error(`[object-census] --preset must be high or classic (got ${wantPreset})`); return 2; }
  const label = arg('label', `census-${scenarioName}${wantPreset ? '-' + wantPreset : ''}`);
  if (!/^[A-Za-z0-9._-]+$/.test(label)) { console.error('[object-census] --label may hold letters, digits, dot, underscore and hyphen only'); return 2; }
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const warm = Number(arg('warm', '30')), edgeMargin = Number(arg('edge-margin', '0.1')), minJudged = Number(arg('min-judged', '1'));
  const rangeArg = arg('range-m', '');
  const rangeM = rangeArg ? Number(rangeArg) : undefined;
  if (![warm, edgeMargin, minJudged].every((v) => Number.isFinite(v) && v >= 0) || (rangeM !== undefined && !(rangeM > 0))) { console.error('[object-census] --warm, --edge-margin and --min-judged must be numbers >= 0, --range-m a number > 0'); return 2; }
  const log = (s: string): void => { console.error(redactAll(s)); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const base = deps.loadScenario(scenarioName);
  const scenario = wantPreset === 'high' || wantPreset === 'classic' ? scenarioAtPreset(base, wantPreset) : base;
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[object-census] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[object-census] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[object-census] game loop not found'); return 3; }
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[object-census] acgl2 not built'); return 3; }
      let cap: CensusCapture;
      try {
        const k = await page.evaluate(knobsJs({ threeOff: true, takeover: false })) as { ok: boolean; why?: string };
        if (!k.ok) { log(`[object-census] ${k.why}`); return 3; }
        await page.evaluate('window.acDebug.setAcgl2(true)');
        cap = await page.evaluate(objectCensusJs({ itemTypeCreature: ItemType.Creature as number, descFlagPlayer: ObjectDescriptionFlag.Player as number }, warm)) as CensusCapture;
      } finally {
        await page.evaluate(knobsJs('restore')).catch(() => undefined);
        await page.evaluate('window.acDebug && window.acDebug.setAcgl2 && window.acDebug.setAcgl2(false)').catch(() => undefined);
      }
      const report = judgeCensus(cap, { edgeMargin, rangeM, minJudged });
      const dir = join(runsDir, label);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'object-census.json'), JSON.stringify(savedCensus(scenarioName, scenario.preset, cap, report), null, 1) + '\n');
      console.log(formatCensus(scenarioName, report));
      log(`[object-census] wrote ${join(dir, 'object-census.json')}`);
      return report.exitCode;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[object-census] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});
