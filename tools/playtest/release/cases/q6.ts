/**
 * Q-6: the step pins lead to the right place (ACE #2956). For each quest the staff character is put on the step by stamping the quest
 * tracker's own rows (`@qst stamp`), the quest is tracked, and the web client's Directions request is read back from the page.
 * Expected places are cases.json's. The step texts and row names are from Content/quest-guides at ACE aa9d936ae.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { recall } from './common.ts';
import { checkRoute, routeSummary, type Expected, type RouteStep } from './route.ts';

export interface Quest {
  label: string;
  guide: string;
  /** Step ids of the guide, up to the one the case names (their rows are erased first). */
  steps: string[];
  /** Quest stamps the guide requires before it can be tracked, then the rows that put it on the step. */
  stamp: string[];
  /** Further stamps to erase (cooldown and completion). */
  erase?: string[];
  /** A piece of the current step's text, to prove the start was reached. */
  current: string;
  expect: Expected;
}

const row = (guide: string, step: string): string => `QuestTracker:${guide}:${step}`;

export const QUESTS: readonly Quest[] = [
  { label: 'Abandoned Shops 3', guide: 'AbandonedShops', steps: ['key', 'shops', 'ambrosia'], stamp: [row('AbandonedShops', 'shops')], current: 'Distillery Ambrosia', expect: { at: '32.4S, 12.7E' } },
  { label: 'Adept Test 5', guide: 'AdeptTest', steps: ['talk', 'enter', 'keys', 'doors', 'kill'], stamp: ['CelestialHandMember', row('AdeptTest', 'keys'), `${row('AdeptTest', 'doors')}:mark`], current: 'Benedino', expect: { at: '74.8N, 18.4E' } },
  { label: "Aerbax's Prodigal Lugian 3", guide: 'AerbaxsProdigalLugian', steps: ['start', 'summons', 'lockbox'], stamp: ['BurRecall_Repeat', 'AerbaxsProdigalLugian_Start', 'AerbaxsProdigalLugian_Flag'], erase: ['AerbaxsProdigalLugian_Wait'], current: 'Lockbox', expect: { at: '77.6S, 28.0E' } },
  { label: "Alfrin's Stolen Supplies 3", guide: 'AlfrinsStolenSupplies', steps: ['talk', 'hideout', 'gather'], stamp: [row('AlfrinsStolenSupplies', 'hideout')], erase: ['DrudgeHideoutCompleted_1111'], current: 'Bags of Corn', expect: { at: '41.4N, 33.3E' } },
  { label: "Amelia's Lost Toys 2", guide: 'AmeliasLostToys', steps: ['talk', 'toys'], stamp: ['AmeliaToysInProgress'], erase: ['AmeliaToysWait'], current: 'Dirt Pile', expect: { at: '64.5S, 44.1W' } },
  { label: 'Bandit Hilt 3', guide: 'BanditHilt', steps: ['idol', 'gem', 'route'], stamp: [row('BanditHilt', 'gem')], erase: ['BanditBlades'], current: 'Bandit Castle Portal', expect: { at: '42.5N, 60.5E' } },
  { label: 'Guardian Statue Kill Task 2', guide: 'GuardianStatueKillTask', steps: ['start', 'kill'], stamp: ['MhoireCastleGotAccess', 'KillTaskGuardianStatue'], erase: ['KillTaskGuardianStatueWait'], current: 'Smash 10 Guardian Statues', expect: { endsIn: 0x8c03 } },
  { label: 'Decrepit Tower 3', guide: 'DecrepitTower', steps: ['crest', 'tower', 'levers'], stamp: [row('DecrepitTower', 'tower')], erase: ['DecrepitTowerComplete_0511'], current: 'lever and button doors', expect: { at: '23.8N, 12.2W' } },
  { label: 'Diemos Flagging 3', guide: 'DiemosFlagging', steps: ['stones', 'combine', 'colosseum'], stamp: [row('DiemosFlagging', 'combine')], erase: ['GolemStoneDiemosGiven'], current: 'Colosseum portal', expect: { at: '11.2S, 37.5E' } },
  { label: 'It Sits Lower Than It Did 2', guide: 'BluespireItSitsLower', steps: ['talk', 'discs'], stamp: ['BluespireThereWereNine', row('BluespireItSitsLower', 'talk')], erase: ['BluespireItSitsLowerThanItDid', 'BluespireReadTheSkyMarks'], current: "surveyor's discs", expect: { at: '39.6N, 75.4W' } },
  { label: 'Assay Row Bay 2 Banded Adit 3', guide: 'AssayRowBay2', steps: ['talk', 'enter', 'phial'], stamp: ['AssayRowOdellAccepted', row('AssayRowBay2', 'enter')], erase: ['AssayRowTigerEyeTaught', 'AssayRowVesselFull'], current: 'Lampstone Phial', expect: { via: 0x0007, endsIn: 0x564e } },
];

