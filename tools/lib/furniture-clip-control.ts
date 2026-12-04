/**
 * The furniture clip's live POSITIVE control (tools/probe-furniture-clip-shots.ts MODE=control): page tasks that
 * capture clip-off / clip-on / clip-off at one pose and say where the changed pixels are.
 *
 * Outdoors the building shells cover every clipped furniture sample outside the punches (the census Node world,
 * tools/find-furniture-clip-poses.ts at Holtburg 2026-12-03: the first hits over clipped furniture were bldginst_*
 * shells, terrainpool and three staticinst_* objects), so the clip changes no pixel there. HIDE_SHELLS hides the
 * meshes named by CONTROL_SHELL_NAME_SOURCE for the capture only, exposing that furniture: clip on vs off must then
 * change pixels, and only OUTSIDE the punch (the clip keeps exactly what the punch marks).
 *
 * The capture runs in ONE synchronous page task (no frame runs in between): hide, three captures, a punch mask,
 * then everything put back in `finally`, whatever throws.
 */
import { frozenTask } from './inline-ab.ts';

/**
 * Object names hidden for the control: every building shell instance pool (bldginst_<setup>[_lodN]) and the three
 * static pools the finder saw in front of clipped furniture at the Holtburg park spot.
 */
export const CONTROL_SHELL_NAME_SOURCE = '^(bldginst_[0-9a-f]+|staticinst_(01000f66|01000f68|010005ea))(_lod\\d+)?$';

export function isControlShellName(name: string): boolean {
  return new RegExp(CONTROL_SHELL_NAME_SOURCE).test(name);
}

/** What the capture task returns (PNGs as data URLs). */
export interface ControlCapture {
  w: number; h: number;
  /** Pixels changed between clip off and clip on, and how many of those lie inside / outside the punch mask. */
  diff: number; diffInPunch: number; diffOutPunch: number; maxD: number;
  /** clip off captured twice: must be 0 or the pair is not comparable. */
  sameModeRepeatDiff: number;
  /** Visible punch-mark meshes found, and the pixels their mask covers (no depth test: a superset of the stencil). */
  punchMarks: number; punchMaskPixels: number;
  shellsHidden: number;
  /**
   * Every in-punch changed pixel (first 400; GL origin): its delta, how deep inside the punch mask it is (Chebyshev px
   * to the nearest unmasked pixel, 1 = on the edge) and how far it is from the nearest OUT-of-punch changed pixel.
   * A screen-space pass (SSAO, bloom, smoothing) spreading the legit outside change shows as shallow, near, small
   * deltas; furniture drawing differently inside the punch would show deep, far or large ones.
   */
  inPunch: Array<{ x: number; y: number; d: number; edge: number; near: number }>;
  /** In-punch changed pixels deeper than R px inside the mask (the mask eroded by R), R = 1, 2, 4, 8, 16, 32. */
  inPunchBeyondEdge: Record<string, number>;
  /**
   * Over EVERY in-punch changed pixel (not only the listed 400): the largest delta, depth in the mask and distance to
   * an outside change, and how many have no outside change at all (near -1: nothing outside changed).
   */
  inPunchMax: { d: number; edge: number; near: number; noNear: number };
  callsBefore: number; callsAfter: number; statsAfter: unknown; indoorView: boolean;
  before: string; after: string;
}

/**
 * The capture task: `hideShells` hides CONTROL_SHELL_NAME_SOURCE meshes first. The punch mask renders only the
 * visible punch-mark meshes (Always test, Replace on PORTAL_PUNCH_STENCIL_BIT 0x80) in white with no depth test,
 * through a spare layer (31), and every renderer / camera / scene / mesh setting it touches is put back. `toggle`
 * names the acDebug switch flipped between the captures (default the furniture clip).
 */
/** The acDebug switch a control toggles: the furniture clip, or the server-object clip (dreamweave/world/objectClip.ts). */
export type ClipToggle = 'setFurnitureClip' | 'setObjectClip';

