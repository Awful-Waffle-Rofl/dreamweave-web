/**
 * Ctrl+click quick move (3/3): thin wiring pins on main.ts for the container queue, in the style of
 * verify-inventory-save-failed-name-sub.ts. The queue and GameUI hooks are behaviour-tested elsewhere; these pin that the
 * network handlers still feed them.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MAIN = readFileSync(resolve(__dirname, '../packages/renderer/src/main.ts'), 'utf8');

describe('main.ts feeds the quick-move queue', () => {
  it('onInventoryServerSaveFailed reports the failure with its error code', () => {
    const block = MAIN.match(/onInventoryServerSaveFailed: \(data\) => \{[\s\S]+?^\s{6}\},/m)?.[0] ?? '';
    expect(block.length).toBeGreaterThan(200);
    expect(block).toMatch(/gameUI\.quickMoveFailed\(data\.itemGuid, data\.errorType\)/);
  });
  it('onInventoryServerSaveFailed reports the failure BEFORE itemRequestAnswered settles the move', () => {
    const block = MAIN.match(/onInventoryServerSaveFailed: \(data\) => \{[\s\S]+?^\s{6}\},/m)?.[0] ?? '';
    const failed = block.indexOf('gameUI.quickMoveFailed(');
    const answered = block.indexOf('gameUI.itemRequestAnswered(');
    expect(failed).toBeGreaterThan(-1);
    expect(answered).toBeGreaterThan(-1);
    expect(failed).toBeLessThan(answered);
  });
  it('onWeenieError notes a YoureTooBusy refusal', () => {
    const block = MAIN.match(/onWeenieError: \(data\) => \{[\s\S]{0,400}/)?.[0] ?? '';
    expect(block).toMatch(/data\.errorType === 0x1d\) gameUI\.quickMoveBusy\(\)/);
  });
  it('onPlayerTeleport clears the queue', () => {
    const block = MAIN.match(/onPlayerTeleport: \(\) => \{[\s\S]+?^\s{6}\},/m)?.[0] ?? '';
    expect(block.length).toBeGreaterThan(200);
    expect(block).toMatch(/gameUI\.quickMoveReset\(\)/);
  });
  it('onCharacterLogOff clears the queue', () => {
    const block = MAIN.match(/onCharacterLogOff: \(\) => \{[\s\S]+?^\s{6}\},/m)?.[0] ?? '';
    expect(block.length).toBeGreaterThan(200);
    expect(block).toMatch(/gameUI\.quickMoveReset\(\)/);
  });
  it('the take and store callbacks report whether a request went out', () => {
    expect(MAIN).toMatch(/onTakeItem: \(itemGuid: number\) => \{\s*const before = aceActionSequence;[\s\S]{0,120}return aceActionSequence !== before;/);
    const store = MAIN.match(/onStoreItem: \(itemGuid: number, cellItemId = 0, cellIndex\?: number\) => \{[\s\S]+?^\s{4}\},/m)?.[0] ?? '';
    expect(store).toMatch(/return sent;/);
    expect(store).toMatch(/if \(!placementReady\(\)\) return false;/);
  });
});
