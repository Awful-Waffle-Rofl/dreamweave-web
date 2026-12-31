import { PNG } from 'pngjs'; import { readFileSync } from 'node:fs';
const [f, ...pts] = process.argv.slice(2); const p = PNG.sync.read(readFileSync(f)); console.log(pts.map((a) => { const [x, y] = a.split(',').map(Number), i = (y * p.width + x) * 4; return `${a}=(${p.data[i]},${p.data[i + 1]},${p.data[i + 2]} a${p.data[i + 3]})`; }).join(' '));
