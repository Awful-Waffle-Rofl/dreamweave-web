/**
 * Q-6: the step pins lead to the right place (ACE #2956). For each quest the staff character is put on the step by stamping the quest
 * tracker's own rows (`@qst stamp`), the quest is tracked, and the web client's Directions request is read back from the page.
 * The character on the quest is a level 200 plain one; the staff stamps it. Expected places are cases.json's. The step texts and row names are from Content/quest-guides at ACE aa9d936ae.
 */
import { firstMatch, type CaseContext, type ReleaseCase, type ReleaseClient } from '../lib.ts';
import { recall, summon, teleloc } from './common.ts';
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
const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `@qst` on the selected character (AdminCommands.cs Handleqst: it never falls back to the caller and changes nothing without a target). The
 * server's own answer is required: null when it took, else what it said.
 */
export async function qst(staff: ReleaseClient, verb: 'stamp' | 'erase', name: string): Promise<string | null> {
  const took = verb === 'stamp' ? new RegExp(`${literal(name)} stamped with \\d+ completions`) : new RegExp(`${literal(name)} (erased|not found)\\.`);
  const lines = await staff.send(`@qst ${verb} ${name}`, { until: new RegExp(`${took.source}|Selected object|Couldn't stamp|not a valid`), timeoutMs: 6000 });
  return firstMatch(lines, took) !== undefined ? null : `@qst ${verb} ${name}: ${lines.slice(-2).join(' | ') || 'no answer'}`;
}

/** Brings the quest character to the staff, selects it on the staff page and proves `@qst` acts on it. */
async function target(ctx: CaseContext): Promise<void> {
  const { staff, plain } = ctx;
  await summon(ctx, staff, plain);
  await staff.evaluate(`window.__acAgent.select(${(await plain.self()).guid})`);
  await staff.sleep(1000);
  const lines = await staff.send('@qst list zz', { until: /Quest Registry for|Selected object/, timeoutMs: 6000 });
  ctx.require(firstMatch(lines, new RegExp(`Quest Registry for ${literal(plain.name)}`)) !== undefined, `@qst does not act on ${plain.name}: ${lines.slice(-3).join(' | ') || 'no answer'}`);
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

/** Puts the character on the quest's step and asks for Directions. Null with a reason when the step was not reached. */
async function ask(ctx: CaseContext, q: Quest): Promise<{ steps: RouteStep[] | null; why: string } | { unreached: string }> {
  const { staff, plain: c } = ctx;
  await target(ctx); // the staff's selection does not survive a quest's worth of other traffic: take it again every time
  await c.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 });
  const rows = [...q.steps.flatMap((s) => [row(q.guide, s), `${row(q.guide, s)}:mark`]), ...(q.erase ?? [])];
  for (const r of rows) { const bad = await qst(staff, 'erase', r); if (bad) return { unreached: bad }; }
  for (const s of q.stamp) { const bad = await qst(staff, 'stamp', s); if (bad) return { unreached: bad }; }
  const tracked = await c.send(`/quest track ${q.guide}`, { until: /Tracking:|No quest|locked|can only|requires|needs|not /i, timeoutMs: 6000 });
  const said = tracked.find((l) => l.includes('Tracking:'));
  if (said === undefined) return { unreached: `could not track ${q.guide}: ${tracked.slice(-3).join(' | ') || 'no answer'}` };
  // Chat lines carry their channel ("(system) [>] ..."), and other players' lines can arrive in between: wait for the step itself.
  const since = await c.mark();
  await c.send('/quest next', { until: /\[>\]|not tracking/i, timeoutMs: 8000 });
  await c.sleep(1000);
  const steps = (await c.linesSince(since)).map((l) => l.replace(/^\([a-z]+\)\s*/i, ''));
  const current = steps.filter((l) => l.trimStart().startsWith('[>]'));
  if (!current.some((l) => l.includes(q.current))) return { unreached: `not on the step: current is ${current.join(' | ') || steps.slice(-4).join(' | ') || 'nothing'} (track said: ${said})` };
  await c.sleep(1200); // the quest pin follows the tracker
  return directions(ctx, c);
}

