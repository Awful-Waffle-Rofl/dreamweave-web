/**
 * Release check: the Allegiance Avatar helper. A monarch and a vassal sworn through the page's allegiance pane, the settings of the
 * plan's Setup 6, `/avatar summon`, the Avatar's shop and what it says. Texts are from ACE `aa9d936ae` (AllegianceAvatar/*.cs).
 *
 * The server founds an Avatar on its roster pass, once every 600 s (AvatarManager.cs:50, RecomputeIntervalSeconds): a new allegiance
 * can therefore wait ten minutes for its Avatar, whatever the settings say.
 */
import { Blocked, type CaseContext, type ReleaseClient } from './lib.ts';
import { gather, long, Listener, nearby, requireRoom, setSettings, type Line, type Seen, type Setting } from './event.ts';

/** Setup 6 of the plan. */
export const SETUP_6: readonly Setting[] = [
  long('allegiance_avatar_min_active_accounts', 1),
  long('allegiance_avatar_event_min_level', 0),
  long('allegiance_avatar_event_price_quiet', 0),
  long('allegiance_avatar_event_price_quiet_per_account', 0),
  long('allegiance_avatar_event_price_announced', 0),
  long('allegiance_avatar_event_price_announced_per_account', 0),
];

export const QUIET_EVENT = 'Private World Event (quiet)';
export const BLESSING = 'Allegiance Blessing';
export const GAUNTLET = 'Allegiance Gauntlet';
export const FOUNDING_LIMIT_MS = 660_000;

export interface Allegiance { monarch: ReleaseClient; vassal: ReleaseClient }

/** Every shop line that ends a purchase, good or bad. */
export const PURCHASE_ANSWER = /private World Event is (being arranged|called)|can call another|A scheduled World Event|already running|not have enough Favor|must reach level|outdoors|Blessing adds|called down|already received the Avatar's Blessing|cannot be called|being prepared|rest before another|No arena|already under way|No Favor was spent|may not spend|not active|not available|switched off/i;

/**
 * Settings of Setup 6 (and `more`), saved and put back; no contest left over from an earlier event (the Avatar calls nothing
 * while one runs); then the two plain characters on the field, unable to die.
 */
export async function prepare(ctx: CaseContext, more: readonly Setting[] = []): Promise<Allegiance> {
  await requireRoom(ctx, ctx.staff);
  await setSettings(ctx, [...SETUP_6, ...more]);
  await ctx.staff.send('@testyourmight stop', { timeoutMs: 4000, quietMs: 800 });
  const plains = ctx.all.filter((c) => c.role === 'plain');
  ctx.require(plains.length >= 2, 'the case needs two plain characters');
  const [monarch, vassal] = plains as [ReleaseClient, ReleaseClient];
  await gather(ctx, [monarch, vassal]);
  return { monarch, vassal };
}

/** The vassal swears to the monarch; the monarch answers Yes to the server's dialog. An oath from an earlier run stands. */
export async function swear(ctx: CaseContext, { monarch, vassal }: Allegiance): Promise<string> {
  const pane0 = await vassal.evaluate<string>('(async () => await window.__acAgent.allegiance())()');
  if (pane0.includes(monarch.name)) return `${vassal.name} was already sworn to ${monarch.name}`;
  const patron = (await monarch.self()).guid;
  // Starts the request and does not wait: the page's call resolves only after the patron answers or 5 s pass.
  await vassal.evaluate(`(() => { window.__acAgent.swearAllegiance(${patron}); return true; })()`);
  const dialog = await monarch.answerDialog('Yes', { timeoutMs: 30_000 });
  const pane = await vassal.waitFor(async () => {
    const text = await vassal.evaluate<string>('(async () => await window.__acAgent.allegiance())()');
    if (text.includes(monarch.name)) return text;
    await ctx.sleep(1000);
    return null;
  }, 20_000);
  if (!pane) throw new Blocked(`the oath did not show in ${vassal.name}'s allegiance pane after "${dialog}"`);
  return dialog;
}