export function furnitureClipControlTask(o: { hideShells: boolean; toggle?: ClipToggle }): string {
  const toggle: ClipToggle = o.toggle ?? 'setFurnitureClip';
  if (toggle !== 'setFurnitureClip' && toggle !== 'setObjectClip') throw new Error(`toggle ${String(toggle)}`);
  return frozenTask(`(reseed) => {
  const sm = window.__ac.sceneManager, r = sm.renderer, gl = r.getContext(), canvas = r.domElement;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const shellRe = new RegExp(${JSON.stringify(CONTROL_SHELL_NAME_SOURCE)});
  const hidden = [];
  try {
    if (${o.hideShells}) {
      sm.scene.traverse((x) => { if (x.visible && shellRe.test(x.name || '')) hidden.push(x); });
      for (const x of hidden) x.visible = false;
    }
    const grab = (clip) => {
      const stats = window.acDebug.${toggle}(clip);
      reseed(); sm.render();
      const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return { px, png: canvas.toDataURL('image/png'), calls: r.info.render.calls, stats };
    };
    // Warm both sides first (a first draw may compile or upload).
    window.acDebug.${toggle}(true); reseed(); sm.render(); window.acDebug.${toggle}(false); reseed(); sm.render();
    const a = grab(false), b = grab(true), c = grab(false);
    // The punch mask.
    // A punch-mark mesh: under a 'portal_punch' group (world/PortalPunch.ts) and drawing the mark pass.
    const isMark = (m) => !!m && m.stencilWrite && m.stencilFunc === 519 && m.stencilZPass === 7681 && (m.stencilWriteMask & 0x80) !== 0;
    const marks = [];
    sm.scene.traverseVisible((x) => { if (x.isMesh && x.parent && x.parent.name === 'portal_punch' && (Array.isArray(x.material) ? x.material.some(isMark) : isMark(x.material))) marks.push(x); });
    let mask = null;
    if (marks.length > 0) {
      const markMat = Array.isArray(marks[0].material) ? marks[0].material.find(isMark) : marks[0].material;
      const ovm = new markMat.constructor({ color: 0xffffff, depthTest: false, depthWrite: false });
      const prevCC = new ovm.color.constructor(); r.getClearColor(prevCC);
      const prevCA = r.getClearAlpha(), prevTarget = r.getRenderTarget(), prevCam = sm.camera.layers.mask;
      const prevBg = sm.scene.background, prevOv = sm.scene.overrideMaterial, prevLayers = marks.map((x) => x.layers.mask);
      try {
        for (const x of marks) x.layers.mask = 1 << 31;
        sm.camera.layers.mask = 1 << 31;
        sm.scene.background = null; sm.scene.overrideMaterial = ovm;
        r.setRenderTarget(null); r.setClearColor(0x000000, 1);
        r.render(sm.scene, sm.camera);
        mask = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, mask);
      } finally {
        marks.forEach((x, i) => { x.layers.mask = prevLayers[i]; });
        sm.camera.layers.mask = prevCam;
        sm.scene.background = prevBg; sm.scene.overrideMaterial = prevOv;
        r.setClearColor(prevCC, prevCA); r.setRenderTarget(prevTarget);
        ovm.dispose();
      }
    }
    let diff = 0, inP = 0, maxD = 0, repeat = 0, maskPx = 0;
    for (let i = 0; i < a.px.length; i += 4) {
      const m = mask !== null && (mask[i] | mask[i + 1] | mask[i + 2]) !== 0;
      if (m) maskPx++;
      let d = 0; for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(a.px[i + k] - b.px[i + k]));
      if (d) { diff++; maxD = Math.max(maxD, d); if (m) inP++; }
      if (a.px[i] !== c.px[i] || a.px[i + 1] !== c.px[i + 1] || a.px[i + 2] !== c.px[i + 2]) repeat++;
    }
    // In-punch detail: Chebyshev distance fields by BFS (mask edge inward; outside changes outward).
    const n = w * h, inPunch = [], beyond = { 1: 0, 2: 0, 4: 0, 8: 0, 16: 0, 32: 0 };
    const inMax = { d: 0, edge: 0, near: 0, noNear: 0 };
    if (mask !== null && inP > 0) {
      const bfs = (seed) => {
        const dist = new Int32Array(n).fill(-1), q = new Int32Array(n); let qh = 0, qt = 0;
        for (let i = 0; i < n; i++) if (seed(i)) { dist[i] = 0; q[qt++] = i; }
        while (qh < qt) {
          const i = q[qh++], x = i % w, y = (i / w) | 0;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
            const j = Y * w + X; if (dist[j] < 0) { dist[j] = dist[i] + 1; q[qt++] = j; }
          }
        }
        return dist;
      };
      const inMask = (i) => (mask[i * 4] | mask[i * 4 + 1] | mask[i * 4 + 2]) !== 0;
      const delta = (i) => Math.max(Math.abs(a.px[i * 4] - b.px[i * 4]), Math.abs(a.px[i * 4 + 1] - b.px[i * 4 + 1]), Math.abs(a.px[i * 4 + 2] - b.px[i * 4 + 2]));
      const edge = bfs((i) => !inMask(i));
      const near = bfs((i) => !inMask(i) && delta(i) > 0);
      for (let i = 0; i < n; i++) {
        if (!inMask(i)) continue;
        const d = delta(i); if (!d) continue;
        for (const R of [1, 2, 4, 8, 16, 32]) if (edge[i] > R) beyond[R]++;
        inMax.d = Math.max(inMax.d, d); inMax.edge = Math.max(inMax.edge, edge[i]);
        if (near[i] < 0) inMax.noNear++; else inMax.near = Math.max(inMax.near, near[i]);
        if (inPunch.length < 400) inPunch.push({ x: i % w, y: (i / w) | 0, d, edge: edge[i], near: near[i] });
      }
    }
    return { w, h, diff, diffInPunch: inP, inPunch, inPunchBeyondEdge: beyond, inPunchMax: inMax, diffOutPunch: diff - inP, maxD, sameModeRepeatDiff: repeat,
      punchMarks: marks.length, punchMaskPixels: maskPx, shellsHidden: hidden.length,
      callsBefore: a.calls, callsAfter: b.calls, statsAfter: b.stats, indoorView: sm.indoorView !== null, before: a.png, after: b.png };
  } finally {
    for (const x of hidden) x.visible = true;
    window.acDebug.${toggle}(true);
  }
}`);
}

