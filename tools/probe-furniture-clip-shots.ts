/**
 * probe-furniture-clip-shots - live before/after screenshots for the DreamWeave furniture clip
 * (packages/renderer/src/dreamweave/world/furnitureClip.ts): a building cell seen through its doorway from outdoors
 * draws its furniture only inside the punched doorway, as retail does. This is a deliberate PIXEL CHANGE, so the
 * tool does not ask for diff 0: it writes the before (clip off) and after (clip on) frames side by side for a person
 * to judge, with the changed-pixel count, and checks only that the scene held still (a repeat of "before" must match
 * it: sameModeRepeatDiff 0, or the pair is not comparable). Indoors the viewer's own cells draw after a stencil clear
 * to the punch bit (nothing of theirs is removed), but other buildings' cells seen in the landscape backdrop are still
 * clipped, so the indoor pair may change too: judge it like the others.
 *
 * Per preset (Classic and High by default), in one page task per capture (the clip toggled by
 * `acDebug.setFurnitureClip(on)`, which re-applies at once, then sceneManager.render() and a read):
 *   - outdoors at the Holtburg park spot (TELE), at each heading in YAWS (default 150,180,210,240,270);
 *   - one camera-inside-a-building pose (INDOOR_TELE, default a Holtburg shop cell).
 * Output: verification/perf/furniture-clip-<stamp>-<TAG>/<preset>-<pose>-<yaw>-{before,after}.png and summary.json.
 * Exit 0 every pair comparable (and the indoor view active at the indoor pose); 1 otherwise; 2 the page lacks the debug hooks.
 *
 * Usage (env): as tools/probe-doorway-cull-ab.ts (AC_URL / AC_BASE / AC_ACCOUNT, --attach / AC_ATTACH, TELE,
 * INDOOR_TELE ('' skips it), YAWS, PRESETS='classic,high', TIME_OF_DAY=0.5, SETTLE_MS=30000, PARTICLES=hide|show, TAG).
 * Every capture runs with the page's clocks frozen (inline-ab frozenTask).
 *   npx tsx tools/probe-furniture-clip-shots.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO, adminCommand, enterWorld, sessionArgs } from './lib/game-session.ts';
import { frozenTask, hideParticlesTask, restoreParticlesTask } from './lib/inline-ab.ts';

const TELE = process.env.TELE ?? '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
/** A Holtburg interior cell (tools/capture-core17kbbccaaacaaaa-salvage-drag-accept.ts:30). */
const INDOOR_TELE = process.env.INDOOR_TELE ?? '@teleloc 0xA9B4016A [77.4 36.2 94.01] 1 0 0 0';
const YAWS = (process.env.YAWS ?? '150,180,210,240,270').split(',').map(Number);
const PRESETS = (process.env.PRESETS ?? 'classic,high').split(',').map((s) => s.trim()).filter(Boolean);
const TIME_OF_DAY = Number(process.env.TIME_OF_DAY ?? 0.5);
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 30000);
const TAG = process.env.TAG ?? 'holtburg';
/**
 * PARTICLES=hide (default): particle objects are hidden for each capture and shown again after it. Coincident additive
 * emitters swap their blend order when any unrelated draw changes (the doorway-cull control, live 2026-12-03), so with
 * them drawn the before/after pair moves by 1 level where they overlap. PARTICLES=show keeps them.
 */
const PARTICLES = process.env.PARTICLES ?? 'hide';
if (PARTICLES !== 'hide' && PARTICLES !== 'show') throw new Error(`PARTICLES=${PARTICLES}: use hide or show`);

/**
 * One capture task, with the page's clocks stopped and Math.random replaying one stream per render (inline-ab
 * frozenTask, as pixelAB's freeze): before (clip off), after (clip on), before again; PNGs as data URLs and the counts.
 */
const CAPTURE_JS = frozenTask(`(reseed) => {
  const sm = window.__ac.sceneManager; const gl = sm.renderer.getContext(); const canvas = sm.renderer.domElement;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = (clip) => {
    const stats = window.acDebug.setFurnitureClip(clip);
    reseed(); sm.render();
    const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return { px, png: canvas.toDataURL('image/png'), calls: sm.renderer.info.render.calls, stats };
  };
  // Warm both sides first (a first draw may compile or upload).
  window.acDebug.setFurnitureClip(true); reseed(); sm.render(); window.acDebug.setFurnitureClip(false); reseed(); sm.render();
  const a = grab(false), b = grab(true), c = grab(false);
  window.acDebug.setFurnitureClip(true);
  let diff = 0, maxD = 0, repeat = 0;
  for (let i = 0; i < a.px.length; i += 4) {
    let d = 0; for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(a.px[i + k] - b.px[i + k]));
    if (d) { diff++; maxD = Math.max(maxD, d); }
    if (a.px[i] !== c.px[i] || a.px[i + 1] !== c.px[i + 1] || a.px[i + 2] !== c.px[i + 2]) repeat++;
  }
  return { w, h, diff, maxD, sameModeRepeatDiff: repeat, callsBefore: a.calls, callsAfter: b.calls, statsAfter: b.stats,
    indoorView: sm.indoorView !== null, before: a.png, after: b.png };
}`);

