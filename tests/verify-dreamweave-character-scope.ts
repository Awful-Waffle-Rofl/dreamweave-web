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

  const entered = (name: string) => {
    const life = new SessionLifecycle();
    const names: string[] = [];
    life.onCharacter = (n) => names.push(n);
    life.noteEnterWorldRequested(0x50000001, name);
    return { life, names };
  };

  it('takes the "+" the world gives a staff character that was entered straight after creation, once', () => {
    const { life, names } = entered('Created');
    life.noteEnterWorldRequested(0x50000001); // a retry of the same enter names nobody
    life.noteOwnName('+Created');
    life.noteOwnName('+Created');
    expect(names).toEqual(['Created', '+Created']);
  });

  it.each([
    ['a player, whose world name is the same', 'Picked', 'Picked'],
    ['a cloaked staff character, listed with the "+" the world leaves out', '+Staff', 'Staff'],
    ['another character\'s name', 'Picked', '+Other'],
    ['a longer name', 'Picked', '+Pickedtoo'],
    ['no name to begin with', '', '+'],
  ])('keeps the scope for %s', (_what, asked, own) => {
    const { life, names } = entered(asked);
    life.noteOwnName(own);
    expect(names).toEqual([asked]);
  });
});