/** In-punch changes the control accepts as a screen-space pass's spread (live High, 2026-12-04: SSAO, maxD 1-2). */
export const SPREAD_MAX_DEPTH_PX = 8;
export const SPREAD_MAX_DELTA = 2;

/**
 * The control's verdict on a capture's in-punch changes. None: fine. Otherwise they pass only as screen-space spread
 * of the legit outside change: none deeper than SPREAD_MAX_DEPTH_PX inside the mask, none larger than
 * SPREAD_MAX_DELTA, and every one with an outside change to have spread from. An in-punch change with nothing
 * changed outside is furniture drawing differently inside the punch: a bug signature.
 */
export function inPunchVerdict(c: Pick<ControlCapture, 'diffInPunch' | 'inPunchBeyondEdge' | 'inPunchMax'>): { ok: boolean; why: string[] } {
  const why: string[] = [];
  if (c.diffInPunch === 0) return { ok: true, why };
  const m = c.inPunchMax;
  if (m.noNear > 0) why.push(`${m.noNear} in-punch change(s) with no outside change (near none): furniture draws differently inside the punch`);
  const deep = c.inPunchBeyondEdge[String(SPREAD_MAX_DEPTH_PX)] ?? 0;
  if (deep > 0) why.push(`${deep} in-punch change(s) deeper than ${SPREAD_MAX_DEPTH_PX} px inside the mask`);
  if (m.d > SPREAD_MAX_DELTA) why.push(`in-punch max delta ${m.d} > ${SPREAD_MAX_DELTA}`);
  return { ok: why.length === 0, why };
}
