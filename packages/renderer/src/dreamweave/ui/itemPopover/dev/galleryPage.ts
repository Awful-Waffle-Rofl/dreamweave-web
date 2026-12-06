/**
 * Dev gallery for the item popover view (dev/index.html). Builds each model through the same pipeline the tests use
 * (`tests/_harness/itemPopoverFixtures.ts`: aceAppraisal -> buildItemAppraisalText -> buildItemPopoverModel) and draws it
 * with `renderItemPopover`. Dev only: nothing imports this file.
 */
import { FIXTURES, fixtureByName, fixtureModel } from '../../../../../../../tests/_harness/itemPopoverFixtures.js';
import { WORST_CASE_LAUNCHER } from '../../../../../../../tests/_harness/itemPopoverViewFixtures.js';
import { refreshItemPopoverFade, renderItemPopover, type PopoverViewOptions } from '../popoverView.js';
import type { PopoverAdditions, PopoverModel } from '../popoverModel.js';

interface Entry { id: string; label: string; model: PopoverModel | 'loading' | 'failed'; opts: PopoverViewOptions }

const entries: Entry[] = [];
const add = (id: string, label: string, model: Entry['model'], opts: Partial<PopoverViewOptions> = {}) =>
  entries.push({ id, label, model, opts: { expanded: false, ...opts } });

const slug = (s: string) => s.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
for (const f of FIXTURES) add(slug(f.name), f.name, fixtureModel(f).model);

// The additions the wiring will join on: tag numbers and requirement status.
const extra: Partial<PopoverAdditions> = {
  tagNumbers: { 'Biting Strike': '15%', 'Crushing Blow': '3x' },
  reqStatus: { 'wield:1': 'met', 'activate:arcaneLore': 'unmet' },
};
const sword = fixtureByName('melee sword');
add('sword-additions', 'melee sword + tag numbers + requirement status', fixtureModel(sword, extra).model, { hint: 'Hold Shift for spell details' });
add('sword-expanded', 'melee sword, expanded (Shift)', fixtureModel(sword, extra).model, { expanded: true });
add('caster-expanded', 'caster, expanded (Shift)', fixtureModel(fixtureByName('caster')).model, { expanded: true });
add('armor-capped', 'armor, height capped at 380 px', fixtureModel(fixtureByName('armor with protections and buffs')).model, { maxHeight: 380 });
add('launcher-worst-case', 'worst-case launcher headline (one line at 300 px)', fixtureModel(WORST_CASE_LAUNCHER).model);
add('loading', 'loading', 'loading', { title: 'Steel Sword of Vigor' });
add('failed', 'failed (header only)', 'failed', { title: 'Steel Sword of Vigor' });
add('failed-hint', 'failed with the footer hint', 'failed', { title: 'Steel Sword of Vigor', hint: 'Right-click to examine' });

const grid = document.getElementById('grid') as HTMLElement;
// `?only=<id>` draws one entry (the screenshot script uses it); `?list` prints the ids.
const only = new URLSearchParams(location.search).get('only');
if (new URLSearchParams(location.search).has('list')) document.title = entries.map((e) => e.id).join(',');
for (const e of entries) {
  if (only && e.id !== only) continue;
  const cell = document.createElement('div');
  cell.className = 'cell';
  cell.id = `card-${e.id}`;
  const label = document.createElement('div');
  label.className = 'label';
  label.textContent = e.label;
  const card = renderItemPopover(e.model, e.opts);
  card.style.position = 'static';
  cell.append(label, card);
  grid.appendChild(cell);
  refreshItemPopoverFade(card);
}

if (only) {
  document.querySelectorAll('h1, p').forEach((n) => n.remove());
  document.body.setAttribute('data-h', String(document.body.offsetHeight));
}
