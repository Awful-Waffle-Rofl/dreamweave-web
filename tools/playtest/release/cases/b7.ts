/**
 * B-7: a pin on someone indoors (web #1004, ACE #2902). The staff character stands by Shopkeeper Renald the Elder in his shop in Holtburg,
 * pins him from the Pins window, then stands about 30 m away outside and turns Directions on. The distance is read from the window and the
 * radar dot from the radar's own dot list; the beam is drawn by the graphics card, so it is left to a person with a picture.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { recall, teleloc } from './common.ts';
import { click, drawPage, nearbyGuid, oneLine, select, snap, toRealm0, until } from '../web.ts';

/** ace_world_prod landblock_instance of wcid 718: 0xA9B40141 at 139.2, 18.3, 94.0. */
const INSIDE = { cell: 0xa9b40141, x: 138.0, y: 17.0, z: 94.01 };
/** The same landblock, 32 m north, outdoor cell 0x2B (x 120-144, y 48-72). */
const OUTSIDE = { cell: 0xa9b4002b, x: 139.0, y: 50.0, z: 94.01 };
const SHOPKEEPER = 'Shopkeeper Renald the Elder';
/** The control for the beam: outdoors at 128.5, 5 (ace_world_prod landblock_instance, cell 0xA9B40029), in view past the shop. */
const OUTDOORS = 'Renald the Eldest';
/** 46 m north of the shopkeeper, for a picture with more sky over the roof. */
const FARTHER = { cell: 0xa9b4002b, x: 139.0, y: 64.0, z: 94.01 };
/** Facing 24 degrees west of south (qw, qz): the shop is then left of the middle, not behind the health bars at the top. */
async function look(c: ReleaseClient, at: { cell: number; x: number; y: number; z: number }): Promise<void> {
  await c.send(`@teleloc 0x${at.cell.toString(16).toUpperCase()} ${at.x} ${at.y} ${at.z} 0.2079 0 0 0.9781`, { timeoutMs: 3000, quietMs: 600 });
  await c.sleep(2000);
}
const ROWS = "[...document.querySelectorAll('#dw-pins-window .dwqp-ind-row')].map((r) => ({ label: (r.querySelector('.dwqp-label') || {}).textContent || '', where: (r.querySelector('.dwqp-where') || {}).textContent || '', slot: r.dataset.slot || '', on: !!r.querySelector('.dwqp-nav.dwqp-on') }))";
const DOTS = "(window.__ac.gameUI.hudState.radarDots || []).filter((d) => d.edge && d.name === 'Shopkeeper Renald the Elder').map((d) => ({ name: d.name, label: d.label, color: d.color, dx: Math.round(d.dx), dz: Math.round(d.dz) }))";
interface PinRow { label: string; where: string; slot: string; on: boolean }
const rows = (c: ReleaseClient): Promise<PinRow[]> => c.evaluate<PinRow[]>(ROWS);

