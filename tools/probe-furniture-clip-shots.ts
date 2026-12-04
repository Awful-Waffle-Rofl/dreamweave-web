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
 * MODE=control - the live POSITIVE control that the clip itself changes pixels. The doorway-rectangle wall cull is
 * switched OFF for the whole run (acDebug.setDoorwayRectCull(false), restored after), so the cull never hides
 * furniture and the only toggle is acDebug.setFurnitureClip(false/true): any changed pixel is the stencil clip's.
 * Outdoors the building shells cover every clipped furniture sample outside the punches (tools/find-furniture-clip-
 * poses.ts at Holtburg, 2026-12-03), so the clip alone changes nothing there. HIDE_SHELLS=1 (the default in this
 * mode) hides the shells and the statics in front of that furniture for each capture only (tools/lib/furniture-clip-
 * control.ts; put back in the same page task's finally), exposing it: clip on vs off must then change pixels, and
 * only outside the punch (diffInPunch, from a punch-mark mask render, must be 0). Poses: CONTROL_POSES
 * ('<teleloc>|<yaw deg>' entries separated by ';'), by default the park spot (TELE) at the headings the finder
 * (--at=84,7 --hide-shells) ranked highest: 210, 240, 180. Exit 0 when every pair is comparable AND at least one
 * pose changed pixels and none changed a pixel inside the punch; 1 otherwise (a pose with an in-punch change, or the
 * clip changed nothing where the model says it should).
 *
 * CLIP=object - the same two modes for the server-object clip (dreamweave/world/objectClip.ts): every capture toggles
 * acDebug.setObjectClip instead (the furniture clip stays on). MODE=shots keeps the shells (the normal view: the pair
 * is what a player sees change, expected 0 where the shells cover the clipped NPCs and doors); MODE=control hides
 * them and gives the same in-punch verdict. The default control poses are the park headings where the census culls
 * the most object parts (h6-h8: 180, 210, 240). Output folders are named object-clip-* instead.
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
import { furnitureClipControlTask, inPunchVerdict, type ClipToggle, type ControlCapture } from './lib/furniture-clip-control.ts';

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
const MODE = process.env.MODE ?? 'shots';
const CLIP = process.env.CLIP ?? 'furniture';
if (CLIP !== 'furniture' && CLIP !== 'object') throw new Error(`CLIP=${CLIP}: use furniture or object`);
/** The acDebug switch every capture flips. */
const TOGGLE: ClipToggle = CLIP === 'object' ? 'setObjectClip' : 'setFurnitureClip';
if (MODE !== 'shots' && MODE !== 'control') throw new Error(`MODE=${MODE}: use shots or control`);
/** HIDE_SHELLS (MODE=control): 1 (default) hides the shell meshes for each capture; 0 keeps them (expect no change). */
const HIDE_SHELLS = (process.env.HIDE_SHELLS ?? '1') !== '0';
/**
 * EFFECTS_OFF (any mode): comma-separated GfxEffects keys turned off after each preset is chosen (not persisted), e.g.
 * EFFECTS_OFF=ao or EFFECTS_OFF=bloom,smoothing - to find which screen-space pass carries a change across the punch.
 */
const EFFECTS_OFF = (process.env.EFFECTS_OFF ?? '').split(',').map((k) => k.trim()).filter(Boolean);
/** MODE=control poses: the park spot at the finder's top headings with the shells hidden (2026-12-03). */
const CONTROL_POSES_DEFAULT = [210, 240, 180].map((y) => `${TELE}|${y}`).join(';');
const CONTROL_POSES = (process.env.CONTROL_POSES ?? CONTROL_POSES_DEFAULT).split(';').map((e) => e.trim()).filter(Boolean).map((e) => {
  const [tele, yaw] = e.split('|');
  if (!tele || !Number.isFinite(Number(yaw))) throw new Error(`CONTROL_POSES entry '${e}': use '<teleloc>|<yaw deg>'`);
  return { tele: tele.trim(), yaw: Number(yaw) };
});
if (MODE === 'control' && CONTROL_POSES.length === 0) throw new Error('MODE=control needs CONTROL_POSES (run tools/find-furniture-clip-poses.ts)');
if (PARTICLES !== 'hide' && PARTICLES !== 'show') throw new Error(`PARTICLES=${PARTICLES}: use hide or show`);

/**
 * One capture task, with the page's clocks stopped and Math.random replaying one stream per render (inline-ab
 * frozenTask, as pixelAB's freeze): before (clip off), after (clip on), before again; PNGs as data URLs and the counts.
 */
const CAPTURE_JS = frozenTask(`(reseed) => {
  const sm = window.__ac.sceneManager; const gl = sm.renderer.getContext(); const canvas = sm.renderer.domElement;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = (clip) => {
    const stats = window.acDebug.${TOGGLE}(clip);
    reseed(); sm.render();
    const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return { px, png: canvas.toDataURL('image/png'), calls: sm.renderer.info.render.calls, stats };
  };
  // Warm both sides first (a first draw may compile or upload).
  window.acDebug.${TOGGLE}(true); reseed(); sm.render(); window.acDebug.${TOGGLE}(false); reseed(); sm.render();
  const a = grab(false), b = grab(true), c = grab(false);
  window.acDebug.${TOGGLE}(true);
  let diff = 0, maxD = 0, repeat = 0;
  for (let i = 0; i < a.px.length; i += 4) {
    let d = 0; for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(a.px[i + k] - b.px[i + k]));
    if (d) { diff++; maxD = Math.max(maxD, d); }
    if (a.px[i] !== c.px[i] || a.px[i + 1] !== c.px[i + 1] || a.px[i + 2] !== c.px[i + 2]) repeat++;
  }
  return { w, h, diff, maxD, sameModeRepeatDiff: repeat, callsBefore: a.calls, callsAfter: b.calls, statsAfter: b.stats,
    indoorView: sm.indoorView !== null, before: a.png, after: b.png };
}`);

interface Shot { preset: string; pose: 'outdoor' | 'indoor' | 'control'; yaw: number; w: number; h: number; diff: number; maxD: number; sameModeRepeatDiff: number;
  callsBefore: number; callsAfter: number; statsAfter: unknown; indoorView: boolean; particlesHidden: number; files: [string, string]; ok: boolean; why: string[] }

const outDir = resolve(REPO, `verification/perf/${CLIP}-clip-${new Date().toISOString().replace(/[:.]/g, '-')}-${TAG}`);
mkdirSync(outDir, { recursive: true });
const writePng = (name: string, dataUrl: string): string => {
  const file = resolve(outDir, name);
  writeFileSync(file, Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64'));
  return file;
};

const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000 });
const shots: Shot[] = [];
let code = 0;
/** The page's gfx choice before the probe changed it (chosen preset and its effects), put back on every exit. */
let gfxSnap: { chosen: string; chosenEffects: Record<string, boolean> } | null = null;
let restored: Promise<void> | null = null;
/**
 * Put the page back: particles, clip, clock, wall cull, the gfx choice (not persisted, as the probe never persisted)
 * and waterMirrorFullRate. That switch has no getter, so it goes back to the shipped default (off, renderEvery 2);
 * the probe turns it on for every preset. Runs once, from the finally and from SIGINT / SIGTERM.
 */
