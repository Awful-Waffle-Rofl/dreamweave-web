/**
 * DreamWeave's character panel XP (owner report 2026-12-26):
 *  - "XP for next level" follows the server's level chart, which runs past the dat's level 275
 *    (dreamweave/levelChart.ts, a copy of ACE EnlightenmentXpCurve).
 *  - pressing Raise faster than the server answers never pays for part of a rank (dreamweave/ui/raiseInFlight.ts).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import type { XpTable } from '../packages/dat-parser/src/index.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { extendLevelChart, readXpTable } from '../packages/renderer/src/dreamweave/levelChart.js';
import { RAISE_GIVE_UP_MS } from '../packages/renderer/src/dreamweave/ui/raiseInFlight.js';
import { GameUI } from '../packages/renderer/src/ui/GameUI.js';
import { XpSystem } from '../packages/shared/src/character/XpSystem.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

const CAP = (2n ** 63n - 1n) / 2n;

describe('extendLevelChart', () => {
  it('grows by the last two steps, rounding each step down, and grants 1 credit every 25 levels', () => {
    const c = { characterLevelXpList: [0n, 0n, 100n, 250n], characterLevelSkillCreditList: [0, 0, 1, 0] };
    extendLevelChart(c);
    // Steps 100, 150 (x 1.5): 225, 337 (337.5), 505 (505.5), 757 (757.5).
    expect(c.characterLevelXpList.slice(0, 8)).toEqual([0n, 0n, 100n, 250n, 475n, 812n, 1317n, 2074n]);
    expect(c.characterLevelXpList.at(-1)! <= CAP).toBe(true);
    expect(c.characterLevelSkillCreditList).toHaveLength(c.characterLevelXpList.length);
    expect(c.characterLevelSkillCreditList.flatMap((n, level) => (n ? [level] : []))).toEqual([2, 28, 53, 78]);
  });

  it('a flat chart is left alone', () => {
    const c = { characterLevelXpList: [0n, 5n, 5n], characterLevelSkillCreditList: [0, 0, 0] };
    extendLevelChart(c);
    expect(c.characterLevelXpList).toEqual([0n, 5n, 5n]);
  });

  describe.skipIf(!existsSync(DAT_PATHS.portal))('with the end-of-retail portal.dat', () => {
    const chart = (edition: 'dreamweave' | 'webac' = 'dreamweave'): XpTable => {
      setEdition({ edition, features: { automation: false } });
      return readXpTable(openDat(DAT_PATHS.portal).getFileData(0x0e000018)!);
    };
    afterAll(() => resetEdition());

    it('the upstream edition keeps the dat chart', () => {
      expect(chart('webac').characterLevelXpList).toHaveLength(276);
    });

    it("matches the server: its ceiling (1445), its level 300 step, the dat's own levels unchanged", () => {
      const xp = chart().characterLevelXpList;
      expect(xp).toHaveLength(1446); // ACE AvatarPlayerChartGoldenTests: the chart tops out at 1445
      expect(xp[301] - xp[300]).toBe(4_922_035_298n); // ACE DecayingLevelXpTests' L300 golden
      expect([xp[100], xp[275]]).toEqual([1_418_089_761n, 191_226_310_247n]); // ACE AvatarPlayerChartGoldenTests
    });

    it('credits: 300 and 325 grant one, their neighbours none', () => {
      const c = chart().characterLevelSkillCreditList;
      expect([299, 300, 301, 325, 326].map((l) => c[l])).toEqual([0, 1, 0, 1, 0]);
    });

    it('a level 275 character is shown the XP to 276, and only the ceiling reads Infinity!', () => {
      const xp = chart().characterLevelXpList;
      const toNext = (level: number): string => {
        const s = new XpSystem(0);
        s.setLevel(level);
        s.setXp(xp[level], 0n);
        return GameUI.xpToLevelText(Number(s.xpToNextLevel(xp)));
      };
      expect(toNext(275)).toBe((3_439_410_036).toLocaleString());
      expect(toNext(1445)).not.toMatch(/\d/);
      expect(GameUI.xpProgressFraction(Number(xp[275]) + 3_439_410_036 / 2, 275, xp)).toBeCloseTo(0.5);
    });
  });
});

/** Cumulative XP by rank, for every stat. */
const T = [0, 100, 300, 600, 1000, 1500, 2100, 2800, 3600, 4500, 5500, 6600, 7800];
const rankOf = (spent: number): number => T.filter((x) => spent >= x).length - 1;
const SWORD = 11;
type Kind = 'attribute' | 'vital' | 'skill';

