// node tools/spike/shift.mjs <dir> <metres up> : water motion straight down, old against new, by patch correlation
import { PNG } from 'pngjs'; import { readFileSync } from 'node:fs';
const [D, upS, dtS = '0.5'] = process.argv.slice(2), up = +upS, dt = +dtS, H = 900, mpp = 2 * up * Math.tan(Math.PI / 6) / H, S = 3;
const lum = (f) => { const p = PNG.sync.read(readFileSync(f)); const w = Math.floor(p.width / S), h = Math.floor(p.height / S), o = new Float64Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) { const a = ((y * S + j) * p.width + x * S + i) * 4; s += p.data[a] + 2 * p.data[a + 1] + p.data[a + 2]; } o[y * w + x] = s; } return { w, h, o }; };
function shift(a, b, x0, x1, y0, y1, m) {
  let best = [-9, 0, 0];
  for (let dy = -m; dy <= m; dy++) for (let dx = -m; dx <= m; dx++) {
    let n = 0, sa = 0, sb = 0, aa = 0, bb = 0, ab = 0;
    for (let y = y0 + m; y < y1 - m; y++) for (let x = x0 + m; x < x1 - m; x++) { const p = a.o[y * a.w + x], q = b.o[(y + dy) * a.w + x + dx]; n++; sa += p; sb += q; aa += p * p; bb += q * q; ab += p * q; }
    const c = (ab - sa * sb / n) / Math.sqrt((aa - sa * sa / n) * (bb - sb * sb / n) + 1e-9); if (c > best[0]) best = [c, dx, dy];
  }
  return best;
}
for (const v of ['old', 'new']) { const a = lum(`${D}/w-${v}/t0.png`), b = lum(`${D}/w-${v}/t1.png`);
  for (const [nm, y0, y1] of [['far side of the ring', 20, 135], ['near side of the ring', 165, 280]]) { const [c, dx, dy] = shift(a, b, 110, 290, y0, y1, 26); console.log(v, nm, `corr ${c.toFixed(2)} move ${(Math.hypot(dx, dy) * S * mpp / dt).toFixed(1)} m/s (${dx},${dy})`); } }
