/**
 * acgl2-live-uvscroll: the live "a TextureVelocity part scrolls in the real client" check (debug build). It boots the dungeon scenario with its teleport replaced (`--teleport`, default a
 * magma-floor spot in dungeon 0x006E), waits for the world feed, then twice (about `--gap-ms` apart, default 1000):
 *   - reads acgl2's part books: how many part rows carry the scroll flag (texel 3 x, bit 20 of the diffuse field), their velocities, and the frame clock (`FrameInput.timeSec`);
 *   - captures the canvas (PNG).
 * The reported offset delta is velocity x (clock2 - clock1), mod 1 - what the shader adds to the UVs between the two shots. The two shots a gap apart are compared with a control (two
 * back-to-back shots, no gap) so a moving picture is told from a noisy one.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-uvscroll.ts --label uvscroll [--runs-dir runs-acgl2] [--teleport "@teleloc ..."] [--pitch -45] [--camera-distance 8]
 *
 * Output: `<runs-dir>/<label>/uvscroll.json` and `shot-1.png`, `shot-2.png`. Exit 0 when scrolled rows exist and the floor region of the two shots a gap apart differs 3x more than two back-to-back shots, 4 when not,
 * 3 when the page did not load or has no acgl2 contract. Never reads `location.search`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAPTURE_CONSOLE_JS, CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

/** Page task: the scrolled part rows, the frame clock and the part rows' [index, x, y, z (block relative, Y up), block slot]. Plain data only. */
export const UVSCROLL_JS = `(() => {
  const ac = window.__ac, h = ac && ac.acgl2;
  const g = h && typeof h.debugInstance === 'function' ? h.debugInstance() : null;
  if (!g || !g.parts) return null;
  const sh = g.parts.tex.shadow, o = { u: 0, v: 0 }, vel = new Map();
  const dynCap = g.world && typeof g.world.dynCap === 'number' ? g.world.dynCap : null, idx = [];
  let rows = 0, first = -1;
  for (let i = 0; i * 16 + 12 < sh.length; i++) {
    const x = sh[i * 16 + 12] | 0;
    if (((x >> 12) & 256) === 0) continue;
    g.parts.uvVelocityOf(i, o);
    rows++; if (first < 0) first = i; if (idx.length < 12) idx.push([i, +sh[i * 16 + 3].toFixed(2), +sh[i * 16 + 7].toFixed(2), +sh[i * 16 + 11].toFixed(2), x & 4095]);
    const k = o.u.toFixed(4) + ',' + o.v.toFixed(4); vel.set(k, (vel.get(k) || 0) + 1);
  }
  const f = g.lastFrame;
  return { rows, first, dynCap, idx, velocities: Array.from(vel, ([k, n]) => ({ vel: k, rows: n })), timeSec: f && typeof f.timeSec === 'number' ? f.timeSec : null, now: performance.now() };
})()`;

interface Reading { rows: number; first: number; dynCap: number | null; idx: number[][]; velocities: Array<{ vel: string; rows: number }>; timeSec: number | null; now: number }

/** Mean absolute RGB difference of two same-size PNG files over the box [x0, x1) x [y0, y1) (fractions of the size), 0..255. */
export function pngDiff(aPath: string, bPath: string, box: [number, number, number, number] = [0, 0, 1, 1]): number {
  const a = PNG.sync.read(readFileSync(aPath)), b = PNG.sync.read(readFileSync(bPath));
  if (a.width !== b.width || a.height !== b.height) return NaN;
  const x0 = Math.floor(box[0] * a.width), x1 = Math.floor(box[2] * a.width), y0 = Math.floor(box[1] * a.height), y1 = Math.floor(box[3] * a.height);
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const o = (y * a.width + x) * 4; sum += Math.abs(a.data[o]! - b.data[o]!) + Math.abs(a.data[o + 1]! - b.data[o + 1]!) + Math.abs(a.data[o + 2]! - b.data[o + 2]!); n += 3; }
  return n > 0 ? sum / n : 0;
}

