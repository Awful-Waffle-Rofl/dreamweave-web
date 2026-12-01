/**
 * Quest marker glyph meshes: the "?" and "!" as small 3D solids, and the matcap painters that shade them.
 * Geometry is pure three (no DOM); only the matcap painters need a canvas and they return null without one.
 *
 * Glyph space: the glyph's bottom sits at y = 0, it is about GLYPH_HEIGHT tall at scale 1 and lies in the local
 * XY plane facing +Z. The "?" is asymmetric (its hook's free end is at x < 0), so the overlay mirrors it for the
 * mirrored world camera (see QuestMarkerOverlay).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/** Glyph height in metres at scale 1. */
export const GLYPH_HEIGHT = 0.5;

/** 'gloss' is the shipped look (lit gem); 'toon' is the two-tone alternative. Change this one line to switch. */
export type QuestMarkerStyle = 'gloss' | 'toon';
export const QUEST_MARKER_STYLE: QuestMarkerStyle = 'gloss';

/** How far the outline shell grows every part of the glyph, per style (metres at scale 1). */
export const OUTLINE_PAD: Readonly<Record<QuestMarkerStyle, number>> = { gloss: 0.012, toon: 0.02 };

const TUBE_TUBULAR = 40;
const TUBE_RADIAL = 10;
const SPHERE_W = 14;
const SPHERE_H = 10;
const LATHE_SEGMENTS = 16;

// The "?" curve: from upper-left round over the top to the bottom of the bowl, then down the stem.
const ASK_CX = 0;
const ASK_CY = 0.365;
const ASK_R = 0.098;
const ASK_A0 = Math.PI * 0.95;
const ASK_A1 = -Math.PI * 0.5;

/** The free end of the "?" hook in glyph space (x < 0, upper left): the start of the curve. */
export function askHookEnd(): THREE.Vector3 {
  return new THREE.Vector3(ASK_CX + Math.cos(ASK_A0) * ASK_R, ASK_CY + Math.sin(ASK_A0) * ASK_R, 0);
}

function sphere(r: number, x: number, y: number): THREE.BufferGeometry {
  const g = new THREE.SphereGeometry(r, SPHERE_W, SPHERE_H);
  g.translate(x, y, 0);
  return g;
}

function merged(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  for (const p of parts) p.deleteAttribute('uv'); // merge needs identical attribute sets
  const out = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!out) throw new Error('quest glyph geometry merge failed');
  return out;
}

/** "!": a bar that widens toward the top, plus a dot. `pad` grows every part (the outline shell). */
export function bangGeometry(pad: number): THREE.BufferGeometry {
  const prof: THREE.Vector2[] = [];
  const r0 = 0.040 + pad, r1 = 0.068 + pad, y0 = 0.165 - pad, y1 = 0.455 + pad;
  prof.push(new THREE.Vector2(0, y0));
  for (let i = 0; i <= 8; i++) {
    const a = -Math.PI / 2 + (i / 8) * Math.PI / 2;
    prof.push(new THREE.Vector2(Math.cos(a) * r0, y0 + r0 + Math.sin(a) * r0));
  }
  for (let i = 0; i <= 10; i++) {
    const a = (i / 10) * Math.PI / 2;
    prof.push(new THREE.Vector2(Math.cos(a) * r1, y1 - r1 + Math.sin(a) * r1));
  }
  return merged([new THREE.LatheGeometry(prof, LATHE_SEGMENTS), sphere(0.058 + pad, 0, 0.065)]);
}

/** "?": a tube along a hook curve with round ends, plus a dot. */
export function askGeometry(pad: number): THREE.BufferGeometry {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i <= 40; i++) {
    const a = ASK_A0 + (ASK_A1 - ASK_A0) * (i / 40);
    pts.push(new THREE.Vector3(ASK_CX + Math.cos(a) * ASK_R, ASK_CY + Math.sin(a) * ASK_R, 0));
  }
  pts.push(new THREE.Vector3(0, ASK_CY - ASK_R - 0.035, 0));
  pts.push(new THREE.Vector3(0, 0.185, 0));
  const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal');
  const r = 0.046 + pad;
  const s = curve.getPoint(0), e = curve.getPoint(1);
  return merged([
    new THREE.TubeGeometry(curve, TUBE_TUBULAR, r, TUBE_RADIAL, false),
    sphere(r, s.x, s.y), sphere(r, e.x, e.y), sphere(0.058 + pad, 0, 0.065),
  ]);
}

function shade(hex: string, f: number): string {
  const c = new THREE.Color(hex);
  if (f >= 1) c.lerp(new THREE.Color('#ffffff'), f - 1); else c.multiplyScalar(f);
  return '#' + c.getHexString();
}

/** Draws a matcap onto a 2D context of size x size. Exported so the painter can be exercised with a stub context. */
export function paintMatcap(g: CanvasRenderingContext2D, s: number, hex: string, style: QuestMarkerStyle): void {
  if (style === 'toon') {
    g.fillStyle = shade(hex, 0.62); g.beginPath(); g.arc(s / 2, s / 2, s / 2, 0, Math.PI * 2); g.fill();
    g.fillStyle = hex; g.beginPath(); g.arc(s * 0.43, s * 0.42, s * 0.42, 0, Math.PI * 2); g.fill();
    g.fillStyle = shade(hex, 1.55); g.beginPath(); g.ellipse(s * 0.34, s * 0.3, s * 0.09, s * 0.055, -0.6, 0, Math.PI * 2); g.fill();
    return;
  }
  const base = g.createRadialGradient(s * 0.4, s * 0.36, s * 0.02, s / 2, s / 2, s / 2);
  base.addColorStop(0, shade(hex, 1.35)); base.addColorStop(0.45, hex);
  base.addColorStop(0.85, shade(hex, 0.55)); base.addColorStop(1, shade(hex, 0.75));
  g.fillStyle = base; g.beginPath(); g.arc(s / 2, s / 2, s / 2, 0, Math.PI * 2); g.fill();
  const hi = g.createRadialGradient(s * 0.33, s * 0.28, 0, s * 0.33, s * 0.28, s * 0.16);
  hi.addColorStop(0, 'rgba(255,255,255,0.95)'); hi.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = hi; g.fillRect(0, 0, s, s);
}

/** A matcap texture in `hex`, or null when it cannot be drawn (no document, or no 2D context). */
export function matcap(hex: string, style: QuestMarkerStyle = QUEST_MARKER_STYLE): THREE.Texture | null {
  if (typeof document === 'undefined') return null;
  const cv = document.createElement('canvas');
  cv.width = cv.height = 256;
  const g = cv.getContext('2d');
  if (!g) return null;
  paintMatcap(g, 256, hex, style);
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
