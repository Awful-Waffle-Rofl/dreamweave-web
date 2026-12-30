/** tools/lib/game-session.ts `driveDoor`: no error that leaves it carries the account's password, whoever catches and prints it. */
import { describe, expect, it } from 'vitest';
import { driveDoor } from '../tools/lib/game-session.ts';

describe('driveDoor and the password', () => {
  /** Built from pieces: it has a quote and a backslash, so its JSON spelling differs. */
  const typed = ['fixture', '"pw"', '\\', 'one'].join(' ');
  const options = { account: 'lab', password: typed, character: 'Bench', selectDwellMs: 0, log: () => undefined };
  /** A door showing its sign-in form, whose password field fails the way a browser driver reports it: with the typed value in the call log. */
  const failing = (logged: string) => ({
    evaluate: async () => ({ cards: [], startForm: true, errorMsg: '', playEnabled: false }),
    fill: async (_selector: string, value: string) => {
      if (value === typed) throw new Error(`page.fill: Timeout 30000ms exceeded.\nCall log:\n  - fill(${logged})`);
    },
    click: async () => undefined,
    waitForTimeout: async () => undefined,
  });
  for (const [how, logged] of [['as typed', typed], ['inside quotes', JSON.stringify(typed)]] as const) {
    it(`masks it ${how}, in the message and the stack`, async () => {
      const err = await driveDoor(failing(logged) as never, options).then(() => null, (e: unknown) => e as Error);
      expect(err!.message).toContain('page.fill: Timeout');
      expect(err!.message).toContain('***');
      for (const text of [err!.message, String(err!.stack)]) {
        expect(text).not.toContain(typed);
        expect(text).not.toContain(JSON.stringify(typed).slice(1, -1));
      }
    });
  }
});
