/** W-10: no private event right before the daily one (ACE #2937). The schedule is set inside the buffer, then both settings go back. Private server only. */
import { buy, clockIn, found, openShop, prepare, QUIET_EVENT, said } from '../avatar.ts';
import { bool, fetchSetting, Listener, setSettings, stopAfter } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';

export const w10: ReleaseCase = {
  id: 'W-10',
  title: 'No private event right before the daily one',
  needs: { clients: ['staff', 'plain', 'plain'] },
  timeLimitS: 900,
  async run(ctx: CaseContext) {
    const a = await prepare(ctx);
    await found(ctx, a);
    const { staff } = ctx;
    const buffer = Number(await fetchSetting(staff, 'long', 'allegiance_avatar_event_schedule_buffer_minutes'));
    const zone = await fetchSetting(staff, 'string', 'world_events_schedule_timezone');
    // Inside the buffer, with room for the steps before the purchase: the plan's "about 20 minutes" only fits a 30 minute buffer.
    const ahead = Math.max(4, Math.min(20, buffer - 3));
    const at = clockIn(zone, Date.now() + ahead * 60_000);
    const listener = await Listener.start([staff, a.monarch]);
    stopAfter(ctx);
    // Registered in this order so the switch goes off first and the schedule comes back after it.
    await setSettings(ctx, [{ kind: 'string', key: 'world_events_schedule', value: at }]);
    await setSettings(ctx, [bool('world_events_auto_enabled', true)]);
    await openShop(ctx, a.monarch);
    const answer = said(await buy(ctx, listener, a.monarch, QUIET_EVENT));
    const want = `A scheduled World Event begins within ${buffer} minutes. Try again afterwards.`;
    ctx.check('the purchase is refused because the daily event is near', answer.includes(want), `schedule ${at} ${zone} (${ahead} min ahead, buffer ${buffer}); said: ${answer}`);
  },
};
