/** DreamWeave Report Issue: the @reportissue wire text, the [ISSUE] reply handling, diagnostics, the form and the HUD icon row the Help menu replaced its icon in (happy-dom). */
import { describe, expect, it, vi } from 'vitest';
import { ChatMessageType } from '@ac/shared';
import { loadDomWindow } from './_harness/dom.js';
import {
  DESCRIPTION_MAX, REPORT_TIMEOUT_MS, ReportIssueSender, buildReportText, checkDescription, collectDiagnostics, parseReportReply, shortUserAgent,
  type ReportCategory, type ReportResult,
} from '../packages/renderer/src/dreamweave/reportissue/reportIssue.js';
import {
  REPORT_FORM_ROOT_ID, REPORT_NOTE, buildHudIcons, closeReportIssueForm, openReportIssueForm, openWebPagePanelExclusive,
} from '../packages/renderer/src/dreamweave/reportissue/ReportIssueForm.js';
import { WEB_PANEL_ROOT_ID, openWebPagePanel } from '../packages/renderer/src/dreamweave/webpages/WebPagePanel.js';
import { createAutoPlayHud, AUTO_HUD_ROOT_ID } from '../packages/renderer/src/dreamweave/autoplay/AutoPlayHud.js';

function makeSender(sendOk = true) {
  const sent: string[] = [];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const s = new ReportIssueSender({ send: (l) => { sent.push(l); return sendOk; }, now: () => 0, schedule: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return () => { t.cancelled = true; }; } });
  return { s, sent, timers };
}
const DESC = 'The door in town will not open for me.';

describe('buildReportText', () => {
  it('builds the exact line: v1, cat first, header pairs in order, || then the description', () => {
    expect(buildReportText('bug', [['build', 'abc123'], ['ed', 'dreamweave']], DESC))
      .toBe('@reportissue v1|cat=bug|build=abc123|ed=dreamweave||The door in town will not open for me.');
    expect(buildReportText('other', [], DESC)).toBe('@reportissue v1|cat=other||The door in town will not open for me.');
  });
  it('strips | = CR LF from values, lowercases and cleans keys, drops keys that clean to nothing and empty values', () => {
    const t = buildReportText('stuck', [['GL', 'ANGLE (a|b=c)\r\nx'], ['Bad Key!', 'v'], ['!!', 'v'], ['empty', ' |= '], ['ok_1', ' v ']], DESC);
    expect(t).toBe('@reportissue v1|cat=stuck|gl=ANGLE (abc)x|badkey=v|ok_1=v||' + DESC);
  });
  it('caps keys at 16 characters and values at 120', () => {
    const t = buildReportText('bug', [['a'.repeat(30), 'v'.repeat(500)]], DESC);
    expect(t).toBe(`@reportissue v1|cat=bug|${'a'.repeat(16)}=${'v'.repeat(120)}||${DESC}`);
  });
  it('allows at most 20 header keys (cat included) and drops duplicate keys', () => {
    const many = Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'] as const);
    const header = buildReportText('bug', many, DESC).split('||')[0]!.split('|');
    expect(header.length).toBe(1 + 20); // 'v1' + 20 pairs
    expect(header[1]).toBe('cat=bug');
    expect(header[20]).toBe('k18=v');
    expect(buildReportText('bug', [['cat', 'x'], ['a', '1'], ['A', '2']], DESC)).toBe('@reportissue v1|cat=bug|a=1||' + DESC);
  });
  it('sends the description as typed, trimmed, line breaks replaced by a space', () => {
    expect(buildReportText('bug', [], '  line one\nline two\r\nthree  ')).toBe('@reportissue v1|cat=bug||line one line two three');
    // a description may itself hold | and =; the first || ends the header
    expect(buildReportText('bug', [], 'a||b|c=d x y z')).toBe('@reportissue v1|cat=bug||a||b|c=d x y z');
  });
});

describe('checkDescription', () => {
  it('accepts 10..1000 characters and shows the normalized length', () => {
    expect(checkDescription('123456789')).toEqual({ ok: false, length: 9 });
    expect(checkDescription('1234567890')).toEqual({ ok: true, length: 10 });
    expect(checkDescription('x'.repeat(DESCRIPTION_MAX))).toEqual({ ok: true, length: 1000 });
    expect(checkDescription('x'.repeat(DESCRIPTION_MAX + 1))).toEqual({ ok: false, length: 1001 });
    expect(checkDescription('   short   ')).toEqual({ ok: false, length: 5 });
  });
});

