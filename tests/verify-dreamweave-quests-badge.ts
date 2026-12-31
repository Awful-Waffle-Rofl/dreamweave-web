/** DreamWeave: the gold count of waiting stamp rewards on the Quests HUD icon. */
import { beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { buildHudIcons, setQuestsIconBadge, setWindowIconVisible } from '../packages/renderer/src/dreamweave/reportissue/ReportIssueForm.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
let win: any;
let doc: Document;
beforeEach(async () => { win = await loadDomWindow(); doc = win.document; });

function questsIcon(clicks: string[] = []): HTMLElement {
  return buildHudIcons(doc, { marketOrigin: '', openMarketPage: () => {}, openReport: () => {}, openQuests: () => clicks.push('quests') }).at(-1)!;
}
const pill = (icon: HTMLElement): HTMLElement | null => icon.querySelector('.dwap-badge');

describe('Quests icon badge', () => {
  it('shows the number at the top right corner, above the icon face, without taking the pointer or the row space', () => {
    const icon = questsIcon();
    setQuestsIconBadge(icon, 4);
    const p = pill(icon)!;
    expect(p.textContent).toBe('4');
    expect(p.style.position).toBe('absolute');
    expect([p.style.top, p.style.right, p.style.height]).toEqual(['-8px', '-8px', '18px']);
    expect(Number(p.style.zIndex)).toBeGreaterThan(2); // the face is 1, the art 2 (AutoPlayHud's .dwap-icon)
    expect(p.style.pointerEvents).toBe('none');
    expect(icon.style.overflow).toBe('visible'); // .dwap-icon clips its children otherwise
  });
  it('the tooltip and the accessible name say what waits', () => {
    const icon = questsIcon();
    setQuestsIconBadge(icon, 2);
    expect(icon.title).toBe('Quests (Ctrl+K)\n2 rewards waiting at Watari Jun');
    expect(icon.getAttribute('aria-label')).toBe('Quests (Ctrl+K)\n2 rewards waiting at Watari Jun');
    setQuestsIconBadge(icon, 1);
    expect(icon.title).toBe('Quests (Ctrl+K)\n1 reward waiting at Watari Jun');
    expect(icon.querySelectorAll('.dwap-badge')).toHaveLength(1);
    expect(pill(icon)!.textContent).toBe('1');
  });
  it('at 0 there is no pill and the icon is as built', () => {
    const icon = questsIcon();
    setQuestsIconBadge(icon, 3);
    setQuestsIconBadge(icon, 0);
    expect(pill(icon)).toBeNull();
    expect(icon.title).toBe('Quests (Ctrl+K)');
    expect(icon.getAttribute('aria-label')).toBe('Quests');
    expect(icon.style.overflow).toBe('');
  });
  it('set while the icon is hidden, it is there when the icon appears, and the click still opens Quests', () => {
    const clicks: string[] = [];
    const icon = questsIcon(clicks);
    setQuestsIconBadge(icon, 2);
    expect(icon.hidden).toBe(true);
    setWindowIconVisible(icon, true);
    expect(pill(icon)!.textContent).toBe('2');
    pill(icon)!.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    expect(clicks).toEqual(['quests']);
  });
});