export const b7: ReleaseCase = {
  id: 'B-7',
  title: 'Pin on someone indoors',
  needs: { clients: ['staff'] },
  timeLimitS: 480,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await drawPage(ctx, c);
    await recall(ctx, c, '/mp', 0x01f5);
    await toRealm0(ctx, c, INSIDE);
    await c.sleep(4000);
    const npc = await until<number>(c, nearbyGuid(SHOPKEEPER), 15_000);
    ctx.require(npc, `${SHOPKEEPER} is not in the shop`);
    // The Pins window is opened by the radar's pin button (radarPinsButton.ts).
    const TARGET = "(() => { const b = document.querySelector('#dw-pins-window .dwqp-pin-target'); return !!b && b.getBoundingClientRect().width > 0; })()";
    if (!(await c.evaluate<boolean>(TARGET))) await click(c, 'button[aria-label="Show pins"]');
    ctx.require(await until(c, TARGET), 'the Pins window did not open with a Pin target button');
    ctx.require(!(await c.evaluate<boolean>("document.querySelector('#dw-pins-window .dwqp-pin-target').disabled")), 'Pin target is switched off (pins off on this server?)');
    const had = (await rows(c)).map((r) => r.slot);
    await select(c, npc);
    await click(c, '#dw-pins-window .dwqp-pin-target');
    const pin = await c.waitFor(async () => (await rows(c)).find((r) => r.label.includes('Renald') && !had.includes(r.slot)), 10_000);
    ctx.require(pin, oneLine(`Pin target added no row: ${JSON.stringify(await rows(c))}`));
    ctx.restore('clear the pin', async (raw) => {
      await raw.staff.evaluate(`(() => { const row = document.querySelector('#dw-pins-window .dwqp-ind-row[data-slot="${pin.slot}"]'); if (!row) return; const b = [...row.querySelectorAll('button')].find((x) => /clear|remove|delete/i.test((x.getAttribute('aria-label') || '') + ' ' + x.title)); if (b) b.click(); })()`);
    });
    const other = await until<number>(c, nearbyGuid(OUTDOORS), 10_000);
    let control: PinRow | null = null;
    if (other) {
      const before = (await rows(c)).map((r) => r.slot);
      await select(c, other);
      await click(c, '#dw-pins-window .dwqp-pin-target');
      control = await c.waitFor(async () => (await rows(c)).find((r) => r.label.includes('Eldest') && !before.includes(r.slot)), 10_000);
    }
    if (control) {
      const slot = control.slot;
      ctx.restore('clear the control pin', async (raw) => {
        await raw.staff.evaluate(`(() => { const row = document.querySelector('#dw-pins-window .dwqp-ind-row[data-slot="${slot}"]'); if (!row) return; const b = [...row.querySelectorAll('button')].find((x) => /clear|remove|delete/i.test((x.getAttribute('aria-label') || '') + ' ' + x.title)); if (b) b.click(); })()`);
      });
    }
    await teleloc(ctx, c, OUTSIDE);
    await look(c, OUTSIDE);
    // The Quests window shut, so the sky left of the middle is free for the beam.
    await c.evaluate("(() => { const x = document.querySelector('#dw-quests-pins .dwqp-x'); if (x) x.click(); })()");
    // Directions from out here: beside the person the client counts it as arrived and turns them off again.
    await click(c, `#dw-pins-window .dwqp-ind-row[data-slot="${pin.slot}"] .dwqp-nav`);
    const on = await c.waitFor(async () => (await rows(c)).find((r) => r.slot === pin.slot && r.on), 8000);
    ctx.check('Directions turns on for the pin', on !== null, on ? `row "${on.label}" ${on.where}, Directions pressed` : 'the Directions button did not stay pressed');
    await c.sleep(10_000); // drawn frames, so the beams are up
    const row = (await rows(c)).find((r) => r.slot === pin.slot);
    const metres = /(\d+(?:\.\d+)?)\s*m\b/.exec(row?.where ?? '');
    ctx.check('the Pins window shows a distance from outside', metres !== null && Number(metres[1]) >= 20 && Number(metres[1]) <= 50, `row: ${row ? `${row.label} "${row.where}"` : 'gone'}`);
    const dots = await c.evaluate<Array<{ name: string; label: string; color: string; dx: number; dz: number }>>(DOTS);
    const total = await c.evaluate<number>('(window.__ac.gameUI.hudState.radarDots || []).length');
    if (total === 0) ctx.skip('a dot for the pin on the radar', 'the radar holds no dot at all, so it was not computed: see the picture');
    else ctx.check('a dot for the pin on the radar', dots.length === 1, oneLine(`${dots.map((d) => `"${d.name}" ${d.label} ${d.color} at dx ${d.dx} dz ${d.dz}`).join('; ') || 'no pin dot'} (${total} radar dots)`));
    await snap(ctx, c, 'b7-outside');
    await teleloc(ctx, c, FARTHER);
    await look(c, FARTHER);
    await c.sleep(10_000);
    await snap(ctx, c, 'b7-outside-farther');
    ctx.person(`a beam over the shop (the beam is a 3D mesh with no element to read): look at b7-outside.png and b7-outside-farther.png (the shop is left of the middle, clear of the HUD bars). ${control ? `Control: ${OUTDOORS} stands outdoors and is pinned too (${(await rows(c)).find((r) => r.slot === control.slot)?.where ?? ''}), so a second beam, in its colour, belongs right of the shop` : 'No control: the outdoor person could not be pinned'}`);
  },
};
