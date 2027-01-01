/**
 * Q-6: the step pins lead to the right place (ACE #2956). For each quest the staff character is put on the step by stamping the quest
 * tracker's own rows (`@qst stamp`), the quest is tracked, and the web client's Directions request is read back from the page.
 * The character on the quest is a level 200 plain one; the staff stamps it. Expected places are cases.json's. The step texts and row names are from Content/quest-guides at ACE aa9d936ae.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { holtburgRealm0, qst, realmOf, row, target } from '../quests.ts';
import { recall, summon } from './common.ts';
import { isDungeonLandblock } from '../dat.ts';
import { checkRoute, finalWalkMetres, MAX_FINAL_WALK_M, routeSummary, type Expected, type IsDungeon, type RouteStep } from './route.ts';

export { qst };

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


// Review note 15 (left): Assay Row compares only the landblocks, not the mine portal beside Odell Marsh itself.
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

/** NavClearReason: 3 target gone, 4 no route, 5 other realm are the server refusing; anything else is no answer to judge. */
const REFUSALS = [3, 4, 5];

async function directions(ctx: CaseContext, c: ReleaseClient): Promise<{ steps: RouteStep[] | null; why: string; refused: boolean }> {
  ctx.require((await c.evaluate<unknown>(NAV)) !== 'missing', 'this page has no acDebug.navState: it is not a build of this branch');
  const since = await c.mark();
  await c.evaluate('window.acDebug.navStop()');
  if (!(await c.evaluate<boolean>('window.acDebug.navDirections()'))) return { steps: null, why: 'the page would not ask for directions', refused: false };
  type State = { kind: string; reason?: number; steps?: RouteStep[] };
  const state = await c.waitFor(async () => { const s = await c.evaluate<State>(NAV); return s.kind === 'route' || (s.kind === 'cleared' && s.reason !== undefined && s.reason !== 1) ? s : null; }, 20_000);
  if (state?.kind === 'route' && state.steps) return { steps: state.steps, why: '', refused: false };
  const chat = (await c.linesSince(since)).slice(-3).join(' | ');
  return { steps: null, why: `no route (${state ? `cleared, reason ${state.reason}` : 'no answer in 20 s'})${chat ? `; chat: ${chat}` : ''}`, refused: !!state && REFUSALS.includes(state.reason!) };
}

