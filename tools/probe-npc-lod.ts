/**
 * Perf-lab candidate 9 probe (`?npclod=`, dreamweave/perf/npcLod.ts): how many of the town view's server-object draws an
 * earlier NPC level of detail would remove, projected from the real draw list of the draw census's world (the shipped builders and a real
 * THREE.WebGLRenderer on the recording stub context, tools/lib/draw-census/). No browser and no GPU.
 *
 *   npx tsx tools/probe-npc-lod.ts [--spot 0xA9B3] [--json]
 *   npx tsx tools/probe-npc-lod.ts --child <switch>          (one arm as a JSON line; the parent's child)
 *
 * What it reports, for the server objects of the main scene pass at 0xA9B3 34.67,169.39, High, night (the town-40fps pose; the
 * architect's census fixture tests/fixtures/draw-census/a9b4-objects.json.gz):
 *   1. per object: item type, setup, distance from the camera, draws, parts that draw;
 *   2. draws per NPC at each forced degrade level (DegradeLod.forceLevel = 0..N, dats' own GfxObjDegradeInfo chains), measured by
 *      rendering, and the per-part chain (levels, INVALID final level);
 *   3. the projection: creature objects beyond T metres (15/20/30/40) drawn (a) at degrade level L, (b) with the parts whose projected
 *      diameter is below N pixels hidden. Both columns are draws removed against the same render with no change;
 *   4. with --child on|off the shipped mechanism's own render (the switch read once per page, so one process per arm), to check the
 *      projection against the real thing.
 * Exit 0 always; it measures, it does not gate.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATS = process.env.ACJS_DAT_DIR ?? join(process.env.HOME ?? '', 'ace-dats');
const CREATURE = 16;
/** The town-40fps scenario's camera heading, compass degrees (perf-lab/scenarios/town-40fps.json). */
const HEADING_DEG = Number(process.env.PROBE_HEADING ?? 56.17);
const THRESHOLDS_M = [15, 20, 30, 40, 60, 80, 100];
const THRESHOLDS_PX = [4, 8, 12, 16, 24];

interface DrawRec { guid: number; part: string; tris: number; px: number; }
interface ObjRec { guid: number; wcid: number; name: string; setupId: number; itemType: number; dist: number; draws: number; parts: number; }
interface ChainRec { part: string; gfxObjId: number; levels: number; levelIds: string[]; ideal: number[]; min: number[]; max: number[]; invalidFinal: boolean }
interface Pass { force: number; total: number; objectDraws: number; byGuid: Record<string, number>; draws: DrawRec[]; }
interface Sweep { cap: number; creatureDraws: number; objectDraws: number; total: number; selectedGuid: number; selectedDraws: number; unselectedDraws: number }
interface Result { objects: ObjRec[]; passes: Pass[]; chains: Record<string, ChainRec[]>; sweep: Sweep[]; fovDeg: number; viewportH: number; }

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

