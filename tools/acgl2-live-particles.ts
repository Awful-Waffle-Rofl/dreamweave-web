/**
 * acgl2-live-particles: the live "acgl2 is the only particle drawer" check (debug build). It boots a scenario, waits for the world feed, and reads what the page holds for particles:
 * the emitters three simulates (`spellEffects.activeCount`), what acgl2 drew for them (`acgl2.particles.stats`: emitters, instances) and for the sky (`acgl2.skyParticles`), and
 * that three holds NO particle mesh (no `particle_gfx<n>` node and no InstancedMesh under a `particles_<id>` node). One screenshot is saved.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-particles.ts --scenario eastham-square-classic --label c5a-torch --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/particles.json` and `particles.png`. The verdict `ok`: acgl2 healthy, `--min-emitters` world emitters adopted (default 1), their instances laid out
 * (`--min-instances`, default 1), `--min-sky-instances` sky instances (default 0; a rain scenario passes 1), and zero three particle meshes. Exit 0 when ok, 4 when not, 3 when
 * the page did not load or has no acgl2 contract. Never reads `location.search`.
 * `--day-group <index|name>` and `--sky-emitters hidden|shown` replace those two pins of the scenario (a rain check on an outdoor spot: `--scenario eastham-square-classic --day-group Rainy`).
 *
 * The three-mesh checks (`threeMeshes`, `threeInstanced`) are regression guards only: three no longer builds particle meshes, so they read 0 on any healthy build. The live evidence
 * that particles are drawn is acgl2's own books (`world`, `sky`).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

/** Page task: the particle books of the page. Plain data only (no THREE objects leave the page). */
export const PARTICLES_JS = `(() => {
  const ac = window.__ac, h = ac && ac.acgl2;
  const g = h && typeof h.debugInstance === 'function' ? h.debugInstance() : null;
  const world = g && g.particles ? JSON.parse(JSON.stringify(g.particles.stats)) : null;
  const sky = g && g.skyParticles ? g.skyParticles.map((l) => JSON.parse(JSON.stringify(l.stats))) : null;
  let threeSimulated = null, threeMeshes = null, threeInstanced = null;
  if (ac && ac.spellEffects) {
    threeSimulated = ac.spellEffects.activeCount;
    threeMeshes = 0; threeInstanced = 0;
    ac.sceneManager.scene.traverse((o) => {
      if (typeof o.name === 'string' && o.name.startsWith('particle_gfx')) threeMeshes++;
      if (o.isInstancedMesh && o.parent && typeof o.parent.name === 'string' && o.parent.name.startsWith('particles_')) threeInstanced++;
    });
  }
  // C5b: where the emitters' parent frames come from, and (for an object with a part emitter) the record's part frames against the three part node they replace.
  let selfClaim = null, selfChecked = null, selfMaxDelta = null, selfSet = null;
  let recordEmitters = null, nodeEmitters = null, partChecked = null, partMissing = null, partMaxDelta = null, claimedObjects = null;
  if (ac && ac.spellEffects && ac.serverObjectManager) {
    recordEmitters = 0; nodeEmitters = 0; partChecked = 0; partMissing = 0; partMaxDelta = 0; claimedObjects = 0;
    ac.spellEffects.forEachSystem((s) => { const k = s.parentKind; if (k === 'record') recordEmitters++; else if (k === 'node') nodeEmitters++; });
    const som = ac.serverObjectManager, p = { x: 0, y: 0, z: 0 }, q = { x: 0, y: 0, z: 0, w: 1 };
    // C1b-3c: nothing poses a server object's or the player's part nodes any more, so the record's part frame is compared with what the animation hands it (partFramesOf: the posed
    // frames the record is written from) composed with the root's pose: pos + quat * (objScale * (x, z, y)), orientation quat * (-x, -z, -y, w).
    const expectWorld = (rec, f, out) => {
      const s = rec.objScale, x = f.origin.x * s, y = f.origin.z * s, z = f.origin.y * s, qx = rec.quat[0], qy = rec.quat[1], qz = rec.quat[2], qw = rec.quat[3];
      const ix = qw * x + qy * z - qz * y, iy = qw * y + qz * x - qx * z, iz = qw * z + qx * y - qy * x, iw = -qx * x - qy * y - qz * z;
      out.x = ix * qw + iw * -qx + iy * -qz - iz * -qy + rec.pos[0];
      out.y = iy * qw + iw * -qy + iz * -qx - ix * -qz + rec.pos[1];
      out.z = iz * qw + iw * -qz + ix * -qy - iy * -qx + rec.pos[2];
    };
    const e = { x: 0, y: 0, z: 0 };
    const check = (rec, mesh, guid) => {
      if (!rec || !(rec.wantPartFrames > 0) || !mesh) return;
      claimedObjects++;
      for (let i = 0; i < rec.partFrameSet.length; i++) {
        if (rec.partFrameSet[i] === 0) continue;
        const frames = som.partFramesOf(guid);
        if (!frames) continue; // an idle creature with no motion table has no animation: its record holds the rest frames and there is no posed frame to compare
        const f = frames[i];
        if (!f) { partMissing++; continue; }
        rec.partWorldFrameInto(i, p, q);
        expectWorld(rec, f, e);
        partChecked++;
        partMaxDelta = Math.max(partMaxDelta, Math.abs(e.x - p.x), Math.abs(e.y - p.y), Math.abs(e.z - p.z));
      }
    };
    for (const o of som.getAllObjects().values()) check(o.record, o.record && o.record.geometry ? o.record : null, o.guid);
    const pre = partChecked, preD = partMaxDelta;
    // C1b-3e-3: the player has no node to compare the record's part frames with, so the self is NOT checked here: selfChecked stays 0 and the report says so (selfNodeCheck).
    selfClaim = som.records.self.wantPartFrames ?? 0; selfChecked = partChecked - pre; selfSet = Array.from(som.records.self.partFrameSet || []).filter((v) => v === 1).length;
    selfMaxDelta = selfChecked > 0 ? partMaxDelta : 0; void preD;
  }
  return { selfNodeCheck: 'unavailable: the player has no node since C1b-3e-3', selfClaim, selfChecked, selfSet, selfMaxDelta, recordEmitters, nodeEmitters, claimedObjects, partChecked, partMissing, partMaxDelta, enabled: h ? !!h.enabled : null, healthOk: window.acDebug && typeof window.acDebug.acgl2Info === 'function' ? !!(window.acDebug.acgl2Info() || {}).healthOk : null, world, sky, threeSimulated, threeMeshes, threeInstanced };
})()`;

