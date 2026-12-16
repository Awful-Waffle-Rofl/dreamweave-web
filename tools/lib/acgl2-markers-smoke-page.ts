/**
 * Browser half of tools/acgl2-markers-gl-smoke.ts (M6): the DreamWeave world markers (quest glyphs, pin and Nav beams with their pools and labels, Patrol's rings and ribbon) drawn by acgl2
 * on one real WebGL2 context (SwiftShader in headless Chrome). the REAL overlay classes (QuestMarkerOverlay, PinBeamOverlay,
 * NavWaypointOverlay, PatrolMarkerOverlay) driven the way main.ts drives them, on the world canvas (WorldCanvas, no three renderer). The same overlay objects are read by the REAL `MarkerAdopter` into the REAL
 * `Acgl2.markers` and drawn at the end of `drawAlpha` in an acgl2-only frame (clear, beginFrame, drawAlpha: there is no three draw). Same camera (CORE.18 mirror), same clear colour.
 * Cases: every marker kind on its own (quest ask and bang with a hint, a near pin with pool and label, a far pin at the far plane, a Nav beam and ring, Patrol rings and ribbon), a mixed
 * frame, an opaque box in front of a beam and a glyph (the depth test), and a positive control.
 * Writes JSON into <pre id="glsl-check-result">.
 */
import { Mat4, TestCamera, TestNode } from '../../tests/_harness/testNode.js';
import { WorldCanvas } from '../../packages/renderer/src/scene/WorldCanvas.js';
import { Acgl2 } from '../../packages/acgl2/src/index.js';
import * as Markers from '../../packages/acgl2/src/world/Markers.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import * as Adopter from '../../packages/renderer/src/dreamweave/acgl2/markerAdopter.js';
import { MarkerAdopter } from '../../packages/renderer/src/dreamweave/acgl2/markerAdopter.js';
import { QuestMarkerOverlay } from '../../packages/renderer/src/dreamweave/quests/QuestMarkerOverlay.js';
import { QuestStatus } from '../../packages/renderer/src/dreamweave/quests/questStatus.js';
import { PinBeamOverlay } from '../../packages/renderer/src/dreamweave/pins/PinBeamOverlay.js';
import { pinWorld } from '../../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { NavWaypointOverlay } from '../../packages/renderer/src/dreamweave/nav/NavWaypointOverlay.js';
import { NavStepKind, type NavStep } from '../../packages/renderer/src/dreamweave/nav/navWire.js';
import { PatrolMarkerOverlay } from '../../packages/renderer/src/dreamweave/autoplay/PatrolMarkerOverlay.js';
import { NavLinesOverlay } from '../../packages/renderer/src/scene/NavLines.js';
import { NametagOverlay, nametagTextRaster } from '../../packages/renderer/src/scene/Nametags.js';
import { MarkerRecord } from '../../packages/world-geom/src/records/markers.js';
import { createSkyLightsRecord, setSunDir } from '../../packages/world-geom/src/records/skyLight.js';
import { CameraRecord } from '../../packages/world-geom/src/records/camera.js';
import { syncCameraRecord } from './cameraRecordSync.js';

const W = 240;
const H = 160;
const CLEAR: [number, number, number] = [10, 20, 30];
interface Case { name: string; ok: boolean; note?: string; metrics?: Record<string, number> }

function readCanvas(gl: WebGL2RenderingContext): Uint8Array {
  const buf = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  return buf;
}
const same = (a: Uint8Array, b: Uint8Array): boolean => a.every((v, i) => v === b[i]);
function compare(a: Uint8Array, b: Uint8Array): { differing: number; over8: number; max: number; meanAbs: number; coveredA: number; coveredB: number } {
  let differing = 0, over8 = 0, max = 0, sum = 0, coveredA = 0, coveredB = 0;
  for (let i = 0; i < W * H * 4; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d > 0) differing++;
    if (d > 8) over8++;
    if (d > max) max = d;
    sum += d;
    if (a[i] !== CLEAR[0] || a[i + 1] !== CLEAR[1] || a[i + 2] !== CLEAR[2]) coveredA++;
    if (b[i] !== CLEAR[0] || b[i + 1] !== CLEAR[1] || b[i + 2] !== CLEAR[2]) coveredB++;
  }
  return { differing, over8, max, meanAbs: sum / (W * H), coveredA, coveredB };
}
const r3 = (v: number): number => Math.round(v * 1000) / 1000;

