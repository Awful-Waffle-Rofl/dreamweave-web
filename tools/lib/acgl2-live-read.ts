/** Page tasks shared by the live acgl2 tools: read the acgl2 handle, and hook the console so the tool can read back what the page logged. */

/** The acgl2 handle as the page has it: enabled, the instance's books and the last frame's stats. */
export const READ_JS = `(() => {
  const d = window.acDebug, ac = window.__ac;
  return { enabled: ac && ac.acgl2 ? !!ac.acgl2.enabled : null,
    info: d && typeof d.acgl2Info === 'function' ? d.acgl2Info() : null,
    stats: ac && ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null };
})()`;

/** The page's errors, warnings and acgl2 log lines, collected into `window.__acgl2ProbeMsgs` (the PerfPage seam has only evaluate). */
export const CAPTURE_CONSOLE_JS = `(() => {
  const m = window.__acgl2ProbeMsgs = [];
  for (const k of ['error', 'warn']) { const o = console[k].bind(console); console[k] = (...a) => { try { m.push({ type: k, text: a.map(String).join(' ').slice(0, 600) }); } catch (e) {} o(...a); }; }
  const l = console.log.bind(console); console.log = (...a) => { try { const t = a.map(String).join(' '); if (/acgl2/i.test(t)) m.push({ type: 'log', text: t.slice(0, 600) }); } catch (e) {} l(...a); };
  window.addEventListener('error', (e) => m.push({ type: 'pageerror', text: String(e.message).slice(0, 600) }));
  window.addEventListener('unhandledrejection', (e) => m.push({ type: 'rejection', text: String(e.reason).slice(0, 600) }));
})()`;

/** Page task: wait for up to `tries` animation frames and return the first canvas capture that is not (nearly) black as a PNG data URL; the last one when none is. The game loop runs on its own, so a frame the capture misses is just tried again. Needs no twin hook. */
export const CAPTURE_LIT_JS = (tries: number): string => `(async () => {
  const gl = window.__ac.sceneManager.renderer.getContext(), c = gl.canvas;
  const lit = () => { const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, px = new Uint8Array(4); let n = 0, t = 0;
    for (let y = 2; y < h; y += Math.max(1, h >> 4)) for (let x = 2; x < w; x += Math.max(1, w >> 4)) { gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); t++; if (px[0] + px[1] + px[2] > 12) n++; }
    return n / Math.max(1, t); };
  let best = null, bestLit = -1;
  for (let i = 0; i < ${tries}; i++) {
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    const f = lit(); const url = c.toDataURL('image/png');
    if (f > bestLit) { bestLit = f; best = url; }
    if (f > 0.5) break;
  }
  return { url: best, lit: bestLit };
})()`;
