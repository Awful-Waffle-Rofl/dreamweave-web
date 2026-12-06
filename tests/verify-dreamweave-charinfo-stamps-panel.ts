/** DreamWeave Character Information Quest Stamps section: the DOM, driven from the server golden through the real store. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseQuestTrackerUpdate } from '../packages/renderer/src/dreamweave/quests/questTracker.js';
import { QuestTrackerStore } from '../packages/renderer/src/dreamweave/quests/questTrackerStore.js';
import { mountStampsSection } from '../packages/renderer/src/dreamweave/ui/charInfoStamps/stampsPanel.js';
import { loadDomWindow } from './_harness/dom.js';

const hex = /^stampsV2: ([0-9a-f]+)$/m.exec(readFileSync(resolve(__dirname, 'fixtures', 'dreamweave-quest-tracker-v2-golden.hex'), 'utf8'))![1];
const bytes = Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const msg = (): ReturnType<typeof parseQuestTrackerUpdate> => parseQuestTrackerUpdate(bytes);

describe('Quest Stamps section', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let win: any;
  beforeAll(async () => { win = await loadDomWindow(); });

  const mount = (store: QuestTrackerStore) => mountStampsSection({
    doc: win.document, stamps: () => store.stamps, subscribe: (fn) => store.subscribe(fn), width: 262,
  });
  const q = (el: HTMLElement, sel: string): HTMLElement | null => el.querySelector<HTMLElement>(sel);

  it('is hidden while no Stamps message has arrived, then draws it live', () => {
    const store = new QuestTrackerStore(() => 1795000000_000 - 5000);
    const h = mount(store);
    expect(h.el.style.display).toBe('none');
    expect(h.el.textContent).toBe('');
    const m = msg();
    if (!m.ok) throw new Error('golden did not parse');
    store.apply(m.msg);
    expect(h.el.style.display).toBe('block');
    expect(q(h.el, '[data-stamps-head]')?.textContent).toContain('Quest Stamps');
    expect(q(h.el, '[data-stamps-stat="account"]')?.textContent).toContain('300');
    expect(q(h.el, '[data-stamps-stat="own"]')?.textContent).toContain('120');
    expect(q(h.el, '[data-stamps-best]')).toBeNull(); // highWater 250 < account 300
    expect(q(h.el, '[data-stamps-next]')?.textContent).toBe('Next milestone: 400   150 to go');
    expect(q(h.el, '[data-stamps-bar]')?.dataset.stampsBar).toBe('0');
    expect(q(h.el, '[data-stamps-reward]')?.textContent).toBe('Reward: Mule capacity +100');
    expect(Array.from(h.el.querySelectorAll('[data-stamps-reward-line]')).map((e) => e.textContent)).toEqual(['Portal gems  1 of 2 claimed']);
    expect(q(h.el, '[data-stamps-waiting]')?.textContent).toBe('1 portal gem waiting at Deed-Counter Watari Jun');
    expect(Array.from(h.el.querySelectorAll('[data-stamps-rung]')).map((e) => (e as HTMLElement).dataset.stampsRung)).toEqual(['received', 'received', 'next']);
    expect(h.el.textContent).toContain('Same summary in chat: /quests');
    h.dispose();
  });

  it('shows only the off note when disabled, and stops updating after dispose', () => {
    const store = new QuestTrackerStore(() => 0);
    const m = msg();
    if (!m.ok || m.msg.kind !== 'stamps') throw new Error('golden did not parse');
    store.apply({ ...m.msg, stamps: { ...m.msg.stamps, enabled: false } });
    const h = mount(store);
    expect(q(h.el, '[data-stamps-disabled]')?.textContent).toBe('Quest stamp milestones are turned off on this server.');
    expect(q(h.el, '[data-stamps-stat]')).toBeNull();
    h.dispose();
    store.apply(m.msg);
    expect(q(h.el, '[data-stamps-stat]')).toBeNull();
  });

  it('a store change that leaves the stamps alone does not redraw (ladder scroll survives)', () => {
    const store = new QuestTrackerStore(() => 0);
    const m = msg();
    if (!m.ok) throw new Error('golden did not parse');
    store.apply(m.msg);
    const h = mount(store);
    const ladder = q(h.el, '[data-stamps-ladder]')!;
    ladder.scrollTop = 17;
    store.setListStalled(true); // any store change notifies listeners without touching the stamps
    expect(q(h.el, '[data-stamps-ladder]')).toBe(ladder);
    store.apply(m.msg); // a new kind 4 does redraw
    expect(q(h.el, '[data-stamps-ladder]')).not.toBe(ladder);
    h.dispose();
  });

  it('folds from the header button', () => {
    const store = new QuestTrackerStore(() => 0);
    const m = msg();
    if (!m.ok) throw new Error('golden did not parse');
    store.apply(m.msg);
    const h = mount(store);
    q(h.el, '[data-stamps-head]')!.click();
    expect(q(h.el, '[data-stamps-body]')).toBeNull();
    q(h.el, '[data-stamps-head]')!.click();
    expect(q(h.el, '[data-stamps-body]')).not.toBeNull();
    h.dispose();
  });
});
