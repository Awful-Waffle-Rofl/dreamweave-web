/**
 * Sharp text, part 4: the Options row that picks how text is drawn, "Text and art: Sharp / Classic / Auto" with a
 * one-line hint (the setting also governs the dat's panel art). Three buttons in the style of the graphics tier buttons (gfx/tierButtons.ts); the lit one is the store's
 * current choice. A click stores the choice, which VectorFontRenderer picks up on its own (text redraws in place,
 * no reload). DreamWeave only: GameUI adds the row from the same guarded branch as the tier buttons.
 */
import { TEXT_MODES, TEXT_MODE_HINT, TEXT_MODE_LABELS, TEXT_MODE_ROW_LABEL, type TextMode, type TextModeStore } from './textMode.js';

function paintButton(btn: HTMLElement, lit: boolean): void {
  btn.className = 'dw-text-mode-btn' + (lit ? ' dw-text-mode-lit' : '');
  btn.setAttribute('aria-pressed', lit ? 'true' : 'false');
  Object.assign(btn.style, {
    background: lit ? '#7a1a1a' : '#2a0c0c',
    border: lit ? '1px solid #e8c766' : '1px solid #8a6d2b',
  });
}

/** Light the button of `mode` and dim the others. */
export function paintTextModeButtons(group: HTMLElement, mode: TextMode): void {
  for (const b of group.querySelectorAll('button[data-text-mode]')) {
    paintButton(b as HTMLElement, b.getAttribute('data-text-mode') === mode);
  }
}

/** Add the row to `container`; returns the button group (its `data-dw-text-modes` attribute marks it). */
export function addTextModeRow(container: HTMLElement, store: TextModeStore): HTMLElement {
  const doc = container.ownerDocument;
  const wrap = doc.createElement('div');
  wrap.className = 'dw-text-mode-wrap';
  wrap.title = TEXT_MODE_HINT;
  Object.assign(wrap.style, { width: '100%', flexShrink: '0', boxSizing: 'border-box', padding: '2px 4px' });

  const line = doc.createElement('div');
  Object.assign(line.style, { display: 'flex', alignItems: 'center', gap: '6px', width: '100%' });
  const label = doc.createElement('span');
  label.className = 'dw-text-mode-label';
  label.textContent = `${TEXT_MODE_ROW_LABEL}:`;
  Object.assign(label.style, { fontSize: '13px', color: '#e8c766', flexShrink: '0' });
  line.appendChild(label);

  const group = doc.createElement('div');
  group.className = 'dw-text-modes';
  group.setAttribute('data-dw-text-modes', '');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', TEXT_MODE_ROW_LABEL);
  Object.assign(group.style, { display: 'flex', gap: '4px', flex: '1 1 0', minWidth: '0' });
  for (const mode of TEXT_MODES) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-text-mode', mode);
    btn.textContent = TEXT_MODE_LABELS[mode];
    Object.assign(btn.style, {
      flex: '1 1 0', minWidth: '0', height: '24px', padding: '0', cursor: 'pointer',
      color: '#fff', font: 'inherit', fontSize: '13px', textAlign: 'center',
    });
    btn.addEventListener('click', () => {
      store.set(mode);
      paintTextModeButtons(group, store.get());
    });
    group.appendChild(btn);
  }
  line.appendChild(group);
  wrap.appendChild(line);

  const hint = doc.createElement('div');
  hint.className = 'dw-text-mode-hint';
  hint.textContent = TEXT_MODE_HINT;
  Object.assign(hint.style, { fontSize: '11px', paddingTop: '2px', color: '#e5e5e5' });
  wrap.appendChild(hint);

  container.appendChild(wrap);
  paintTextModeButtons(group, store.get());
  return group;
}
