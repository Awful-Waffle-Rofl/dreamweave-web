/**
 * DreamWeave fork, RynthLink: the "Connect Rynth" Settings row, a checkbox with the live status under it, in the style
 * of ui/vectorText/textModeRow.ts. GameUI adds it only while the RynthLink switch is on.
 */
import type { RynthConnector } from './connector.js';
import { RYNTH_COPY } from './copy.js';

/** The last row built for a connector leaves when the next one is built: the panel rebuilds without telling its rows. */
const leaving = new WeakMap<RynthConnector, () => void>();

export function addRynthLinkRow(container: HTMLElement, connector: RynthConnector): HTMLElement {
  leaving.get(connector)?.();
  const doc = container.ownerDocument;
  const wrap = doc.createElement('div');
  wrap.className = 'dw-rynth-wrap';
  wrap.title = RYNTH_COPY.rowHint;
  Object.assign(wrap.style, { width: '100%', flexShrink: '0', boxSizing: 'border-box', padding: '2px 4px' });

  const label = doc.createElement('label');
  Object.assign(label.style, { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', color: '#e8c766', cursor: 'pointer' });
  const box = doc.createElement('input');
  box.type = 'checkbox';
  box.checked = connector.enabled;
  box.addEventListener('change', () => connector.setEnabled(box.checked));
  label.appendChild(box);
  label.appendChild(doc.createTextNode(RYNTH_COPY.rowLabel));
  wrap.appendChild(label);

  const status = doc.createElement('div');
  status.className = 'dw-rynth-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.textContent = connector.status().text;
  // The Options caption colour: without one the text is black on the panel.
  Object.assign(status.style, { fontSize: '12px', paddingTop: '2px', color: '#e5e5e5' });
  wrap.appendChild(status);

  const hint = doc.createElement('div');
  hint.textContent = RYNTH_COPY.rowHint;
  Object.assign(hint.style, { fontSize: '11px', paddingTop: '2px', color: '#e5e5e5' });
  wrap.appendChild(hint);

  container.appendChild(wrap);
  const leave = connector.onChange(() => {
    if (!wrap.isConnected) { leave(); return; }
    box.checked = connector.enabled;
    status.textContent = connector.status().text;
  });
  leaving.set(connector, leave);
  return wrap;
}
