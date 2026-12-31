/**
 * DreamWeave Kill Tasks: the Quests window's tab with the REAL directions object, over a real nav session, store and model, wired as main.ts
 * wires them. A server that says only what the test makes it say, a simulated clock, made-up tasks only.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { KT_NOW, full, ktRow } from './_harness/killTasks.js';
import { qpDeps } from './_harness/questsPins.js';
import { NAV_ROUTE, NavClearReason, NavOp, CLIENT_NO_ANSWER, CLIENT_ROUTE_LOST } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { wireNav } from '../packages/renderer/src/dreamweave/nav/wireNav.js';
import { TeleportHandoff } from '../packages/renderer/src/dreamweave/nav/navHost.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { OP_UNTRACK, QUEST_TRACKER_UPDATE } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerFeed, buildRequestMessage } from '../packages/renderer/src/dreamweave/quests/questTrackerFeed.js';
import { createFinishedQuestLeave } from '../packages/renderer/src/dreamweave/quests/finishedQuestLeave.js';
import { createMemoryCatalogCache } from '../packages/renderer/src/dreamweave/quests/questCatalogCache.js';
import { buildLegBox } from '../packages/renderer/src/dreamweave/quests/questDirections.js';
import { KillTaskDirections } from '../packages/renderer/src/dreamweave/quests/killTaskDirections.js';
import { KillTaskStore } from '../packages/renderer/src/dreamweave/quests/killTaskStore.js';
import { createKillTasks } from '../packages/renderer/src/dreamweave/quests/killTasksWiring.js';
import { QUESTS_PINS_ROOT_ID, QuestsPinsPanel, type QuestsPinsInput } from '../packages/renderer/src/dreamweave/quests/QuestsPinsPanel.js';
import { DEFAULT_QP_UI, type QpUiState } from '../packages/renderer/src/dreamweave/quests/questsPinsModel.js';
import { buildTrackerView } from '../packages/renderer/src/dreamweave/quests/questTrackerPanelModel.js';
import type { KillTaskRow } from '../packages/renderer/src/dreamweave/quests/questTracker.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
let win: any;
let doc: Document;
beforeEach(async () => { win = await loadDomWindow(); doc = win.document; });

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const goldenLine = (name: string): Uint8Array => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (m && m[1] === name) return fromHex(m[2]!);
  }
  throw new Error(`golden line ${name} missing`);
};

/** A ready task (turn it in), a second one, and a task asked for but not taken (its row has an NPC and a hide button). */
const hunt = ktRow('Hunt', full());
const other = ktRow('Other', full());
const fresh = ktRow('Fresh', { state: 'notTaken', touchedAtUnix: 0 });