function restorePage(): Promise<void> {
  restored ??= (async () => {
    await page.evaluate(restoreParticlesTask()).catch(() => {});
    await page.evaluate(`(() => { try { window.acDebug.${TOGGLE}(true); window.acDebug.freezeTimeOfDay(null); } catch {} })()`).catch(() => {});
    if (MODE === 'control') await page.evaluate('(() => { try { window.acDebug.setDoorwayRectCull(true); } catch {} })()').catch(() => {});
    await page.evaluate(`(() => {
      const ac = window.__ac, snap = ${JSON.stringify(gfxSnap)};
      if (snap) { ac.gfx.setPreset(snap.chosen, { persist: false, clearOverrides: true }); ac.gfx.setEffects(snap.chosenEffects, { persist: false }); }
      if (ac.gfxDebug && typeof ac.gfxDebug.set === 'function') { try { ac.gfxDebug.set('waterMirrorFullRate', false); } catch {} }
    })()`).catch((e) => console.error('[probe-furniture-clip-shots] gfx restore failed:', e));
  })();
  return restored;
}
for (const [sig, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
  process.once(sig, () => { void restorePage().finally(() => browser.close().catch(() => {}).finally(() => process.exit(exitCode))); });
}
try {
  const hooks = await page.evaluate(`(() => {
    const ac = window.__ac, d = window.acDebug;
    if (!d || typeof d[${JSON.stringify(TOGGLE)}] !== 'function') return 'acDebug.${TOGGLE}';
    if (${JSON.stringify(MODE)} === 'control' && typeof d.setDoorwayRectCull !== 'function') return 'acDebug.setDoorwayRectCull';
    if (typeof d.setPlayerYaw !== 'function' || typeof d.freezeTimeOfDay !== 'function') return 'acDebug.setPlayerYaw/freezeTimeOfDay';
    if (!ac || !ac.sceneManager || !ac.gfx || typeof ac.gfx.setPreset !== 'function') return '__ac.sceneManager/gfx';
    return '';
  })()`) as string;
  if (hooks) { console.error(`[probe-furniture-clip-shots] the page lacks ${hooks} (a build without the furniture clip, or not the DreamWeave edition)`); code = 2; }
  else {
    gfxSnap = await page.evaluate(`(() => { const s = window.__ac.gfx.get(); return { chosen: s.chosen, chosenEffects: { ...s.chosenEffects } }; })()`) as typeof gfxSnap;
    await page.evaluate(`window.acDebug.freezeTimeOfDay(${TIME_OF_DAY})`);
    const poses: Array<{ pose: 'outdoor' | 'indoor' | 'control'; tele: string; yaws: number[] }> = [];
    if (MODE === 'control') {
      // The wall cull off for the whole run: the furniture clip is the only toggle.
      await page.evaluate('window.acDebug.setDoorwayRectCull(false)');
      // One teleport per spot: the yaws of entries sharing a teleloc run together.
      for (const p of CONTROL_POSES) {
        const same = poses.find((q) => q.tele === p.tele);
        if (same) same.yaws.push(p.yaw); else poses.push({ pose: 'control', tele: p.tele, yaws: [p.yaw] });
      }
    } else {
      poses.push({ pose: 'outdoor', tele: TELE, yaws: YAWS });
      if (INDOOR_TELE) poses.push({ pose: 'indoor', tele: INDOOR_TELE, yaws: [YAWS[0]] });
    }
    for (const { pose, tele, yaws } of poses) {
      if (tele) await adminCommand(page, tele);
      await page.waitForTimeout(SETTLE_MS);
      for (const preset of PRESETS) {
        await page.evaluate(`(() => {
          const ac = window.__ac;
          ac.gfx.setPreset(${JSON.stringify(preset)}, { persist: false, clearOverrides: true });
          const off = ${JSON.stringify(EFFECTS_OFF)};
          if (off.length) {
            const known = ac.gfx.get().chosenEffects;
            for (const k of off) if (!(k in known)) throw new Error('EFFECTS_OFF: no effect ' + k);
            ac.gfx.setEffects(Object.fromEntries(off.map((k) => [k, false])), { persist: false });
          }
          if (ac.gfxDebug && typeof ac.gfxDebug.set === 'function') { try { ac.gfxDebug.set('waterMirrorFullRate', true); } catch {} }
        })()`);
        await page.waitForTimeout(5000); // program warm-up after the switch
        const active = await page.evaluate('window.__ac.gfx.get().active') as string;
        if (active !== preset) throw new Error(`preset ${preset} did not become active (active is ${active})`);
        if (EFFECTS_OFF.length) {
          const fx = await page.evaluate('window.__ac.gfx.get().effects') as Record<string, boolean>;
          const still = EFFECTS_OFF.filter((k) => fx[k]);
          if (still.length) throw new Error(`EFFECTS_OFF: ${still.join(',')} still in force on ${preset}`);
        }
        for (const yaw of yaws) {
          await page.evaluate(`window.acDebug.setPlayerYaw(${yaw * Math.PI / 180})`);
          await page.waitForTimeout(2500);
          const hid = PARTICLES === 'hide' ? await page.evaluate(hideParticlesTask()) as number : 0;
          let r: Omit<Shot, 'preset' | 'pose' | 'yaw' | 'files' | 'ok' | 'why' | 'particlesHidden'> & { before: string; after: string };
          try { r = await page.evaluate(pose === 'control' ? furnitureClipControlTask({ hideShells: HIDE_SHELLS, toggle: TOGGLE }) : CAPTURE_JS) as typeof r; }
          finally { if (PARTICLES === 'hide') await page.evaluate(restoreParticlesTask()); }
          const stem = `${preset}-${pose}${pose === 'control' ? '-' + poses.findIndex((p) => p.tele === tele) : ''}-${yaw}`;
          const files: [string, string] = [writePng(`${stem}-before.png`, r.before), writePng(`${stem}-after.png`, r.after)];
          const why: string[] = [];
          if (r.sameModeRepeatDiff !== 0) why.push(`sameModeRepeatDiff ${r.sameModeRepeatDiff}: the scene moved between captures, the pair is not comparable`);
          if (pose === 'indoor' && !r.indoorView) why.push('indoor pose: the indoor view is not active; move INDOOR_TELE');
          if (pose === 'control') {
            const cc = r as unknown as ControlCapture;
            // In-punch changes pass only as a screen-space pass's spread (shallow, tiny, next to an outside change).
            const verdict = inPunchVerdict(cc);
            for (const w of verdict.why) why.push(`diffInPunch ${cc.diffInPunch}: ${w}`);
            if (cc.punchMarks === 0) why.push('no visible punch-mark mesh: the in-punch split cannot be checked at this pose');
            if (cc.diffInPunch > 0) {
              const m = cc.inPunchMax; // over every in-punch pixel, computed in the page
              const near = m.noNear > 0 ? `none for ${m.noNear} (max ${m.near} px for the rest)` : `${m.near} px`;
              console.log(`[${preset} control ${yaw}] in-punch ${verdict.ok ? 'spread (accepted)' : 'NOT spread'}: max delta ${m.d}, max depth in mask ${m.edge} px, `
                + `max distance to an outside change ${near}; deeper than R px: ${JSON.stringify(cc.inPunchBeyondEdge)}`);
            }
            console.log(`[${preset} control ${yaw}] shells hidden ${cc.shellsHidden}, punch marks ${cc.punchMarks} (${cc.punchMaskPixels} px), changed in punch ${cc.diffInPunch}, outside ${cc.diffOutPunch}`);
          }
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
  await restorePage();
  await browser.close();
}
// The positive control: comparable pairs alone are not enough, the clip must have changed some pixel somewhere.
let controlChanged: boolean | null = null;
if (MODE === 'control' && code === 0) {
  controlChanged = shots.some((sh) => sh.ok && sh.diff > 0);
  if (!controlChanged) { code = 1; console.log('[control] FAILED: no pose changed a pixel with only the furniture clip toggled'); }
  else console.log(`[control] OK: ${shots.filter((sh) => sh.ok && sh.diff > 0).length} of ${shots.length} pair(s) changed pixels`);
}
writeFileSync(resolve(outDir, 'summary.json'), JSON.stringify({ mode: MODE, clip: CLIP, controlPoses: MODE === 'control' ? CONTROL_POSES : undefined, hideShells: MODE === 'control' ? HIDE_SHELLS : undefined, effectsOff: EFFECTS_OFF, controlChanged, tele: TELE, indoorTele: INDOOR_TELE, yaws: YAWS, presets: PRESETS, timeOfDay: TIME_OF_DAY, frozen: true, particles: PARTICLES, shots }, null, 1) + '\n');
console.log('wrote', outDir, code === 0 ? 'ALL COMPARABLE' : code === 1 ? 'SEE CHECK LINES' : 'NO HOOKS');
process.exit(code);
