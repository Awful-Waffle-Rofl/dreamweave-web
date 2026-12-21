/**
 * verify-url-character-login.ts - `?character=<name>` on a URL login (test-only quick login).
 *
 * The parameter rides with the credentials: honoured only where URL overrides are on, and it picks which
 * character a URL login enters (matchUrlCharacter + SessionLifecycle.pickAutoEnterSlot's `named`).
 */

import { describe, it, expect } from 'vitest';
import { matchUrlCharacter, resolveUrlLogin } from '@ac/renderer/launcher/urlLogin.js';
import { SessionLifecycle } from '@ac/renderer/session/SessionLifecycle.js';

const slots = [
  { id: '1342177280', name: 'First' },
  { id: '1342177281', name: '+Admin Char' },
  { id: '1342177282', name: 'Gone', deleteTime: 3600 },
  { id: '1342177283', name: 'Plain Char' },
];

describe('resolveUrlLogin ?character=', () => {
  const Q = '?ace&bridge=ws://localhost:9090&account=a1&password=p1&character=Plain%20Char'; // privacy-scan: allow password=p1

  it('is read with URL overrides on', () => {
    expect(resolveUrlLogin(Q, true).character).toBe('Plain Char');
  });

  it('is ignored with URL overrides off (a deployed build)', () => {
    const r = resolveUrlLogin(Q, false);
    expect(r.character).toBeNull();
    expect(r.autoLogin).toBeNull();
  });

  it('is ignored without ?account= even with overrides on', () => {
    expect(resolveUrlLogin('?character=Plain%20Char', true).character).toBeNull();
  });

  it('a blank value is no request', () => {
    expect(resolveUrlLogin('?account=a1&character=%20', true).character).toBeNull();
  });
});

describe('matchUrlCharacter', () => {
  it('matches case-insensitively', () => {
    expect(matchUrlCharacter(slots, 'plain char')).toBe(slots[3]);
    expect(matchUrlCharacter(slots, '  FIRST ')).toBe(slots[0]);
  });

  it('matches an admin + slot when the query has no +', () => {
    expect(matchUrlCharacter(slots, 'admin char')).toBe(slots[1]);
  });

  it('matches a plain slot when the query has the +', () => {
    expect(matchUrlCharacter(slots, '+plain char')).toBe(slots[3]);
    expect(matchUrlCharacter(slots, '+Admin Char')).toBe(slots[1]);
  });

  it('never matches a slot pending deletion', () => {
    expect(matchUrlCharacter(slots, 'Gone')).toBeNull();
  });

  it('no match, empty or null query: null', () => {
    expect(matchUrlCharacter(slots, 'Nobody')).toBeNull();
    expect(matchUrlCharacter(slots, '')).toBeNull();
    expect(matchUrlCharacter(slots, '+')).toBeNull();
    expect(matchUrlCharacter(slots, null)).toBeNull();
  });

  it('is an exact name match, not a prefix', () => {
    expect(matchUrlCharacter(slots, 'Plain')).toBeNull();
  });
});

describe('SessionLifecycle.pickAutoEnterSlot with a named character', () => {
  it('fresh session: enters the named slot, not slot 0', () => {
    const s = new SessionLifecycle();
    expect(s.pickAutoEnterSlot(slots, true, { slot: slots[3] })).toBe(slots[3]);
  });

  it('no match: stays at character select instead of falling back to slot 0', () => {
    const s = new SessionLifecycle();
    expect(s.pickAutoEnterSlot(slots, true, { slot: null })).toBeNull();
  });

  it('no named request: unchanged (first slot)', () => {
    const s = new SessionLifecycle();
    expect(s.pickAutoEnterSlot(slots, true, null)).toBe(slots[0]);
    expect(s.pickAutoEnterSlot(slots, true)).toBe(slots[0]);
  });

  it('a deliberate logout still stays at character select', () => {
    const s = new SessionLifecycle();
    s.noteLoggedOut();
    expect(s.pickAutoEnterSlot(slots, true, { slot: slots[3] })).toBeNull();
  });

  it('reconnect after a drop: the last-entered character still wins', () => {
    const s = new SessionLifecycle();
    s.noteEnterWorldRequested(1342177280);
    s.noteWorldEntered();
    s.noteDisconnected();
    expect(s.pickAutoEnterSlot(slots, true, { slot: slots[3] })).toBe(slots[0]);
  });

  it('last-entered character set, not resuming, named points elsewhere: the last-entered slot wins', () => {
    const s = new SessionLifecycle();
    s.noteEnterWorldRequested(1342177280);
    expect(s.pickAutoEnterSlot(slots, true, { slot: slots[3] })).toBe(slots[0]);
  });

  it('?autoenter=false still wins', () => {
    const s = new SessionLifecycle();
    expect(s.pickAutoEnterSlot(slots, false, { slot: slots[3] })).toBeNull();
  });

  it('a slot pending deletion is never entered even when handed in', () => {
    const s = new SessionLifecycle();
    expect(s.pickAutoEnterSlot(slots, true, { slot: slots[2] })).toBeNull();
  });
});