function rig() {
  let now = 1000;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const sent: Uint8Array[] = [];
  const data = new Map<string, string>();
  const store = new KillTaskStore(() => KT_NOW * 1000);
  const tracker = new QuestTrackerStore(() => now);
  const session = wireNav({
    send: (b) => { sent.push(b); }, log: () => {},
    body: { inWorld: () => false, movement: () => null, position: () => { throw new Error('never sampled'); } },
    teleports: new TeleportHandoff(() => {}), pins: new PinStore(), tracker,
    now: () => now,
    after: (fn, ms) => { const e = { at: now + ms, fn, live: true }; timers.push(e); return () => { e.live = false; }; },
    every: (fn, ms) => {
      let cancelled = false;
      const next = (at: number): void => { timers.push({ at, fn: () => { if (cancelled) return; next(at + ms); fn(); }, live: true }); };
      next(now + ms);
      return () => { cancelled = true; };
    },
  });
  const directions = new KillTaskDirections({ store, nav: () => session, tripRunning: () => false });
  let ui: QpUiState = { ...DEFAULT_QP_UI, heightRev: 1, tab: 'killTasks' };
  const panel: QuestsPinsPanel = new QuestsPinsPanel(doc, doc.body, qpDeps({
    loadUi: () => ({ ...ui }), saveUi: (u) => { ui = { ...u }; },
    tabs: () => ({ killTasks: kt.tab }), closed: () => directions.stop(),
  }));
  const kt = createKillTasks(doc, {
    store, tracker, directions, storage: () => ({ getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } }),
    scope: () => 'acct:One', now: () => now, track: () => true,
    showTab: (tab) => panel.showTab(tab), questsHidden: () => ui.closed || ui.collapsed, sizedHeight: () => panel.sizedHeight,
  });
  const input = (): QuestsPinsInput => ({ tracker: buildTrackerView(null, false, KT_NOW * 1000), pins: { rows: [], enabled: false } });
  const frame = (): void => { kt.update(now); panel.update(now, 1, 0, input); };
  const all = (sel: string): HTMLElement[] => Array.from(doc.getElementById(QUESTS_PINS_ROOT_ID)?.querySelector('.dwkt-body')?.querySelectorAll<HTMLElement>(sel) ?? []);
  const control = (key: string): HTMLButtonElement | null => (all(`[data-key="${key}"]`)[0] as HTMLButtonElement | undefined) ?? null;
  const pass = (ms: number): void => {
    const until = now + ms;
    for (;;) {
      const due = timers.filter((e) => e.live && e.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      now = due.at; due.live = false; due.fn();
    }
    now = until;
    frame();
  };
  const send = (parts: number, rows: KillTaskRow[]): void => { store.apply({ version: 8, kind: 'killTasks', serverNowUnix: KT_NOW, part: 0, parts, rows }); frame(); };
  const requests = (): Uint8Array[] => sent.filter((b) => b[8] !== NavOp.Subscribe);
  /** A golden answer to the last request. */
  const say = (name: 'snapshot' | 'cleared_guide_gone', reason?: number): void => {
    const req = requests()[requests().length - 1]!;
    const b = goldenLine(name);
    b[5] = req[9]!; b[12] = 0; b[14] = req[10]!; b[15] = req[11]!;
    if (reason !== undefined) b[13] = reason;
    session.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: NAV_ROUTE, payload: b } });
    frame();
  };
  session.onLoginComplete();
  frame();
  return {
    kt, panel, directions, session, requests, say, pass, frame, all, control,
    /** A whole list; a task not taken gets its row as a Track would give it one. */
    list: (...rows: KillTaskRow[]) => { send(1, rows); if (rows.includes(fresh)) { kt.model.show('Fresh'); frame(); } },
    openReady: () => { const b = control('ready'); if (b && b.getAttribute('aria-expanded') === 'false') { b.click(); frame(); } },
    change: (...rows: KillTaskRow[]) => send(0, rows),
    click: (key: string) => { const b = control(key); if (!b) throw new Error(`no control ${key}`); b.click(); frame(); },
    /** The leg texts, or the note, under a task's NPC. */
    under: (id: string) => ({ legs: all(`[data-task="${id}"] .dwkt-leg-text`).map((e) => e.textContent), note: all(`[data-task="${id}"] .dwkt-legs-note`)[0]?.textContent ?? null }),
    get state() { return session.store.state; },
  };
}

/** The tab on the hunts, the ready list open, with a route to `id` asked for and answered. */
function running(id = 'Hunt', ...rows: KillTaskRow[]) {
  const r = rig();
  r.list(...(rows.length ? rows : [fresh, hunt, other]));
  r.openReady();
  r.click(`go:${id}`);
  r.say('snapshot');
  expect(r.control(`go:${id}`)!.textContent).toBe(`Stop directions to Hunter ${id}`);
  expect(r.directions.pin()).not.toBeNull();
  return r;
}

const ended = (r: ReturnType<typeof rig>): void => {
  expect(r.directions.pin()).toBeNull();
  expect(r.directions.activeId()).toBeNull();
  expect(r.state).toMatchObject({ kind: 'cleared', reason: NavClearReason.Stopped });
  expect(r.all('.dwkt-leg')).toHaveLength(0);
};

describe('kill tasks tab with the real directions', () => {
  it('a click on an NPC asks with op 3 and draws the legs under that task, and the turn-in ends it', () => {
    const r = rig();
    r.list(fresh, hunt, other);
    r.openReady();
    r.click('go:Hunt');
    expect(r.requests()).toHaveLength(1);
    expect(r.requests()[0]![8]).toBe(NavOp.StartGuide);
    expect(new TextDecoder().decode(r.requests()[0]!.subarray(14))).toBe('Hunt');
    expect(r.under('Hunt').note).toBe('Planning route...');
    r.say('snapshot');
    expect(r.under('Hunt').legs).toEqual(['Recall: /dn Drift Network', 'Take Portal to Holtburg', 'Walk to Pin 2']);
    expect(r.under('Other').legs).toEqual([]);
    expect(r.control('go:Other')!.textContent).toBe('Hunter Other');
    r.change({ ...hunt, state: 'turnedIn', turnedInAtUnix: KT_NOW });
    ended(r);
    expect(r.control('go:Hunt')?.textContent ?? 'Hunter Hunt').toBe('Hunter Hunt');
    r.pass(30_000);
    expect(r.requests()).toHaveLength(1);
  });

  it('a refusal shows its note under the NPC for 8 s, whose button reads the name again', () => {
    const r = rig();
    r.list(fresh, hunt, other);
    r.openReady();
    r.click('go:Hunt');
    r.say('cleared_guide_gone', NavClearReason.TargetGone);
    expect(r.under('Hunt')).toEqual({ legs: [], note: 'Target is gone.' });
    expect(r.control('go:Hunt')!.textContent).toBe('Hunter Hunt');
    r.pass(7900);
    expect(r.under('Hunt').note).toBe('Target is gone.');
    r.pass(200);
    expect(r.under('Hunt').note).toBeNull();
  });
});

