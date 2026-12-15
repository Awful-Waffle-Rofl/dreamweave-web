/**
 * The live object-light check (C1b-3f-4): the Setup lights of server objects as the host says it has them against what acgl2 holds, and what a NoDraw / light-off does to them.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-object-lights.ts --scenario dungeon-1 [--label lights-dungeon-1] [--runs-dir runs-acgl2] [--spawn 22857]
 *
 * Stages (one session; the account must be an admin, `@create` needs it):
 *   A  census: the host's objects that carry lights (a Setup with LightInfo and PhysicsState LightingOn, `ServerObjectManager.carriesLights` read as its two fields) against
 *      `acgl2Info().lights` (litObjects: objects acgl2 holds with lights; objectStatic / objectDynamic: the lights of those in the pool cells last frame).
 *   B  `@create <wcid>` (default 22857, a Tiki Torch, Setup 0x020009a3): the host's lit count and acgl2's litObjects both rise by one.
 *   C  the torch set NoDraw (retail set_nodraw: the lights stay): litObjects and the pool's lights do not change, the object is unfiled.
 *   D  LightingOn cleared on the NoDraw torch (set_state: DestroyLights): litObjects falls by one.
 *   E  NEVER DRAWN: the torch arrives NoDraw from its first sighting (the host's createObject is given PhysicsState | NoDraw for its guid, then the player goes away and comes back, so the
 *      server sends the CreateObject again): acgl2 builds it undrawn and its lights are in the pool (the base never built it: no lights).
 * `--census-only` stops after A and prints the census (the cost of the lit-object exemption in a dense interior).
 * Exit: 0 pass, 4 a stage's expectation failed, 3 the page, acgl2 or the spawn did not come up. Writes <runs-dir>/<label>/object-lights.json (counts only: no account, URL or guid of a player).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

/** What one stage reads: no backtick may appear in this string. `torchGuid` (0 = none) is read back with the counts. */
const READ_JS = (torchSetup: number, ignore: number[]): string => `(() => {
  const ac = window.__ac, T = window.__twin;
  const realRaf = window.requestAnimationFrame;
  for (let i = 0; i < 6; i++) { window.requestAnimationFrame = () => 0; try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; } }
  const som = ac.serverObjectManager, all = som.getAllObjects();
  const info = window.acDebug && typeof window.acDebug.acgl2Info === 'function' ? window.acDebug.acgl2Info() : null;
  if (!info) return { ok: false, torchesSeen: [], hostLit: 0, hostLitDrawn: 0, hostLitFloodCulled: 0, torch: null, acgl2: null, objectsDrawn: null };
  const ignore = new Set(${JSON.stringify(ignore)});
  let hostLit = 0, hostLitDrawn = 0, hostLitFloodCulled = 0, torch = null, torchesSeen = [];
  for (const o of all.values()) {
    const lit = o.setupHasLights === true && (o.physicsState & 0x800) !== 0;
    if (lit) { hostLit++; if (o.record && o.record.drawn) hostLitDrawn++; if (o._culledByCell === true) hostLitFloodCulled++; }
    if (o.setupId === ${torchSetup}) torchesSeen.push(o.guid);
    if (o.setupId === ${torchSetup} && !ignore.has(o.guid)) torch = { guid: o.guid, state: o.physicsState >>> 0, lit, drawn: !!(o.record && o.record.drawn), culled: o._culledByCell === true };
  }
  const L = info.lights || null;
  return { torchesSeen, ok: !!info.built && !!info.healthOk, hostLit, hostLitDrawn, hostLitFloodCulled, torch,
    acgl2: L ? { litObjects: L.litObjects, objectStatic: L.objectStatic, objectDynamic: L.objectDynamic, dynamicLights: L.dynamicLights } : null,
    objectsDrawn: info.objects ? info.objects.drawn : null };
})()`;

