/**
 * Live probe for the Sky Rift tone difference (acgl2 M6): on ONE frozen frame, three shots (rift drawn by acgl2 / drawn by three / hidden everywhere), so the rift's own
 * contribution is isolated from the background: A-C is acgl2's, B-C is three's. Also dumps three's materials for the rift meshes and the scene fog and lights.
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-rift-tone-probe.ts --scenario <s> --label <l> --runs-dir runs-acgl2
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}


/** The page task. No backtick may appear in this string. */
const probeJs = (): string => `(async () => {
  const ac = window.__ac, h = ac && ac.acgl2, dbg = window.acDebug;
  if (!h) return { ok: false, why: 'no acgl2 handle' };
  const next = () => new Promise((res) => requestAnimationFrame(() => res()));
  dbg.setAcgl2(true);
  for (let i = 0; i < 40; i++) await next();
  if (!h.enabled) return { ok: false, why: 'acgl2 is not enabled after 40 frames' };
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const ko = h.knobs.objects, keep = ko.feedFx;
  const w = gl.drawingBufferWidth, hh = gl.drawingBufferHeight;
  const realRaf = window.requestAnimationFrame;
  const shot = () => {
    window.requestAnimationFrame = () => 0;
    try { sm.render(); } finally { window.requestAnimationFrame = realRaf; }
    gl.finish();
    const b = new Uint8Array(w * hh * 4); gl.readPixels(0, 0, w, hh, gl.RGBA, gl.UNSIGNED_BYTE, b); return b;
  };
  const roots = [];
  for (const [guid, o] of ac.serverObjectManager.getAllObjects()) if (o.weenieClassId === 1002642 && o.mesh) roots.push(o.mesh);
  const mats = [];
  const seen = new Set();
  for (const r of roots) r.traverse((m) => {
    const mm = m.material; if (!mm) return;
    for (const mt of (Array.isArray(mm) ? mm : [mm])) {
      if (seen.has(mt.uuid)) continue; seen.add(mt.uuid);
      mats.push({ type: mt.type, color: mt.color ? mt.color.getHex() : null, emissive: mt.emissive ? mt.emissive.getHex() : null, emissiveIntensity: mt.emissiveIntensity, opacity: mt.opacity, transparent: mt.transparent, blending: mt.blending, depthWrite: mt.depthWrite, fog: mt.fog, toneMapped: mt.toneMapped, vertexColors: mt.vertexColors, premultipliedAlpha: mt.premultipliedAlpha, hasMap: !!mt.map, mapColorSpace: mt.map ? mt.map.colorSpace : null, side: mt.side, lights: mt.lights, userData: mt.userData ? Object.keys(mt.userData) : null });
    }
  });
  const am = []; for (const r of roots.slice(0, 1)) r.traverse((m) => { const mm = m.material; if (!mm) return; for (const mt of (Array.isArray(mm) ? mm : [mm])) am.push({ authored: mt.userData && mt.userData.acAuthoredAlpha ? JSON.parse(JSON.stringify(mt.userData.acAuthoredAlpha)) : null, opacity: mt.opacity, rootUserData: Object.keys(r.userData || {}) }); });
  const inst = typeof h.debugInstance === 'function' ? h.debugInstance() : null;
  const gl2 = { surf: [], parts: [] };
  if (inst && inst.surfaces) { const sh = inst.surfaces.tex.shadow; for (let i = 0; i + 8 <= sh.length && gl2.surf.length < 12; i += 8) if (sh[i + 7] === 1 && sh[i + 4] > 0.5) gl2.surf.push({ slot: i / 8, alphaRef: sh[i + 2], luminosity: sh[i + 3], translucency: sh[i + 4], flags: sh[i + 7] }); }
  if (inst && inst.parts && inst.parts.tex) { const sh = inst.parts.tex.shadow; const stride = inst.parts.tex.floatsPerItem || 16; gl2.stride = stride; for (let i = 0; i + stride <= sh.length && gl2.parts.length < 8; i += stride) if (sh[i + 14] > 0.5) gl2.parts.push({ row: i / stride, partT: sh[i + 14], partLum: sh[i + 15] }); }
  const fog = sm.scene.fog ? { type: sm.scene.fog.constructor.name, color: sm.scene.fog.color.getHex(), near: sm.scene.fog.near, far: sm.scene.fog.far, density: sm.scene.fog.density } : null;
  const lights = [];
  sm.scene.traverse((o) => { if (o.isLight) lights.push({ type: o.type, color: o.color.getHex(), intensity: o.intensity, pos: o.position ? [o.position.x, o.position.y, o.position.z] : null }); });
  const info = { toneMapping: sm.renderer.toneMapping, exposure: sm.renderer.toneMappingExposure, outputColorSpace: sm.renderer.outputColorSpace, camY: sm.camera.position.y, roots: roots.length, visible: roots.filter((r) => r.visible).length };
  const maps = [], keepF = [];
  let A, B, C, D;
  try {
    ko.feedFx = true; shot(); shot(); A = shot();
    ko.feedFx = false; shot(); shot(); B = shot();
    // D: three's own rift with the map's minification forced to plain LINEAR (no mip levels), to tell whether the mip filter of the sRGB-decoded map is the cause.
    const seenMap = new Set();
    for (const r of roots) r.traverse((m) => { const mm = m.material; if (!mm) return; for (const mt of (Array.isArray(mm) ? mm : [mm])) if (mt.map && !seenMap.has(mt.map.uuid)) { seenMap.add(mt.map.uuid); maps.push(mt.map); } });
    maps.forEach((t) => keepF.push(t.minFilter));
    maps.forEach((t) => { t.minFilter = 1006; t.needsUpdate = true; });
    shot(); D = shot();
    maps.forEach((t, i) => { t.minFilter = keepF[i]; t.needsUpdate = true; });
    shot(); shot();
    const vis = roots.map((r) => r.visible);
    roots.forEach((r) => { r.visible = false; });
    shot(); C = shot();
    roots.forEach((r, i) => { r.visible = vis[i]; });
  } finally { ko.feedFx = keep; }
  // Per channel, over pixels the rift touches (A or B differs from C): mean contribution of each side and the least-squares gain of A-C on B-C.
  const st = [0, 1, 2].map(() => ({ n: 0, sa: 0, sb: 0, sbb: 0, sab: 0, sd: 0 }));
  const samples = [];
  for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) {
      const a = A[o + c] - C[o + c], b = B[o + c] - C[o + c];
      if (a === 0 && b === 0) continue;
      const s = st[c]; s.sd += D[o + c] - C[o + c]; s.n++; s.sa += a; s.sb += b; s.sbb += b * b; s.sab += a * b;
    }
    if (x % 349 === 3 && y % 97 === 5 && (A[o] !== B[o] || A[o + 1] !== B[o + 1])) samples.push({ x, y, A: [A[o], A[o + 1], A[o + 2]], B: [B[o], B[o + 1], B[o + 2]], C: [C[o], C[o + 1], C[o + 2]] });
  }
  const out = st.map((s) => ({ n: s.n, meanAminusC: s.n ? s.sa / s.n : null, meanBminusC: s.n ? s.sb / s.n : null, meanDminusC: s.n ? s.sd / s.n : null, maps: maps.length, mapInfo: maps.slice(0, 2).map((t) => ({ minFilter: keepF[0], mips: t.generateMipmaps, aniso: t.anisotropy, cs: t.colorSpace, fmt: t.format, w: t.image && t.image.width, h: t.image && t.image.height })), gain: s.sbb ? s.sab / s.sbb : null }));
  return { ok: true, am: am.slice(0, 2), gl2, info, fog, lights, mats, channels: out, samples: samples.slice(0, 24) };
})()`;

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'a9b4-census');
  const label = arg('label', `tone-${scenarioName}`);
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
    const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[rift-tone] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[rift-tone] acgl2 not built'); return 3; }
      const r = await page.evaluate(probeJs()) as { ok: boolean; why?: string } & Record<string, unknown>;
      if (!r.ok) { log(`[rift-tone] ${r.why}`); return 3; }
      console.log(JSON.stringify(r, null, 1));
      const dir = join(runsDir, label);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'rift-tone.json'), JSON.stringify({ scenario: scenarioName, at: new Date().toISOString(), ...r }) + '\n');
      return 0;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[rift-tone] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});
