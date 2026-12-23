// @vitest-environment happy-dom
/** The "Connect Rynth" Settings row over a stand-in connector. */
import { describe, expect, it } from 'vitest';
import type { RynthConnector, RynthStatus } from '../packages/renderer/src/dreamweave/rynthlink/connector.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';
import { addRynthLinkRow } from '../packages/renderer/src/dreamweave/rynthlink/settingsRow.js';

function fake(enabled = false) {
  let on = enabled;
  let status: RynthStatus = { kind: 'off', text: 'Not connected.' };
  const listeners = new Set<() => void>();
  const sets: boolean[] = [];
  const connector: RynthConnector = {
    get enabled() { return on; },
    setEnabled(next) { on = next; sets.push(next); this.change({ kind: next ? 'waiting' : 'off', text: next ? 'w' : 'Not connected.' }); },
    status: () => status,
    onChange(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    serverAllows: true,
    light: () => 'dull',
    shortStatus: () => null,
    refusal: () => null,
    canLook: false,
    lookAgain: () => {},
    serverPolicy: () => {},
    bindPolicy: () => {},
    bindChat: () => {},
    chatLogBuilt: () => {},
    line: (write) => write(),
    change(next: RynthStatus) { status = next; for (const fn of [...listeners]) fn(); },
  } as RynthConnector & { change(next: RynthStatus): void };
  return { connector, listeners, sets, change: (s: RynthStatus) => (connector as unknown as { change(n: RynthStatus): void }).change(s) };
}

function build(f: ReturnType<typeof fake>) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  addRynthLinkRow(host, f.connector);
  return {
    host,
    box: host.querySelector('input[type="checkbox"]') as HTMLInputElement,
    status: host.querySelector('[role="status"]') as HTMLElement,
  };
}

describe('the Connect Rynth row', () => {
  it('shows the label, the hint and the status, announced politely', () => {
    const row = build(fake(true));
    expect(row.host.querySelector('label')?.textContent).toBe('Connect Rynth');
    expect(row.host.textContent).toContain(RYNTH_COPY.rowHint);
    expect(row.box.checked).toBe(true);
    expect(row.status.textContent).toBe('Not connected.');
    expect(row.status.getAttribute('aria-live')).toBe('polite');
  });

  it('gives the status and the hint a colour of their own: the panel is near black', () => {
    const row = build(fake(true));
    const hint = [...row.host.querySelectorAll('div')].find((d) => d.textContent === RYNTH_COPY.rowHint) as HTMLElement;
    for (const el of [row.status, hint]) {
      expect(el.style.color).toBe('#e5e5e5');
      expect(el.style.opacity).toBe('');
    }
  });

  it('a click turns the setting on and off', () => {
    const f = fake();
    const row = build(f);
    row.box.click();
    row.box.click();
    expect(f.sets).toEqual([true, false]);
  });

  it('follows a status change while open', () => {
    const f = fake();
    const row = build(f);
    f.change({ kind: 'problem', text: 'gone' });
    expect(row.status.textContent).toBe('gone');
  });

  it('leaves no listener behind when the panel is rebuilt', () => {
    const f = fake();
    const first = build(f);
    first.host.remove();
    build(f);
    expect(f.listeners.size).toBe(1);
  });

  it('drops its listener at the next change once the panel is gone', () => {
    const f = fake();
    build(f).host.remove();
    f.change({ kind: 'connected', text: 'Connected.' });
    expect(f.listeners.size).toBe(0);
  });
});
