/**
 * DreamWeave Character Information "Quest Stamps" section: the DOM. `mountStampsSection` builds a collapsible
 * block that GameUI appends under the augmentation list, and redraws it whenever the quest tracker store changes.
 * Nothing is shown (the element stays empty and hidden) while the server has sent no Stamps message.
 */
import type { StampsState } from '../../quests/questTracker.js';
import {
  STAMPS_COLORS as C, STAMPS_DISABLED_TEXT, STAMPS_FOOTER, buildStampsView, type StampsView,
} from './stampsModel.js';

export interface StampsSectionDeps {
  doc: Document;
  /** The latest Stamps state, or null when the server never sent one (an older server). */
  stamps: () => StampsState | null;
  /** Registers a change listener; returns the remover (QuestTrackerStore.subscribe). */
  subscribe: (fn: () => void) => () => void;
  width: number;
}

export interface StampsSectionHandle { el: HTMLElement; refresh(): void; dispose(): void }

let open = true; // the fold state survives the panel being closed and reopened

export function mountStampsSection(deps: StampsSectionDeps): StampsSectionHandle {
  const { doc } = deps;
  const root = doc.createElement('div');
  root.dataset.charInfoStamps = '1';
  Object.assign(root.style, { width: `${deps.width}px`, boxSizing: 'border-box', paddingBottom: '8px', fontFamily: 'Inter, sans-serif', fontSize: '13px' });
  let disposed = false;
  let drawn: StampsState | null | undefined; // what the last redraw showed; undefined before the first
  let drawnOpen = open;

  const div = (css: Partial<CSSStyleDeclaration>, text?: string): HTMLElement => {
    const d = doc.createElement('div');
    Object.assign(d.style, css);
    if (text !== undefined) d.textContent = text;
    return d;
  };

  const body = (v: StampsView): HTMLElement => {
    const box = div({ background: C.bg, border: `1px solid ${C.border}`, borderTop: '0', padding: '6px 8px', color: C.text });
    box.dataset.stampsBody = '1';
    if (!v.enabled) {
      const d = div({ color: C.muted }, STAMPS_DISABLED_TEXT);
      d.dataset.stampsDisabled = '1';
      box.appendChild(d);
      return box;
    }
    const stat = (k: string, val: string, attr: string): void => {
      const r = div({ display: 'flex', justifyContent: 'space-between' });
      r.dataset.stampsStat = attr;
      r.appendChild(div({}, k));
      r.appendChild(div({ color: C.title }, val));
      box.appendChild(r);
    };
    stat('Account total', v.accountTotal, 'account');
    stat('This character', v.own, 'own');
    if (v.bestNote) {
      const n = div({ color: C.muted, fontSize: '12px' }, v.bestNote);
      n.dataset.stampsBest = '1';
      box.appendChild(n);
    }
    const sep = (): void => { box.appendChild(div({ borderTop: `1px solid ${C.divider}`, margin: '6px 0' })); };
    sep();
    if (v.next) {
      const t = div({ color: C.title }, v.next.title);
      t.dataset.stampsNext = '1';
      box.appendChild(t);
      const track = div({ height: '4px', background: C.divider, margin: '4px 0', borderRadius: '2px', overflow: 'hidden' });
      const fill = div({ height: '100%', width: `${Math.round(v.next.fraction * 100)}%`, background: C.gold });
      fill.dataset.stampsBar = String(Math.round(v.next.fraction * 100));
      track.appendChild(fill);
      box.appendChild(track);
      const rw = div({}, `Reward: ${v.next.reward}`);
      rw.dataset.stampsReward = '1';
      box.appendChild(rw);
    } else if (v.allReached) {
      const a = div({ color: C.green }, 'All milestones reached');
      a.dataset.stampsAll = '1';
      box.appendChild(a);
    }
    if (v.rewards.length > 0) {
      sep();
      box.appendChild(div({ color: C.title }, 'Rewards received'));
      for (const line of v.rewards) {
        const l = div({}, line);
        l.dataset.stampsRewardLine = '1';
        box.appendChild(l);
      }
    }
    if (v.waitingText) {
      const w = div({ color: C.gold, marginTop: '6px' }, v.waitingText);
      w.dataset.stampsWaiting = '1';
      box.appendChild(w);
    }
    if (v.ladder.length > 0) {
      sep();
      const list = div({ maxHeight: '120px', overflowY: 'auto' });
      list.dataset.stampsLadder = '1';
      for (const r of v.ladder) {
        const row = div({ display: 'flex', alignItems: 'center', gap: '6px', minHeight: '18px' });
        row.dataset.stampsRung = r.state;
        const dot = doc.createElement('span');
        Object.assign(dot.style, {
          width: '7px', height: '7px', borderRadius: '50%', flex: 'none', boxSizing: 'border-box',
          background: r.state === 'received' ? C.green : r.state === 'next' ? C.gold : 'transparent',
          border: r.state === 'later' ? `1px solid ${C.muted}` : '0',
        });
        row.appendChild(dot);
        row.appendChild(div({ flex: 'none', minWidth: '38px', color: C.title }, r.threshold));
        row.appendChild(div({ flex: '1', minWidth: '0', color: r.state === 'later' ? C.muted : C.text }, r.label));
        row.appendChild(div({ flex: 'none', color: r.state === 'received' ? C.green : C.gold, fontSize: '12px' }, r.tag));
        list.appendChild(row);
      }
      box.appendChild(list);
    }
    box.appendChild(div({ color: C.muted, fontSize: '12px', marginTop: '6px' }, STAMPS_FOOTER));
    return box;
  };

  const render = (force = true): void => {
    if (disposed) return;
    const s = deps.stamps();
    if (!force && s === drawn && open === drawnOpen) return; // a tracker or log message: keep the ladder's scroll and any selection
    drawn = s; drawnOpen = open;
    root.textContent = '';
    root.style.display = s ? 'block' : 'none';
    if (!s) return;
    const head = doc.createElement('button');
    head.type = 'button';
    head.dataset.stampsHead = '1';
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
    Object.assign(head.style, {
      boxSizing: 'border-box', width: '100%', display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px',
      padding: '4px 8px', background: C.bg, border: `1px solid ${C.border}`, color: C.title, font: 'inherit',
      textAlign: 'left', cursor: 'pointer', pointerEvents: 'auto',
    });
    head.appendChild(div({ flex: 'none', color: C.muted, fontSize: '10px' }, open ? '▼' : '▶'));
    head.appendChild(div({ flex: '1' }, 'Quest Stamps'));
    head.addEventListener('click', () => { open = !open; render(); });
    root.appendChild(head);
    if (open) root.appendChild(body(buildStampsView(s)));
  };
  render();
  const off = deps.subscribe(() => render(false));
  return { el: root, refresh: () => render(true), dispose: () => { disposed = true; off(); } };
}
