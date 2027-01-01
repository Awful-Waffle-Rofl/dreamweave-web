/**
 * B-4: large health numbers (web #1045). The staff character cloaks (an Admin or Sentinel character that is cloaked always passes a
 * creature assess, Player.Examine), proves on a Drudge Prowler that health numbers arrive, then assesses a Tremendous Monouga (wcid 23205,
 * 2,000,000 health) from a distance. The number is read inside the assess window: every digit, its box inside the window, and what lies on
 * top of it. Measured where the canvas has ink, not on its padded box. The page is loaded with drawing on (norender=0), so the model is
 * there; whether the number is seen in front of it is for the picture.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { recall, teleloc } from './common.ts';
import { ASSESS_TEXTS, createMonster, drawPage, FAR_SPOT, hookText, immortal, oneLine, press, select, snap, until } from '../web.ts';

const WCID = 23205;
/** ace_world_prod: init 1,999,550 plus half of 900 Endurance. */
const HEALTH_MAX = 2_000_000;
const PROWLER_WCID = 192;
/** 16 m north of FAR_SPOT, same landblock (outdoor cell 0x2B): the assess is made from a distance. */
const AWAY = { cell: 0x3126002b, x: 127.9, y: 58.0, z: 105.0 };
/** Facing 15 degrees east of south (qw, qz), so the monster stands right of the middle of the view: behind the assess window. */
const TURNED = '-0.1305 0 0 0.9914';
/** Drawn texts inside the assess window holding a health of a million or more, with what paints on top at five points along each. */
const HEALTH = `(() => {
  const style = document.createElement('style');
  style.textContent = '* { pointer-events: auto !important }';
  document.head.appendChild(style);
  const win = document.querySelector('[data-element-id="0x100005f2"]');
  const paints = (t) => { if (t.tagName === 'CANVAS' || t.tagName === 'IMG') return true; const s = getComputedStyle(t); return s.backgroundImage !== 'none' || !/rgba\\(.*, 0\\)|transparent/.test(s.backgroundColor); };
  const wr = win ? win.getBoundingClientRect() : null;
  // Where the text canvas has ink, in page pixels: the canvas box is padded past the glyphs.
  const ink = (e) => {
    const g = e.getContext('2d');
    if (!g) return null;
    const d = g.getImageData(0, 0, e.width, e.height).data;
    let l = e.width, rt = -1, t = e.height, b = -1;
    for (let y = 0; y < e.height; y++) for (let x = 0; x < e.width; x++) if (d[(y * e.width + x) * 4 + 3] > 64) { l = Math.min(l, x); rt = Math.max(rt, x); t = Math.min(t, y); b = Math.max(b, y); }
    if (rt < 0) return null;
    const r = e.getBoundingClientRect(), sx = r.width / e.width, sy = r.height / e.height;
    return { left: r.left + l * sx, right: r.left + (rt + 1) * sx, top: r.top + t * sy, bottom: r.top + (b + 1) * sy };
  };
  const box = (r) => Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.right - r.left) + 'x' + Math.round(r.bottom - r.top);
  const out = !win ? [] : [...win.querySelectorAll('canvas[data-rc-text]')].filter((e) => /\\d[\\d,]{6,}/.test(e.dataset.rcText) && e.getBoundingClientRect().width > 0).map((e) => {
    const r = ink(e) || e.getBoundingClientRect();
    // 15 points across the ink: where the number is cut off or covered, the hit is something else that paints.
    const over = [];
    for (const fy of [0.15, 0.5, 0.85]) for (const f of [0.01, 0.25, 0.5, 0.75, 0.99]) {
      const t = document.elementFromPoint(r.left + (r.right - r.left) * f, r.top + (r.bottom - r.top) * fy);
      over.push(t === e || (t && (t.contains(e) || !paints(t))) ? 'text' : t ? (t.tagName + ' ' + (t.id || t.className || '') + ' ' + ((t.dataset && t.dataset.rcText) || '')).slice(0, 60) : 'nothing');
    }
    const within = r.left >= wr.left - 1 && r.right <= wr.right + 1 && r.top >= wr.top - 1 && r.bottom <= wr.bottom + 1;
    const model = [...win.querySelectorAll('canvas.ac-examine-preview')].filter((m) => { const b = m.getBoundingClientRect(); return b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top; }).length;
    return { within, model, window: box(wr), text: e.dataset.rcText, box: box(r), over };
  });
  style.remove();
  return out;
})()`;
interface Line { text: string; box: string; over: string[]; within: boolean; window: string; model: number }

