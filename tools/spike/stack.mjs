// node tools/spike/stack.mjs out.png x y w h scale a.png b.png ... : crops, stacked top to bottom
import { PNG } from 'pngjs'; import { readFileSync, writeFileSync } from 'node:fs';
const [out, X, Y, W, H, S, ...fs] = process.argv.slice(2); const [x, y, w, h, s] = [X, Y, W, H, S].map(Number);
const o = new PNG({ width: w * s, height: (h * s + 4) * fs.length });
fs.forEach((f, k) => { const p = PNG.sync.read(readFileSync(f)); for (let j = 0; j < h * s; j++) for (let i = 0; i < w * s; i++) { const a = ((y + Math.floor(j / s)) * p.width + x + Math.floor(i / s)) * 4, b = ((k * (h * s + 4) + j) * o.width + i) * 4; for (let c = 0; c < 3; c++) o.data[b + c] = Math.round(p.data[a + c] * p.data[a + 3] / 255); o.data[b + 3] = 255; } });
writeFileSync(out, PNG.sync.write(o));