interface Read {
  torchesSeen: number[]; ok: boolean; hostLit: number; hostLitDrawn: number; hostLitFloodCulled: number;
  torch: { guid: number; state: number; lit: boolean; drawn: boolean; culled: boolean } | null;
  acgl2: { litObjects: number; objectStatic: number; objectDynamic: number; dynamicLights: number } | null;
  objectsDrawn: number | null;
}

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'dungeon-1');
  const label = arg('label', `lights-${scenarioName}`);
  if (!/^[A-Za-z0-9._-]+$/.test(label)) { console.error('[object-lights] --label may hold letters, digits, dot, underscore and hyphen only'); return 2; }
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const wcid = Number(arg('spawn', '22857')), torchSetup = Number(arg('torch-setup', String(0x020009a3)));
  const log = (s: string): void => { console.error(redactAll(s)); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[object-lights] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[object-lights] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[object-lights] game loop not found'); return 3; }
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[object-lights] acgl2 not built'); return 3; }
      let ignore: number[] = [];
      const read = async (): Promise<Read> => await page.evaluate(READ_JS(torchSetup, ignore)) as Read;
      const A = await read();
      ignore = A.torchesSeen; // torches already standing there are not the spawned one
      if (!A.ok || A.acgl2 === null) { log('[object-lights] acgl2 is not up or reports no lights'); return 3; }
      console.log(`[object-lights] census ${scenarioName}: host lit objects ${A.hostLit} (drawn ${A.hostLitDrawn}, culled by a cell ${A.hostLitFloodCulled}); acgl2 litObjects ${A.acgl2.litObjects}, pool object lights static ${A.acgl2.objectStatic} dynamic ${A.acgl2.objectDynamic}; objects drawn ${A.objectsDrawn}`);
      if (process.argv.includes('--census-only')) {
        const dir0 = join(runsDir, label);
        mkdirSync(dir0, { recursive: true });
        writeFileSync(join(dir0, 'object-lights.json'), JSON.stringify({ scenario: scenarioName, census: A }, null, 1) + '\n');
        return 0;
      }
      // B: spawn the torch next to the player and wait for it to be in the host's list and in acgl2.
      await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(`@create ${wcid}`)})`); // the chat path an admin's own typing takes (game-session adminCommand)
      let B = A;
      for (let i = 0; i < 40; i++) { await page.waitForTimeout(500); B = await read(); if (B.torch !== null && B.acgl2 !== null && B.acgl2.litObjects > A.acgl2.litObjects) break; }
      if (B.torch === null) { log(`[object-lights] @create ${wcid} produced no object of setup 0x${torchSetup.toString(16)} (admin account? wrong setup id?)`); return 3; }
      const guid = B.torch.guid;
      // C: NoDraw (0x20): unfiled, lights stay. D: LightingOn (0x800) cleared: lights destroyed.
      const setState = async (mask: number, on: boolean): Promise<void> => { await page.evaluate(`(() => { const som = window.__ac.serverObjectManager, o = som.getObject(${guid}); som.setPhysicsState(${guid}, (${on ? `(o.physicsState | ${mask})` : `(o.physicsState & ~${mask})`}) >>> 0); })()`); await page.waitForTimeout(1500); };
      await setState(0x20, true);
      const C = await read();
      await setState(0x800, false);
      const D = await read();
      const lights = (r: Read): number => (r.acgl2 ? r.acgl2.objectStatic + r.acgl2.objectDynamic : -1);
      // E: the torch comes back as a CreateObject that says NoDraw (the page's host is patched for its guid), after the player left the area and returned.
      await page.evaluate(`(() => { const som = window.__ac.serverObjectManager, orig = som.createObject.bind(som); window.__origCreate = orig; som.createObject = (d, u) => orig(d && d.guid === ${guid} ? { ...d, physicsState: (d.physicsState | 0x20) >>> 0 } : d, u); })()`);
      const away = deps.loadScenario(arg('away', 'holtburg-away'));
      const wentAway = await deps.goto(page, away);
      await page.waitForTimeout(4000);
      const back = await deps.goto(page, scenario);
      if (!back.arrived) { log(`[object-lights] back at ${scenarioName}: ${gotoFailureText(back)}`); return 3; }
      let E = await read();
      for (let i = 0; i < 30; i++) { if (E.torch !== null && E.torch.guid === guid) break; await page.waitForTimeout(500); E = await read(); }
      void wentAway;
      const checks: Array<[string, boolean]> = [
        ['A acgl2 holds a lit object for every lit host object it took (litObjects <= hostLit, and equal when the host culled none)', A.acgl2.litObjects <= A.hostLit && (A.hostLitFloodCulled > 0 || A.acgl2.litObjects === A.hostLit)],
        ['B the spawned torch is lit on the host and acgl2 gained exactly one lit object', B.torch.lit && B.acgl2 !== null && B.acgl2.litObjects === A.acgl2.litObjects + 1],
        ['B the torch lights reach the pool (more object lights than before)', lights(B) > lights(A)],
        ['C NoDraw: the torch is not drawn, acgl2 still holds the same lit objects', C.torch !== null && !C.torch.drawn && C.acgl2 !== null && C.acgl2.litObjects === B.acgl2!.litObjects],
        ['C NoDraw: the pool still has the torch\'s lights (retail set_nodraw keeps them)', lights(C) === lights(B)],
        ['D LightingOn cleared: acgl2 drops the torch (litObjects back to the census) and its lights', D.acgl2 !== null && D.acgl2.litObjects === A.acgl2.litObjects && lights(D) === lights(A)],
        ['E never drawn: the torch is back as NoDraw from its first sighting, not drawn, and acgl2 holds it lit all the same (litObjects as at B)', E.torch !== null && E.torch.guid === guid && (E.torch.state & 0x20) !== 0 && !E.torch.drawn && E.acgl2 !== null && E.acgl2.litObjects === B.acgl2!.litObjects],
        ['E never drawn: its lights reach the pool (as at B)', lights(E) === lights(B)],
      ];
      for (const [n, ok] of checks) console.log(`[object-lights] ${ok ? 'PASS' : 'FAIL'} ${n}`);
      console.log(`[object-lights] hostLit A=${A.hostLit} B=${B.hostLit} C=${C.hostLit} D=${D.hostLit} E=${E.hostLit}; litObjects A=${A.acgl2.litObjects} B=${B.acgl2?.litObjects} C=${C.acgl2?.litObjects} D=${D.acgl2?.litObjects} E=${E.acgl2?.litObjects}; pool object lights A=${lights(A)} B=${lights(B)} C=${lights(C)} D=${lights(D)} E=${lights(E)}`);
      const dir = join(runsDir, label);
      mkdirSync(dir, { recursive: true });
      const strip = (r: Read): Omit<Read, 'torch'> & { torch: Omit<NonNullable<Read['torch']>, 'guid'> | null } => ({ ...r, torch: r.torch ? { state: r.torch.state, lit: r.torch.lit, drawn: r.torch.drawn, culled: r.torch.culled } : null });
      writeFileSync(join(dir, 'object-lights.json'), JSON.stringify({ scenario: scenarioName, spawn: wcid, A: strip(A), B: strip(B), C: strip(C), D: strip(D), E: strip(E), checks: checks.map(([n, ok]) => ({ name: n, ok })) }, null, 1) + '\n');
      return checks.every(([, ok]) => ok) ? 0 : 4;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[object-lights] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});