async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const label = flag('label', 'acgl2-live-uvscroll'), runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '12000')), gapMs = Number(flag('gap-ms', '1000'));
  const teleport = flag('teleport', '@teleloc 0x006E010A [80 -150 -64.5] 1 0 0 0');
  const deps = defaultDeps(log, { argv });
  const base = deps.loadScenario(flag('scenario', 'dungeon-1'));
  // `--pitch` (degrees, - = looking down) and `--camera-distance` (metres) put the camera above the spot so the floor fills the frame (default: 45 degrees down, 8 m).
  const scenario = { ...base, teleport, pitch: Number(flag('pitch', '-45')), cameraDistance: Number(flag('camera-distance', '8')) };
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[live-uvscroll] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[live-uvscroll] the page has no acgl2 contract (a player build, or acgl2 did not install)'); return 3; }
      await page.waitForTimeout(6000);
      const shot = async (name: string): Promise<boolean> => {
        const cap = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
        const ok = typeof cap.url === 'string' && cap.url.startsWith('data:image/png;base64,');
        if (ok) writeFileSync(join(dir, name), Buffer.from((cap.url as string).slice(22), 'base64'));
        return ok;
      };
      const ok0 = await shot('shot-0.png'); // the control: two shots with no gap between them (smoke, torches and the character idle move; the floor must not)
      const ok1 = await shot('shot-1.png');
      const r1 = await page.evaluate(UVSCROLL_JS) as Reading | null;
      await page.waitForTimeout(gapMs);
      const r2 = await page.evaluate(UVSCROLL_JS) as Reading | null;
      const ok2 = await shot('shot-2.png');
      if (!r1 || !r2) { log('[live-uvscroll] the acgl2 part books are unreadable'); return 3; }
      const dt = r1.timeSec !== null && r2.timeSec !== null ? r2.timeSec - r1.timeSec : null;
      const deltas = r1.velocities.map((v) => { const [u, w] = v.vel.split(',').map(Number) as [number, number]; return dt === null ? null : { vel: v.vel, rows: v.rows, du: (((u * dt) % 1) + 1) % 1, dv: (((w * dt) % 1) + 1) % 1 }; });
      const floor: [number, number, number, number] = [0, 0.45, 1, 1]; // the lower part of the frame: the floor seen from above
      const diff = ok0 && ok1 && ok2 ? { controlAll: pngDiff(join(dir, 'shot-0.png'), join(dir, 'shot-1.png')), gapAll: pngDiff(join(dir, 'shot-1.png'), join(dir, 'shot-2.png')), controlFloor: pngDiff(join(dir, 'shot-0.png'), join(dir, 'shot-1.png'), floor), gapFloor: pngDiff(join(dir, 'shot-1.png'), join(dir, 'shot-2.png'), floor) } : null;
      const out = { teleport, rows: r1.rows, dynCap: r1.dynCap, rowIndices: r1.idx, velocities: r1.velocities, clock: { t1: r1.timeSec, t2: r2.timeSec, dt, wallMs: r2.now - r1.now }, offsetDelta: deltas, pngDiff: diff, png: ok0 && ok1 && ok2 };
      const ok = r1.rows > 0 && dt !== null && dt > 0 && diff !== null && diff.gapFloor > 3 * Math.max(diff.controlFloor, 0.05);
      writeFileSync(join(dir, 'uvscroll.json'), JSON.stringify({ ...out, ok }, null, 2) + '\n');
      log(`[live-uvscroll] scrolled part rows ${r1.rows} (indices ${JSON.stringify(r1.idx)}, dynamic band ${r1.dynCap}), velocities ${JSON.stringify(r1.velocities)}, clock dt ${dt}, offset delta ${JSON.stringify(deltas)}, png diff ${JSON.stringify(diff)}, ${ok ? 'OK' : 'NOT OK'}`);
      return ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-uvscroll\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[live-uvscroll] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => { process.exit(code); });
}