describe('a route never outlives its way to stop it', () => {
  it('hiding the task ends it; Undo brings the row back with no route', () => {
    const r = running('Fresh');
    r.click('hide:Fresh');
    ended(r);
    r.click('undo');
    expect(r.control('go:Fresh')!.textContent).toBe('Hunter Fresh');
    r.pass(30_000);
    expect(r.requests()).toHaveLength(1);
  });

  it('hiding another task does not', () => {
    const r = running('Hunt', fresh, hunt, other);
    r.click('hide:Fresh');
    expect(r.directions.activeId()).toBe('Hunt');
    expect(r.state.kind).toBe('route');
  });

  it('closing the Quests window ends it, and opening it again shows no route', () => {
    const r = running();
    r.panel.userClose();
    r.frame();
    expect(doc.getElementById(QUESTS_PINS_ROOT_ID)).toBeNull();
    ended(r);
    r.panel.showTab('killTasks');
    r.frame();
    expect(r.control('go:Hunt')!.textContent).toBe('Hunter Hunt');
    expect(r.requests()).toHaveLength(1);
  });

  it('a change of tab keeps it running', () => {
    const r = running();
    r.panel.showTab('quest');
    r.pass(1000);
    expect(r.directions.activeId()).toBe('Hunt');
    expect(r.state.kind).toBe('route');
    r.panel.showTab('killTasks');
    expect(r.control('go:Hunt')!.textContent).toBe('Stop directions to Hunter Hunt');
    expect(r.under('Hunt').legs).toHaveLength(3);
  });

  it('a new list without the task ends it', () => {
    const r = running();
    r.list(fresh, other);
    ended(r);
  });
});

describe('the words under an NPC', () => {
  const words: Array<[string, number, string]> = [
    ['no route', NavClearReason.NoRoute, 'No known route by portal.'],
    ['another world', NavClearReason.OtherRealm, 'This place is in another world.'],
    ['not here', NavClearReason.NotHere, 'Routes are not available here.'],
    ['target gone', NavClearReason.TargetGone, 'Target is gone.'],
    ['planner failed', NavClearReason.GraphFailed, 'Route planner unavailable.'],
    ['route lost', CLIENT_ROUTE_LOST, 'Route lost. Click the name to try again.'],
    ['no answer', CLIENT_NO_ANSWER, 'No answer from the server. Click the name to try again.'],
  ];
  for (const [name, reason, text] of words) {
    it(name, () => {
      const r = rig();
      r.list(hunt);
      r.click('go:Hunt');
      r.say('cleared_guide_gone', reason);
      expect(r.under('Hunt').note).toBe(text);
      expect(text).not.toMatch(/\bpin\b|Directions/i);
    });
  }

  for (const [name, reason] of [['not ready', NavClearReason.NotReady], ['too busy', NavClearReason.TooSoon]] as const) {
    it(`a planner that stays ${name}`, () => {
      const r = rig();
      r.list(hunt);
      r.click('go:Hunt');
      for (let i = 0; i < 20 && r.directions.legs()?.kind !== 'note'; i++) { r.say('cleared_guide_gone', reason); r.pass(2100); }
      expect(r.under('Hunt').note).toBe('The route planner is not ready. Click the name to try again.');
    });
  }

  it('the quest and player pins keep their words', () => {
    const cleared = (reason: number) => buildLegBox('1', { kind: 'cleared', indicator: 0, reason });
    expect(cleared(NavClearReason.OtherRealm)).toEqual({ kind: 'note', text: 'This pin is in another world.' });
    expect(cleared(CLIENT_NO_ANSWER)).toEqual({ kind: 'note', text: 'No answer from the server. Press Directions to try again.' });
  });
});

/** A named sample of a golden file, its header version set to `version`. */
const sample = (file: string, name: string, version = 8): Uint8Array => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures', file), 'utf8').split('\n')) {
    const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
    if (!m || m[1] !== name) continue;
    const b = fromHex(m[2]!);
    new DataView(b.buffer).setUint32(0, version, true);
    return b;
  }
  throw new Error(`golden line ${name} missing`);
};

