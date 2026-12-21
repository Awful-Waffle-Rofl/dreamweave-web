/**
 * acgl2-live-shadow-distance: the live evidence for the shadow-distance change ("a building's sun shadow is cut off about halfway at 25-40 m; running closer draws it whole"). ONE login boots a
 * scenario, pins the clock (default tod 0.35: a sun about 30 degrees up, long building shadows), then:
 *   1. lists the BIG casters (bounding radius >= 3 m: buildings) of the acgl2 world by horizontal distance from the camera;
 *   2. for the first few buildings 22..48 m away, aims the camera at one (hfov 70, a little down) and renders the SAME frame under both fits, in ONE page task:
 *      `legacy` (gfxDebug shadowLegacyFit true: an 18 m view slice in a 2048 map, the fit before the change) and `shipped` (false: the fit the game ships now);
 *   3. records, per arm, the host's fit report (reach, map side, sphere radius, texel, half-extent, map matrix) and acgl2's shadow stats (casters in the map), and projects the building's centre
 *      and the TIP of its shadow (the building's top carried along the sun to the ground) through the arm's own map matrix: the u, v, depth the receiver would sample. A coordinate outside [0,1]
 *      is where the shadow is cut (the receiver returns the light there). The ON-OFF pixel diff is not used (the sun aim also moves the light); the legacy-vs-shipped diff isolates the change.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-shadow-distance.ts --scenario shadow-dist-holtburg --label shadow-distance --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/<scenario>-<n>-<arm>.png`, `...-<n>-diff.png` (white = darker under the shipped fit) and `shadow-distance-<scenario>.json`. Exit 0 when the page loaded (a measurement,
 * not a verdict), 3 when it did not or has no acgl2 contract. Never reads or logs `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { AIM_CAMERA_JS } from './lib/gfx-ab-lib.ts';
import { shadowWholeInMap } from '../packages/acgl2/src/draw/ShadowCoverage.ts';

/** The big casters of the acgl2 world around the camera, nearest first: part row, horizontal distance, azimuth (AC frame, 0 = north, 90 = east), bounding radius, centre height above the camera and world centre. */
export const CASTERS_JS = `(() => {
  const ac = window.__ac, i = ac.acgl2.debugInstance(), w = i.world, cam = ac.sceneManager.cameraRecord.pos;
  const cur = w.casters, out = [];
  cur.begin(0);
  for (let r = cur.next(); r >= 0; r = cur.next()) {
    if (!(w.rad[r] >= 3)) continue;
    const dx = w.cx[r] - cam[0], dz = w.cz[r] - cam[2], d = Math.hypot(dx, dz);
    if (d > 100) continue;
    out.push({ row: r, d, az: Math.atan2(dx, dz) * 180 / Math.PI, rad: w.rad[r], dy: w.cy[r] - cam[1], c: [w.cx[r], w.cy[r], w.cz[r]], o: [w.ox[r], w.oy[r], w.oz[r]], orad: w.objRad[r], oh: w.objH[r] });
  }
  out.sort((a, b) => a.d - b.d);
  return { cam: [cam[0], cam[1], cam[2]], total: out.length, casters: out.slice(0, 60) };
})()`;

/** Page task: the same frame under both fits, the camera aimed at `look`, then everything put back. */
export const ARMS_JS = (look: { az: number; alt: number; hfov: number }): string => `(() => {
  ${AIM_CAMERA_JS}
  const ac = window.__ac, sm = ac.sceneManager, gl = sm.renderer.getContext(), g = ac.gfxDebug;
  const unaim = aimCamera(${JSON.stringify(look)}, gl.drawingBufferWidth, gl.drawingBufferHeight, sm);
  const grab = (legacy) => {
    g.set('shadowLegacyFit', legacy);
    sm.render(); sm.render();
    const url = sm.renderer.domElement.toDataURL('image/png');
    const sh = JSON.parse(JSON.stringify(g.info().shadows));
    let st = null; try { const i = ac.acgl2.debugInstance(); st = i.shadowStats ? JSON.parse(JSON.stringify(i.shadowStats)) : null; } catch (e) { st = { error: String(e) }; }
    return { url, sh, st };
  };
  try { const a = grab(true), b = grab(false), a2 = grab(true); return { legacy: a, shipped: b, legacy2: a2, w: gl.drawingBufferWidth, h: gl.drawingBufferHeight }; }
  finally { unaim(); g.set('shadowLegacyFit', false); }
})()`;