async function runChild(blockX: number, blockY: number, sw: 'on' | 'off' | 'raw'): Promise<Result> {
  // raw: the full probe, the mechanism driven through FrameState.npcLod. on / off: one as-drawn pass through the page switch itself (`?npclod=0` for off).
  (globalThis as { location?: unknown }).location = { search: sw === 'off' ? '?npclod=0' : '' };
  const { setEdition } = await import('../packages/renderer/src/dreamweave/edition.js');
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  const lib = await import('./lib/draw-census-lib.js');
  const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
  const { assembleCensusWorld, openCensusDats, installCensusGfx, CENSUS_VIEWPORT } = await import('./lib/draw-census/world.js');
  const { afterDraw, frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('./lib/draw-census/frame.js');
  const { yawForCompass } = await import('./lib/perf-scenario.js');
  const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
  const preset = 'high' as const;
  const cfg = lib.tierConfigRows(TIER_ROWS[preset]);
  const clock = lib.createVirtualClock(); clock.install();
  const quiet = console.log; console.log = () => {};
  try {
    const dats = openCensusDats(DATS);
    const x = blockX * 192 + 34.67, z = blockY * 192 + 169.39;
    const world = assembleCensusWorld(dats, { blockX, blockY, ldd: TIER_ROWS[preset].landscapeDrawDistance as number, degMul: 1, timeOfDay: 0.9533, dayGroup: 15,
      degrade: { degradeDistance: cfg.degradeDistance, adaptiveDegradeBias: cfg.adaptiveDegradeBias, adaptiveDegrade: cfg.adaptiveDegrade }, buildingDetailTextures: cfg.buildingDetailTextures });
    streamSettled(world, x, z, 0);
    const feetY = terrainHeightAt(world, x, z);
    interface FxObj { guid: number; name: string; weenieClassId: number; setupId: number; itemType: number; basePalette: number; subPalettes: unknown[]; textureChanges: unknown[] }
    const fx = JSON.parse(gunzipSync(readFileSync(join(REPO, 'tests/fixtures/draw-census/a9b4-objects.json.gz'))).toString('utf8')) as { objects: FxObj[] };
    const som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
    som.setPortalDb(world.dats.portalDb);
    for (const o of fx.objects) som.createObject(o as never);
    const gfx = installCensusGfx(world, preset, () => som);
    gfx.set('waterFieldSync', true);
    const st: Record<string, unknown> = { playerX: x, playerZ: z, feetY, surfaceCellId: 0, objects: som, npcLod: sw === 'raw' ? { on: false, capM: 0 } : undefined, selectedGuid: 0 };
    const step = (): void => { clock.advance(1000 / 60); frameStep(world, st as never, 1 / 60); world.sceneManager.render(); afterDraw(world); };
    placeCamera(world, { kind: 'rig', x, z, yaw: yawForCompass(HEADING_DEG) }, feetY);
    for (let i = 0; i < 60; i++) step();

    /* eslint-disable @typescript-eslint/no-explicit-any */
    const THREE = await import('three');
    const rootOf = new Map<any, any>();
    for (const o of som.getAllObjects().values() as Iterable<any>) if (o.mesh) rootOf.set(o.mesh, o);
    const r: any = world.renderer;
    const cam: any = world.sceneManager.camera;
    const fovDeg: number = cam.fov;
    const camPos = new THREE.Vector3(); cam.getWorldPosition(camPos);
    const focalPx = (CENSUS_VIEWPORT.height / 2) / Math.tan((fovDeg * Math.PI / 180) / 2);

    const passFor = (force: number): Pass => {
      world.degradeLod.forceLevel = force;
      for (let i = 0; i < 2; i++) step();
      let inScene = 0; const oR = r.render, oB = r.renderBufferDirect;
      const recs: DrawRec[] = []; let total = 0;
      r.render = function (s: any, c: any) { const top = s && s.isScene && s === world.sceneManager.scene; if (top) inScene++; try { return oR.call(this, s, c); } finally { if (top) inScene--; } };
      r.renderBufferDirect = function (c: any, scene: any, geo: any, mat: any, obj: any, grp: any) {
        const ret = oB.call(this, c, scene, geo, mat, obj, grp);
        if (inScene) {
          total++;
          let n = obj, so: any = null; while (n) { if (rootOf.has(n)) { so = rootOf.get(n); break; } n = n.parent; }
          if (so) {
            let p = obj; while (p && !(p.name && /^part_/.test(p.name))) p = p.parent;
            const g = obj.geometry; if (!g.boundingSphere) g.computeBoundingSphere();
            const bs = g.boundingSphere; const ctr = bs.center.clone().applyMatrix4(obj.matrixWorld);
            const e = obj.matrixWorld.elements; const sc = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
            const d = Math.max(1e-3, ctr.distanceTo(camPos));
            const g2 = grp && grp.count !== undefined ? grp.count : 0;
            recs.push({ guid: so.guid, part: p ? p.name : '?', tris: Math.round((g.index ? g.index.count : g.getAttribute('position').count) / 3) || g2, px: (2 * bs.radius * sc / d) * focalPx });
          }
        }
        return ret;
      };
      step();
      r.render = oR; r.renderBufferDirect = oB;
      const byGuid: Record<string, number> = {};
      for (const d of recs) byGuid[d.guid] = (byGuid[d.guid] ?? 0) + 1;
      return { force, total, objectDraws: recs.length, byGuid, draws: recs };
    };

    const passes: Pass[] = [];
    const base = passFor(-1); passes.push(base);
    let maxLevel = 0;
    const chains: Record<string, ChainRec[]> = {};
    const byGuidFx = new Map(fx.objects.map((o) => [o.guid, o] as const));
    for (const [root, o] of rootOf) {
      const recs: ChainRec[] = [];
      for (const part of root.children as any[]) {
        const gid = part.userData?.gfxObjId; if (!gid) continue;
        const ch = world.degradeLod.chainFor(gid);
        if (ch) { maxLevel = Math.max(maxLevel, ch.levelIds.length); recs.push({ part: part.name, gfxObjId: gid, levels: ch.levelIds.length, levelIds: ch.levelIds.map((v: number) => v.toString(16)), ideal: ch.degrades.map((l: any) => l.idealDist), min: ch.degrades.map((l: any) => l.minDist), max: ch.degrades.map((l: any) => l.maxDist), invalidFinal: ch.levelIds[ch.levelIds.length - 1] === 0 }); }
      }
      chains[String(o.guid)] = recs;
    }
    if (sw === 'raw') for (let L = 0; L < Math.min(maxLevel, 8); L++) passes.push(passFor(L));
    world.degradeLod.forceLevel = -1;
    // The shipped mechanism (syncNpcLod + DegradeLod.npcDegradeCap), swept over caps in this one world. Each setting runs a few frames first so
    // every part reaches its level (a level's meshes build on first use). Cap 100 equals the tier's own preference: the "no change" control.
    const sweep: Sweep[] = [];
    const creatureGuids = new Set<number>(fx.objects.filter((o) => (o.itemType & CREATURE) !== 0).map((o) => o.guid));
    const creatureDraws = (p: Pass): number => p.draws.filter((d) => creatureGuids.has(d.guid)).length;
    if (sw === 'raw') {
      const humanoid = fx.objects.find((o) => o.setupId === 0x02000001 && base.byGuid[o.guid] > 0);
      for (const cap of [100, 60, 40, 30, 20, 15, 0]) {
        st.npcLod = { on: true, capM: cap }; st.selectedGuid = 0;
        const p = passFor(-1);
        const sel = humanoid ? (() => { st.selectedGuid = humanoid.guid; const q = passFor(-1); st.selectedGuid = 0; return q; })() : null;
        sweep.push({ cap, creatureDraws: creatureDraws(p), objectDraws: p.objectDraws, total: p.total, selectedGuid: humanoid?.guid ?? 0, selectedDraws: sel ? (sel.byGuid[humanoid!.guid] ?? 0) : 0, unselectedDraws: p.byGuid[humanoid?.guid ?? 0] ?? 0 });
      }
      st.npcLod = { on: false, capM: 0 };
      const offAgain = passFor(-1);
      sweep.push({ cap: -1, creatureDraws: creatureDraws(offAgain), objectDraws: offAgain.objectDraws, total: offAgain.total, selectedGuid: 0, selectedDraws: 0, unselectedDraws: 0 });
    } else {
      const p = passFor(-1);
      sweep.push({ cap: sw === 'on' ? 20 : -1, creatureDraws: creatureDraws(p), objectDraws: p.objectDraws, total: p.total, selectedGuid: 0, selectedDraws: 0, unselectedDraws: 0 });
    }

    // the real mechanism's own pass, when the switch exists (child on/off): rendered with the default prefs
    const objects: ObjRec[] = [];
    for (const [root, o] of rootOf) {
      const f = byGuidFx.get(o.guid);
      const wp = new THREE.Vector3(); root.getWorldPosition(wp);
      const mine = base.draws.filter((d) => d.guid === o.guid);
      objects.push({ guid: o.guid, wcid: f?.weenieClassId ?? 0, name: f?.name ?? '', setupId: f?.setupId ?? 0, itemType: f?.itemType ?? 0, dist: wp.distanceTo(camPos), draws: mine.length, parts: new Set(mine.map((d) => d.part)).size });
    }
    gfx.installation.uninstall(); clock.uninstall();
    return { objects: objects.sort((a, b) => a.dist - b.dist), passes, chains, sweep, fovDeg, viewportH: CENSUS_VIEWPORT.height };
  } finally { console.log = quiet; }
}

function report(res: Result, selectDegradeLevel: (d: Array<{ idealDist: number; minDist: number; maxDist: number }>, dist: number, dd: number, bias: number) => number): void {
  const base = res.passes[0];
  const nTotal = base.total;
  console.log(`main-pass draws ${nTotal}; server-object draws ${base.objectDraws}; objects ${res.objects.length}; camera fov ${res.fovDeg} deg, viewport height ${res.viewportH}`);
  const creatures = res.objects.filter((o) => (o.itemType & CREATURE) !== 0);
  console.log(`creature-type objects (itemType & 16): ${creatures.length}, ${creatures.reduce((n, o) => n + o.draws, 0)} draws; humanoid Setup 0x02000001: ${res.objects.filter((o) => o.setupId === 0x02000001).length} objects, ${res.objects.filter((o) => o.setupId === 0x02000001).reduce((n, o) => n + o.draws, 0)} draws`);
  console.log('\nper object, nearest first (guid wcid name setup itemType dist draws parts-drawing):');
  for (const o of res.objects.filter((o) => o.draws > 0)) console.log(`  ${o.guid.toString(16).padStart(8)} ${String(o.wcid).padStart(6)} ${o.name.slice(0, 24).padEnd(24)} ${o.setupId.toString(16).padStart(8, '0')} it${String(o.itemType).padStart(8)} ${o.dist.toFixed(1).padStart(6)} m ${String(o.draws).padStart(4)} draws ${String(o.parts).padStart(3)} parts`);

  console.log('\nHumanoid Setup 0x02000001, first such object, draws at each forced degrade level (DegradeLod.forceLevel):');
  const h = res.objects.find((o) => o.setupId === 0x02000001 && o.draws > 0);
  if (h) {
    for (const p of res.passes) console.log(`  level ${p.force === -1 ? 'as drawn' : p.force}: ${p.byGuid[h.guid] ?? 0} draws (all server objects ${p.objectDraws})`);
    const ch = res.chains[String(h.guid)] ?? [];
    const withChain = ch.length;
    console.log(`  parts with a degrade chain: ${withChain}; chain length histogram: ${JSON.stringify(ch.reduce<Record<number, number>>((a, c) => (a[c.levels] = (a[c.levels] ?? 0) + 1, a), {}))}; chains ending INVALID: ${ch.filter((c) => c.invalidFinal).length}`);
    console.log(`  per part (part gfxobj levels ideal-dists): ${ch.slice(0, 40).map((c) => `${c.part}:${c.gfxObjId.toString(16)}:${c.levels}:[${c.ideal.join('/')}]${c.invalidFinal ? 'x' : ''}`).join(' ')}`);
  }

  const row = (label: string, vals: number[]): void => console.log(`  ${label.padEnd(40)} ${vals.map((v) => String(v).padStart(7)).join('')}`);
  const nearest = creatures.find((o) => o.draws > 0);
  console.log(`\nNearest drawn creature: ${nearest ? `${nearest.name} at ${nearest.dist.toFixed(1)} m` : 'none'}. Every creature draw in this view is beyond that, so a distance threshold below it changes nothing here.`);
  console.log('\nProjection A: draws removed if every creature stood at one forced degrade level (the dats\' levels, every part at level L):');
  for (const p of res.passes.slice(1)) row(`level ${p.force}`, [creatures.reduce((n, o) => n + (o.draws - (p.byGuid[o.guid] ?? 0)), 0)]);
  console.log('\nProjection B (an alternative not built): hide the parts whose projected diameter is under N px, creatures only:');
  for (const N of THRESHOLDS_PX) {
    let n = 0;
    for (const o of creatures) {
      const parts = new Map<string, { px: number; draws: number }>();
      for (const d of base.draws) if (d.guid === o.guid) { const e = parts.get(d.part) ?? { px: 0, draws: 0 }; e.px = Math.max(e.px, d.px); e.draws++; parts.set(d.part, e); }
      for (const e of parts.values()) if (e.px < N) n += e.draws;
    }
    row(`parts under ${N} px`, [n]);
  }
  // The dats' own tables with a tighter Degrade Distance / bias for creatures beyond T: per part, the level selectDegradeLevel picks at the
  // object's camera distance, and the draws that part had at that level in the forced-level renders (pass L = every part at level L).
  const partDraws = (guid: number, part: string, level: number): number => (res.passes[level + 1]?.draws ?? []).filter((d) => d.guid === guid && d.part === part).length;
  const objDrawsAt = (o: ObjRec, dd: number, bias: number): number => {
    const chains = res.chains[String(o.guid)] ?? [];
    const withChain = new Set(chains.map((c) => c.part));
    let n = base.draws.filter((d) => d.guid === o.guid && !withChain.has(d.part)).length;
    for (const c of chains) {
      const degrades = c.ideal.map((ideal, i) => ({ idealDist: ideal, minDist: c.min[i], maxDist: c.max[i] }));
      n += partDraws(o.guid, c.part, selectDegradeLevel(degrades, o.dist, dd, bias));
    }
    return n;
  };
  console.log(`  model check (DD 100, bias 1 for every creature, the town tier as drawn): ${creatures.reduce((n, o) => n + objDrawsAt(o, 100, 1), 0)} draws against ${creatures.reduce((n, o) => n + o.draws, 0)} drawn`);
  console.log('\n  Degrade Distance cap for creatures (the mechanism: min(tier 100, cap); full detail while the camera is within the cap), draws removed:');
  console.log(`  ${'cap (m)'.padEnd(10)}${'bias 1'.padStart(8)}${'bias 0'.padStart(8)}${'bias -1'.padStart(9)}   draws left (bias 1)`);
  for (const cap of [100, 80, 60, 50, 40, 30, 20, 15, 0]) {
    const f = (bias: number): number => creatures.reduce((n, o) => n + (o.draws - objDrawsAt(o, Math.min(100, cap), bias)), 0);
    console.log(`  ${String(cap).padEnd(10)}${String(f(1)).padStart(8)}${String(f(0)).padStart(8)}${String(f(-1)).padStart(9)}   ${creatures.reduce((n, o) => n + objDrawsAt(o, Math.min(100, cap), 1), 0)} of ${creatures.reduce((n, o) => n + o.draws, 0)}`);
  }
  console.log('  (the model check above is the cap-100 row: its sum differs from the drawn count by the 3-D object distance standing in for the cell distance)');
  console.log('\nMeasured, the shipped mechanism (syncNpcLod + DegradeLod.npcDegradeCap) in this world, creature draws and the whole pass:');
  const sw0 = res.sweep.find((x) => x.cap === 100);
  const off = res.sweep.find((x) => x.cap === -1);
  console.log(`  ${'cap (m)'.padEnd(9)}${'creature'.padStart(10)}${'removed'.padStart(9)}${'obj draws'.padStart(11)}${'pass'.padStart(7)}${'selected target keeps'.padStart(24)}`);
  for (const x of res.sweep.filter((x) => x.cap >= 0 && x.cap <= 100)) console.log(`  ${String(x.cap).padEnd(9)}${String(x.creatureDraws).padStart(10)}${String(creatures.reduce((n, o) => n + o.draws, 0) - x.creatureDraws).padStart(9)}${String(x.objectDraws).padStart(11)}${String(x.total).padStart(7)}${(x.selectedGuid ? `${x.selectedDraws} (unselected ${x.unselectedDraws})` : '').padStart(24)}`);
  const pOn = res.sweep.find((x) => x.cap === 1000), pOff = res.sweep.find((x) => x.cap === 1001);
  if (pOn && pOff) console.log(`  page switch itself (its own process each): default (on, cap 20) ${pOn.creatureDraws} creature draws, pass ${pOn.total}; ?npclod=0 ${pOff.creatureDraws} creature draws, pass ${pOff.total}`);
  if (off) console.log(`  switch off again, same world: ${off.creatureDraws} creature draws, ${off.objectDraws} object draws, pass ${off.total} (as drawn: ${creatures.reduce((n, o) => n + o.draws, 0)}, ${base.objectDraws}, ${base.total})${sw0 ? `; cap 100 control: ${sw0.creatureDraws}` : ''}`);
  for (const d of [30, 45, 60, 75, 90, 110, 140]) {
    const h = res.objects.find((o) => o.setupId === 0x02000001 && o.draws > 0);
    if (!h) break;
    const chains = res.chains[String(h.guid)] ?? [];
    const at = (dd: number): number => {
      const withChain = new Set(chains.map((c) => c.part));
      let n = base.draws.filter((x) => x.guid === h.guid && !withChain.has(x.part)).length;
      for (const c of chains) n += partDraws(h.guid, c.part, selectDegradeLevel(c.ideal.map((ideal, i) => ({ idealDist: ideal, minDist: c.min[i], maxDist: c.max[i] })), d, dd, 1));
      return n;
    };
    console.log(`  humanoid ${h.name} drawn at ${d} m: ${at(100)} draws (tier, DD 100), ${at(50)} (DD 50), ${at(20)} (cap 20), ${at(0)} (cap 0)`);
  }
  const sizes = base.draws.filter((d) => creatures.some((c) => c.guid === d.guid)).map((d) => d.px).sort((a, b) => a - b);
  const q = (f: number): string => sizes.length ? sizes[Math.min(sizes.length - 1, Math.floor(f * sizes.length))].toFixed(1) : 'n/a';
  console.log(`\ncreature draw projected diameter (px, mesh bounding sphere): min ${q(0)} p25 ${q(0.25)} median ${q(0.5)} p75 ${q(0.75)} max ${q(1)}`);
}

async function main(): Promise<void> {
  const spot = Number(arg('--spot') ?? '0xA9B3');
  const blockX = (spot >> 8) & 0xff, blockY = spot & 0xff;
  const child = arg('--child');
  if (child === 'on' || child === 'off' || child === 'raw') { process.stdout.write(`NPCLOD ${JSON.stringify(await runChild(blockX, blockY, child))}\n`); return; }
  const run = (arm: string): Result => {
    const out = execFileSync('npx', ['tsx', fileURLToPath(import.meta.url), '--child', arm, '--spot', String(spot)], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '--max-old-space-size=6144' } });
    const line = out.split('\n').find((l) => l.startsWith('NPCLOD '));
    if (!line) throw new Error(`child ${arm} printed no result:\n${out.slice(-2000)}`);
    return JSON.parse(line.slice('NPCLOD '.length)) as Result;
  };
  const res = run('raw');
  if (process.argv.includes('--json')) { console.log(JSON.stringify(res)); return; }
  const pageOn = run('on'), pageOff = run('off');
  res.sweep.push({ ...pageOn.sweep[0], cap: 1000 }, { ...pageOff.sweep[0], cap: 1001 });
  const { selectDegradeLevel } = await import('../packages/renderer/src/models/DegradeLod.js');
  report(res, (d, dist, dd, bias) => selectDegradeLevel(d as never, dist, dd, bias));
}

main().catch((e) => { console.error(e); process.exit(1); });