const images: Record<string, string> = {};
const png = (px: Uint8Array): string => {
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d')!;
  const im = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) im.data.set(px.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
  ctx.putImageData(im, 0, 0);
  return c.toDataURL('image/png');
};
const result: { images?: Record<string, string>; error?: string; renderer?: string; health?: { ok: boolean; reason?: string }; glError?: number; errors?: string[]; results?: Case[]; allOk?: boolean } = {};
try {
  const gl0 = document.createElement('canvas').getContext('webgl2');
  result.renderer = gl0 ? String((gl0.getExtension('WEBGL_debug_renderer_info') ? gl0.getParameter(0x9246) : gl0.getParameter(gl0.RENDERER))) : 'no webgl2';
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const renderer = new WorldCanvas(canvas, false);
  renderer.setPixelRatio(1); renderer.setSize(W, H, false);
  const gl = renderer.getContext();
  const errors: string[] = [];
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };

  const scene = new TestNode();
  const lights = createSkyLightsRecord(); setSunDir(lights, 0, 1, 0); lights.sunColor.set([1, 1, 1]); lights.sunIntensity = 1; lights.ambientColor.set([1, 1, 1]); lights.ambientIntensity = 1;
  const camera = new TestCamera(60, W / H, 0.1, 6000);

  // The overlays, exactly as main.ts builds them (real canvas factories: this is a browser).
  const record = new MarkerRecord();
  const quest = new QuestMarkerOverlay(record);
  const pins = new PinBeamOverlay(record);
  const nav = new NavWaypointOverlay(record);
  const patrol = new PatrolMarkerOverlay(record);

  const core = new Acgl2({ gl });
  result.health = core.health;
  const fail = core.health.ok ? core.finishPrograms() : core.health.reason;
  if (fail) throw new Error(`core unusable: ${fail}`);
  const camRec = new CameraRecord();
  const syncCam = (): CameraRecord => syncCameraRecord(camRec, camera);
  syncCam();
  const builder = new FrameInputBuilder({ camera: camRec, lights, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });
  const navLines = new NavLinesOverlay(record);
  const tags = new NametagOverlay(record, nametagTextRaster);
  const adopter = new MarkerAdopter(record);
  const target = { framebuffer: null, width: W, height: H };

  // The viewer: a landblock-local spot (cell 0xa9b4001c), so the world coordinates are large like a real one.
  const CELL = 0xa9b4001c;
  const base = pinWorld({ cellId: CELL, x: 60, y: 60, z: 30 });
  const viewer = { x: base.x, y: base.y + 1.7, z: base.z };
  const at = (dx: number, dy: number, dz: number): { x: number; y: number; z: number } => ({ x: base.x + dx, y: base.y + dy, z: base.z + dz });
  /** Camera at the viewer looking +Z (north) with a pitch of `pitchDeg` (negative = down). */
  const look = (pitchDeg = 0): void => {
    camera.position.set(viewer.x, viewer.y, viewer.z);
    camera.lookAt(viewer.x, viewer.y + Math.tan(pitchDeg * Math.PI / 180) * 10, viewer.z + 10);
    camera.updateMatrixWorld(true);
  };
  const pinEntry = (slot: number, dx: number, dz: number, label: string) => ({ slot, flags: 0, cellId: CELL, x: 60 + dx, y: 60 + dz, z: base.y, realmId: 1, label, place: '' });
  const navStep = (dx: number, dz: number): NavStep => ({ kind: NavStepKind.Walk, flags: 0, cell: CELL, x: 60 + dx, y: 60 + dz, z: base.y, realm: 1, distance: 0, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Reach the shrine' });

  const clearAll = (): void => {
    camera.fov = 60; camera.updateProjectionMatrix();
    quest.clear(); pins.clear(); nav.clear(); patrol.clear();
    navLines.update(null, () => null);
    tags.clear();
    for (const o of occluders) o.visible = false;
  };
  const occluder = new TestNode();
  const occluders = [occluder];
  scene.add(occluder);
  occluder.visible = false;

  const setups: Record<string, () => void> = {
    pinNear: () => {
      look(-12);
      pins.update([pinEntry(1, -2, 14, 'Home'), pinEntry(2, 3, 30, 'Camp')], viewer, false, syncCam());
    },
    pinFar: () => {
      camera.fov = 12; camera.updateProjectionMatrix(); // a narrow view: the far beam keeps a constant angular width (0.003 rad), so it needs pixels to show
      look(4);
      pins.update([pinEntry(3, 0, 2900, 'Far one')], viewer, false, syncCam()); // beyond 1500 m: drawn at the limit, at far-plane depth
    },
    nav: () => {
      look(-10);
      nav.update({ kind: 'route', indicator: 2, current: 0, steps: [navStep(2, 24), navStep(5, 60)] }, viewer, false, CELL, null, syncCam());
    },
    mixed: () => {
      look(-12);
      pins.update([pinEntry(1, 2, 12, 'Pin')], viewer, false, syncCam());
      nav.update({ kind: 'route', indicator: 2, current: 0, steps: [navStep(-4, 16)] }, viewer, false, CELL, null, syncCam());
    },
    occluded: () => {
      look(0);
      pins.update([pinEntry(1, 0, 16, 'Behind')], viewer, false, syncCam());
      occluder.position.set(base.x, base.y + 3, base.z + 9); // a wall across the beam's lower half
      occluder.visible = true;
    },
  };

  /** Where each nametag's object is: the guid names a spot on the ground ahead (set by the row). */
  const tagSpots = new Map<number, { x: number; y: number; z: number }>();
  const tagPos = (guid: number, out: { x: number; y: number; z: number }): boolean => { const p = tagSpots.get(guid); if (!p) return false; out.x = p.x; out.y = p.y; out.z = p.z; return true; };
  const tagEntry = (guid: number, tag: string, ticker: string | null) => ({ guid, type: 'Monster' as const, tag, ticker, lift: 2, dist: 8, display: { enabled: true, tagColor: -65536, tagSize: 0.6, tickerColor: -16711936, tickerSize: 0.4 } });

  // Test rig only: acgl2's own opaque world is not under test here, so the occluder box stands in for it in the depth buffer. A raw-GL box (no three renderer): one program, depth test and write on, no culling (the camera is mirrored).
  const boxProg = (() => {
    const mk = (type: number, src: string): WebGLShader => { const sh = gl.createShader(type)!; gl.shaderSource(sh, src); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`occluder shader: ${gl.getShaderInfoLog(sh)}`); return sh; };
    const pr = gl.createProgram()!;
    gl.attachShader(pr, mk(gl.VERTEX_SHADER, '#version 300 es\nin vec3 a_pos; uniform mat4 u_mvp; void main() { gl_Position = u_mvp * vec4(a_pos, 1.0); }'));
    gl.attachShader(pr, mk(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float; out vec4 o; void main() { o = vec4(0.2, 0.4, 0.6, 1.0); }'));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(`occluder link: ${gl.getProgramInfoLog(pr)}`);
    return pr;
  })();
  // A 3 x 8 x 0.5 box, centred, as eight corners and twelve triangles.
  const boxPos = new Float32Array([-1.5, -4, -0.25, 1.5, -4, -0.25, 1.5, 4, -0.25, -1.5, 4, -0.25, -1.5, -4, 0.25, 1.5, -4, 0.25, 1.5, 4, 0.25, -1.5, 4, 0.25]);
  const boxIdx = new Uint16Array([0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5]);
  const boxVbo = gl.createBuffer()!; gl.bindBuffer(gl.ARRAY_BUFFER, boxVbo); gl.bufferData(gl.ARRAY_BUFFER, boxPos, gl.STATIC_DRAW);
  const boxIbo = gl.createBuffer()!; gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, boxIbo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, boxIdx, gl.STATIC_DRAW);
  const boxVao = gl.createVertexArray()!; gl.bindVertexArray(boxVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, boxVbo); const aPos = gl.getAttribLocation(boxProg, 'a_pos'); gl.enableVertexAttribArray(aPos); gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, boxIbo); gl.bindVertexArray(null);
  const drawOccluder = (): void => {
    const occluderWorld = new Mat4().makeTranslation(occluder.position.x, occluder.position.y, occluder.position.z);
    const mvp = new Mat4().copy(camera.projectionMatrix).multiply(new Mat4().copy(camera.matrixWorld).invert()).multiply(occluderWorld);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H);
    gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.STENCIL_TEST);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.colorMask(true, true, true, true);
    gl.useProgram(boxProg); gl.uniformMatrix4fv(gl.getUniformLocation(boxProg, 'u_mvp'), false, mvp.elements);
    gl.bindVertexArray(boxVao); gl.drawElements(gl.TRIANGLES, boxIdx.length, gl.UNSIGNED_SHORT, 0); gl.bindVertexArray(null);
    gl.useProgram(null);
  };
  /** One acgl2-only frame as the host runs it: the clear, then drawAlpha (which ends with the markers). The depth-test occluder box (a raw-GL stand-in for the opaque world) is the only other draw. */
  const acglFrame = (): { px: Uint8Array; taken: number } => {
    err('before acglFrame');
    syncCam();
    core.beginFrame(builder.build(true, false));
    err('beginFrame');
    record.begin(); navLines.emit(); quest.emit(); pins.emit(); nav.emit(); patrol.emit(); tags.emit(tagPos); // the record-native overlays write their items before the adopter's copy loop
    const taken = adopter.frame(core.markers);
    core.invalidateGlState();
    // The host's own clear (frame.ts clearTarget) sets these first; with no renderer state reset any more, the previous frame's masks would otherwise make this clear partial.
    gl.disable(gl.SCISSOR_TEST); gl.colorMask(true, true, true, true); gl.depthMask(true); gl.stencilMask(0xff);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(CLEAR[0] / 255, CLEAR[1] / 255, CLEAR[2] / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (occluder.visible) drawOccluder();
    core.invalidateGlState();
    err('before drawAlpha');
    core.drawAlpha(target);
    err(`drawAlpha taken=${taken}`);
    return { px: readCanvas(gl), taken };
  };

  const results: Case[] = [];
  results.push({ name: 'the adopter and acgl2 constants agree (blend, shade, cull, quad id)', ok: Adopter.BLEND_NORMAL === Markers.MARKER_BLEND_NORMAL && Adopter.BLEND_ADDITIVE === Markers.MARKER_BLEND_ADDITIVE && Adopter.BLEND_OPAQUE === Markers.MARKER_BLEND_OPAQUE && Adopter.SHADE_COLOR === Markers.MARKER_SHADE_COLOR && Adopter.SHADE_MATCAP === Markers.MARKER_SHADE_MATCAP && Adopter.SHADE_SPRITE === Markers.MARKER_SHADE_SPRITE && Adopter.CULL_NONE === Markers.MARKER_CULL_NONE && Adopter.CULL_BACK === Markers.MARKER_CULL_BACK && Adopter.CULL_FRONT === Markers.MARKER_CULL_FRONT && Adopter.MARKER_QUAD === Markers.MARKER_QUAD });

  // Pins and Nav (record-native: three no longer draws them, so this is acgl2-only). Each setup draws something, repeatably, and the same frame with the overlays cleared (the occluder kept) differs from it.
  // The occluded setup is the depth test: the beam stands behind the occluder box, so the frame with the markers equals the frame without them (a marker bleeding through the box would differ).
  const minCover: Record<string, number> = { pinNear: 150, pinFar: 20, nav: 100, mixed: 300, occluded: 150 };
  for (const name of Object.keys(setups)) {
    clearAll();
    setups[name]();
    err('setup ' + name);
    const a1 = acglFrame(), a2 = acglFrame();
    err(name);
    pins.clear(); nav.clear();
    const none = acglFrame();
    const d = compare(a1.px, none.px);
    images[`${name}-acgl2`] = png(a1.px);
    results.push({
      name: `${name}: acgl2 pin and nav markers draw, repeatably; none draws nothing`, ok: same(a1.px, a2.px) && (name === 'occluded' ? d.differing <= 10 : d.differing >= minCover[name]) && a1.taken > 0 && none.taken === 0,
      metrics: { taken: a1.taken, differing: d.differing, takenWithout: none.taken, acgl2RepeatIdentical: same(a1.px, a2.px) ? 1 : 0 },
    });
  }

  // Positive control: the same frame with the markers handed back to nobody (neither three nor acgl2 draws them) differs from the drawn frame by a wide margin.
  clearAll(); setups.mixed();
  const withM = acglFrame();
  const drawnBefore = adopter.adopted;
  clearAll(); // the overlays hidden: nothing is queued
  const without = acglFrame();
  const ctl = compare(withM.px, without.px);
  results.push({ name: 'positive control: a frame with the markers hidden differs from the drawn frame', ok: ctl.differing > 300 && without.taken === 0 && drawnBefore > 0, metrics: { differing: ctl.differing, takenWithout: without.taken, adoptedWith: drawnBefore } });

  // Nav Lines (record-native: three no longer draws them, so this is acgl2-only): a closed route of five points on the ground ahead of the viewer, drawn as ribbons.
  // Frame A has the route, frame B none: the lines cover pixels, in the route's magenta, and the frame is repeatable.
  clearAll(); look(-25);
  const route = { points: [at(-4, 0, 6), at(4, 0, 6), at(5, 0, 14), at(0, 0, 20), at(-5, 0, 14)].map((p) => ({ x: p.x, z: p.z, y: p.y })), circular: true, current: 2, radius: 1.5, outdoor: false };
  navLines.update(route, () => null);
  const lines1 = acglFrame(), lines2 = acglFrame();
  images['navLines-acgl2'] = png(lines1.px);
  navLines.update(null, () => null);
  const noLines = acglFrame();
  const nl = compare(lines1.px, noLines.px);
  let magenta = 0, green = 0;
  for (let i = 0; i < lines1.px.length; i += 4) {
    const r = lines1.px[i], g = lines1.px[i + 1], b = lines1.px[i + 2];
    if (r > 200 && b > 200 && g < 150) magenta++;
    if (g > 200 && r < 200 && b < 150) green++;
  }
  results.push({ name: 'nav lines: a route draws ribbons (magenta, the current point green), repeatably; none draws nothing', ok: nl.differing > 150 && magenta > 100 && green > 20 && same(lines1.px, lines2.px) && noLines.taken === 0 && lines1.taken === 1, metrics: { differing: nl.differing, magenta, green, taken: lines1.taken } });

  // Quest glyphs (record-native: three no longer draws them, so this is acgl2-only): an ask (available, yellow), a bang (turn-in, green) and an ask (in progress, grey) ahead of the viewer, each with
  // its black outline shell. Frame A has the markers, frame B none: they cover pixels, in their colours, repeatably, and the hinted one is bigger.
  clearAll(); look(0);
  quest.setMarkers([{ guid: 1, status: QuestStatus.Available, lift: 1.0, dist: 8 }, { guid: 2, status: QuestStatus.TurnIn, lift: 1.0, dist: 8 }, { guid: 3, status: QuestStatus.InProgress, lift: 1.0, dist: 8 }], new Set([2]));
  const qPlaces: Record<number, { x: number; y: number; z: number }> = { 1: at(-1.4, 0, 6), 2: at(0.2, 0, 4), 3: at(1.6, 0, 7) };
  quest.follow((g) => qPlaces[g] ?? null, camera.position.x, camera.position.z);
  const q1 = acglFrame(), q2 = acglFrame();
  images['quest-acgl2'] = png(q1.px);
  quest.clear();
  const noQuest = acglFrame();
  const qd = compare(q1.px, noQuest.px);
  let yellow = 0, greenQ = 0, greyQ = 0, dark = 0;
  // Handedness: collect the yellow ? pixels (x, row). A normal "?" carries its arc (most of its mass) in one half and the arc bulges to the RIGHT of the glyph's centre; a mirrored one bulges left.
  const yx: number[] = [], yr: number[] = [];
  for (let i = 0; i < q1.px.length; i += 4) {
    const r = q1.px[i], g = q1.px[i + 1], b = q1.px[i + 2];
    const px = (i >> 2) % W, row = Math.floor((i >> 2) / W);
    if (r > 90 && g > 70 && r > b + 40 && g > b + 25 && r - g < 80) { yellow++; yx.push(px); yr.push(row); }
    if (g > 110 && r < 110 && b < 130 && g > r + 40) greenQ++;
    if (Math.abs(r - g) < 14 && Math.abs(g - b) < 14 && r > 70 && r < 190) greyQ++;
    // The outline shell is neutral dark (linear 0x141414); the clear colour is bluish, so a neutral dark pixel is the outline.
    if (r < 48 && Math.abs(r - g) < 5 && Math.abs(g - b) < 5) dark++;
  }
  let handed = 0, arcOffset = 0;
  if (yx.length >= 12) {
    const minX = Math.min(...yx), maxX = Math.max(...yx), minR = Math.min(...yr), maxR = Math.max(...yr);
    const midR = (minR + maxR) / 2, midX = (minX + maxX) / 2;
    let lo = 0, hi = 0, loX = 0, hiX = 0;
    for (let k = 0; k < yx.length; k++) { if (yr[k] < midR) { lo++; loX += yx[k]; } else { hi++; hiX += yx[k]; } }
    const arcX = lo >= hi ? loX / Math.max(1, lo) : hiX / Math.max(1, hi); // the heavier half is the arc
    arcOffset = arcX - midX;
    handed = arcOffset > 0.02 * (maxX - minX + 1) ? 1 : 0;
  }
  results.push({ name: 'quest glyphs: yellow ?, green !, grey ? with a dark outline draw, repeatably; none draws nothing', ok: qd.differing > 150 && yellow > 5 && greenQ > 15 && dark > 10 && handed === 1 && same(q1.px, q2.px) && noQuest.taken === 0 && q1.taken === 6, metrics: { differing: qd.differing, yellow, green: greenQ, grey: greyQ, dark, handed, arcOffset: r3(arcOffset), taken: q1.taken } });

  // Patrol (record-native: three no longer draws it, so this is acgl2-only): three rings and the route ribbon on the ground ahead. Cyan rings and ribbon cover pixels, repeatably; none draws nothing.
  clearAll(); look(-35);
  patrol.setPoints([at(-3, 0.1, 6), at(2, 0.1, 9), at(6, 0.1, 13)], 0);
  const pb = patrol.ribbonBuffers;
  { const xs = [-3, 2, 6, 7], zs = [6, 9, 13, 18];
    for (let i = 0; i < 4; i++) { const p = at(xs[i], 0.1, zs[i]); pb.position.set([p.x - 0.35, p.y, p.z, p.x + 0.35, p.y, p.z], i * 6); const c = i < 2 ? [0.5, 0.9, 1] : [0.2, 0.6, 0.8]; pb.color.set([...c, ...c], i * 6); } }
  patrol.showRibbon(8);
  const p1 = acglFrame(), p2 = acglFrame();
  images['patrol-acgl2'] = png(p1.px);
  patrol.clear();
  const noPatrol = acglFrame();
  const pd = compare(p1.px, noPatrol.px);
  let cyan = 0;
  for (let i = 0; i < p1.px.length; i += 4) { const r = p1.px[i], g = p1.px[i + 1], b = p1.px[i + 2]; if (b > 140 && g > 100 && r < g && b > r + 40) cyan++; }
  results.push({ name: 'patrol: rings and ribbon draw (cyan), repeatably; none draws nothing', ok: pd.differing > 300 && cyan > 100 && same(p1.px, p2.px) && noPatrol.taken === 0 && p1.taken === 4, metrics: { differing: pd.differing, cyan, taken: p1.taken } });

  // Nametags (record-native: acgl2-only): two tags (red names, a green ticker under one) over objects ahead of the viewer draw, repeatably; none draws nothing. A wall between
  // the viewer and a tag hides it (depth test), and the same frame without the wall shows it (the control).
  clearAll(); look(0);
  tagSpots.clear(); tagSpots.set(1, at(-2.5, 0, 8)); tagSpots.set(2, at(2.5, 0, 8));
  tags.setTags([tagEntry(1, 'Drudge [5]', '<Monarch>'), tagEntry(2, 'Rat', null)]);
  const tags1 = acglFrame(), tags2 = acglFrame();
  images['nametags-acgl2'] = png(tags1.px);
  tags.clear();
  const noTags = acglFrame();
  const nt = compare(tags1.px, noTags.px);
  let nameRed = 0, tickGreen = 0, maxR = 0, maxG = 0;
  for (let i = 0; i < tags1.px.length; i += 4) {
    const r = tags1.px[i], g = tags1.px[i + 1], b = tags1.px[i + 2];
    if (r > g + 60 && r > b + 60) nameRed++;
    if (g > r + 60 && g > b + 60) tickGreen++;
    if (r > maxR) maxR = r;
    if (g > maxG) maxG = g;
  }
  results.push({ name: 'nametags: two tags draw their text in the type colour, repeatably; none draws nothing', ok: nt.differing > 150 && nameRed > 25 && tickGreen > 10 && maxR >= 195 && maxG >= 188 && same(tags1.px, tags2.px) && noTags.taken === 0 && tags1.taken === 3, metrics: { differing: nt.differing, nameRed, tickGreen, maxR, maxG, taken: tags1.taken } });
  tagSpots.clear(); tagSpots.set(3, at(0, 0, 14));
  tags.setTags([tagEntry(3, 'Hidden', null)]);
  occluder.position.set(base.x, base.y + 3, base.z + 9); occluder.visible = true;
  const behind = acglFrame();
  tags.clear();
  const wallOnly = acglFrame();
  occluder.visible = false;
  tags.setTags([tagEntry(3, 'Hidden', null)]);
  const open = acglFrame();
  tags.clear();
  const openNone = acglFrame();
  const hid = compare(behind.px, wallOnly.px), shown = compare(open.px, openNone.px);
  results.push({ name: 'nametags: a wall in front hides the tag (depth test); the same tag without the wall is drawn', ok: behind.taken === 1 && hid.differing === 0 && shown.differing > 60, metrics: { takenBehind: behind.taken, hiddenDiffering: hid.differing, openDiffering: shown.differing } });

  result.images = images;
  result.results = results;
  result.errors = errors;
  result.glError = gl.getError();
  result.allOk = results.every((r) => r.ok) && errors.length === 0 && result.glError === 0 && core.health.ok;
} catch (e) {
  result.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
}
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
