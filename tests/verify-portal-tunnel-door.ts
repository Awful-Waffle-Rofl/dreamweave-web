/** tools/lib/portal-tunnel-door.ts: the Node parts of portal-tunnel-proof `--door`, and the page probe run on a happy-dom document with an injected clock. */
import { describe, it, expect } from 'vitest';
import { Window } from 'happy-dom';
import { doorAction } from '../tools/lib/game-session.ts';
import { DOOR_PROBE, doorControlHolds, doorCredentials, doorFacts, doorMore, doorPage, type DoorProbe } from '../tools/lib/portal-tunnel-door.ts';

describe('the door probe in the page', () => {
  const run = (search: string) => {
    let now = 1000;
    const frames: Array<() => void> = [], timers: Array<() => void> = [], linked: unknown[] = [];
    class Gl { canvas: { isConnected: boolean }; constructor(inPage: boolean) { this.canvas = { isConnected: inPage }; } linkProgram(p: unknown): void { linked.push(p); } }
    const win: Record<string, unknown> = { WebGL2RenderingContext: Gl };
    win.top = win;
    new Function('window', 'location', 'performance', 'requestAnimationFrame', 'setTimeout', DOOR_PROBE)(
      win, { search }, { timeOrigin: 0, now: () => now }, (f: () => void) => { frames.push(f); }, (f: () => void) => { timers.push(f); });
    const step = (ms: number, what: 'frame' | 'timer'): void => { now += ms; (what === 'frame' ? frames : timers).shift()!(); };
    return { Gl, linked, step, probe: () => win.__tpd as DoorProbe | undefined };
  };
  it('records each link with whether its canvas is in the page, and only the gaps over 33 ms', () => {
    const p = run('?frontDoor=1&bridge=x');
    new p.Gl(true).linkProgram('game');
    new p.Gl(false).linkProgram('preview');
    p.step(16, 'frame');
    p.step(100, 'frame');
    p.step(10, 'timer');
    expect(p.linked).toEqual(['game', 'preview']);
    expect(p.probe()!.links).toEqual([[1000, true], [1000, false]]);
    expect(p.probe()!.frames).toEqual([[1016, 1116]]);
    expect(p.probe()!.blocks).toEqual([[1000, 1126]]);
  });
  it('does nothing on a page that is not the door', () => {
    expect(run('?ace=1&account=x').probe()).toBeUndefined();
  });
});

describe('what a door load measured', () => {
  const probe: DoorProbe = {
    links: [[100, false], [3000, true], [3500, true], [9000, true]],
    frames: [[500, 2000], [2900, 3400], [8000, 8200], [8990, 9500]],
    blocks: [[500, 1500], [3100, 3250], [9100, 9400]],
  };
  it('splits the game links at Play and takes the longest gap of each stretch', () => {
    expect(doorFacts(probe, 9000, 4000, 10_000)).toEqual({
      linkedBeforePlay: 2, linkedAfterPlay: 1, previewLinks: 1,
      selectFrameGapMs: 510, // [8990, 9500] overlaps Play, [2900, 3400] is before character select
      doorFrameGapMs: 510, doorBlockMs: 150, playBlockMs: 300,
    });
  });
  it('with no early link the door stretch is character select alone', () => {
    const f = doorFacts({ ...probe, links: [[9000, true]] }, 9000, 2000, 10_000);
    expect([f.linkedBeforePlay, f.doorBlockMs, f.doorFrameGapMs]).toEqual([0, 0, 510]);
  });
  it('the control holds only when the switched-off load linked less before Play and more after it', () => {
    const early = { linkedBeforePlay: 30, linkedAfterPlay: 3 }, off = { linkedBeforePlay: 0, linkedAfterPlay: 33 };
    expect(doorControlHolds(early, off)).toBe(true);
    expect(doorControlHolds(off, off)).toBe(false);
    expect(doorControlHolds(early, { linkedBeforePlay: 0, linkedAfterPlay: 3 })).toBe(false);
  });
});

describe('the lab account', () => {
  const url = 'http://localhost:3000/?account=lab&password=from-url'; // privacy-scan: allow password=from-url
  it('is the login URL\'s, AC_PASSWORD over its password', () => {
    expect(doorCredentials(url, {})).toEqual({ account: 'lab', password: 'from-url' }); // privacy-scan: allow password=from-url
    const fromEnv = 'x'.repeat(3);
    expect(doorCredentials(url, { AC_PASSWORD: fromEnv }).password).toBe(fromEnv);
  });
  it('missing, it throws and names no value', () => {
    expect(() => doorCredentials('http://localhost:3000/?account=lab', {})).toThrow(/^--door needs a lab account: none in the login URL, or no password in it or in AC_PASSWORD$/);
  });
});

