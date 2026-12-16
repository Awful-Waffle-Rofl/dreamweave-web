/**
 * acgl2-light-shots: the indoor / dungeon lighting A/B. ONE login on ONE build (the page at AC_BASE) walks a list of poses (a dungeon with wall torches, a building doorway crossed in
 * steps) and takes a PNG plus the page's own lighting state at each, for the pre-acgl2 reference (`--driver three`, fdf0e334) or the acgl2 tip (`--driver acgl2`).
 *
 *   bash tools/acgl2-light-ab.sh                 (serves both builds and runs this twice)
 *   AC_BASE=http://localhost:3231/ npx tsx tools/acgl2-light-shots.ts --driver acgl2 --out runs-acgl2/light-cand [--presets high,classic] [--sets door,dungeon]
 *
 * Poses (`POSES`): `door` = the Holtburg inn's ground-floor room walked west to its west doorway (the boom trails west, so the camera crosses the threshold while the player is still
 * inside) plus the Eastham cottage doorway from outside; `dungeon` = the torch room of dungeon 0x604A (two standing torches on opposite walls) at four headings.
 * The world look is pinned by the scenario (noon, day group 0). Never reads or logs `location.search` (the login rides in it).
 *
 * Exit: 0 every pose taken, 4 a pose failed, 2 usage, 3 the page never loaded.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import { telelocFor, type PerfScenario } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';
import { acHeadingToYaw } from '../packages/renderer/src/scene/AcHeading.ts';

export interface LightPose { id: string; set: 'door' | 'door2' | 'tent' | 'tent2' | 'dungeon' | 'walk'; base: string; cell?: number; x?: number; y?: number; z?: number; heading?: number; boom?: number; sweep?: number[]; pan?: boolean }

const INN = 0xa9b40163;
const TORCH_ROOM = 0x604a0121;
export const POSES: LightPose[] = [
  ...[104, 101, 100, 99.5, 98.8].map((x): LightPose => ({ id: `inn-x${String(x).replace('.', '_')}`, set: 'door', base: 'town-noon', cell: INN, x, y: 36, z: 94, heading: 90, boom: 0 })),
  // The inn's west doorway from outside (cell 0xA9B4001A is the outdoor cell west of the door) and across the threshold: the viewer (camera) outdoors with the building interior seen through the door.
  ...[90, 94, 96.5, 97.3].map((x): LightPose => ({ id: `inn-out-x${String(x).replace('.', '_')}`, set: 'door2', base: 'town-noon', cell: 0xa9b4001a, x, y: 36, z: 94, heading: 90, boom: 0 })),
  ...[98.3, 100].map((x): LightPose => ({ id: `inn-west-x${String(x).replace('.', '_')}`, set: 'door2', base: 'town-noon', cell: INN, x, y: 36, z: 94, heading: 270, boom: 0 })),
  // The owner's tent (cell 0xA1A40165, one open doorway ahead at compass 68.94): inside, in the doorway region, and outdoors looking back in (heading 249). Outdoor cell id = 1 + 8 * floor(x / 24) + floor(y / 24).
  { id: 'tent-in', set: 'tent', base: 'tent-a1a4', sweep: [69, 150, 249] },
  ...[8, 12].map((k): LightPose => {
    const x = 83.365 + 0.933 * k, y = 84.962 + 0.359 * k;
    return { id: `tent-out${k}`, set: 'tent', base: 'tent-a1a4', cell: 0xa1a40000 + 1 + 8 * Math.floor(x / 24) + Math.floor(y / 24), x, y, z: 55.7, heading: 248.94, boom: 0, sweep: [0, 45, 90, 135, 180, 225, 270, 315] };
  }),
  // The tent's open side is to the left of the spawn view (compass 69 minus ~90 = ~340): outdoors on that side, looking back at the opening (heading 160).
  ...[6, 10, 14].map((k): LightPose => {
    const x = 83.365 - 0.342 * k, y = 84.962 + 0.94 * k;
    return { id: `tent2-k${k}`, set: 'tent2', base: 'tent-a1a4', cell: 0xa1a40000 + 1 + 8 * Math.floor(x / 24) + Math.floor(y / 24), x, y, z: 55.7, heading: 160, boom: 0, sweep: [140, 160, 180] };
  }),
  // The rebake cost of the outdoor light pool: the player turned through full circles for 20 s in a town (buildings enter and leave view), frame times and bake counters recorded.
  { id: 'pan-inn', set: 'walk', base: 'town-noon', cell: 0xa9b4001a, x: 90, y: 36, z: 94, heading: 90, boom: 0, pan: true },
  { id: 'pan-tent', set: 'walk', base: 'tent-a1a4', cell: 0xa1a40000 + 1 + 8 * Math.floor((83.365 + 0.933 * 8) / 24) + Math.floor((84.962 + 0.359 * 8) / 24), x: 83.365 + 0.933 * 8, y: 84.962 + 0.359 * 8, z: 55.7, heading: 248.94, boom: 0, pan: true },
  { id: 'cottage-outside', set: 'door', base: 'owner-bug-cottage-doorway' },
  // Site A: the torch room of dungeon 0x604A (cell 0x121): two torches on opposite walls at x 24.4, y -65.2 and -74.8; the player stands in the corridor between and looks along x.
  { id: 'torchA-east', set: 'dungeon', base: 'dungeon-1', cell: TORCH_ROOM, x: 22, y: -70, z: -40.2, heading: 90, boom: 0 },
  { id: 'torchA-west', set: 'dungeon', base: 'dungeon-1', cell: TORCH_ROOM, x: 27, y: -70, z: -40.2, heading: 270, boom: 0 },
  // Site B: one wall torch of dungeon 0x5F50 (cell 0x142, torch at 41.2 -48.5 1.5), the player 3 m off in each direction, looking at it.
  ...[0, 90, 180, 270].map((h): LightPose => {
    const r = (h * Math.PI) / 180;
    return { id: `torchB-h${String(h).padStart(3, '0')}`, set: 'dungeon', base: 'dungeon-1', cell: 0x5f500142, x: 41.2 - 3 * Math.sin(r), y: -48.5 - 3 * Math.cos(r), z: 1.5, heading: h, boom: 0 };
  }),
];

const TIERS: Record<string, PerfScenario['tier']> = {
  high: { landscapeDrawDistance: 15, degradeDistance: 100, adaptiveDegrade: true, adaptiveDegradeBias: 1 },
  classic: { landscapeDrawDistance: 5, degradeDistance: 25, adaptiveDegrade: true, adaptiveDegradeBias: -0.5 },
};

/** A page string: the lighting state of the frame just drawn (the acgl2 books when present, the camera of either build). */
/** A page string: turn the player a full circle every ~9 s for `ms`, record every frame's interval and the cell-frame books (pool, static lights, cumulative bakes and rebakes) at both ends. */
const PAN_JS = (ms: number): string => `(async () => {
  const info = () => { try { const i = window.acDebug.acgl2Info(); return i && i.cellFrame ? i.cellFrame : null; } catch (e) { return null; } };
  const dts = [], lights = new Set(); let steps = 0, last = null, lightsLast = -1;
  const a = info(); let yaw = 0; const t0 = performance.now(); let prev = t0;
  await new Promise((res) => { const f = () => { const now = performance.now(); dts.push(now - prev); prev = now; yaw += 0.012; window.acDebug.setPlayerYaw(yaw); const c = info(); if (c) { if (c.staticLights !== lightsLast) { steps++; lightsLast = c.staticLights; } lights.add(c.staticLights); } if (now - t0 < ${ms}) requestAnimationFrame(f); else res(); }; requestAnimationFrame(f); });
  const b = info();
  return { dts, before: a, after: b, countSteps: steps, distinctCounts: [...lights].sort((x, y) => x - y) };
})()`;