/** Wait for the roster pass that founds the Avatar: `/avatar` answers with its level once it exists. */
export async function waitForAvatar(ctx: CaseContext, monarch: ReleaseClient): Promise<string[]> {
  const started = Date.now();
  const lines = await monarch.waitFor(async () => {
    const said = await monarch.send('/avatar', { until: /Allegiance Avatar - level|has no Avatar yet/, timeoutMs: 6000 });
    if (said.some((l) => /Allegiance Avatar - level/.test(l))) return monarch.send('/avatar', { timeoutMs: 5000, quietMs: 1500 });
    await ctx.sleep(20_000);
    return null;
  }, FOUNDING_LIMIT_MS);
  if (!lines) throw new Blocked(`no Avatar was founded in ${FOUNDING_LIMIT_MS / 1000} s`);
  ctx.log(`the Avatar exists after ${Math.round((Date.now() - started) / 1000)} s of waiting`);
  return lines;
}

/** Form the allegiance and wait for its Avatar. */
export async function found(ctx: CaseContext, a: Allegiance): Promise<void> {
  const dialog = await swear(ctx, a);
  ctx.log(`sworn: ${dialog}`);
  await waitForAvatar(ctx, a.monarch);
}

/** `/avatar summon`, then open the Avatar's shop. A summon lasts 600 s, so call this before each purchase. */
export async function openShop(ctx: CaseContext, monarch: ReleaseClient): Promise<string> {
  const said = await monarch.send('/avatar summon', { timeoutMs: 6000, quietMs: 1500 });
  // The Avatar that an earlier case on this server summoned for its own allegiance can still stand here: pass over it.
  const foreign = new Set<number>();
  for (;;) {
    const avatar = await monarch.waitFor(async () => {
      const seen = (await nearby(monarch, 20)).filter((s: Seen) => s.kind === 'vendor' && !foreign.has(s.guid)).sort((x, y) => x.dist - y.dist);
      if (seen.length === 0) await ctx.sleep(1000);
      return seen[0] ?? null;
    }, 15_000);
    if (!avatar) throw new Blocked(`/avatar summon put no vendor beside ${monarch.name}${foreign.size ? ` but ${foreign.size} Avatar(s) of another allegiance` : ''}: ${said.join(' | ') || 'no answer'}`);
    const view = await monarch.evaluate<{ ok: boolean; message: string }>(`(async () => await window.__acAgent.vendorAt(${avatar.guid}))()`);
    if (view.ok) return view.message;
    if (!/serves another allegiance/.test(view.message)) throw new Blocked(`the Avatar's shop did not open: ${view.message}`);
    foreign.add(avatar.guid);
  }
}

/**
 * Buy one row of the open shop and give the lines that answer it. The server's own line and its effect judge a purchase, never
 * the page's return value: an event purchase adds nothing to the pack, so the page says "has not answered" or "was not bought"
 * for a purchase the server took. Blocked only when the server said nothing known and the page did not press the row either.
 */
export async function buy(ctx: CaseContext, listener: Listener, monarch: ReleaseClient, row: string, answer: RegExp = PURCHASE_ANSWER): Promise<Line[]> {
  await listener.poll();
  const from = listener.lines.length;
  const pressed = await monarch.evaluate<{ ok: boolean; message: string }>(`(async () => await window.__acAgent.buy(${JSON.stringify(row)}))()`);
  const hit = await listener.until(ctx, () => listener.find(answer, from, monarch.name), 20_000);
  if (!hit && !pressed.ok) throw new Blocked(`could not buy "${row}": ${pressed.message}`);
  await ctx.sleep(2000);
  await listener.poll();
  return listener.lines.slice(from).filter((l) => l.who === monarch.name);
}

export const said = (lines: readonly Line[]): string => lines.map((l) => l.text.replace(/^\(\w+\) /, '')).filter((t) => !/Audit/.test(t)).slice(-6).join(' | ') || 'nothing';

/** `HH:mm` of the instant `ms` in the IANA zone `zone`. */
export function clockIn(zone: string, ms: number): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
}
