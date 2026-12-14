/**
 * acgl2-live-drive: the small set of page-side moves a live check needs, over the PerfPage seam (`evaluate` and `waitForTimeout` only), for a
 * debug build served by tools/acgl2-live-twin.sh. Teleport (a chat `@teleloc`), face a yaw, hold a movement key through the camera controller,
 * read the player and the camera boom as the camera stands, and grab one frame as PNG bytes. Written for tools/acgl2-live-collision-probe.ts
 * (acgl2 C8a); anything that needs to put the player somewhere and watch the camera or the position can reuse it.
 */
import type { PerfPage } from './perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './pixel-twin-lib.ts';

export interface PlayerState { x: number; y: number; z: number; feetY: number; cellId: number; inDungeon: boolean; loginComplete: boolean }
export interface BoomReading { /** The camera's horizontal distance from the player (the boom as it stands, after collision). */ boom: number; /** cameraDistance: what the camera asked for. */ requested: number; yaw: number }

/** The landblock-local `@teleloc` for a render-axes world position: the cell id of the OUTDOOR cell it stands in, and x / y inside the landblock. */
export function outdoorTeleloc(wx: number, wz: number, height: number): { text: string; cell: number; lx: number; ly: number } {
  const bx = Math.floor(wx / 192), by = Math.floor(wz / 192);
  const lx = wx - bx * 192, ly = wz - by * 192;
  const cell = ((bx << 24) | (by << 16) | (1 + Math.floor(lx / 24) * 8 + Math.floor(ly / 24))) >>> 0;
  return { text: `@teleloc 0x${cell.toString(16)} [${lx.toFixed(2)} ${ly.toFixed(2)} ${height.toFixed(2)}] 1 0 0 0`, cell, lx, ly };
}

/** Send a chat line (an admin command) the way a typed one goes. */
export async function chat(page: PerfPage, text: string): Promise<void> {
  await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(text)})`);
}

/** `@teleloc` and wait `settleMs` for the arrival and the streaming around it. */
export async function teleport(page: PerfPage, text: string, settleMs = 9000): Promise<void> {
  await chat(page, text);
  await page.waitForTimeout(settleMs);
}

export async function player(page: PerfPage): Promise<PlayerState> {
  return await page.evaluate(`(() => { const s = window.acDebug.collisionState(); return { x: s.x, y: s.y, z: s.z, feetY: s.feetY, cellId: s.cellId, inDungeon: s.inDungeon, loginComplete: s.loginComplete }; })()`) as PlayerState;
}

/** Face `yaw` (the camera behind the player, no orbit) and let `settleMs` of frames pass. */
export async function faceYaw(page: PerfPage, yaw: number, settleMs = 900): Promise<void> {
  await page.evaluate(`window.acDebug.setPlayerYaw(${yaw})`);
  await page.waitForTimeout(settleMs);
}

/** Hold a movement key (a KeyboardEvent code, e.g. 'KeyW') for `ms` through the camera controller's own key handlers, then release it. */
export async function holdKey(page: PerfPage, code: string, ms: number): Promise<void> {
  await page.evaluate(`window.__ac.cameraController.handleKeyDown(${JSON.stringify(code)}, false, false, true)`);
  await page.waitForTimeout(ms);
  await page.evaluate(`window.__ac.cameraController.handleKeyUp(${JSON.stringify(code)}, true)`);
  await page.waitForTimeout(400);
}

/** The camera as it stands: its horizontal distance from the player against the requested boom. */
export async function readBoom(page: PerfPage): Promise<BoomReading> {
  return await page.evaluate(`(() => { const cc = window.__ac.cameraController, cam = window.__ac.sceneManager.camera, cs = window.acDebug.collisionState();
    return { boom: +Math.hypot(cam.position.x - cs.x, cam.position.z - cs.z).toFixed(3), requested: +cc.cameraDistance.toFixed(3), yaw: +cc.playerYaw.toFixed(3) }; })()`) as BoomReading;
}

/** Hook the game loop for frame capture (the pixel twin's hook); false when the page cannot capture. */
export async function installCapture(page: PerfPage): Promise<boolean> {
  const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean };
  if (!inst.ok) return false;
  await page.waitForTimeout(1500);
  return !!(await page.evaluate(FINISH_INSTALL_JS) as { found: boolean }).found;
}

/** One frame of the default framebuffer as PNG bytes (after installCapture), or null. */
export async function grabFrame(page: PerfPage, warmFrames = 4): Promise<Buffer | null> {
  const url = await page.evaluate(captureTask(warmFrames)) as string | null;
  return typeof url === 'string' && url.startsWith('data:image/png;base64,') ? Buffer.from(url.slice(22), 'base64') : null;
}

/** Page task: run `warm` frames of the game loop (the pixel twin's hook) and return the last one as a PNG data URL, flipped to screen orientation. */
const captureTask = (warm: number): string => `(() => {
  const T = window.__twin, sm = window.__ac.sceneManager, gl = sm.renderer.getContext();
  if (!T || typeof T.loop !== 'function') return null;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, realRaf = window.requestAnimationFrame;
  const hadOwn = Object.prototype.hasOwnProperty.call(sm, 'render'), prev = sm.render;
  let buf = null;
  sm.render = function () { const r = prev.apply(this, arguments); if (buf) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); return r; };
  try {
    for (let i = 0; i <= ${warm}; i++) {
      if (i === ${warm}) buf = new Uint8Array(w * h * 4);
      window.requestAnimationFrame = () => 0;
      try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; }
    }
  } finally { if (hadOwn) sm.render = prev; else delete sm.render; }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'), img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;