const STATE_JS = `(() => {
  const out = {};
  try { const ac = window.__ac, sm = ac.sceneManager; const cp = sm.cameraRecord ? sm.cameraRecord.pos : (sm.camera ? [sm.camera.position.x, sm.camera.position.y, sm.camera.position.z] : null); out.cam = cp ? [cp[0], cp[1], cp[2]].map((v) => Math.round(v * 100) / 100) : null; } catch (e) { out.camErr = String(e); }
  try { const iv = window.__ac.indoorView; out.indoorView = !!iv; out.viewerCell = iv ? iv.viewerCell : 0; out.pvs = iv && iv.cells ? iv.cells.size : 0; } catch (e) { out.ivErr = String(e); }
  try { out.viewerOn = window.__ac.skyLights.viewerOn; } catch (e) { /* diag only */ }
  try { const i = window.acDebug.acgl2Info && window.acDebug.acgl2Info(); if (i) { out.cellFrame = i.cellFrame || null; out.lights = i.lights || null; out.objects = i.objects ? { drawn: i.objects.drawn, tracked: i.objects.tracked } : null; } } catch (e) { out.infoErr = String(e); }
  return out;
})()`;

export function parseArgs(argv: readonly string[]): { driver: 'three' | 'acgl2'; out: string; presets: string[]; sets: string[]; only: string[] } {
  const get = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
  const driver = get('driver', '');
  if (driver !== 'three' && driver !== 'acgl2') throw new Error('--driver is three or acgl2');
  const presets = get('presets', 'high').split(',').filter(Boolean);
  for (const p of presets) if (!(p in TIERS)) throw new Error(`unknown preset ${p}`);
  return { driver, out: resolve(get('out', 'runs-acgl2/light')), presets, sets: get('sets', 'door,dungeon').split(',').filter(Boolean), only: get('only', '').split(',').filter(Boolean) };
}