describe('parseReportReply', () => {
  it('parses the success line and passes any other [ISSUE] line through as an error', () => {
    expect(parseReportReply('[ISSUE] Report R-AB12 sent. Thank you!')).toEqual({ ok: true, id: 'R-AB12' });
    expect(parseReportReply('[ISSUE] Report R-ABCD1234 sent. Thank you!')).toEqual({ ok: true, id: 'R-ABCD1234' });
    for (const bad of ['[ISSUE] Report R-AB1 sent. Thank you!', '[ISSUE] Report R-ab12 sent. Thank you!', '[ISSUE] Report R-AB12 sent. Thank you! ', '[ISSUE] Report R-AB1234567 sent. Thank you!']) {
      expect(parseReportReply(bad)).toEqual({ ok: false, why: 'server', message: bad.slice(8) });
    }
    expect(parseReportReply('[ISSUE] You are sending reports too quickly.')).toEqual({ ok: false, why: 'server', message: 'You are sending reports too quickly.' });
    expect(parseReportReply('[WEB] x')).toBeNull();
  });
});

describe('ReportIssueSender', () => {
  it('sends the @ line once and resolves on the success reply, swallowing it', async () => {
    const { s, sent, timers } = makeSender();
    const p = s.send('bug', [['build', 'b1']], DESC);
    expect(sent).toEqual(['@reportissue v1|cat=bug|build=b1||' + DESC]);
    expect(timers.map((t) => t.ms)).toEqual([REPORT_TIMEOUT_MS]);
    expect(REPORT_TIMEOUT_MS).toBe(10_000);
    expect(s.onServerLine('[ISSUE] Report R-ZZ99 sent. Thank you!', ChatMessageType.System)).toBe(true);
    expect(await p).toEqual({ ok: true, id: 'R-ZZ99' });
    expect(s.isPending).toBe(false);
  });
  it('passes another [ISSUE] line through as the server error and swallows it', async () => {
    const { s } = makeSender();
    const p = s.send('bug', [], DESC);
    expect(s.onServerLine('[ISSUE] Too many reports. Try later.', ChatMessageType.System)).toBe(true);
    expect(await p).toEqual({ ok: false, why: 'server', message: 'Too many reports. Try later.' });
  });
  it('never swallows when nothing is pending, for other chat, or for another chat type', async () => {
    const { s } = makeSender();
    expect(s.onServerLine('[ISSUE] Report R-AB12 sent. Thank you!', ChatMessageType.System)).toBe(false);
    const p = s.send('bug', [], DESC);
    expect(s.onServerLine('hello', ChatMessageType.System)).toBe(false);
    expect(s.onServerLine('[WEB] x', ChatMessageType.System)).toBe(false);
    expect(s.onServerLine('[ISSUE] Report R-AB12 sent. Thank you!', ChatMessageType.Tell)).toBe(false);
    expect(s.isPending).toBe(true);
    s.onServerLine('[ISSUE] nope', ChatMessageType.System);
    await p;
  });
  it('times out after 10 s, then a late reply shows in chat normally', async () => {
    const { s, timers } = makeSender();
    const p = s.send('bug', [], DESC);
    timers[0]!.fn();
    expect(await p).toEqual({ ok: false, why: 'timeout' });
    expect(s.onServerLine('[ISSUE] Report R-AB12 sent. Thank you!', ChatMessageType.System)).toBe(false);
  });
  it('a late timer after a reply does nothing', async () => {
    const { s, timers } = makeSender();
    const p = s.send('bug', [], DESC);
    s.onServerLine('[ISSUE] bad', ChatMessageType.System);
    timers[0]!.fn();
    expect(await p).toEqual({ ok: false, why: 'server', message: 'bad' });
  });
  it('clears the 10 s timer when a reply settles, and when the timer itself fires nothing is left to cancel', async () => {
    const { s, timers } = makeSender();
    const p = s.send('bug', [], DESC);
    s.onServerLine('[ISSUE] Report R-AB12 sent. Thank you!', ChatMessageType.System);
    expect(timers[0]!.cancelled).toBe(true);
    await p;
  });
  it('reset() drops a pending report: timer cancelled, a late reply is chat, a new report can start', async () => {
    const { s, timers, sent } = makeSender();
    void s.send('bug', [], DESC);
    s.reset();
    expect([s.isPending, timers[0]!.cancelled]).toEqual([false, true]);
    expect(s.onServerLine('[ISSUE] Report R-AB12 sent. Thank you!', ChatMessageType.System)).toBe(false);
    void s.send('bug', [], DESC);
    expect(sent.length).toBe(2);
    s.reset(); s.reset(); // idle reset is harmless
  });
  it('a late reply after a timeout resolves the RETRY (no correlation id exists); accepted behaviour', async () => {
    const { s, timers } = makeSender();
    const first = s.send('bug', [], DESC);
    timers[0]!.fn();
    expect(await first).toEqual({ ok: false, why: 'timeout' });
    const retry = s.send('bug', [], DESC);
    expect(s.onServerLine('[ISSUE] Report R-LATE1 sent. Thank you!', ChatMessageType.System)).toBe(true);
    expect(await retry).toEqual({ ok: true, id: 'R-LATE1' });
  });
  it('reports send-failed and a busy second request that sends nothing', async () => {
    const f = makeSender(false);
    expect(await f.s.send('bug', [], DESC)).toEqual({ ok: false, why: 'send-failed' });
    expect(f.timers).toEqual([]);
    const { s, sent } = makeSender();
    const first = s.send('bug', [], DESC);
    expect(await s.send('quest', [], DESC)).toEqual({ ok: false, why: 'busy' });
    expect(sent.length).toBe(1);
    s.onServerLine('[ISSUE] Report R-AB12 sent. Thank you!', ChatMessageType.System);
    expect(await first).toEqual({ ok: true, id: 'R-AB12' });
  });
});