/** Page task: ONE render under the shipped fit (or the legacy one) aimed at `look`: the fit report and acgl2's shadow stats, plus the PNG when `image`. */
export const ONE_JS = (look: { az: number; alt: number; hfov: number }, legacy: boolean, image: boolean): string => `(() => {
  ${AIM_CAMERA_JS}
  const ac = window.__ac, sm = ac.sceneManager, gl = sm.renderer.getContext(), g = ac.gfxDebug;
  const unaim = aimCamera(${JSON.stringify(look)}, gl.drawingBufferWidth, gl.drawingBufferHeight, sm);
  try {
    g.set('shadowLegacyFit', ${legacy});
    sm.render(); sm.render();
    const url = ${image} ? sm.renderer.domElement.toDataURL('image/png') : null;
    const sh = JSON.parse(JSON.stringify(g.info().shadows));
    let st = null; try { const i = ac.acgl2.debugInstance(); st = i.shadowStats ? JSON.parse(JSON.stringify(i.shadowStats)) : null; } catch (e) { st = { error: String(e) }; }
    return { url, sh, st };
  } finally { unaim(); g.set('shadowLegacyFit', false); }
})()`;

const decode = (url: string): Buffer => Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');

/** u, v, depth of world point `p` through a column-major world -> [0,1]^3 matrix. */
export function throughMap(m: readonly number[], p: readonly number[]): { u: number; v: number; w: number } {
  return { u: m[0]! * p[0]! + m[4]! * p[1]! + m[8]! * p[2]! + m[12]!, v: m[1]! * p[0]! + m[5]! * p[1]! + m[9]! * p[2]! + m[13]!, w: m[2]! * p[0]! + m[6]! * p[1]! + m[10]! * p[2]! + m[14]! };
}
const inside = (c: { u: number; v: number; w: number }): boolean => c.u >= 0 && c.u <= 1 && c.v >= 0 && c.v <= 1 && c.w >= 0 && c.w <= 1;