interface Reading {
  enabled: boolean | null; healthOk: boolean | null;
  world: { emitters: number; particles: number; instances: number; refused: number; dropped: number; degradedOut: number } | null;
  sky: Array<{ emitters: number; instances: number }> | null;
  threeSimulated: number | null; threeMeshes: number | null; threeInstanced: number | null;
  selfClaim?: number | null; selfChecked?: number | null; selfSet?: number | null; selfMaxDelta?: number | null;
  recordEmitters: number | null; nodeEmitters: number | null; claimedObjects: number | null; partChecked: number | null; partMissing: number | null; partMaxDelta: number | null;
}

export function verdict(r: Reading, minEmitters: number, minInstances: number, minSky: number): { ok: boolean; why: string[] } {
  const why: string[] = [];
  if (r.enabled !== true) why.push('acgl2 not enabled');
  if (r.healthOk !== true) why.push('acgl2 instance not healthy');
  if (!r.world || r.world.emitters < minEmitters) why.push(`world emitters ${r.world?.emitters ?? 'n/a'} < ${minEmitters}`);
  if (!r.world || r.world.instances < minInstances) why.push(`world instances ${r.world?.instances ?? 'n/a'} < ${minInstances}`);
  const skyInstances = (r.sky ?? []).reduce((n, l) => n + l.instances, 0);
  if (skyInstances < minSky) why.push(`sky instances ${skyInstances} < ${minSky}`);
  if (r.threeMeshes === null || r.threeMeshes !== 0) why.push(`three particle_gfx nodes: ${r.threeMeshes ?? 'n/a'} (want 0)`);
  if (r.threeInstanced === null || r.threeInstanced !== 0) why.push(`three instanced meshes under particles_ nodes: ${r.threeInstanced ?? 'n/a'} (want 0)`);
  return { ok: why.length === 0, why };
}

