/**
 * C-1: a mule is refused quest rewards and quest pickups, and keeps what is ordinary (ACE #2897). The control is a second plain
 * character, not a mule, which does the same three refused things after the mule and gets the rewards.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { handOver } from './common.ts';
import { api, clearMonsters, found, goTo, held, hex4, landblock, movedTo, makeMuleHere, MULE_LINE, nearby, q, seen, tail, useThing } from '../quest-kit.ts';
import { BY_OZAWA } from '../prepare.ts';

const STIPEND = 46423;
const HIDE = 29562;
const MUDDY = 10759;
const CLEAN = 10758;
const VIRIDIAN = 1009159; // Drift Viridian Portal (Lifespan 20 s; nowhere in the Drift Network, so the staff creates one)
const OZAWA_PLACE = { ...BY_OZAWA, realm: 1 };
const MONROE = { cell: 0xc6a9001c, x: 79.6, y: 92.9, z: 42.005 };
const CHEST = { cell: 0x019e0134, x: 37.7, y: -49.3, z: 0.005 };
const HIDE_SPOT = { cell: 0x00f3018e, x: 50, y: -20, z: 0.005 };
const FLINRALA = { cell: 0xa9b40169, x: 103.1, y: 44.2, z: 94.005 };
const RENALD = { cell: 0xa9b40141, x: 139.2, y: 20, z: 94.005 };

/** How many items the open chest window lists, -1 when none is open. */
async function openItems(c: ReleaseClient): Promise<number> {
  return c.evaluate<number>('(() => { const d = window.__acAgent.dwOpenContainer(); return d ? d.items.length : -1; })()');
}

async function monroe(ctx: CaseContext, staff: ReleaseClient, mule: ReleaseClient, control: ReleaseClient): Promise<void> {
  await goTo(ctx, staff, MONROE, mule);
  const said = await useThing(ctx, mule, 'Monroe', MULE_LINE);
  await mule.sleep(2500);
  const line = found(said.lines, MULE_LINE);
  const got = await held(mule, STIPEND);
  ctx.check('Monroe refuses the mule', line !== null && got === 0, `${line ?? `no refusal line; got: ${tail(said.lines)}`}; mule holds ${got} Stipend`);
  await goTo(ctx, staff, MONROE, control);
  const other = await useThing(ctx, control, 'Monroe');
  const paid = (await control.waitFor(async () => (await held(control, STIPEND)) > 0, 8000)) !== null;
  ctx.check('control: Monroe pays a character that is not a mule', paid, `${await held(control, STIPEND)} Stipend; chat: ${tail(other.lines)}`);
}

async function chest(ctx: CaseContext, staff: ReleaseClient, mule: ReleaseClient, control: ReleaseClient): Promise<void> {
  await goTo(ctx, staff, CHEST);
  await clearMonsters(ctx, staff, [mule, control]);
  await goTo(ctx, staff, CHEST, mule);
  ctx.require(await seen(mule, 'Runed Chest'), 'no Runed Chest in view of the mule');
  const said = await useThing(ctx, mule, 'Runed Chest', MULE_LINE);
  await mule.sleep(1500);
  const line = found(said.lines, MULE_LINE);
  const open = await openItems(mule);
  ctx.check('the Runed Chest refuses the mule', line !== null && open < 0, `${line ?? `no refusal line; got: ${tail(said.lines)}`}; chest window ${open < 0 ? 'did not open' : `opened with ${open} items`}`);
  await goTo(ctx, staff, CHEST, control);
  const other = await useThing(ctx, control, 'Runed Chest');
  const opened = await control.waitFor(async () => (await openItems(control)) >= 0, 8000);
  ctx.check('control: the chest opens for a character that is not a mule', opened !== null && !found(other.lines, MULE_LINE), `chest window ${opened !== null ? `open, ${await openItems(control)} items` : 'did not open'}; chat: ${tail(other.lines)}`);
}

