/**
 * probe-sweepb-world — live checks for the SWEEP1006B world-objects fixes,
 * one client against ACE:
 *  radius.noncreature  every non-creature server object with a Setup (chests,
 *                      doors, portals, lifestones…) reports Setup radius/height
 *                      × ObjScale to MoveTo (targetInfo), not 0
 *                      (CPartArray::GetRadius/GetHeight @ 005180a0/005180b0)
 *  radius.creature     creatures report Setup radius/height × ObjScale (no 0.3 fallback)
 *  radius.rescale      a live ObjScale change (setObjectScale) rescales the cylinder
 * (The anim.dungeon / anim.scenery checks read the three.js nodes the old StaticAnimationDriver
 * animated; C3-z deleted those meshes, acgl2 draws the loops: tools/acgl2-live-*.ts and
 * tests/verify-acgl2-static-anim*.ts cover them.)
 * Writes verification/sweepb-world/{results.json,*.png}; exits 1 on a failure.
 *
 * Usage: AC_BASE=http://localhost:3000/ npx tsx tools/probe-sweepb-world.ts [--only a,b]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { enterWorld, teleloc, telepoi, REPO } from './lib/game-session.js';

const OUT = `${REPO}/verification/sweepb-world`;
const ONLY = (() => { const i = process.argv.indexOf('--only'); return i >= 0 ? new Set(process.argv[i + 1].split(',')) : null; })();
const want = (k: string) => !ONLY || [...ONLY].some((o) => k.startsWith(o));

interface CylRow { name: string; guid: string; creature: boolean; setup: string; scale: number; radius: number; height: number; expR: number; expH: number }

/** Every placed server object with a Setup: its targetInfo cylinder vs Setup × mesh scale. */
function cylinders(page: Page): Promise<CylRow[]> {
  return page.evaluate(`(() => {
    const ac = window.__ac; const som = ac.serverObjectManager; const smr = ac.setupModelRenderer;
    const rows = [];
    for (const o of som.objects.values()) {
      if (!(o.record && o.record.geometry) || !o.setupId || o.wielderId || o.containerId || som.projectiles?.has?.(o.guid)) continue;
      const t = som.targetInfo(o.guid); if (!t) continue;
      const s = smr.loadSetupModel(o.setupId); const k = o.record.objScale || 1;
      rows.push({ name: o.name, guid: o.guid.toString(16), creature: (o.itemType & 0x10) !== 0, setup: o.setupId.toString(16), scale: k,
        radius: t.radius, height: t.height, expR: (s ? s.radius : 0) * k, expH: (s ? s.height : 0) * k });
    }
    return rows;
  })()`) as Promise<CylRow[]>;
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const results: Record<string, unknown> = { at: new Date().toISOString() };
  const fails: string[] = [];
  const record = (k: string, ok: boolean, detail: unknown) => { results[k] = { ok, detail }; if (!ok) fails.push(k); console.log(`${ok ? 'PASS' : 'FAIL'} ${k}: ${JSON.stringify(detail).slice(0, 600)}`); };
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-4;
  const { browser, page } = await enterWorld({ settleMs: 4000 });
  try {
    await page.evaluate(() => (window as any).acDebug?.freezeTimeOfDay?.(0.5));
    await telepoi(page, 'holtburg', 20_000);

    if (want('radius')) {
      const rows = await cylinders(page);
      const non = rows.filter((r) => !r.creature);
      const cre = rows.filter((r) => r.creature);
      const bad = (rs: CylRow[]) => rs.filter((r) => !near(r.radius, r.expR) || !near(r.height, r.expH));
      if (want('radius.noncreature')) {
        record('radius.noncreature', non.some((r) => r.radius > 0) && bad(non).length === 0,
          { count: non.length, withRadius: non.filter((r) => r.radius > 0).length, sample: non.slice(0, 8), mismatches: bad(non).slice(0, 8) });
      }
      if (want('radius.creature')) {
        record('radius.creature', cre.length > 0 && bad(cre).length === 0 && !cre.some((r) => r.radius === 0.3 && r.expR !== 0.3),
          { count: cre.length, sample: cre.slice(0, 8), mismatches: bad(cre).slice(0, 8) });
      }
      if (want('radius.rescale')) {
        const pick = non.find((r) => r.radius > 0) ?? cre.find((r) => r.radius > 0);
        if (!pick) record('radius.rescale', false, 'no object with a radius');
        else {
          const after = await page.evaluate(`(() => {
            const som = window.__ac.serverObjectManager; const g = 0x${pick.guid};
            const before = som.getObject(g).record.objScale;
            som.setObjectScale(g, before * 1.5); const t = som.targetInfo(g);
            som.setObjectScale(g, before); const back = som.targetInfo(g);
            return { radius: t.radius, height: t.height, backRadius: back.radius };
          })()`) as { radius: number; height: number; backRadius: number };
          record('radius.rescale', near(after.radius, pick.expR * 1.5) && near(after.height, pick.expH * 1.5) && near(after.backRadius, pick.radius),
            { pick, after });
        }
      }
    }
  } finally {
    results.fails = fails;
    writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 1));
    await browser.close();
  }
  if (fails.length) { console.error(`FAILED: ${fails.join(', ')}`); process.exit(1); }
}
main().catch((e) => { console.error(e); process.exit(1); });