describe('driveDoor\'s page calls over evaluate', () => {
  const dom = () => {
    const win = new Window();
    const H = { win, doc: win.document };
    H.doc.body.innerHTML = '<input id="a"><button id="b">go</button>';
    const page = doorPage({ evaluate: async (js) => new Function('document', 'Event', `return ${js};`)(H.doc, H.win.Event), waitForTimeout: async () => undefined });
    return { H, page };
  };
  it('fill sets the value and says input; click clicks; a missing element throws', async () => {
    const { H, page } = dom();
    const input = H.doc.getElementById('a') as unknown as HTMLInputElement, seen: string[] = [];
    input.addEventListener('input', () => seen.push(input.value));
    H.doc.getElementById('b')!.addEventListener('click', () => seen.push('clicked'));
    await page.fill('#a', 'it\'s "me"');
    await page.click('#b');
    expect(seen).toEqual(['it\'s "me"', 'clicked']);
    await expect(page.fill('#none', 'x')).rejects.toThrow('#none');
    await expect(page.click('#none')).rejects.toThrow('#none');
  });
  it('waitForFunction returns when the page says so and gives up after its timeout', async () => {
    let n = 0;
    const page = doorPage({ evaluate: async () => ++n >= 3, waitForTimeout: async () => undefined });
    await page.waitForFunction('x', undefined, { timeout: 1000, polling: 250 });
    expect(n).toBe(3);
    await expect(doorPage({ evaluate: async () => false, waitForTimeout: async () => undefined }).waitForFunction('x', undefined, { timeout: 500, polling: 250 })).rejects.toThrow('timed out');
  });
});

describe('what the door screens and the arrival measured', () => {
  const probe: DoorProbe = {
    links: [[1500, true], [2500, true]], acctAt: 1000, cardsAt: 3000, preview: [3200, 3216, 3616, 9000],
    frames: [[900, 1400], [3100, 3300]], blocks: [[11000, 11400]],
  };
  // pictures: a still sign-in screen, a select screen, Play at 8000, the world at 10000 with a 600 ms stop, then moving
  const pictures = [0, 1000, 2900, 3000, 3900, 8000, 8100, 9900, 10000, 10500, 11100, 11116].map((t) => ({ t }));
  const more = doorMore(probe, pictures, 8000, [[8050, 3], [10000, 6]]);
  it('clips every gap to its own window', () => {
    expect(more.signinMs).toBe(2000);
    expect(more.cardsToPlayMs).toBe(5000);
    expect(more.signinFrameGapMs).toBe(400);
    expect(more.signinFreezeMs).toBe(1900);
    expect(more.selectFreezeMs).toBe(4100);
    expect([more.firstLinkMs, more.lastLinkMs]).toEqual([-1500, -500]);
  });
  it('reads the preview from its own pictures before Play', () => {
    expect([more.previewShownMs, more.previewGapMs, more.previewGaps100, more.previewPictures]).toEqual([200, 400, 1, 3]);
  });
  it('takes Play to a moving world from the last long stop near the arrival', () => {
    expect(more.playToWorldMs).toBe(2000);
    expect(more.playBlock5Ms).toBe(400);
    expect(more.playFreeze5Ms).toBe(1800);
    expect(more.playToMovingMs).toBe(3100);
  });
});

describe('which character a door login plays', () => {
  const card = (guid: string, name: string, deleted = false) => ({ guid, name, selected: false, deleted });
  const snap = { startForm: false, continueEnabled: false, errorMsg: null, playEnabled: false, cards: [card('1', 'Gone', true), card('2', '+Simb Six'), card('3', 'Other')] };
  it('takes the first card that can be played when no name is asked for, and the named one otherwise', () => {
    expect(doorAction(snap, { character: '' }, { submitted: true })).toEqual({ kind: 'pick', guid: '2' });
    expect(doorAction(snap, { character: 'Other' }, { submitted: true })).toEqual({ kind: 'pick', guid: '3' });
    expect(doorAction(snap, { character: 'Perf Bench' }, { submitted: true }).kind).toBe('fail');
  });
});
