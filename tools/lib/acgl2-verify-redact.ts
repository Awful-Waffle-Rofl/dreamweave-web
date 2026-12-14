/**
 * Redaction for everything the verify and census tools print (the repo is PUBLIC and the sim log is kept). tools/lib/game-session.ts `redactSecrets` already masks `password=` forms and the literal
 * AC_PASSWORD; the A/B tool logs in with a SECOND account, so AC_PASSWORD_2 (and the URL-encoded form) is masked as a literal here too.
 */
import { redactSecrets } from './game-session.ts';

export function redactAll(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let t = redactSecrets(text, env);
  for (const key of ['AC_PASSWORD', 'AC_PASSWORD_2']) {
    const pw = (env[key] ?? '').trim();
    if (pw.length >= 4) for (const v of new Set([pw, encodeURIComponent(pw)])) t = t.split(v).join('***');
  }
  return t;
}