describe('pressing Raise faster than the server answers', () => {
  let H: GameUIFixture;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let body: HTMLElement;
  /** What the server holds, what the client was told, and the answers on their way in ACE's order (pool, then record). */
  let server: { avail: bigint; spent: number };
  let client: { avail: bigint; spent: number };
  let wire: Array<() => void>;
  let sent: number[];
  let kind: Kind;

  const serverPool = (by: number): void => {
    const avail = (server.avail += BigInt(by));
    wire.push(() => { client.avail = avail; });
  };
  /** ACE HandleActionRaise*: takes the amount as told, whatever rank that lands on. */
  const serverSpend = (amount: number): void => {
    if (amount > server.avail) return;
    serverPool(-amount);
    const spent = (server.spent += amount);
    wire.push(() => { client.spent = spent; });
  };
  const serverRaise = (amount: number): void => { sent.push(amount); serverSpend(amount); };
  /** ACE Proficiency.OnSuccessUse: the skill's part is spent at once, the 110% it is paid from arrives after (GrantXP queues it). */
  const serverUse = (pp: number): void => { serverSpend(pp); serverPool(Math.round(pp * 1.1)); };
  const sync = (): void => {
    const rec = (k: Kind) => ({ getRaises: () => (kind === k ? rankOf(client.spent) : 0), getExperienceSpent: () => (kind === k ? client.spent : 0) });
    ui.syncFromPlayerState({
      name: 'T', heritage: 1, gender: 1, level: 5, totalBurden: 0,
      xp: { totalXp: 9000n, availableXp: client.avail, availableSkillCredits: 4 },
      health: { current: 10, max: 10 }, stamina: { current: 10, max: 10 }, mana: { current: 10, max: 10 },
      attributes: { getCurrent: () => 10, ...rec('attribute') },
      vitals: rec('vital'),
      skills: { getAllSkillIds: () => [SWORD], getAdvancementClass: () => (kind === 'skill' ? 2 : 1), ...rec('skill') },
    });
  };
  const draw = (): void => ui.renderStatPaneFooter(body, kind === 'skill' ? 'skills' : 'attributes');
  const deliver = (): void => { wire.shift()?.(); sync(); draw(); };
  const press = (id = 0x10000246): void => {
    const shown = [...body.children].find((f) => (f as HTMLElement).style.display === 'block')!;
    (shown.querySelector(`[data-element-id="0x${id.toString(16)}"]`) as HTMLElement).click();
    draw();
  };
  const start = (k: Kind, spent = 0): void => {
    kind = k;
    server = { avail: 7000n, spent };
    client = { ...server };
    ui.selectedSkillId = SWORD;
    ui.selectedStatRow = { kind: k === 'vital' ? 'vital' : 'attribute', id: 1 };
    sync(); draw();
  };

  beforeAll(async () => {
    H = await mountGameUI();
    ui = H.ui;
    ui.skillTable = { skills: new Map([[SWORD, { trainedCost: 4 }]]) };
    const el = (id: number, kids: HTMLElement[] = []): HTMLElement => {
      const d = H.win.document.createElement('div') as unknown as HTMLElement;
      d.dataset.elementId = `0x${id.toString(16)}`;
      d.append(...kids);
      return d;
    };
    const lines = (): HTMLElement[] => [0x1000024e, 0x10000242, 0x10000243, 0x10000244, 0x10000245, 0x10000246, 0x100005eb].map((id) => el(id));
    body = el(0x10000226, [el(0x10000247, [el(0x10000247, [el(0x2)]), ...lines()]), el(0x10000240, lines()), el(0x10000241, lines())]);
    H.win.document.body.appendChild(body as never);
  }, 60_000);
  afterAll(() => { resetEdition(); H?.teardown(); });

  beforeEach(() => {
    vi.useFakeTimers();
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    wire = [];
    sent = [];
    ui.statRaiseAwaiting = false;
    const raise = (_id: number, xp: number): void => serverRaise(xp);
    ui.setRaiseCallbacks({ onRaiseAttribute: raise, onRaiseVital: raise, onRaiseSkill: raise },
      { attribute: T, vital: T, trainedSkill: T, specializedSkill: T });
  });
  // Runs out any raise still held, so the next test starts free.
  afterEach(() => { vi.advanceTimersByTime(RAISE_GIVE_UP_MS); vi.useRealTimers(); });

  for (const k of ['attribute', 'vital', 'skill'] as const) {
    it(`${k}: a press between any two answers buys whole ranks only`, () => {
      start(k);
      for (let i = 0; i < 12; i++) { press(); press(); deliver(); }
      while (wire.length) deliver();
      expect(sent.length).toBeGreaterThan(3);
      expect(sent).toEqual(sent.map((_, i) => T[i + 1] - T[i]));
      expect(server.spent).toBe(T[sent.length]);
    });
  }

  it('a pool too large for a Number still shows the payment', () => {
    start('skill');
    server.avail = client.avail = 20_000_000_000_000_000n;
    client.spent = server.spent = 1; // Numbers this large step by 4, so a price of 99 cannot show in them
    sync(); draw();
    press(); deliver(); deliver(); press();
    expect(sent).toEqual([99, 200]);
  });

  it('a session that ends with a raise unanswered leaves the next one free', () => {
    start('skill');
    press();
    wire = [];
    ui.endRaise();
    draw(); press();
    expect(sent).toEqual([100, 100]);
  });

  it('+10 holds until all ten ranks show', () => {
    start('skill');
    press(0x100005eb);
    deliver(); // the pool
    press();
    expect(sent).toEqual([5500]);
    deliver(); // the record
    press();
    expect(sent).toEqual([5500, 1100]);
  });

  // 250 is more than the raise costs: the use alone takes the record past what the raise was meant to reach.
  for (const pp of [20, 250]) {
    it(`a kill and ${pp} XP from using the skill, answered first, do not free the button early`, () => {
      start('skill', 100);
      serverPool(50);
      serverUse(pp);
      press();
      while (wire.length > 1) { deliver(); press(); }
      expect(sent).toEqual([200]);
      deliver();
      press();
      expect(sent).toEqual([200, T[rankOf(300 + pp) + 1] - (300 + pp)]);
    });
  }

  it('a button left on screen with an older price charges the current one', () => {
    start('skill', 100);
    client.spent = server.spent = 180; // used in a fight while the mouse was down: the redraw waits for the click
    sync();
    press();
    expect(sent).toEqual([120]);
  });

  it('a press on a rank that filled up while the mouse was down buys nothing, then the next rank at its price', () => {
    start('skill', 100);
    client.spent = server.spent = 300;
    sync();
    press();
    expect(sent).toEqual([]);
    press();
    expect(sent).toEqual([300]);
  });

  it('a raise the server refuses frees the button after a while, at the current price', () => {
    start('skill');
    server.avail = 0n;
    press();
    vi.advanceTimersByTime(RAISE_GIVE_UP_MS - 1);
    draw(); press();
    expect(sent).toEqual([100]);
    vi.advanceTimersByTime(1);
    draw(); press();
    expect(sent).toEqual([100, 100]);
  });

  it('answering No to the training prompt leaves the button usable', () => {
    start('attribute'); // the skill is untrained here
    const prompts: string[] = [];
    ui.showConfirmationDialog = (text: string, done: (yes: boolean) => void): void => { prompts.push(text); done(false); };
    ui.renderStatPaneFooter(body, 'skills');
    const train = body.querySelector(':scope > [data-element-id="0x10000241"] [data-element-id="0x10000246"]') as HTMLElement;
    train.click();
    ui.renderStatPaneFooter(body, 'skills');
    train.click();
    expect(prompts).toHaveLength(2);
    delete ui.showConfirmationDialog;
  });
});