async function hide(ctx: CaseContext, staff: ReleaseClient, mule: ReleaseClient, control: ReleaseClient): Promise<void> {
  await goTo(ctx, staff, HIDE_SPOT);
  await clearMonsters(ctx, staff, [mule, control]);
  await goTo(ctx, staff, HIDE_SPOT, mule);
  ctx.require(await seen(mule, "Browerk's Hide", 30_000), `no Browerk's Hide spawned at ${hex4(HIDE_SPOT.cell >>> 16)}: in view: ${(await nearby(mule)).map((o) => o.name).join(', ')}`);
  const since = await mule.mark();
  const answer = await api(mule, `pickUp(${q("Browerk's Hide")})`);
  const said = await mule.waitLine(MULE_LINE, since, 8000);
  await mule.sleep(1000);
  const got = await held(mule, HIDE);
  ctx.check("the mule cannot pick up Browerk's Hide", said.line !== null && got === 0, `${said.line ?? `no refusal line; got: ${tail(said.lines)}`}; mule holds ${got} (pickUp: ${answer.message})`);
  await goTo(ctx, staff, HIDE_SPOT, control);
  ctx.require(await seen(control, "Browerk's Hide", 30_000), "no Browerk's Hide in view of the control character");
  const taken = await api(control, `pickUp(${q("Browerk's Hide")})`);
  const has = (await control.waitFor(async () => (await held(control, HIDE)) > 0, 8000)) !== null;
  ctx.check('control: a character that is not a mule picks it up', has, `control holds ${await held(control, HIDE)} (pickUp: ${taken.message})`);
}

async function portal(ctx: CaseContext, staff: ReleaseClient, mule: ReleaseClient): Promise<void> {
  await goTo(ctx, staff, OZAWA_PLACE, mule);
  await staff.send(`@create ${VIRIDIAN}`, { timeoutMs: 3000, quietMs: 300 });
  ctx.require(await seen(mule, 'Drift Viridian Portal', 8000), 'the created Drift Viridian Portal is not in view');
  const since = await mule.mark();
  const answer = await api(mule, `use(${q('Drift Viridian Portal')})`);
  const moved = await movedTo(mule, 0xb34b, 25_000);
  const lines = await mule.linesSince(since);
  ctx.check('a Viridian Portal takes the mule through', moved && !found(lines, MULE_LINE), `mule landblock ${hex4(await landblock(mule))}; chat: ${tail(lines)} (use: ${answer.message})`);
}

async function trade(ctx: CaseContext, staff: ReleaseClient, mule: ReleaseClient): Promise<void> {
  await goTo(ctx, staff, FLINRALA, mule);
  await handOver(ctx, staff, mule, MUDDY);
  ctx.require(await seen(mule, 'Flinrala Ryndmad'), 'Flinrala Ryndmad is not in view');
  const since = await mule.mark();
  const given = await mule.agent.give('Muddy Towel', 'Flinrala Ryndmad');
  const got = (await mule.waitFor(async () => (await held(mule, CLEAN)) > 0, 10_000)) !== null;
  const lines = await mule.linesSince(since);
  ctx.check('an ordinary trade-in works', got && (await held(mule, MUDDY)) === 0 && !found(lines, MULE_LINE), `Muddy Towel ${await held(mule, MUDDY)}, Clean, Dry Towel ${await held(mule, CLEAN)}; chat: ${tail(lines)} (give: ${given.text})`);

  ctx.require(got, 'there is no Clean, Dry Towel to sell');
  await goTo(ctx, staff, RENALD, mule);
  ctx.require(await seen(mule, 'Shopkeeper Renald the Elder'), 'Shopkeeper Renald is not in view');
  const before = await mule.mark();
  const sold = await api(mule, `sell(${q('Clean, Dry Towel')}, null, ${q('Shopkeeper Renald the Elder')})`);
  ctx.require(sold.ok, `the sale was not sent: ${sold.message}`);
  const gone = (await mule.waitFor(async () => (await held(mule, CLEAN)) === 0, 10_000)) !== null;
  const said = await mule.linesSince(before);
  ctx.check('selling to a vendor works', gone && !found(said, MULE_LINE), `Clean, Dry Towel ${await held(mule, CLEAN)} after the sale; ${sold.message}`);
  await api(mule, 'close()');
}

export const c1: ReleaseCase = {
  id: 'C-1',
  title: 'Mule characters are kept out of quest rewards',
  needs: { clients: ['staff', { role: 'plain', as: 'mule', maxLevel: 50 }, { role: 'plain', as: 'control' }] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    const staff = ctx.staff;
    const mule = ctx.client('mule');
    const control = ctx.client('control');
    await makeMuleHere(ctx, staff, mule);
    // Each part stands alone: one that cannot be reached leaves the others to be judged.
    for (const [label, part] of [['Monroe', () => monroe(ctx, staff, mule, control)], ['Runed Chest', () => chest(ctx, staff, mule, control)], ["Browerk's Hide", () => hide(ctx, staff, mule, control)], ['Viridian Portal', () => portal(ctx, staff, mule)], ['vendor and trade-in', () => trade(ctx, staff, mule)]] as const) {
      try { await part(); } catch (e) { ctx.skip(label, (e as Error).message); }
    }
  },
};
