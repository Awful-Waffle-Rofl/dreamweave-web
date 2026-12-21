/**
 * acgl2-ring-shots: gallery shots of the player ring (`playerRing`) ON versus OFF, for the owner's look review (W3). One login per scene; at each the key is switched on a High frame
 * (`__ac.gfx.setEffects`, nothing persisted), a few frames settle, and the canvas is read back as a PNG, then the same with the key off. The boom is pulled out to a third-person distance (the
 * scenario's own is 0 in some scenes: first person, where the ring is hidden by design). The page's own `gfxDebug.info().playerRing` (items written, ground lookups, the slope) is stored too.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-ring-shots.ts --label w3-ring --runs-dir runs-acgl2 [--scenes eastham-square,eastham-square-night,dungeon-1,door-hill-a9b4] [--boom 2.87]
 *
 * Output: `<runs-dir>/<label>/<scene>-on.png`, `<scene>-off.png` and `shots.json`. Exit 0 every shot taken, 4 one failed, 3 a page did not load. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

const SET_KEY_JS = (on: boolean): string => `(() => { const g = window.__ac.gfx; g.setEffects({ ...g.get().effects, playerRing: ${on} }, { persist: false }); return !!g.get().effects.playerRing; })()`;
const INFO_JS = `(() => { const d = window.__ac.gfxDebug; const i = d && d.info ? d.info() : null; return i ? i.playerRing || null : null; })()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const label = flag('label', 'w3-ring'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), boom = Number(flag('boom', '2.87')), settleMs = Number(flag('settle-ms', '10000'));
  const scenes = flag('scenes', 'eastham-square,eastham-square-night,dungeon-1,door-hill-a9b4').split(',').filter((x) => x !== '');
  const deps = defaultDeps(log, { argv });
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  const report: Record<string, unknown> = {};
  return deps.runLive(async () => {
    let exit = 0;
    const save = (): void => { writeFileSync(join(dir, 'shots.json'), JSON.stringify(report, null, 2)); };
    for (const name of scenes) {
      const scenario = { ...deps.loadScenario(name), cameraDistance: boom };
      const session = await deps.openSession(scenario);
      const page = session.page;
      try {
        const went = await deps.goto(page, scenario);
        if (!went.arrived) { log(`[ring] ${name}: ${gotoFailureText(went)}`); save(); return 3; }
        await page.waitForTimeout(settleMs);
        const row: Record<string, unknown> = {};
        for (const on of [true, false]) {
          const inForce = await page.evaluate(SET_KEY_JS(on)) as boolean;
          await page.waitForTimeout(2500);
          const cap = await page.evaluate(CAPTURE_LIT_JS(20)) as { url: string | null; lit: number };
          const ok = typeof cap.url === 'string' && cap.url.startsWith('data:image/png;base64,') && inForce === on;
          if (ok) writeFileSync(join(dir, `${name}-${on ? 'on' : 'off'}.png`), Buffer.from((cap.url as string).slice(22), 'base64'));
          else exit = 4;
          row[on ? 'on' : 'off'] = { ok, lit: cap.lit, info: await page.evaluate(INFO_JS) };
          log(`[ring] ${name} ${on ? 'on' : 'off'}: ${ok ? 'taken' : 'FAILED'}`);
        }
        report[name] = row;
      } finally {
        try { await session.close(); } finally { await deps.closeOwnPages(); }
      }
    }
    save();
    return exit;
  });
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(String(e)); process.exit(1); });
