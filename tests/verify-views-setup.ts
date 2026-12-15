/** The live views tool's self-sufficient wield setup (tools/lib/views-setup.ts): found in a side pack, created when absent, loud SETUP failure otherwise. */
import { describe, expect, it } from 'vitest';
import { SetupError, ensureHeld, type SetupState } from '../tools/lib/views-setup.js';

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