/** Puts the character on the quest's step (`stamp`: false when its rows are already there) and asks for Directions. */
async function ask(ctx: CaseContext, q: Quest, stamp: boolean): Promise<{ steps: RouteStep[] | null; why: string; refused: boolean } | { unreached: string } | { killTask: true }> {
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
  // A kill task is followed in the Quests window's Kill Tasks tab, not by /quest next, so this case cannot press its Directions.
  if (said?.includes('kill task')) return { killTask: true };
  if (said === undefined) return { unreached: `could not track ${q.guide}: ${tracked.slice(-3).join(' | ') || 'no answer'}` };
  // Other players' lines can arrive in between: wait for the step itself.
  const since = await c.mark();
  await c.send('/quest next', { until: /\[>\]|not tracking/i, timeoutMs: 8000 });
  await c.sleep(800);
  const steps = await c.linesSince(since);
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

export interface Place { label: string; realm: number; decides: boolean; go: (ctx: CaseContext) => Promise<void> }

/**
 * From ACE f7f7ecd5e9f6526acf6fb9e2206b1799769c89db (#2964, "Directions from realm 1 reach places that name no realm") a route asked in the
 * Marketplace must be right too. A run has no ACE history to ask, so the release builds made before that commit are named here; any other
 * build has to pass, and a run that cannot name its build keeps the known fault.
 */
const BEFORE_REALM_FIX = ['aa9d936ae', '70886d7c5'];

/** The server's commit: what the realm read out of ACE.Server.dll, else the run's `--server-build` when that is a commit id. */
export function serverCommit(env: Record<string, string | undefined> = process.env, argv: readonly string[] = process.argv): string | null {
  const at = argv.indexOf('--server-build');
  return [env.AC_REALM_BUILD, at >= 0 ? argv[at + 1] : undefined].find((v): v is string => !!v && /^[0-9a-f]{7,40}$/.test(v)) ?? null;
}

export const hasRealmFix = (commit: string | null): boolean => commit !== null && !BEFORE_REALM_FIX.some((old) => commit.startsWith(old) || old.startsWith(commit));

/** Where each quest is asked from. Holtburg always decides; the Marketplace decides on a server that has the fix. */
export const places = (fixed: boolean): Place[] => [
  { label: 'asked in the Marketplace, realm 1', realm: 1, decides: fixed, go: (ctx) => recall(ctx, ctx.staff, '/mp', 0x01f5) },
  { label: 'asked in Holtburg, realm 0', realm: 0, decides: true, go: holtburgRealm0 },
];


/** A part that could not be asked: blocked in the half that decides, left for a person in the other. */
export function notChecked(ctx: Pick<CaseContext, 'skip' | 'person'>, label: string, decides: boolean, why: string): void {
  if (decides) ctx.skip(label, why);
  else ctx.person(`${label}: not checked: ${why}`);
}

/**
 * Records one asked request. In the half that does not decide, only the known fault's own signs are put down to it: a refusal with no route,
 * or a last walk over the limit. A wrong end place with good walks is a failed check there too.
 */
export async function record(ctx: Pick<CaseContext, 'check' | 'known' | 'skip' | 'person'>, label: string, decides: boolean, got: { steps: RouteStep[] | null; why: string; refused: boolean }, expect: Expected, isDungeon: IsDungeon, realm: string, said: () => Promise<string>): Promise<void> {
  if (got.steps) {
    const result = checkRoute(got.steps, expect, isDungeon);
    const evidence = `${realm}; ${result.evidence}; route: ${routeSummary(got.steps)}`;
    const farWalk = (finalWalkMetres(got.steps) ?? 0) > MAX_FINAL_WALK_M;
    if (!decides && !result.ok && farWalk) ctx.known(`${label}: ${evidence}`);
    else ctx.check(label, result.ok, evidence);
  } else if (!got.refused) notChecked(ctx, label, decides, `${realm}; ${got.why}`);
  else if (decides) ctx.check(label, false, `${realm}; ${got.why}; ${await said()}`);
  else ctx.known(`${label}: ${realm}; ${got.why}`);
}

/** The kill task has no Directions in chat, so it is a person's to check. */
const killTaskNote = (q: Quest): string =>
  `${q.label}: a kill task. Open the Quests window's Kill Tasks tab in a town in realm 0, press Directions and check the route ends ${'at' in q.expect ? `at ${q.expect.at}` : `in landblock 0x${q.expect.endsIn.toString(16).padStart(4, '0').toUpperCase()}`}.`;

/** What the case does in the game, apart from judging it. Swapped in tests. */
export interface Q6Game {
  /** Takes the staff and the quest character to the place. */
  go: (ctx: CaseContext, place: Place) => Promise<void>;
  realm: (ctx: CaseContext) => Promise<string>;
  ask: (ctx: CaseContext, q: Quest, stamp: boolean) => ReturnType<typeof ask>;
  said: (ctx: CaseContext) => Promise<string>;
}

const LIVE: Q6Game = {
  go: async (ctx, place) => {
    await place.go(ctx);
    await summon(ctx, ctx.staff, ctx.plain);
    await ctx.plain.sleep(1500);
  },
  realm: (ctx) => realmOf(ctx.plain),
  ask,
  said: (ctx) => serverSays(ctx.plain),
};

export async function runQ6(ctx: CaseContext, game: Q6Game = LIVE): Promise<void> {
  ctx.restore('untrack', (raw) => raw.plain.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 }));
  // Holtburg (realm 0) always decides. On a server without the fix the Marketplace half is reported apart, as the known fault.
  const commit = serverCommit();
  const fixed = hasRealmFix(commit);
  // The build is part of every line, the known-fault ones too, so a report shows which rule it was judged by.
  const build = `server build ${commit ?? 'not named'}`;
  ctx.log(`  ${build}: the Marketplace half ${fixed ? 'decides' : 'is the known fault'}`);
  if (commit === null) ctx.person('server build not named: the Marketplace half did not decide; pass --server-build <commit>');
  const stamped = new Set<string>();
  const killTasks = new Set<string>();
  for (const place of places(fixed)) {
    await game.go(ctx, place);
    const realm = await game.realm(ctx);
    ctx.log(`  ${place.label}: ${realm}`);
    const there = realm.includes(`id=${place.realm} `);
    for (const q of QUESTS) {
      const label = `${q.label} (${place.label})`;
      if (!there) { notChecked(ctx, label, place.decides, `not in realm ${place.realm}: ${realm}`); continue; }
      if (killTasks.has(q.guide)) continue;
      const got = await game.ask(ctx, q, !stamped.has(q.guide));
      if ('killTask' in got) { killTasks.add(q.guide); continue; }
      // Not carried to the other place: a setup that went wrong in one half must not skip the half that decides.
      if ('unreached' in got) { notChecked(ctx, label, place.decides, got.unreached); continue; }
      stamped.add(q.guide);
      await record(ctx, label, place.decides, got, q.expect, isDungeonLandblock, `${build}; ${realm}`, () => game.said(ctx));
    }
  }
  for (const q of QUESTS.filter((q) => killTasks.has(q.guide))) ctx.person(killTaskNote(q));
}

export const q6: ReleaseCase = {
  id: 'Q-6',
  title: 'New pins lead to the right place',
  // Level 200: two of the dungeon portals need 40 (NavPlanner.EdgeOk), and the Adept Test and Statue guides need 180 and 200.
  needs: { clients: ['staff', { role: 'plain', level: 200 }] },
  timeLimitS: 900,
  run: (ctx: CaseContext) => runQ6(ctx),
};
