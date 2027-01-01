/** I-7: a new character is recruited into a fellowship and joins at once (ACE #2895). The control: with auto accept switched off it is asked first. */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { recall, summon } from './common.ts';

const pane = (c: ReleaseClient): Promise<string> => c.evaluate<string>("(async () => (await window.__acAgent.fellowship('show')).message)()");
const act = (c: ReleaseClient, action: string, arg?: string): Promise<string> =>
  c.evaluate<string>(`(async () => (await window.__acAgent.fellowship(${JSON.stringify(action)}, ${JSON.stringify(arg ?? '')})).message)()`);
const requests = async (c: ReleaseClient): Promise<string[]> => (await c.dialogs()).filter((d) => /fellowship/i.test(d.text)).map((d) => d.text);

export const i7: ReleaseCase = {
  id: 'I-7',
  title: 'New characters accept fellowship invites',
  needs: { clients: ['staff', { role: 'plain', as: 'leader' }, { role: 'plain', as: 'recruit' }] },
  timeLimitS: 300,
  async run(ctx: CaseContext) {
    const { staff } = ctx;
    const leader = ctx.client('leader');
    const recruit = ctx.client('recruit');
    await recall(ctx, staff, '/mp', 0x01f5);
    await summon(ctx, staff, leader);
    await summon(ctx, staff, recruit);
    await leader.dismissPopups();
    await recruit.dismissPopups();
    ctx.restore('fellowship disbanded', async (c) => { await act(c.client('leader'), 'disband'); });
    await act(leader, 'create', 'Relcheck');
    let asked: string[] = [];
    const answer = await act(leader, 'recruit', recruit.name);
    const joined = await recruit.waitFor(async () => { asked = [...asked, ...await requests(recruit)]; return (await pane(recruit)).includes(leader.name) ? true : null; }, 10_000);
    const mine = await pane(leader);
    ctx.check('the new character joins at once', joined !== null && asked.length === 0 && mine.includes(recruit.name),
      `no dialog on ${recruit.name} (${asked.length} seen); leader's pane: ${mine.replace(/\s+/g, ' ').slice(0, 220)}`);

    // Control: the same invite with automatic accept off must ask first, so the check above can fail.
    await act(recruit, 'quit');
    await ctx.sleep(1500);
    await act(recruit, 'auto', 'off');
    await ctx.sleep(1500);
    await act(leader, 'recruit', recruit.name);
    const dialog = await recruit.waitFor(async () => (await requests(recruit))[0], 10_000);
    ctx.check('control: with auto accept off the character is asked first', dialog !== null, dialog ? `dialog: "${dialog}"` : `no dialog; recruit's pane: ${(await pane(recruit)).replace(/\s+/g, ' ').slice(0, 220)}; recruit answer: ${answer.slice(0, 120)}`);
    if (dialog) await recruit.answerDialog('No');
    ctx.log(`characters: ${leader.name} (${leader.raw.ready ? 'ready-made' : 'new'}), ${recruit.name} (${recruit.raw.ready ? 'ready-made on this server' : 'new'})`);
  },
};