interface Shot { preset: string; pose: 'outdoor' | 'indoor'; yaw: number; w: number; h: number; diff: number; maxD: number; sameModeRepeatDiff: number;
  callsBefore: number; callsAfter: number; statsAfter: unknown; indoorView: boolean; particlesHidden: number; files: [string, string]; ok: boolean; why: string[] }

const outDir = resolve(REPO, `verification/perf/furniture-clip-${new Date().toISOString().replace(/[:.]/g, '-')}-${TAG}`);
mkdirSync(outDir, { recursive: true });
const writePng = (name: string, dataUrl: string): string => {
  const file = resolve(outDir, name);
  writeFileSync(file, Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64'));
  return file;
};

const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000 });
const shots: Shot[] = [];
let code = 0;
try {
  const hooks = await page.evaluate(`(() => {
    const ac = window.__ac, d = window.acDebug;
    if (!d || typeof d.setFurnitureClip !== 'function') return 'acDebug.setFurnitureClip';
    if (typeof d.setPlayerYaw !== 'function' || typeof d.freezeTimeOfDay !== 'function') return 'acDebug.setPlayerYaw/freezeTimeOfDay';
    if (!ac || !ac.sceneManager || !ac.gfx || typeof ac.gfx.setPreset !== 'function') return '__ac.sceneManager/gfx';
    return '';
  })()`) as string;
  if (hooks) { console.error(`[probe-furniture-clip-shots] the page lacks ${hooks} (a build without the furniture clip, or not the DreamWeave edition)`); code = 2; }
  else {
    await page.evaluate(`window.acDebug.freezeTimeOfDay(${TIME_OF_DAY})`);
    const poses: Array<{ pose: 'outdoor' | 'indoor'; tele: string; yaws: number[] }> = [{ pose: 'outdoor', tele: TELE, yaws: YAWS }];
    if (INDOOR_TELE) poses.push({ pose: 'indoor', tele: INDOOR_TELE, yaws: [YAWS[0]] });
    for (const { pose, tele, yaws } of poses) {
      if (tele) await adminCommand(page, tele);
      await page.waitForTimeout(SETTLE_MS);
      for (const preset of PRESETS) {
        await page.evaluate(`(() => {
          const ac = window.__ac;
          ac.gfx.setPreset(${JSON.stringify(preset)}, { persist: false, clearOverrides: true });
          if (ac.gfxDebug && typeof ac.gfxDebug.set === 'function') { try { ac.gfxDebug.set('waterMirrorFullRate', true); } catch {} }
        })()`);
        await page.waitForTimeout(5000); // program warm-up after the switch
        const active = await page.evaluate('window.__ac.gfx.get().active') as string;
        if (active !== preset) throw new Error(`preset ${preset} did not become active (active is ${active})`);
        for (const yaw of yaws) {
          await page.evaluate(`window.acDebug.setPlayerYaw(${yaw * Math.PI / 180})`);
          await page.waitForTimeout(2500);
          const hid = PARTICLES === 'hide' ? await page.evaluate(hideParticlesTask()) as number : 0;
          let r: Omit<Shot, 'preset' | 'pose' | 'yaw' | 'files' | 'ok' | 'why' | 'particlesHidden'> & { before: string; after: string };
          try { r = await page.evaluate(CAPTURE_JS) as typeof r; }
          finally { if (PARTICLES === 'hide') await page.evaluate(restoreParticlesTask()); }
          const stem = `${preset}-${pose}-${yaw}`;
          const files: [string, string] = [writePng(`${stem}-before.png`, r.before), writePng(`${stem}-after.png`, r.after)];
          const why: string[] = [];
          if (r.sameModeRepeatDiff !== 0) why.push(`sameModeRepeatDiff ${r.sameModeRepeatDiff}: the scene moved between captures, the pair is not comparable`);
          if (pose === 'indoor' && !r.indoorView) why.push('indoor pose: the indoor view is not active; move INDOOR_TELE');
          const ok = why.length === 0;
          if (!ok) code = 1;
          const { before: _b, after: _a, ...rest } = r;
          shots.push({ preset, pose, yaw, ...rest, particlesHidden: hid, files, ok, why });
          console.log(`[${preset} ${pose} ${yaw}] ${ok ? 'OK' : 'CHECK'} changed ${r.diff} px (maxD ${r.maxD}) calls ${r.callsBefore} -> ${r.callsAfter} ${why.join('; ')}`);
        }
      }
    }
  }
} finally {
  await page.evaluate(restoreParticlesTask()).catch(() => {});
  await page.evaluate(`(() => { try { window.acDebug.setFurnitureClip(true); window.acDebug.freezeTimeOfDay(null); } catch {} })()`).catch(() => {});
  await browser.close();
}
writeFileSync(resolve(outDir, 'summary.json'), JSON.stringify({ tele: TELE, indoorTele: INDOOR_TELE, yaws: YAWS, presets: PRESETS, timeOfDay: TIME_OF_DAY, frozen: true, particles: PARTICLES, shots }, null, 1) + '\n');
console.log('wrote', outDir, code === 0 ? 'ALL COMPARABLE' : code === 1 ? 'SEE CHECK LINES' : 'NO HOOKS');
process.exit(code);
