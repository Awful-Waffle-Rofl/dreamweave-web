/**
 * B-4: large health numbers (web #1045). The staff character makes a Tremendous Monouga (wcid 23205, about two million health) in an empty
 * place, assesses it and deletes it. "Every digit in front of the model" is measured: at points along the drawn health text the topmost
 * element (pointer events switched on for the reading) must be that text itself. A picture goes with it.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { recall, teleloc } from './common.ts';
import { ASSESS_TEXTS, createMonster, FAR_SPOT, hookText, immortal, press, select, snap, until } from '../web.ts';

const WCID = 23205;
/** 33 m north of FAR_SPOT, same landblock (outdoor cell 0x2B): the assess is made from a distance. */
const AWAY = { cell: 0x3126002b, x: 127.9, y: 70.0, z: 105.0 };
/** Drawn texts inside the assess window holding a health of a million or more, with what paints on top at five points along each. */
const HEALTH = `(() => {
  const style = document.createElement('style');
  style.textContent = '* { pointer-events: auto !important }';
  document.head.appendChild(style);
  const win = document.querySelector('[data-element-id="0x100005f2"]');
  const paints = (t) => { if (t.tagName === 'CANVAS' || t.tagName === 'IMG') return true; const s = getComputedStyle(t); return s.backgroundImage !== 'none' || !/rgba\\(.*, 0\\)|transparent/.test(s.backgroundColor); };
  const out = !win ? [] : [...win.querySelectorAll('canvas[data-rc-text]')].filter((e) => /\\d[\\d,]{6,}/.test(e.dataset.rcText) && e.getBoundingClientRect().width > 0).map((e) => {
    const r = e.getBoundingClientRect();
    const over = [0.01, 0.25, 0.5, 0.75, 0.99].map((f) => { const t = document.elementFromPoint(r.left + r.width * f, r.top + r.height / 2); return t === e || (t && (t.contains(e) || !paints(t))) ? 'text' : t ? (t.tagName + ' ' + (t.id || t.className || '') + ' ' + ((t.dataset && t.dataset.rcText) || '')).slice(0, 60) : 'nothing'; });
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
    // A far outdoor spot of the case's own, so nobody else stands by the monster.
    await recall(ctx, c, '/mp', 0x01f5);
    await teleloc(ctx, c, FAR_SPOT);
    ctx.restore('back to the Marketplace', (raw) => raw.staff.send('/mp', { timeoutMs: 3000, quietMs: 800 }));
    await hookText(c);
    await immortal(ctx, c);
    const mob = await createMonster(ctx, c, WCID);
    ctx.require(mob, `@create ${WCID} made nothing`);
    await teleloc(ctx, c, AWAY);
    await select(c, mob);
    await press(c, 'Examine Selected Object');
    await until(c, `${HEALTH}.length > 0`, 10_000);
    await c.sleep(2000);
    const lines = await c.evaluate<Line[]>(HEALTH);
    const inside = await c.evaluate<string[] | null>(ASSESS_TEXTS);
    await snap(ctx, c, 'b4-health');
    ctx.require(inside !== null, 'the assess window did not open');
    ctx.require(lines.length > 0, `no health of a million or more was read in the assess window; its texts: ${inside.join(' | ')}`);
    ctx.check('every digit of the health is drawn in front of the model and unclipped',
      lines.every((l) => l.over.every((o) => o === 'text') && l.clip === ''),
      lines.map((l) => `"${l.text}" at ${l.box}; on top at 1/25/50/75/99 %: ${l.over.join(', ')}${l.clip ? `; ${l.clip}` : ''}`).join(' || '));
  },
};