/** What the server itself says about the same request, and which pins it holds: tells a missing pin from a missing route. */
async function serverSays(c: ReleaseClient): Promise<string> {
  const pins = await c.send('/pin list', { timeoutMs: 4000, quietMs: 900 });
  const said = await c.send('/navto quest', { until: /Type \/navto again|route|pin|cannot|planner/i, timeoutMs: 20_000 });
  return `level ${(await c.self()).level}; /navto quest: ${said.slice(-3).join(' | ') || 'no answer'}; /pin list: ${pins.slice(-4).join(' | ') || 'no answer'}`;
}

/** Alfrin's has no level limit on its way, so no route there is compared with its `hideout` step and with a walk from beside portal 2068. */
async function compareAlfrin(ctx: CaseContext, q: Quest): Promise<string> {
  const neighbour = await ask(ctx, { ...q, stamp: [], current: 'Drudge Hideout', erase: q.erase });
  const hideout = 'unreached' in neighbour ? neighbour.unreached : neighbour.steps ? routeSummary(neighbour.steps) : neighbour.why;
  // Portal 2068 stands at 0xA9B3 (5.4, 29.5) in both world databases.
  await teleloc(ctx, ctx.staff, { cell: 0xa9b30002, x: 8, y: 26, z: 94.1 });
  await summon(ctx, ctx.staff, ctx.plain);
  const beside = await ask(ctx, q);
  const near = 'unreached' in beside ? beside.unreached : beside.steps ? routeSummary(beside.steps) : beside.why;
  await recall(ctx, ctx.staff, '/mp', 0x01f5);
  await target(ctx);
  // A pin cannot be set in the dungeon, so `/test navto` (ACE AutoTestArgs.cs) asks for the portal's arrival cell and for the item itself.
  const tested: string[] = [];
  for (const what of ['loc 0x019E0114 10 -40 0.005', 'item 30487']) {
    const lines = await ctx.staff.send(`@test navto ${what}`, { until: /@@T1 \S+ \S+ (OK|ERR|PASS|FAIL)/, timeoutMs: 25_000 });
    tested.push(`navto ${what}: ${lines.filter((l) => l.includes('@@T1')).at(-1) ?? lines.slice(-2).join(' | ') ?? 'no answer'}`);
    await ctx.staff.sleep(2000);
  }
  return `from the staff character (level ${(await ctx.staff.self()).level}): ${tested.join('; ')}; hideout step (same guide): ${hideout}; gather step asked from beside portal 2068: ${near}`;
}

export const q6: ReleaseCase = {
  id: 'Q-6',
  title: 'New pins lead to the right place',
  // Level 200: two of the dungeon portals need 40 (NavPlanner.EdgeOk), and the Adept Test and Statue guides need 180 and 200.
  needs: { clients: ['staff', { role: 'plain', level: 200 }] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    ctx.restore('untrack', (raw) => raw.plain.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 }));
    // Every route starts from the Marketplace.
    await recall(ctx, ctx.staff, '/mp', 0x01f5);
    await target(ctx);
    for (const q of QUESTS) {
      const got = await ask(ctx, q);
      if ('unreached' in got) { ctx.skip(q.label, got.unreached); continue; }
      if (got.steps) {
        const result = checkRoute(got.steps, q.expect);
        ctx.check(q.label, result.ok, `${result.evidence}; route: ${routeSummary(got.steps)}`);
        continue;
      }
      let why = `${got.why}; ${await serverSays(ctx.plain)}`;
      if (q.guide === 'AlfrinsStolenSupplies') why += `; ${await compareAlfrin(ctx, q)}`;
      ctx.check(q.label, false, why);
    }
  },
};