/** C5b: `--min-record-emitters N` wants N emitters riding an object record, and every part frame of a claimed object that still has a three part node within 1 mm of it (a dormant part has no node: `partMissing`, reported, not a failure). */
export function recordVerdict(r: Reading, minRecord: number, minPartChecks: number): { ok: boolean; why: string[] } {
  const why: string[] = [];
  if (minRecord > 0 && (r.recordEmitters ?? 0) < minRecord) why.push(`record emitters ${r.recordEmitters ?? 'n/a'} < ${minRecord}`);
  if (minPartChecks > 0 && (r.partChecked ?? 0) < minPartChecks) why.push(`part frames checked ${r.partChecked ?? 'n/a'} < ${minPartChecks}`);
  if ((r.partChecked ?? 0) > 0 && (r.partMaxDelta ?? 0) > 1e-3) why.push(`record part frame differs from the posed frames the animation wrote by ${r.partMaxDelta}`);
  return { ok: why.length === 0, why };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-classic'), label = flag('label', 'acgl2-live-particles');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const minEmitters = Number(flag('min-emitters', '1')), minInstances = Number(flag('min-instances', '1')), minSky = Number(flag('min-sky-instances', '0'));
  const minRecord = Number(flag('min-record-emitters', '0')), minPartChecks = Number(flag('min-part-checks', '0'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dayGroup = flag('day-group', ''), skyEmitters = flag('sky-emitters', '');
  if (dayGroup !== '' || skyEmitters !== '') { // a weather check on an outdoor spot: the scenario's own pins, with these two replaced
    const pins = { ...scenario.pins } as { dayGroup: number | string; skyEmitters: 'hidden' | 'shown' };
    if (dayGroup !== '') pins.dayGroup = /^\d+$/.test(dayGroup) ? Number(dayGroup) : dayGroup;
    if (skyEmitters === 'hidden' || skyEmitters === 'shown') pins.skyEmitters = skyEmitters;
    (scenario as { pins: unknown }).pins = { ...scenario.pins, ...pins };
  }
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[live-particles] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[live-particles] the page has no acgl2 contract (a player build, or acgl2 did not install)'); return 3; }
      await page.waitForTimeout(8000); // the world feed streams its blocks in over frames; the emitters start as their objects do
      const castId = Number(flag('cast', '0'));
      let reading: Reading;
      let cap: { url: string | null; lit: number };
      if (castId > 0) {
        // C5b: a spell cast by the local player (its windup puts part emitters on the caster's hands). Mid-effect: the census reads the record's part frames against the three
        // part nodes at three moments of the cast, keeping the worst delta, and the screenshot is taken at the middle one.
        await page.evaluate(`(() => { const c = window.acDebug.sendChat; c('@god'); c('@addspell ${castId}'); })()`);
        await page.waitForTimeout(2500);
        await page.evaluate(`window.__castSpell(${castId}, null)`);
        let worst = 0, maxClaim = 0, maxChecked = 0, best: Reading | null = null, shot: { url: string | null; lit: number } | null = null;
        for (let k = 0; k < 14; k++) {
          await page.waitForTimeout(150);
          const r = await page.evaluate(PARTICLES_JS) as Reading;
          worst = Math.max(worst, r.selfMaxDelta ?? 0);
          maxChecked = Math.max(maxChecked, r.selfChecked ?? 0);
          if ((r.selfClaim ?? 0) > maxClaim || best === null) { maxClaim = Math.max(maxClaim, r.selfClaim ?? 0); best = r; shot = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number }; }
        }
        reading = { ...best!, selfMaxDelta: worst, selfClaim: maxClaim, selfChecked: maxChecked };
        cap = shot!;
        log(`[live-particles] cast ${castId}: self part-emitter claim ${reading.selfClaim}, self part frames written ${reading.selfSet}, compared with a three node ${reading.selfChecked}, worst delta over the cast ${worst}`);
      } else {
        cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
        reading = await page.evaluate(PARTICLES_JS) as Reading;
      }
      const url = cap.url;
      const hasPng = typeof url === 'string' && url.startsWith('data:image/png;base64,');
      if (hasPng) writeFileSync(join(dir, 'particles.png'), Buffer.from((url as string).slice(22), 'base64'));
      const v0 = verdict(reading, minEmitters, minInstances, minSky), rv = recordVerdict(reading, minRecord, minPartChecks);
      const v = { ok: v0.ok && rv.ok, why: [...v0.why, ...rv.why] };
      writeFileSync(join(dir, 'particles.json'), JSON.stringify({ scenario: scenarioName, ...reading, png: hasPng, litFraction: cap.lit, ok: v.ok && hasPng, why: v.why }, null, 2) + '\n');
      log(`[live-particles] ${scenarioName}: three simulates ${reading.threeSimulated}, acgl2 world emitters ${reading.world?.emitters} instances ${reading.world?.instances}, sky ${JSON.stringify(reading.sky)}, emitters on records ${reading.recordEmitters} / on nodes ${reading.nodeEmitters}, part frames checked ${reading.partChecked} (max delta ${reading.partMaxDelta}, no node ${reading.partMissing}), three meshes ${reading.threeMeshes}/${reading.threeInstanced}, png=${hasPng} -> ${v.ok && hasPng ? 'OK' : 'NOT OK: ' + v.why.join('; ')}`);
      return v.ok && hasPng ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-particles\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[live-particles] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    process.exit(code);
  });
}
