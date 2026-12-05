/**
 * Perf-lab candidate 3 probe (`?oneprog=`, dreamweave/perf/oneProgramMesh.ts): what the one-program build changes in
 * the server-object draws of the town census world, with the real shipped builders and a real THREE.WebGLRenderer on
 * the recording stub context (the draw census's world, tools/lib/draw-census/). No browser and no GPU.
 *
 *   npx tsx tools/probe-one-program.ts [--spot 0xA9B3] [--json]      both arms, side by side
 *   npx tsx tools/probe-one-program.ts --arm on|off                  one arm, as a JSON line (the parent's child)
 *
 * Why two processes: the switch is read once per page (pagePerfSwitch), so each arm is its own process. The census
 * itself runs with no edition set, so the switch is off there and `draw-census --check` cannot see this change;
 * the probe sets the DreamWeave edition (the switch's default) and `?oneprog=0` for the off arm.
 *
 * Reported per arm, for the server-object draws of the main scene pass at 0xA9B3 34.67,169.39, High, night (the
 * architect's census spot; fixture tests/fixtures/draw-census/a9b4-objects.json.gz): draws, program changes (whole
 * pass, between object draws, inside one object), GL enable/disable/cull/frontFace calls in object draws, the
 * object draws that hold converted triangles, and the object geometry the scene holds (triangles, uploaded vertices,
 * vertex-attribute and index bytes), with growth per object and per part (crowd Setup 0x02000001 called out).
 * Exit 0 always; it measures, it does not gate.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATS = process.env.ACJS_DAT_DIR ?? join(process.env.HOME ?? '', 'ace-dats');

/** The crowd NPCs the owner named (wcids 31959, 31960, 31839 all use Setup 0x02000001: ace_world weenie_properties_d_i_d type 1). */
const CROWD_SETUP = 0x02000001;
const CROWD_WCIDS = [31959, 31960, 31839];

interface ObjStat { guid: number; wcid: number; setupId: number; overrides: boolean; tris: number; verts: number; attrBytes: number; indexBytes: number; parts: Array<{ part: string; tris: number; verts: number }> }
interface ArmResult {
  arm: 'on' | 'off';
  mainPassDraws: number; objectDraws: number; convertedObjectDraws: number;
  mainPassProgramChanges: number; objectProgramChanges: number; intraObjectProgramChanges: number;
  objectGlStateCalls: number; doubleSideObjectDraws: number;
  objects: ObjStat[];
}

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

