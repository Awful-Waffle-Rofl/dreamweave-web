// node tools/spike/jpg.mjs list.json : [{out,w,q,panes:[{src,x,y,cw,ch,label}]}] -> JPEG, panes stacked, alpha over black
import { chromium } from 'playwright'; import { readFileSync, writeFileSync } from 'node:fs';
const b = await chromium.launch({ headless: true }); const p = await b.newPage();
for (const j of JSON.parse(readFileSync(process.argv[2], 'utf8'))) {
  const panes = j.panes.map((s) => ({ ...s, url: 'data:image/png;base64,' + readFileSync(s.src).toString('base64') }));
  const d = await p.evaluate(async ({ panes, W, q }) => {
    const im = await Promise.all(panes.map(async (s) => { const i = new Image(); i.src = s.url; await i.decode(); return i; }));
    const hs = panes.map((s) => Math.round(s.ch * W / s.cw)), c = document.createElement('canvas'); c.width = W; c.height = hs.reduce((a, x) => a + x, 0) + 6 * (panes.length - 1);
    const g = c.getContext('2d'); g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height); g.imageSmoothingQuality = 'high'; let y = 0;
    panes.forEach((s, k) => { g.fillStyle = '#111'; g.fillRect(0, y, W, hs[k]); g.drawImage(im[k], s.x, s.y, s.cw, s.ch, 0, y, W, hs[k]);
      if (s.label) { g.font = '600 26px system-ui, sans-serif'; const tw = g.measureText(s.label).width; g.fillStyle = 'rgba(0,0,0,.72)'; g.fillRect(14, y + 14, tw + 28, 44); g.fillStyle = '#fff'; g.fillText(s.label, 28, y + 45); } y += hs[k] + 6; });
    return c.toDataURL('image/jpeg', q);
  }, { panes, W: j.w, q: j.q ?? 0.84 });
  writeFileSync(j.out, Buffer.from(d.slice(d.indexOf(',') + 1), 'base64')); console.log(j.out.split('/').pop(), Math.round(d.length * .75 / 1024) + ' KB');
}
await b.close();