describe('collectDiagnostics', () => {
  it('collects every available key in order, with short ua, hex cell and one-decimal pos', () => {
    const d = collectDiagnostics({
      build: () => 'b9', edition: () => 'dreamweave',
      userAgent: () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      platform: () => 'Win32', gfx: () => 'medium', canvas: () => ({ width: 1280.4, height: 800 }), dpr: () => 1.25, fps: () => 59.6,
      gl: () => 'ANGLE (NVIDIA)', position: () => ({ cellId: 0xa9b40023, x: 12.34, y: 56.78, z: 0.04 }), errors: () => 2, trace: () => 'tr1', browserId: () => 'bid1',
    });
    expect(d).toEqual([
      ['build', 'b9'], ['ed', 'dreamweave'], ['ua', 'Edge 131 Windows'], ['gfx', 'medium'], ['res', '1280x800'], ['dpr', '1.25'], ['fps', '60'],
      ['gl', 'ANGLE (NVIDIA)'], ['cell', 'a9b40023'], ['pos', '12.3,56.8,0.0'], ['errs', '2'], ['trace', 'tr1'], ['bid', 'bid1'],
    ]);
  });
  it('skips sources that are missing, throw or have nothing; a zero cell has no position', () => {
    const d = collectDiagnostics({
      build: () => { throw new Error('x'); }, edition: () => undefined, gl: () => null, fps: () => 0, errors: () => 0,
      position: () => ({ cellId: 0, x: 1, y: 2, z: 3 }), canvas: () => undefined,
    });
    expect(d).toEqual([['errs', '0']]);
    expect(collectDiagnostics({})).toEqual([]);
    expect(collectDiagnostics({ position: () => null })).toEqual([]);
  });
  it('shortUserAgent names browser and OS without the full string', () => {
    expect(shortUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0')).toBe('Firefox 120 Linux');
    expect(shortUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15')).toBe('Safari 17 macOS');
    expect(shortUserAgent('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36')).toBe('Chrome 120 Android');
  });
});

async function dom() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
  return { win, doc: win.document as Document };
}
type SendFn = (cat: ReportCategory, d: ReadonlyArray<readonly [string, string]>, text: string) => Promise<ReportResult>;
function openForm(doc: Document, send: SendFn = () => new Promise(() => {})) {
  return openReportIssueForm(doc, doc.body, { send, diagnostics: () => [['build', 'b1']] });
}
const q = <T extends Element>(doc: Document, sel: string): T => doc.querySelector(`#${REPORT_FORM_ROOT_ID} ${sel}`) as T;
function fillText(win: { Event: typeof Event }, el: HTMLTextAreaElement, v: string): void { el.value = v; el.dispatchEvent(new win.Event('input', { bubbles: true })); }

describe('the HUD icon row', () => {
  it('orders Abilities, Market, Help; Help is present and alone when there is no market origin', async () => {
    const { doc } = await dom();
    const opened: string[] = [];
    const full = buildHudIcons(doc, { marketOrigin: 'https://m.example', openMarketPage: (p) => opened.push(p), openHelp: () => opened.push('help') });
    expect(full.map((e) => e.className)).toEqual(['dwap-icon dwap-abilities', 'dwap-icon dwap-market', 'dwap-icon dwap-help']);
    const none = buildHudIcons(doc, { marketOrigin: '', openMarketPage: () => {}, openHelp: (button) => opened.push(button.getAttribute('aria-label') ?? '') });
    expect(none.map((e) => e.className)).toEqual(['dwap-icon dwap-help']);
    const b = none[0] as HTMLButtonElement;
    expect(b.getAttribute('aria-label')).toBe('Help');
    expect(b.title).toBe('Help');
    expect(b.querySelector('svg circle')).not.toBeNull();
    b.click();
    expect(opened).toEqual(['Help']);
  });
  it('puts the icons in the HUD after the Automations icon, Help last', async () => {
    const { doc } = await dom();
    createAutoPlayHud(doc, doc.body, { setRun: () => {}, extraIcons: buildHudIcons(doc, { marketOrigin: 'https://m.example', openMarketPage: () => {}, openHelp: () => {} }) });
    const icons = [...doc.querySelectorAll(`#${AUTO_HUD_ROOT_ID} .dwap-icon`)].map((e) => e.className.replace('dwap-icon ', ''));
    expect(icons).toEqual(['dwap-auto', 'dwap-abilities', 'dwap-market', 'dwap-help']);
  });
});

describe('the report form', () => {
  it('shows the title, categories, note and a Send that stays disabled outside 10..1000 characters, with a live counter', async () => {
    const { win, doc } = await dom();
    openForm(doc);
    expect(q(doc, 'h2').textContent).toBe('Report an issue');
    expect([...q<HTMLSelectElement>(doc, 'select').options].map((o) => [o.value, o.textContent])).toEqual([
      ['bug', 'Bug'], ['stuck', "Stuck or can't move"], ['graphics', 'Graphics'], ['performance', 'Performance'],
      ['disconnect', 'Disconnect'], ['quest', 'Quest or NPC'], ['other', 'Other'],
    ]);
    expect(q(doc, '.dwri-note').textContent).toBe(REPORT_NOTE);
    const send = q<HTMLButtonElement>(doc, '.dwri-send');
    const ta = q<HTMLTextAreaElement>(doc, 'textarea');
    expect(send.disabled).toBe(true);
    expect(q(doc, '.dwri-count').textContent).toBe('0 / 1000');
    fillText(win, ta, '123456789');
    expect([send.disabled, q(doc, '.dwri-count').textContent]).toEqual([true, '9 / 1000']);
    fillText(win, ta, '1234567890');
    expect([send.disabled, q(doc, '.dwri-count').textContent]).toEqual([false, '10 / 1000']);
    fillText(win, ta, 'x'.repeat(1000));
    expect(send.disabled).toBe(false);
    fillText(win, ta, 'x'.repeat(1001));
    expect([send.disabled, q(doc, '.dwri-count').textContent]).toEqual([true, '1001 / 1000']);
  });
  it('sends the chosen category, the diagnostics and the text; shows Sending... then the id and a Close button', async () => {
    const { win, doc } = await dom();
    let resolve!: (r: ReportResult) => void;
    const send = vi.fn<SendFn>(() => new Promise<ReportResult>((r) => { resolve = r; }));
    openForm(doc, send);
    q<HTMLSelectElement>(doc, 'select').value = 'quest';
    fillText(win, q(doc, 'textarea'), DESC);
    const btn = q<HTMLButtonElement>(doc, '.dwri-send');
    btn.click();
    expect(send).toHaveBeenCalledWith('quest', [['build', 'b1']], DESC);
    expect([btn.disabled, btn.textContent]).toEqual([true, 'Sending...']);
    btn.click();
    expect(send).toHaveBeenCalledTimes(1);
    resolve({ ok: true, id: 'R-AB12' });
    await Promise.resolve(); await Promise.resolve();
    expect(q(doc, '.dwri-status').textContent).toBe('Report R-AB12 sent. Thank you!');
    expect(q(doc, '.dwri-id').textContent).toBe('R-AB12');
    expect(q(doc, '.dwri-cancel').textContent).toBe('Close');
    expect(q<HTMLElement>(doc, '.dwri-send').hidden).toBe(true);
    q<HTMLButtonElement>(doc, '.dwri-cancel').click();
    expect(doc.getElementById(REPORT_FORM_ROOT_ID)).toBeNull();
  });
  it.each([
    [{ ok: false, why: 'server', message: 'Too many reports.' } as ReportResult, 'Too many reports.'],
    [{ ok: false, why: 'timeout' } as ReportResult, 'The server did not answer. Try again.'],
    [{ ok: false, why: 'send-failed' } as ReportResult, 'Could not reach the server.'],
  ])('shows %j as an error and re-enables Send', async (result, text) => {
    const { win, doc } = await dom();
    openForm(doc, () => Promise.resolve(result));
    fillText(win, q(doc, 'textarea'), DESC);
    const btn = q<HTMLButtonElement>(doc, '.dwri-send');
    btn.click();
    await Promise.resolve(); await Promise.resolve();
    expect(q(doc, '.dwri-status').textContent).toBe(text);
    expect(q(doc, '.dwri-status').className).toContain('dwri-error');
    expect([btn.disabled, btn.textContent]).toEqual([false, 'Send']);
    expect(doc.getElementById(REPORT_FORM_ROOT_ID)).not.toBeNull();
  });
  it('Cancel and Esc close it; opening again leaves one form; game keydowns are swallowed but field keys are not', async () => {
    const { win, doc } = await dom();
    openForm(doc); openForm(doc);
    expect(doc.querySelectorAll(`#${REPORT_FORM_ROOT_ID}`).length).toBe(1);
    const seen = vi.fn();
    doc.body.addEventListener('keydown', seen);
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'w', bubbles: true }));
    expect(seen).not.toHaveBeenCalled();
    q(doc, 'textarea').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'w', bubbles: true }));
    expect(seen).toHaveBeenCalledTimes(1);
    q(doc, 'textarea').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(doc.getElementById(REPORT_FORM_ROOT_ID)).toBeNull();
    openForm(doc);
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(doc.getElementById(REPORT_FORM_ROOT_ID)).toBeNull();
    openForm(doc);
    q<HTMLButtonElement>(doc, '.dwri-cancel').click();
    expect(doc.getElementById(REPORT_FORM_ROOT_ID)).toBeNull();
    const before = seen.mock.calls.length;
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'w', bubbles: true }));
    expect(seen.mock.calls.length).toBe(before + 1); // the key listener went with the form
  });
  it('Esc in the textarea or select closes the form and never reaches a document-level bubble handler (the game would open Options)', async () => {
    const { win, doc } = await dom();
    const seen: string[] = [];
    doc.addEventListener('keydown', (e) => { seen.push((e as KeyboardEvent).key); }); // bubble phase, like the game's handler
    for (const sel of ['textarea', 'select']) {
      openForm(doc);
      const ev = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      q(doc, sel).dispatchEvent(ev);
      expect(doc.getElementById(REPORT_FORM_ROOT_ID)).toBeNull();
      expect(ev.defaultPrevented).toBe(true);
    }
    expect(seen).toEqual([]);
  });
  it('while Sending, Cancel is disabled and Esc does nothing; the reply lands in the live form; Send is back after an error and the text is refocused', async () => {
    const { win, doc } = await dom();
    let resolve!: (r: ReportResult) => void;
    openForm(doc, () => new Promise<ReportResult>((r) => { resolve = r; }));
    fillText(win, q(doc, 'textarea'), DESC);
    q<HTMLButtonElement>(doc, '.dwri-send').click();
    const cancel = q<HTMLButtonElement>(doc, '.dwri-cancel');
    expect(cancel.disabled).toBe(true);
    cancel.click();
    q(doc, 'textarea').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(doc.getElementById(REPORT_FORM_ROOT_ID)).not.toBeNull();
    resolve({ ok: false, why: 'timeout' });
    await Promise.resolve(); await Promise.resolve();
    expect(q<HTMLButtonElement>(doc, '.dwri-cancel').disabled).toBe(false);
    expect(q<HTMLButtonElement>(doc, '.dwri-send').disabled).toBe(false);
    expect(doc.activeElement).toBe(q(doc, 'textarea'));
  });
  it('a web page opened through openWebPagePanelExclusive closes the report form first', async () => {
    const { doc } = await dom();
    openForm(doc);
    openWebPagePanelExclusive(doc, doc.body, { url: 'https://m.example/x', fallbackUrl: 'https://m.example/Browse' });
    expect(doc.getElementById(REPORT_FORM_ROOT_ID)).toBeNull();
    expect(doc.getElementById(WEB_PANEL_ROOT_ID)).not.toBeNull();
  });
  it('teardown (closeReportIssueForm) closes the open form and releases its key listener; opening it closes a framed web page', async () => {
    const { win, doc } = await dom();
    openWebPagePanel(doc, doc.body, { url: 'https://m.example/x', fallbackUrl: 'https://m.example/Browse' });
    openForm(doc);
    expect(doc.getElementById(WEB_PANEL_ROOT_ID)).toBeNull();
    closeReportIssueForm();
    expect(doc.getElementById(REPORT_FORM_ROOT_ID)).toBeNull();
    const seen = vi.fn();
    doc.body.addEventListener('keydown', seen);
    doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'w', bubbles: true }));
    expect(seen).toHaveBeenCalledTimes(1);
    closeReportIssueForm(); // nothing open: harmless
  });
});