describe('a finished main quest on a session with kill tasks', () => {
  /** The quest tracker, the kill task store and the finished-quest hook as main.ts wires them, on real version 8 messages. */
  function session() {
    let ms = 0;
    const sent: Uint8Array[] = [];
    const data = new Map<string, string>();
    const store = new QuestTrackerStore(() => ms);
    const killTasks = new KillTaskStore(() => ms);
    const feed = new QuestTrackerFeed({ store, killTasks, send: (b) => { sent.push(b); }, log: () => {}, nowMs: () => ms, catalogCache: createMemoryCatalogCache() });
    const leave = createFinishedQuestLeave({
      enabled: () => true, store, untrackFinished: (id) => feed.untrackFinished(id), scope: () => 'acct:One',
      storage: () => ({ getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } }),
    });
    feed.subscribeOnce();
    sent.length = 0;
    return {
      store, killTasks, sent,
      receive: (payload: Uint8Array) => { feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: QUEST_TRACKER_UPDATE, payload } }); },
      at: (sec: number) => { ms = sec * 1000; leave.frame(ms); },
    };
  }

  it('sends op 2 with its id after 300 s, and never for a kill task', () => {
    const s = session();
    const finished = sample('dreamweave-quest-tracker-v6-golden.hex', 'trackerNoSubs');
    finished[14] = finished[14]! | 4; // the quest block's complete flag
    s.receive(finished);
    s.receive(sample('dreamweave-kill-tasks-v8-golden.hex', 'fullList'));
    const quest = s.store.tracker!.quest;
    expect([s.store.wireVersion, quest.hasQuest, quest.complete, s.killTasks.supported, s.killTasks.rows.size]).toEqual([8, true, true, true, 3]);
    s.at(0);
    s.at(299);
    expect(s.sent).toEqual([]);
    s.at(300);
    expect(s.sent.map((m) => Array.from(m))).toEqual([Array.from(buildRequestMessage(OP_UNTRACK, 0, quest.questId))]);
    expect(s.killTasks.rows.has(quest.questId)).toBe(false);

    // A stored kill task reads as "no quest" in the tracker, so there is nothing to untrack, however long its rows sit there.
    const k = session();
    const none = sample('dreamweave-quest-tracker-v6-golden.hex', 'trackerNoSubs');
    none[14] = 0; // the quest block's flags: no quest
    k.receive(none);
    k.receive(sample('dreamweave-kill-tasks-v8-golden.hex', 'fullList'));
    expect([k.store.tracker!.quest.hasQuest, k.killTasks.rows.size]).toEqual([false, 3]);
    for (const t of [0, 300, 900, 100_000]) k.at(t);
    expect(k.sent).toEqual([]);
  });
});

describe('the ready list over a running route', () => {
  const busy = ktRow('Busy');
  const stillThere = (r: ReturnType<typeof rig>) => {
    expect(r.control('go:Hunt')?.textContent).toBe('Stop directions to Hunter Hunt');
    expect(r.under('Hunt').legs).toHaveLength(3);
  };

  it('stays open when the route started on the only ready task and a second one fills', () => {
    const r = rig();
    r.list(hunt, busy, ktRow('Rest'));
    r.click('go:Hunt');
    r.say('snapshot');
    r.change({ ...busy, ...full(), touchedAtUnix: KT_NOW });
    r.pass(5000);
    expect(r.control('ready')!.textContent).toContain('2 ready');
    stillThere(r);
  });

  it('stays open when the route started with nothing in progress and a new hunt arrives', () => {
    const r = rig();
    r.list(hunt, other);
    r.click('go:Hunt');
    r.say('snapshot');
    r.change(busy);
    stillThere(r);
  });

  it('can still be closed by the player', () => {
    const r = rig();
    r.list(hunt, other);
    r.click('go:Hunt');
    r.say('snapshot');
    r.click('ready');
    expect(r.control('go:Hunt')).toBeNull();
  });
});

describe('the row of a task not taken yet, with a route to its NPC', () => {
  const five = ['A', 'B', 'C', 'D', 'E'].map((id) => ktRow(id));
  const routed = () => {
    const r = rig();
    r.list(fresh, ...five);
    r.click('go:Fresh');
    return r;
  };
  const kill = (r: ReturnType<typeof rig>) => r.change(ktRow('N', { touchedAtUnix: KT_NOW }));

  it('keeps its place and its Stop button over a kill, and gives the place up when the route is stopped', () => {
    const r = routed();
    r.say('snapshot');
    kill(r);
    expect(r.control('go:Fresh')?.textContent).toBe('Stop directions to Hunter Fresh');
    expect(r.under('Fresh').legs).toHaveLength(3);
    expect(r.control('go:Fresh')!.closest('.dwkt-row')).not.toBeNull();
    r.click('go:Fresh');
    expect(r.control('go:Fresh')).toBeNull();
    expect(r.control('more')!.textContent).toBe('2 more');
  });

  it('keeps its place for the 8 s of a refusal note', () => {
    const r = routed();
    r.say('cleared_guide_gone', NavClearReason.TargetGone);
    kill(r);
    r.pass(7900);
    expect(r.under('Fresh').note).toBe('Target is gone.');
    r.pass(200);
    expect(r.control('go:Fresh')).toBeNull();
  });
});
