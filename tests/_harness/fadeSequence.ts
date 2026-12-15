/**
 * The scripted sequence of "an ObjDesc arrives while a script's fade is in flight" (C1b-3f-5, review of #688 F2). It has no import of the object manager: the caller gives it an `env`
 * of the writers and the snapshot, so the SAME call order runs on the three-era code (the golden generator, at the sha tests/fixtures/state-sequence-fade-golden.json names) and on the
 * current code (tests/verify-translucency-applied.ts, which compares step by step).
 *
 * What it asks: the appearance change re-applies the LIVE translucency the object carries (a script's fade, clamped to the server's floor), not the server's own value. The older
 * golden's steps always set the server translucency right before each rebuild, so live == server there and the difference was invisible.
 */
export interface FadeEnv<S> {
  setServerTranslucency(t: number): void;
  setObjectTranslucency(t: number): void;
  setPartTranslucency(part: number, t: number): void;
  setPartMaterial(kind: 'luminous' | 'diffuse', part: number, v: number): void;
  /** An ObjDesc change (updateAppearance), then whatever the host did after it. */
  rebuild(): void;
  snap(step: string): S;
}

export function runFadeSequence<S>(env: FadeEnv<S>): S[] {
  const out: S[] = [];
  const mark = (step: string): void => { out.push(env.snap(step)); };
  mark('created');

  // a script fades the object to 0.7 over the server's 0.4, writes two parts, and an ObjDesc arrives
  env.setServerTranslucency(0.4); mark('server 0.4');
  env.setObjectTranslucency(0.7); mark('fade 0.7');
  env.setPartTranslucency(2, 0.6); env.setPartMaterial('luminous', 3, 0.9); mark('part writes in flight');
  env.rebuild(); mark('rebuild with the fade at 0.7 over server 0.4');

  // a fade that ends below the floor is clamped to it (0.4), and an ObjDesc keeps that
  env.setObjectTranslucency(0.1); mark('fade 0.1 clamps to the floor');
  env.rebuild(); mark('rebuild with the live value on the floor');

  // the server's translucency 0 and a fade at 0.5, with a script-hidden part: the rebuild writes 0.5 on every part and the hide is gone with it
  env.setServerTranslucency(0); mark('server 0');
  env.setObjectTranslucency(0.5); env.setPartTranslucency(1, 1); mark('fade 0.5, part 1 hidden');
  env.rebuild(); mark('rebuild with the fade at 0.5 over server 0');

  // a fade back to 0: nothing is re-applied, a script's part value stays
  env.setObjectTranslucency(0); env.setPartTranslucency(2, 0.6); mark('fade 0, part 2 0.6');
  env.rebuild(); mark('rebuild with the live value 0');
  return out;
}