async function assess(c: ReleaseClient, mob: number, until_: string): Promise<string[] | null> {
  await select(c, mob);
  await press(c, 'Examine Selected Object');
  await until(c, until_, 10_000);
  await c.sleep(2000);
  return c.evaluate<string[] | null>(ASSESS_TEXTS);
}

export const b4: ReleaseCase = {
  id: 'B-4',
  title: 'Large health numbers',
  needs: { clients: ['staff'] },
  timeLimitS: 480,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await drawPage(ctx, c, (raw) => raw.staff);
    // A far outdoor spot of the case's own, so nobody else stands by the monster.
    await recall(ctx, c, '/mp', 0x01f5);
    await teleloc(ctx, c, FAR_SPOT);
    ctx.restore('back to the Marketplace', (raw) => raw.staff.send('/mp', { timeoutMs: 3000, quietMs: 800 }));
    await hookText(c);
    await immortal(ctx, c);
    ctx.restore('cloak off', (raw) => raw.staff.send('@cloak off', { timeoutMs: 4000, quietMs: 800 }));
    const cloaked = await c.send('@cloak on', { until: /cloaked/i, timeoutMs: 6000 });
    ctx.require(cloaked.some((l) => /cloaked/i.test(l)), oneLine(`@cloak on was not answered: ${cloaked.slice(-2).join(' | ') || 'no line'}`));
    await c.sleep(4000);
    const weak = await createMonster(ctx, c, PROWLER_WCID);
    ctx.require(weak, `@create ${PROWLER_WCID} made nothing`);
    const control = await assess(c, weak, `(${ASSESS_TEXTS} || []).some((t) => /^\\d+\\/\\d+/.test(t))`);
    const small = (control ?? []).find((t) => /^\d+\/\d+ \(\d+ %\)$/.test(t));
    ctx.require(small, oneLine(`control: no health number for a Drudge Prowler; the window shows: ${(control ?? ['(not open)']).join(' | ')}`));
    ctx.log(`  control: Drudge Prowler health "${small}"`);
    await press(c, 'Examine Selected Object'); // shut
    await c.sleep(1000);
    const mob = await createMonster(ctx, c, WCID);
    ctx.require(mob, `@create ${WCID} made nothing`);
    await teleloc(ctx, c, AWAY);
    await c.send(`@teleloc 0x${AWAY.cell.toString(16).toUpperCase()} ${AWAY.x} ${AWAY.y} ${AWAY.z} ${TURNED}`, { timeoutMs: 3000, quietMs: 600 });
    await c.sleep(3000);
    const inside = await assess(c, mob, `${HEALTH}.length > 0`);
    await c.sleep(6000); // drawn frames before the picture
    const lines = await c.evaluate<Line[]>(HEALTH);
    await snap(ctx, c, 'b4-health');
    ctx.require(inside !== null, 'the assess window did not open');
    ctx.require(lines.length > 0, oneLine(`no health of a million or more was read in the assess window; its texts: ${inside.join(' | ')}`));
    const line = lines[0]!;
    ctx.check(`every digit of the health: ${HEALTH_MAX}/${HEALTH_MAX}`, lines.length === 1 && line.text.replace(/,/g, '').startsWith(`${HEALTH_MAX}/${HEALTH_MAX} `), `read "${lines.map((l) => l.text).join('", "')}" (control Drudge Prowler "${small}")`);
    ctx.check('the number lies inside the assess window', line.within, `ink of the number ${line.box}, window ${line.window}`);
    const other = line.over.filter((o) => o !== 'text');
    // Without the model under the number the check would pass with the fault present (digits painted over by the model).
    if (!line.model) ctx.skip('the number is not cut and nothing painted lies on top of it', 'the model canvas does not reach under the number, so nothing was tried');
    else ctx.check('the number is not cut and nothing painted lies on top of it', other.length === 0, `${line.over.length - other.length} of ${line.over.length} points over its ink are the number${other.length ? `; other: ${[...new Set(other)].join(', ')}` : ''}; the model\'s canvas ${line.model ? 'reaches' : 'does not reach'} under it`);
    ctx.person('the number is seen in front of the creature model, the Monouga standing behind the window: look at b4-health.png');
  },
};
