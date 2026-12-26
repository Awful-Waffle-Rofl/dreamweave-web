/**
 * What is kept per character follows the character on every way into the world: picked from the list, or entered straight
 * after creation. Both ask through SessionLifecycle.noteEnterWorldRequested.
 */
import { describe, expect, it } from 'vitest';
import { SessionLifecycle } from '../packages/renderer/src/session/SessionLifecycle.js';

describe('the character scope', () => {
  it('is named by every request to enter the world, a just created character included', () => {
    const life = new SessionLifecycle();
    const names: string[] = [];
    life.onCharacter = (name) => names.push(name);
    life.noteEnterWorldRequested(0x50000001, 'Picked'); // from the character list
    life.noteLoggedOut();
    life.noteEnterWorldRequested(0x50000002, 'Created'); // entered straight after creation
    life.noteCharacterCreated(0x50000002);
    expect(names).toEqual(['Picked', 'Created']);
  });
});