interface ArmShot { url: string; sh: Record<string, unknown> & { map: number[]; center: number[]; reachM: number; mapSize: number; half: number; radius: number; texel: number; pullback: number }; st: unknown }
interface Caster { row: number; d: number; az: number; rad: number; dy: number; c: number[]; o: number[]; orad: number; oh: number }

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(redactAll(s)); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'shadow-dist-holtburg'), label = flag('label', 'shadow-distance'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR);
  const tod = Number(flag('tod', '0.35')), minD = Number(flag('min-d', '22')), maxD = Number(flag('max-d', '48')), count = Number(flag('count', '3'));
  const hfov = Number(flag('hfov', '70')), pitch = Number(flag('pitch', '-6'));
  if (!/^[A-Za-z0-9._-]+$/.test(label) || !(tod >= 0 && tod <= 1)) { log('[shadow-distance] --label is letters, digits, dot, underscore, hyphen; --tod is in 0..1'); return 2; }
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[shadow-distance] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const has = await page.evaluate(`!!(window.acDebug && window.__ac && window.__ac.acgl2 && window.__ac.gfxDebug && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance().world)`);
      if (!has) { log('[shadow-distance] the page has no acgl2 contract or no world'); return 3; }
      await pinWorldLook({ evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms), front: async () => undefined, close: async () => undefined } as never, 2500,
        { timeOfDay: tod, dayGroup: scenario.pins.dayGroup });
      await page.waitForTimeout(3000);
      const found = await page.evaluate(CASTERS_JS) as { cam: number[]; total: number; casters: Caster[] };
      log(`[shadow-distance] camera ${JSON.stringify(found.cam.map((v) => +v.toFixed(1)))}, ${found.total} big casters within 100 m; nearest ${JSON.stringify(found.casters.slice(0, 12).map((c) => [+c.d.toFixed(1), +c.rad.toFixed(1)]))}`);
      const targets = found.casters.filter((c) => c.d >= minD && c.d <= maxD).sort((a, b) => b.rad - a.rad).slice(0, count);
      const rows: unknown[] = [];
      let n = 0;
      for (const t of targets) {
        const look = { az: t.az, alt: pitch, hfov };
        const r = await page.evaluate(ARMS_JS(look)) as { legacy: ArmShot; shipped: ArmShot; legacy2: ArmShot; w: number; h: number };
        const tag = `${scenarioName}-${n++}`;
        const A = decode(r.legacy.url), B = decode(r.shipped.url), A2 = decode(r.legacy2.url);
        writeFileSync(join(dir, `${tag}-legacy.png`), A); writeFileSync(join(dir, `${tag}-shipped.png`), B);
        const pa = PNG.sync.read(A), pb = PNG.sync.read(B), pa2 = PNG.sync.read(A2);
        const dimg = new PNG({ width: pa.width, height: pa.height });
        let darker = 0, ctl = 0;
        for (let i = 0; i < dimg.data.length; i += 4) {
          const dd = (pa.data[i]! + pa.data[i + 1]! + pa.data[i + 2]!) - (pb.data[i]! + pb.data[i + 1]! + pb.data[i + 2]!);
          if (dd > 10) darker++;
          if (Math.abs((pa.data[i]! + pa.data[i + 1]! + pa.data[i + 2]!) - (pa2.data[i]! + pa2.data[i + 1]! + pa2.data[i + 2]!)) > 10) ctl++;
          const v = Math.max(0, Math.min(255, dd * 2)); dimg.data[i] = v; dimg.data[i + 1] = v; dimg.data[i + 2] = v; dimg.data[i + 3] = 255;
        }
        writeFileSync(join(dir, `${tag}-diff.png`), PNG.sync.write(dimg));
        // Where the building's shadow tip falls in each arm's map: the building's top (centre + radius up) carried along the sun to the ground (its centre height minus the ground, the camera's feet as the ground estimate).
        const sunDir = r.shipped.sh.map ? sunOf(r.shipped.sh.map) : null;
        const ground = found.cam[1]! - 1.7; // the camera is about 1.7 m above where the player stands (a rough ground for the tip; the pair is what matters)
        const projections = ['legacy', 'shipped'].map((arm) => {
          const sh = (arm === 'legacy' ? r.legacy : r.shipped).sh;
          const base = t.c;
          const out: Record<string, unknown> = { arm, reachM: sh.reachM, mapSize: sh.mapSize, radius: +sh.radius.toFixed(2), half: +sh.half.toFixed(2), texelCm: +(sh.texel * 100).toFixed(2), pullback: +sh.pullback.toFixed(0), casters: (arm === 'legacy' ? r.legacy : r.shipped).st };
          if (sunDir) {
            const len = (t.c[1]! + t.rad - ground) / Math.max(sunDir[1]!, 0.05);
            const tip = [t.c[0]! - sunDir[0]! * len, ground, t.c[2]! - sunDir[2]! * len];
            const top = [t.c[0]!, t.c[1]! + t.rad, t.c[2]!];
            const cb = throughMap(sh.map, base), ct = throughMap(sh.map, tip), cp = throughMap(sh.map, top);
            out.building = { ...cb, inside: inside(cb) }; out.tip = { ...ct, inside: inside(ct) }; out.top = { ...cp, inside: inside(cp) };
          }
          return out;
        });
        const wholeShipped = shadowWholeInMap(r.shipped.sh.map, t.o[0]!, t.o[1]!, t.o[2]!, t.orad > 0 ? t.orad : t.rad, t.oh > 0 ? t.oh : undefined);
        const row = { n: n - 1, sunElevationDeg: sunDir ? +(Math.asin(Math.max(-1, Math.min(1, sunDir[1]!))) * 180 / Math.PI).toFixed(1) : null, building: { d: +t.d.toFixed(1), az: +t.az.toFixed(1), rad: +t.rad.toFixed(1), objRad: +t.orad.toFixed(1), objH: +t.oh.toFixed(1) }, wholeInShippedMap: wholeShipped, shippedStats: r.shipped.st, look, darkerUnderShipped: darker, controlPx: ctl, projections };
        rows.push(row);
        log(`[shadow-distance] sun elevation ${sunDir ? (Math.asin(sunDir[1]!) * 180 / Math.PI).toFixed(1) : '?'} deg; #${n - 1} building d ${t.d.toFixed(1)} m rad ${t.rad.toFixed(1)}: pixels darker under the shipped fit ${darker}, whole in the shipped map ${wholeShipped} (same-arm control ${ctl}); ${JSON.stringify(projections.map((p) => ({ arm: p.arm, reachM: p.reachM, mapSize: p.mapSize, tip: p.tip, building: p.building })))}`);
      }
      // The range edge: yawing the camera moves the map (its centre is ahead of the view axis), so one building crosses the inclusion edge. Sweep the aim across +-70 degrees, find where the building's
      // whole-object test flips, and shoot the last aim where it is whole and the first where it is not (shipped fit), plus the legacy fit at the second (the partial shadow the rule removes).
      const straddle: unknown[] = [];
      const edgeT = targets[0];
      if (edgeT) {
        let prev: { off: number; whole: boolean } | null = null, flip: { a: number; b: number } | null = null;
        const trace: Array<{ off: number; whole: boolean; excluded: unknown }> = [];
        for (let off = -70; off <= 70 && !flip; off += 2) {
          const r1 = await page.evaluate(ONE_JS({ az: edgeT.az + off, alt: pitch, hfov }, false, false)) as { sh: ArmShot['sh']; st: { excluded?: number } };
          const whole = shadowWholeInMap(r1.sh.map, edgeT.o[0]!, edgeT.o[1]!, edgeT.o[2]!, edgeT.orad > 0 ? edgeT.orad : edgeT.rad, edgeT.oh > 0 ? edgeT.oh : undefined);
          trace.push({ off, whole, excluded: r1.st?.excluded });
          if (prev !== null && prev.whole !== whole) flip = { a: prev.off, b: off };
          prev = { off, whole };
        }
        log(`[shadow-distance] straddle sweep for building d ${edgeT.d.toFixed(1)} rad ${edgeT.rad.toFixed(1)} objRad ${edgeT.orad.toFixed(1)}: ${flip ? `whole flips between aim offsets ${flip.a} and ${flip.b}` : 'no flip in +-70 degrees'}`);
        if (flip) {
          const shots: Array<[string, number, boolean]> = [['whole-shipped', flip.a, false], ['edge-shipped', flip.b, false], ['edge-legacy', flip.b, true]];
          for (const [name, off, legacy] of shots) {
            const r2 = await page.evaluate(ONE_JS({ az: edgeT.az + off, alt: pitch, hfov }, legacy, true)) as { url: string; sh: ArmShot['sh']; st: unknown };
            writeFileSync(join(dir, `${scenarioName}-straddle-${name}.png`), decode(r2.url));
            const whole = shadowWholeInMap(r2.sh.map, edgeT.o[0]!, edgeT.o[1]!, edgeT.o[2]!, edgeT.orad > 0 ? edgeT.orad : edgeT.rad, edgeT.oh > 0 ? edgeT.oh : undefined);
            straddle.push({ name, aimOffset: off, legacy, wholeInMap: whole, stats: r2.st, reachM: r2.sh.reachM, mapSize: r2.sh.mapSize });
          }
        }
        straddle.push({ trace });
      }
      writeFileSync(join(dir, `shadow-distance-${scenarioName}.json`), JSON.stringify({ scenario: scenarioName, tod, camera: found.cam, bigCasters: found.casters, rows, straddle }, null, 1) + '\n');
      console.log(`SHADOW_DISTANCE scenario=${scenarioName} targets=${targets.length} dir=${dir}`);
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

/** The unit direction toward the sun a map matrix was fitted with: the map's depth row is -z * k, so minus its xyz, normalised. */
export function sunOf(m: readonly number[]): number[] {
  const x = -m[2]!, y = -m[6]!, z = -m[10]!, l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

if (process.argv[1] && /acgl2-live-shadow-distance\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[shadow-distance] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