const NAV = '(() => { const d = window.acDebug; return d && d.navState ? d.navState() : "missing"; })()';

async function qst(c: ReleaseClient, verb: 'stamp' | 'erase', name: string): Promise<void> {
  await c.send(`@qst ${verb} ${name}`, { until: /stamped|erased|not found|Couldn't/i, timeoutMs: 4000 });
}

async function directions(ctx: CaseContext, c: ReleaseClient): Promise<{ steps: RouteStep[] | null; why: string }> {
  ctx.require((await c.evaluate<unknown>(NAV)) !== 'missing', 'this page has no acDebug.navState: it is not a build of this branch');
  const since = await c.mark();
  await c.evaluate('window.acDebug.navStop()');
  await c.evaluate('window.acDebug.navDirections()');
  type State = { kind: string; reason?: number; steps?: RouteStep[] };
  const state = await c.waitFor(async () => { const s = await c.evaluate<State>(NAV); return s.kind === 'route' || (s.kind === 'cleared' && s.reason !== undefined) ? s : null; }, 20_000);
  if (state?.kind === 'route' && state.steps) return { steps: state.steps, why: '' };
  const chat = (await c.linesSince(since)).slice(-3).join(' | ');
  return { steps: null, why: `no route (${state ? `cleared, reason ${state.reason}` : 'no answer in 20 s'})${chat ? `; chat: ${chat}` : ''}` };
}

async function one(ctx: CaseContext, c: ReleaseClient, q: Quest): Promise<void> {
  await c.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 });
  // @qst acts on the selected creature: select ourselves.
  await c.evaluate(`window.__acAgent.select(${(await c.self()).guid})`);
  await c.sleep(500);
  const rows = [...q.steps.flatMap((s) => [row(q.guide, s), `${row(q.guide, s)}:mark`]), ...(q.erase ?? [])];
  for (const r of rows) await qst(c, 'erase', r);
  for (const s of q.stamp) await qst(c, 'stamp', s);
  ctx.restore(`erase the ${q.guide} rows`, async (raw) => {
    await raw.staff.evaluate(`window.__acAgent.select(${(await raw.staff.self()).guid})`);
    // Every stamp this case set, the quest's own included: the pool character keeps them otherwise.
    for (const s of q.stamp) await qst(raw.staff, 'erase', s);
  });
  const tracked = await c.send(`/quest track ${q.guide}`, { until: /Tracking:|No quest|locked|can only|requires|not /i, timeoutMs: 6000 });
  if (!tracked.some((l) => l.includes('Tracking:'))) return ctx.skip(q.label, `could not track ${q.guide}: ${tracked.slice(-3).join(' | ') || 'no answer'}`);
  // Chat lines carry their channel ("(system) [>] ..."), and other players' lines can arrive in between: wait for the step itself.
  const since = await c.mark();
  await c.send('/quest next', { until: /\[>\]|not tracking/i, timeoutMs: 8000 });
  await c.sleep(1000);
  const steps = (await c.linesSince(since)).map((l) => l.replace(/^\([a-z]+\)\s*/i, ''));
  const current = steps.filter((l) => l.trimStart().startsWith('[>]'));
  if (!current.some((l) => l.includes(q.current))) return ctx.skip(q.label, `not on the step: current is ${current.join(' | ') || steps.slice(-4).join(' | ') || 'nothing'} (track said: ${tracked.find((l) => l.includes('Tracking:'))})`);
  await c.sleep(1200); // the quest pin follows the tracker
  const route = await directions(ctx, c);
  if (!route.steps) {
    // What the server itself says about the same request, and which pins it holds: tells a missing pin from a missing route.
    const pins = await c.send('/pin list', { timeoutMs: 4000, quietMs: 900 });
    const said = await c.send('/navto quest', { until: /Type \/navto again|route|pin|cannot|planner/i, timeoutMs: 20_000 });
    return ctx.check(q.label, false, `${route.why}; level ${(await c.self()).level}; /navto quest: ${said.slice(-3).join(' | ') || 'no answer'}; /pin list: ${pins.slice(-4).join(' | ') || 'no answer'}`);
  }
  const result = checkRoute(route.steps, q.expect);
  ctx.check(q.label, result.ok, `${result.evidence}; route: ${routeSummary(route.steps)}`);
}

export const q6: ReleaseCase = {
  id: 'Q-6',
  title: 'New pins lead to the right place',
  needs: { clients: ['staff'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    ctx.restore('untrack', (raw) => raw.staff.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 }));
    // Every route starts from the Marketplace.
    await recall(ctx, c, '/mp', 0x01f5);
    for (const q of QUESTS) {
      await one(ctx, c, q);
    }
  },
};
