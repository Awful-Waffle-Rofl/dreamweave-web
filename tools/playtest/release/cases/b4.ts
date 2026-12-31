/**
 * B-4: large health numbers (web #1045). The staff character makes a Tremendous Monouga (wcid 23205, about two million health) in an empty
 * place, assesses it and deletes it. "Every digit in front of the model" is measured: at points along the drawn health text the topmost
 * element (pointer events switched on for the reading) must be that text itself. A picture goes with it.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { hookText, press, select, snap, until } from '../web.ts';

const WCID = 23205;
/** Drawn texts holding a health of a million or more, with what lies on top at five points along each. */
const HEALTH = `(() => {
  const style = document.createElement('style');
  style.textContent = '* { pointer-events: auto !important }';
  document.head.appendChild(style);
  const out = [...document.querySelectorAll('canvas[data-rc-text]')].filter((e) => /\\d[\\d,]{6,}/.test(e.dataset.rcText) && e.getBoundingClientRect().width > 0).map((e) => {
    const r = e.getBoundingClientRect();
    const over = [0.01, 0.25, 0.5, 0.75, 0.99].map((f) => { const t = document.elementFromPoint(r.left + r.width * f, r.top + r.height / 2); return t === e ? 'text' : t ? (t.tagName + ' ' + (t.id || t.className || '') + ' ' + ((t.dataset && t.dataset.rcText) || '')).slice(0, 60) : 'nothing'; });
    let clip = '';
    for (let p = e.parentElement; p; p = p.parentElement) { if (getComputedStyle(p).overflow !== 'visible') { const b = p.getBoundingClientRect(); if (r.left < b.left - 1 || r.right > b.right + 1) clip = 'clipped by ' + (p.id || p.className); } }
    return { text: e.dataset.rcText, box: Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height), over, clip };
  });
  style.remove();
  return out;
})()`;
interface Line { text: string; box: string; over: string[]; clip: string }

export const b4: ReleaseCase = {
  id: 'B-4',
  title: 'Large health numbers',
  needs: { clients: ['staff'] },
  timeLimitS: 180,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await c.send('@tele 82.0N, 62.0E', { timeoutMs: 3000, quietMs: 800 });
    await c.sleep(8000);
    ctx.restore('back to the Marketplace', (raw) => raw.staff.send('/mp', { timeoutMs: 3000, quietMs: 800 }));
    await hookText(c);
    const find = `(() => { const o = window.__acAgent.observe({ radius: 40 }).nearby.find((x) => /Monouga/.test(x.name) && !/Corpse/.test(x.name)); return o ? o.guid : null; })()`;
    await c.send(`@create ${WCID}`, { timeoutMs: 3000, quietMs: 600 });
    const mob = await until<number>(c, find, 10_000);
    ctx.require(mob, `@create ${WCID} made no Monouga`);
    ctx.restore('delete the Monouga', async (raw) => {
      await raw.staff.evaluate(`window.__acAgent.select(${mob})`);
      await raw.staff.sleep(800);
      await raw.staff.send('@delete', { timeoutMs: 3000, quietMs: 800 });
    });
    await select(c, mob);
    await press(c, 'Examine Selected Object');
    await until(c, `${HEALTH}.length > 0`, 10_000);
    await c.sleep(2000);
    const lines = await c.evaluate<Line[]>(HEALTH);
    await snap(ctx, c, 'b4-health');
    ctx.check('every digit of the health is drawn in front of the model and unclipped',
      lines.length > 0 && lines.every((l) => l.over.every((o) => o === 'text') && l.clip === ''),
      lines.map((l) => `"${l.text}" at ${l.box}; on top at 1/25/50/75/99 %: ${l.over.join(', ')}${l.clip ? `; ${l.clip}` : ''}`).join(' || ') || 'no health number drawn');
  },
};