async function runArm(arm: 'on' | 'off', blockX: number, blockY: number): Promise<ArmResult> {
  (globalThis as { location?: unknown }).location = { search: arm === 'on' ? '' : '?oneprog=0' };
  const { setEdition } = await import('../packages/renderer/src/dreamweave/edition.js');
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  const lib = await import('./lib/draw-census-lib.js');
  const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
  const { assembleCensusWorld, openCensusDats, installCensusGfx } = await import('./lib/draw-census/world.js');
  const { afterDraw, frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('./lib/draw-census/frame.js');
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
    interface FxObj { guid: number; weenieClassId: number; setupId: number; basePalette: number; subPalettes: unknown[]; textureChanges: unknown[] }
    const fx = JSON.parse(gunzipSync(readFileSync(join(REPO, 'tests/fixtures/draw-census/a9b4-objects.json.gz'))).toString('utf8')) as { objects: FxObj[] };
    const som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
    som.setPortalDb(world.dats.portalDb);
    for (const o of fx.objects) som.createObject(o as never);
    const gfx = installCensusGfx(world, preset, () => som);
    gfx.set('waterFieldSync', true);
    const st = { playerX: x, playerZ: z, feetY, surfaceCellId: 0, objects: som };
    const step = (): void => { clock.advance(1000 / 60); frameStep(world, st as never, 1 / 60); world.sceneManager.render(); afterDraw(world); };
    placeCamera(world, { kind: 'rig', x, z, yaw: lib.headingYaw(8, 12) }, feetY);
    for (let i = 0; i < 60; i++) step();

    /* eslint-disable @typescript-eslint/no-explicit-any */
    const rootOf = new Map<any, any>();
    for (const o of som.getAllObjects().values() as Iterable<any>) if (o.mesh) rootOf.set(o.mesh, o);
    const r: any = world.renderer; const gl: any = (world.stub as any).gl;
    const names = ['enable', 'disable', 'cullFace', 'frontFace'];
    const cnt: Record<string, number> = {}; for (const n of names) cnt[n] = 0;
    for (const n of names) { const orig = gl[n]; gl[n] = function (...a: unknown[]) { cnt[n]++; return orig.apply(this, a); }; }
    const stateCalls = (): number => names.reduce((n, k) => n + cnt[k], 0);
    let inScene = 0; const oR = r.render, oB = r.renderBufferDirect;
    const seq: Array<{ so: any; mat: any; obj: any; prog: unknown; calls: number }> = [];
    r.render = function (s: any, c: any) { const top = s && s.isScene && s === world.sceneManager.scene; if (top) inScene++; try { return oR.call(this, s, c); } finally { if (top) inScene--; } };
    r.renderBufferDirect = function (cam: any, scene: any, geo: any, mat: any, obj: any, grp: any) {
      const before = stateCalls();
      const ret = oB.call(this, cam, scene, geo, mat, obj, grp);
      let n = obj, so: any = null; while (n) { if (rootOf.has(n)) { so = rootOf.get(n); break; } n = n.parent; }
      if (inScene) seq.push({ so, mat, obj, prog: r.properties.get(mat)?.currentProgram?.id, calls: stateCalls() - before });
      return ret;
    };
    step();
    r.render = oR; r.renderBufferDirect = oB;

    const objD = seq.filter((s) => s.so);
    let all = 0, intra = 0, prevP: unknown = -1, prevSo: unknown = null;
    for (const s of seq) { if (s.prog !== prevP) { all++; if (s.so && s.so === prevSo) intra++; } prevP = s.prog; prevSo = s.so; }
    let between = 0, prevOP: unknown = -1; for (const s of objD) { if (s.prog !== prevOP) between++; prevOP = s.prog; }

    const byGuid = new Map(fx.objects.map((o) => [o.guid, o] as const));
    const objects: ObjStat[] = [];
    for (const [root, o] of rootOf) {
      const seen = new Set<unknown>(); let attr = 0, idxB = 0, tris = 0, verts = 0;
      const parts: ObjStat['parts'] = [];
      root.traverse((m: any) => {
        if (!m.isMesh) return;
        const g = m.geometry; let t = 0; let v = 0;
        for (const a of Object.values(g.attributes) as any[]) if (!seen.has(a)) { seen.add(a); attr += a.array.byteLength; }
        v = g.getAttribute('position').count;
        if (g.index && !seen.has(g.index)) { seen.add(g.index); idxB += g.index.array.byteLength; t = g.index.count / 3; }
        tris += t; verts += v;
        let p = m; while (p && !(p.name && /^part_/.test(p.name))) p = p.parent;
        const name = p ? p.name : '?'; const e = parts.find((q) => q.part === name);
        if (e) { e.tris += t; e.verts += v; } else parts.push({ part: name, tris: t, verts: v });
      });
      const f = byGuid.get(o.guid);
      objects.push({ guid: o.guid, wcid: f?.weenieClassId ?? 0, setupId: f?.setupId ?? 0, overrides: !!f && ((f.basePalette !== 0 && f.subPalettes.length > 0) || f.textureChanges.length > 0), tris, verts, attrBytes: attr, indexBytes: idxB, parts });
    }
    const out: ArmResult = {
      arm, mainPassDraws: seq.length, objectDraws: objD.length, convertedObjectDraws: objD.filter((s) => s.obj.userData.oneProgramConverted === true).length,
      mainPassProgramChanges: all, objectProgramChanges: between, intraObjectProgramChanges: intra,
      objectGlStateCalls: objD.reduce((n, s) => n + s.calls, 0), doubleSideObjectDraws: objD.filter((s) => s.mat.side === 2).length,
      objects: objects.sort((a, b) => a.guid - b.guid),
    };
    gfx.installation.uninstall(); clock.uninstall();
    return out;
  } finally { console.log = quiet; }
}

