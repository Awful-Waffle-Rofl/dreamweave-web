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

/** The last `[REALM]` line the character was sent (RealmLine.cs): where it asks from. */
async function realmOf(c: ReleaseClient): Promise<string> {
  return (await c.linesSince(0)).filter((l) => l.includes('[REALM]')).at(-1)?.replace(/^.*\[REALM\]/, '[REALM]') ?? 'no [REALM] line seen';
}

/** Puts the character on the quest's step (`stamp`: false when its rows are already there) and asks for Directions. */
async function ask(ctx: CaseContext, q: Quest, stamp: boolean): Promise<{ steps: RouteStep[] | null; why: string } | { unreached: string }> {
  const { staff, plain: c } = ctx;
  await c.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 });
  if (stamp) {
    await target(ctx); // the staff's selection does not last: take it again before every quest
    const rows = [...q.steps.flatMap((s) => [row(q.guide, s), `${row(q.guide, s)}:mark`]), ...(q.erase ?? [])];
    for (const r of rows) { const bad = await qst(staff, 'erase', r); if (bad) return { unreached: bad }; }
    for (const s of q.stamp) { const bad = await qst(staff, 'stamp', s); if (bad) return { unreached: bad }; }
  }
  const tracked = await c.send(`/quest track ${q.guide}`, { until: /Tracking:|No quest|locked|can only|requires|needs|not /i, timeoutMs: 6000 });
  const said = tracked.find((l) => l.includes('Tracking:'));
  if (said === undefined) return { unreached: `could not track ${q.guide}: ${tracked.slice(-3).join(' | ') || 'no answer'}` };
  // Chat lines carry their channel ("(system) [>] ..."), and other players' lines can arrive in between: wait for the step itself.
  const since = await c.mark();
  await c.send('/quest next', { until: /\[>\]|not tracking/i, timeoutMs: 8000 });
  await c.sleep(800);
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

interface Place { label: string; realm: number; go: (ctx: CaseContext) => Promise<void> }

const PLACES: readonly Place[] = [
  { label: 'asked in the Marketplace, realm 1', realm: 1, go: (ctx) => recall(ctx, ctx.staff, '/mp', 0x01f5) },
  {
    label: 'asked in Holtburg, realm 0', realm: 0,
    go: async (ctx) => {
      await ctx.staff.send('@telerealm 0', { timeoutMs: 6000, quietMs: 1500 });
      await ctx.staff.sleep(4000);
      await teleloc(ctx, ctx.staff, { cell: 0xa9b40019, x: 84, y: 7.1, z: 94.005 });
    },
  },
];

export const q6: ReleaseCase = {
  id: 'Q-6',
  title: 'New pins lead to the right place',
  // Level 200: two of the dungeon portals need 40 (NavPlanner.EdgeOk), and the Adept Test and Statue guides need 180 and 200.
  needs: { clients: ['staff', { role: 'plain', level: 200 }] },
  timeLimitS: 900,
  async run(ctx: CaseContext) {
    ctx.restore('untrack', (raw) => raw.plain.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 }));
    const unreached = new Map<string, string>();
    for (const [i, place] of PLACES.entries()) {
      await place.go(ctx);
      await summon(ctx, ctx.staff, ctx.plain);
      await ctx.plain.sleep(1500);
      const realm = await realmOf(ctx.plain);
      ctx.log(`  ${place.label}: ${realm}`);
      // Marketplace first, so a character that never left realm 1 cannot pass for one that did.
      const there = realm.includes(`id=${place.realm} `);
      for (const q of QUESTS) {
        const label = `${q.label} (${place.label})`;
        if (!there) { ctx.skip(label, `not in realm ${place.realm}: ${realm}`); continue; }
        const before = unreached.get(q.guide);
        if (before !== undefined) { ctx.skip(label, before); continue; }
        const got = await ask(ctx, q, i === 0);
        if ('unreached' in got) { unreached.set(q.guide, got.unreached); ctx.skip(label, got.unreached); continue; }
        if (got.steps) {
          const result = checkRoute(got.steps, q.expect);
          ctx.check(label, result.ok, `${realm}; ${result.evidence}; route: ${routeSummary(got.steps)}`);
        } else ctx.check(label, false, `${realm}; ${got.why}; ${await serverSays(ctx.plain)}`);
      }
    }
  },
};
