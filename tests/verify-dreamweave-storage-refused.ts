/**
 * DreamWeave game files: a browser that refuses its private file storage (Firefox private windows throw SecurityError
 * from navigator.storage.getDirectory, "Security error when calling GetDirectory"; stage, 2026-12-13) gets a line
 * that says what to do, never the browser's own text. Other failures pass through unchanged.
 */
import { describe, expect, it } from 'vitest';
import { OpfsGameFileStore, STORAGE_REFUSED_TEXT } from '../packages/renderer/src/dreamweave/files/store.js';

const domErr = (name: string, message: string): Error => Object.assign(new Error(message), { name });

describe('OpfsGameFileStore.open when the browser refuses storage', () => {
  for (const name of ['SecurityError', 'NotAllowedError']) {
    it(`${name}: the player-facing line, not the browser's`, async () => {
      const err = await OpfsGameFileStore.open(async () => { throw domErr(name, 'Security error when calling GetDirectory'); }).catch((e: Error) => e);
      expect((err as Error).message).toBe(STORAGE_REFUSED_TEXT);
      expect((err as Error).message).not.toContain('GetDirectory');
    });
  }

  it('another failure keeps its own error', async () => {
    const boom = domErr('QuotaExceededError', 'disk full');
    await expect(OpfsGameFileStore.open(async () => { throw boom; })).rejects.toBe(boom);
  });

  it('a root that opens is used', async () => {
    const store = await OpfsGameFileStore.open(async () => ({ kind: 'directory' }));
    expect(store).toBeInstanceOf(OpfsGameFileStore);
  });

  it('the line is ASCII and tells the player what to do', () => {
    expect(/^[\x20-\x7E]+$/.test(STORAGE_REFUSED_TEXT)).toBe(true);
    expect(STORAGE_REFUSED_TEXT).toContain('normal window');
  });
});