async function main(): Promise<number> {
  let args: ReturnType<typeof parseArgs>;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`[light] ${redactAll((e as Error).message)}`); return 2; }
  const log = (s: string): void => { console.error(redactAll(s)); };
  const base = process.env.AC_BASE;
  if (!base) { log('[light] AC_BASE is not set: run this through tools/acgl2-light-ab.sh'); return 2; }
  if (!process.env.AC_ACCOUNT) { log('[light] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  mkdirSync(args.out, { recursive: true });
  const poses = POSES.filter((p) => args.sets.includes(p.set) && (args.only.length === 0 || args.only.includes(p.id)));
  const first = deps.loadScenario(poses[0]!.base);
  const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: base };
  delete env.AC_URL;
  const url = await ablateGameUrl(first.pins, env, process.argv.slice(2));
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'light', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  const rows: unknown[] = [];
  let exit = 0;
  const run = async (): Promise<void> => {
    let looked = false;
    for (const preset of args.presets) {
      for (const pose of poses) {
        const b = deps.loadScenario(pose.base);
        const sc: PerfScenario = {
          ...b, name: `light-${pose.id}`, preset: preset as PerfScenario['preset'], tier: TIERS[preset]!,
          ...(pose.cell !== undefined ? { teleport: telelocFor(pose.cell, pose.x!, pose.y!, pose.z!, pose.heading ?? 0), heading: pose.heading ?? 0, pitch: 0, cameraDistance: pose.boom ?? 0 } : {}),
          measure: { ...b.measure, settleMs: 3000 },
        };
        const tag = `${preset}-${pose.id}`;
        try {
          const went = await deps.goto(pp, sc);
          if (!went.arrived) throw new Error(`teleport did not arrive for ${tag}`);
          if (!looked) { await pinWorldLook({ ...pp, front: async () => undefined, close: async () => undefined }, 2500, { timeOfDay: b.pins.timeOfDay, dayGroup: b.pins.dayGroup }); looked = true; }
          await page.waitForTimeout(4000);
          const shot = async (name: string): Promise<void> => {
            await page.screenshot({ path: join(args.out, `${name}.png`) });
            const st = await page.evaluate(STATE_JS) as Record<string, unknown>;
            rows.push({ tag: name, preset, pose: pose.id, state: st });
            log(`[light] ${args.driver} ${name}: ${JSON.stringify(st)}`);
          };
          if (pose.pan) {
            const r = await page.evaluate(PAN_JS(20000)) as { dts: number[]; before: Record<string, number> | null; after: Record<string, number> | null; countSteps: number; distinctCounts: number[] };
            const d = r.dts.slice(5).sort((x, y) => x - y);
            const q = (p: number): number => Math.round(d[Math.min(d.length - 1, Math.floor(d.length * p))]! * 100) / 100;
            const secs = r.dts.reduce((s, v) => s + v, 0) / 1000;
            const rebakes = r.after && r.before ? r.after.rebakes - r.before.rebakes : null;
            const sum = { tag, frames: r.dts.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1), rebakes, rebakesPerSec: rebakes === null ? null : Math.round((rebakes / secs) * 100) / 100, bakes: r.after && r.before ? r.after.bakes - r.before.bakes : null, countSteps: r.countSteps, distinctCounts: r.distinctCounts, pool: r.after ? r.after.pool : null, drawn: r.after ? r.after.drawn : null };
            rows.push({ tag, preset, pose: pose.id, pan: sum });
            log(`[light] ${args.driver} PAN ${JSON.stringify(sum)}`);
          } else if (pose.sweep) {
            // One teleport, then the player turned through the headings (the camera follows): an outdoor view of a building from every side.
            for (const h of pose.sweep) { await page.evaluate(`window.acDebug.setPlayerYaw(${acHeadingToYaw((-h * Math.PI) / 180)})`); await page.waitForTimeout(2500); await shot(`${tag}-h${String(h).padStart(3, '0')}`); }
          } else await shot(tag);
        } catch (e) { exit = 4; rows.push({ tag, error: redactAll((e as Error).message).slice(0, 300) }); log(`[light] ${tag} FAILED ${redactAll((e as Error).message).slice(0, 300)}`); }
        writeFileSync(join(args.out, 'light.json'), JSON.stringify({ driver: args.driver, rows }, null, 1));
      }
    }
  };
  try { await deps.runLive(async () => { await run(); return exit; }); } finally { await deps.closeOwnPages(); }
  console.log(`LIGHT_SHOTS driver=${args.driver} poses=${rows.length} dir=${args.out}`);
  return exit;
}

if (process.argv[1] && /acgl2-light-shots\.ts$/.test(process.argv[1])) {
  void main().catch((e: unknown) => { console.error(`[light] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
