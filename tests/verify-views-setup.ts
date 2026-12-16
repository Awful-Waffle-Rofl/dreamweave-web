/** The live views tool's self-sufficient wield setup (tools/lib/views-setup.ts): found in a side pack, created when absent, loud SETUP failure otherwise. */
import { describe, expect, it } from 'vitest';
import { SetupError, ensureCaster, ensureHeld, otherMainHandSlots, type SetupState } from '../tools/lib/views-setup.js';

const MELEE = 0x00100000;
const NAME = 'Lugian Hammer';
const hammer = (container: number) => ({ id: 0x80000001, name: NAME, wcid: 31764, container });

/** A fake page. `wieldOk` makes wieldByName move the carried copy to the main hand; `ciOk` makes `@ci` add a copy to the inventory. */
function fakePage(start: SetupState | null, opts: { wieldOk?: boolean; ciOk?: boolean } = {}) {
  let cur = start ? structuredClone(start) : null;
  const log: string[] = [];
  return {
    log,
    async evaluate(js: string): Promise<unknown> {
      if (js.includes('sendChat')) {
        log.push(js);
        if (js.includes('@ci') && opts.ciOk && cur) cur.inventory.push(hammer(0x50000001));
        return undefined;
      }
      if (js.includes('wieldByName')) {
        log.push('wield');
        const it = cur?.inventory.find((i) => i.name === NAME);
        if (!it || !opts.wieldOk || !cur) return false;
        cur.inventory = cur.inventory.filter((i) => i !== it);
        cur.worn.push({ name: NAME, slot: MELEE });
        return true;
      }
      log.push('read');
      return cur;
    },
    async waitForTimeout(_ms: number): Promise<void> { /* instant */ },
  };
}

describe('ensureHeld', () => {
  it('does nothing when the item is already in the main hand', async () => {
    const page = fakePage({ inventory: [], worn: [{ name: NAME, slot: MELEE }] });
    const r = await ensureHeld(page, '31764', NAME);
    expect(r.how).toBe('already-held');
    expect(page.log.filter((l) => l !== 'read')).toEqual([]);
  });

  it('wields a copy that sits in a side pack, without creating one', async () => {
    const page = fakePage({ inventory: [hammer(0x50000009)], worn: [] }, { wieldOk: true });
    const r = await ensureHeld(page, '31764', NAME);
    expect(r.how).toBe('wielded-from-inventory');
    expect(page.log.some((l) => l.includes('@ci'))).toBe(false);
    expect(r.wieldCalls).toEqual([true]);
  });

  it('creates the item with @ci when it is absent, then wields it', async () => {
    const page = fakePage({ inventory: [], worn: [] }, { wieldOk: true, ciOk: true });
    const r = await ensureHeld(page, '31764', NAME);
    expect(r.how).toBe('created-and-wielded');
    expect(page.log.filter((l) => l.includes('@ci'))).toHaveLength(1);
    expect(page.log.indexOf('wield')).toBeGreaterThan(page.log.findIndex((l) => l.includes('@ci')));
  });

  it('fails loudly with a SETUP message when @ci puts nothing in the inventory', async () => {
    const page = fakePage({ inventory: [], worn: [] }, { ciOk: false });
    const err = await ensureHeld(page, '31764', NAME, { settleMs: 1000, waitMs: 1000 }).catch((e) => e);
    expect(err).toBeInstanceOf(SetupError);
    expect(String(err.message)).toMatch(/^SETUP: .*not in the inventory/);
  });

  it('fails loudly with a SETUP message when the wield never lands, after one retry', async () => {
    const page = fakePage({ inventory: [hammer(0x50000009)], worn: [] }, { wieldOk: false });
    const err = await ensureHeld(page, '31764', NAME, { settleMs: 1000, waitMs: 1000 }).catch((e) => e);
    expect(err).toBeInstanceOf(SetupError);
    expect(String(err.message)).toMatch(/^SETUP: .*2 wields/);
    expect(page.log.filter((l) => l === 'wield')).toHaveLength(2);
  });
});

describe('ensureCaster', () => {
  const HELD = 0x01000000;
  const WAND = 'Wand';
  const wand = (container: number) => ({ id: 0x80005816, name: WAND, wcid: 2472, container });
  /** A fake page that moves items like the client: unwield(slot) puts the worn item of that slot in the pack, wieldByName puts the named carried item in the Held slot. */
  function casterPage(start: SetupState) {
    const cur: SetupState = structuredClone(start);
    const log: string[] = [];
    return {
      log,
      async evaluate(js: string): Promise<unknown> {
        const un = /acDebug\.unwield\((\d+)\)/.exec(js);
        if (un) {
          log.push(`unwield ${Number(un[1]).toString(16)}`);
          const w = cur.worn.find((x) => x.slot === Number(un[1]));
          if (w) { cur.worn = cur.worn.filter((x) => x !== w); cur.inventory.push({ id: 7, name: w.name, wcid: 1, container: 0x50000001 }); }
          return undefined;
        }
        if (js.includes('wieldByName')) {
          log.push('wield');
          const it = cur.inventory.find((i) => i.name === WAND);
          if (!it) return false;
          cur.inventory = cur.inventory.filter((i) => i !== it);
          cur.worn.push({ name: WAND, slot: HELD });
          return true;
        }
        if (js.includes('sendChat')) { log.push('create'); cur.inventory.push(wand(0x50000001)); return undefined; }
        log.push('read');
        return cur;
      },
      async waitForTimeout(_ms: number): Promise<void> { /* instant */ },
    };
  }

  it('names the worn main-hand items that are not the caster, and only those', () => {
    const s: SetupState = { inventory: [], worn: [{ name: 'Lugian Hammer', slot: 0x00100000 }, { name: WAND, slot: HELD }, { name: 'Leather Vest', slot: 0x200 }] };
    expect(otherMainHandSlots(s, WAND)).toEqual([0x00100000]);
    expect(otherMainHandSlots(s, 'Lugian Hammer')).toEqual([HELD]);
    expect(otherMainHandSlots(null, WAND)).toEqual([]);
  });

  it('takes a melee weapon off BEFORE it wields the wand (magic mode is refused beside one)', async () => {
    const page = casterPage({ inventory: [wand(0x50000001)], worn: [{ name: 'Lugian Hammer', slot: 0x00100000 }, { name: 'Leather Vest', slot: 0x200 }] });
    const r = await ensureCaster(page, '2472', WAND);
    expect(r.how).toBe('wielded-from-inventory');
    expect(page.log.filter((l) => l.startsWith('unwield'))).toEqual(['unwield 100000']);
    expect(page.log.indexOf('wield')).toBeGreaterThan(page.log.indexOf('unwield 100000'));
  });

  it('touches nothing when the wand is already the only main-hand item', async () => {
    const page = casterPage({ inventory: [], worn: [{ name: WAND, slot: HELD }] });
    const r = await ensureCaster(page, '2472', WAND);
    expect(r.how).toBe('already-held');
    expect(page.log.some((l) => l.startsWith('unwield') || l === 'wield' || l === 'create')).toBe(false);
  });

  it('creates the wand when the character carries none, after clearing the hand', async () => {
    const page = casterPage({ inventory: [], worn: [{ name: 'Lugian Hammer', slot: 0x00100000 }] });
    const r = await ensureCaster(page, '2472', WAND);
    expect(r.how).toBe('created-and-wielded');
    expect(page.log.indexOf('unwield 100000')).toBeLessThan(page.log.indexOf('create'));
  });
});