function report(off: ArmResult, on: ArmResult): void {
  const row = (label: string, a: number, b: number): void => console.log(`${label.padEnd(58)} ${String(a).padStart(10)} ${String(b).padStart(10)} ${String(b - a).padStart(9)}`);
  console.log(`${''.padEnd(58)} ${'off'.padStart(10)} ${'on'.padStart(10)} ${'change'.padStart(9)}`);
  row('main-pass draws', off.mainPassDraws, on.mainPassDraws);
  row('object draws', off.objectDraws, on.objectDraws);
  row('  of them holding converted triangles', off.convertedObjectDraws, on.convertedObjectDraws);
  row('  of them DoubleSide', off.doubleSideObjectDraws, on.doubleSideObjectDraws);
  row('program changes, whole main pass', off.mainPassProgramChanges, on.mainPassProgramChanges);
  row('program changes between object draws', off.objectProgramChanges, on.objectProgramChanges);
  row('program changes inside one object', off.intraObjectProgramChanges, on.intraObjectProgramChanges);
  row('GL enable/disable/cullFace/frontFace calls in object draws', off.objectGlStateCalls, on.objectGlStateCalls);
  const sum = (a: ArmResult, k: 'tris' | 'verts' | 'attrBytes' | 'indexBytes'): number => a.objects.reduce((n, o) => n + o[k], 0);
  for (const [k, label] of [['tris', 'object triangles'], ['verts', 'object vertices uploaded (every sub-mesh holds its arrays)'], ['attrBytes', 'object vertex-attribute bytes'], ['indexBytes', 'object index bytes']] as const) row(label, sum(off, k), sum(on, k));
  const withOv = on.objects.filter((o) => o.overrides).length;
  console.log(`\nobjects: ${on.objects.length}, with a palette or texture override in the fixture: ${withOv} (the override path is the one that converts)`);

  const offBy = new Map(off.objects.map((o) => [o.guid, o] as const));
  const grown = on.objects.map((o) => { const f = offBy.get(o.guid)!; return { o, f, tri: o.tris / f.tris, vert: o.verts / f.verts, attr: o.attrBytes / f.attrBytes }; });
  const changed = grown.filter((g) => g.o.tris !== g.f.tris);
  const pct = (x: number): string => `${((x - 1) * 100).toFixed(1)}%`;
  console.log(`objects whose geometry changed: ${changed.length} of ${grown.length}`);
  const worst = [...changed].sort((a, b) => b.tri - a.tri).slice(0, 5);
  console.log('worst objects by triangle growth (guid wcid setup: tris off->on, vertices off->on, attr bytes off->on):');
  for (const g of worst) console.log(`  ${g.o.guid.toString(16)} wcid ${g.o.wcid} setup ${g.o.setupId.toString(16)}: ${g.f.tris}->${g.o.tris} (${pct(g.tri)}), ${g.f.verts}->${g.o.verts} (${pct(g.vert)}), ${g.f.attrBytes}->${g.o.attrBytes} (${pct(g.attr)})`);
  let worstPart: { name: string; guid: number; t: number; v: number; a: number; b: number } | null = null;
  for (const g of changed) for (const p of g.o.parts) { const q = g.f.parts.find((x) => x.part === p.part); if (q && q.tris > 0 && (!worstPart || p.tris / q.tris > worstPart.t / worstPart.v)) worstPart = { name: p.part, guid: g.o.guid, t: p.tris, v: q.tris, a: q.verts, b: p.verts }; }
  if (worstPart) console.log(`worst single part: ${worstPart.guid.toString(16)} ${worstPart.name}: triangles ${worstPart.v}->${worstPart.t} (${pct(worstPart.t / worstPart.v)}), vertices ${worstPart.a}->${worstPart.b} (${pct(worstPart.b / worstPart.a)})`);
  console.log('(a part that is entirely double-sided and opaque doubles its triangles: the bound is x2.0 per part, plus the reversed vertices)');

  const crowd = grown.filter((g) => g.o.setupId === CROWD_SETUP || CROWD_WCIDS.includes(g.o.wcid));
  if (crowd.length) {
    const t0 = crowd.reduce((n, g) => n + g.f.tris, 0), t1 = crowd.reduce((n, g) => n + g.o.tris, 0);
    const v0 = crowd.reduce((n, g) => n + g.f.verts, 0), v1 = crowd.reduce((n, g) => n + g.o.verts, 0);
    const a0 = crowd.reduce((n, g) => n + g.f.attrBytes, 0), a1 = crowd.reduce((n, g) => n + g.o.attrBytes, 0);
    console.log(`crowd (Setup 0x02000001, ${crowd.length} objects; wcids ${CROWD_WCIDS.join(', ')} are in the fixture: ${crowd.filter((g) => CROWD_WCIDS.includes(g.o.wcid)).length}): triangles ${t0}->${t1} (${pct(t1 / t0)}), vertices ${v0}->${v1} (${pct(v1 / v0)}), attribute bytes ${a0}->${a1} (${pct(a1 / a0)}); with overrides: ${crowd.filter((g) => g.o.overrides).length}`);
  }
}

async function main(): Promise<void> {
  const spot = Number(arg('--spot') ?? '0xA9B3');
  const blockX = (spot >> 8) & 0xff, blockY = spot & 0xff;
  const one = arg('--arm');
  if (one === 'on' || one === 'off') { process.stdout.write(`ONEPROG ${JSON.stringify(await runArm(one, blockX, blockY))}\n`); return; }
  const self = fileURLToPath(import.meta.url);
  const results = (['off', 'on'] as const).map((a) => {
    const out = execFileSync('npx', ['tsx', self, '--arm', a, '--spot', String(spot)], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '--max-old-space-size=6144' } });
    const line = out.split('\n').find((l) => l.startsWith('ONEPROG '));
    if (!line) throw new Error(`arm ${a} printed no result:\n${out.slice(-2000)}`);
    return JSON.parse(line.slice('ONEPROG '.length)) as ArmResult;
  });
  if (process.argv.includes('--json')) { console.log(JSON.stringify(results)); return; }
  report(results[0], results[1]);
}

main().catch((e) => { console.error(e); process.exit(1); });
