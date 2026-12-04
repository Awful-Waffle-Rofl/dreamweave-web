/**
 * perf-preflight - may an overnight perf run use this PC right now? Read-only: starts no server, browser or login.
 *
 *   npx tsx tools/perf-preflight.ts [--json]
 *
 * Exit 0 ok; 10 skip (reasons printed); 2 error (a check could not run, or bad arguments). Skip reasons win over errors in the exit code.
 * Windows idle time is the primary guard (the owner plays stage in Windows Chrome, which the local bridge cannot see); see lib/perf-preflight.ts.
 */
import { EXIT_PREFLIGHT_SKIP, preflight } from './lib/perf-preflight.ts';

export const EXIT_OK = 0;
export const EXIT_SKIP = EXIT_PREFLIGHT_SKIP;
export const EXIT_ERROR = 2;

async function main(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  const bad = argv.filter((a) => a !== '--json');
  if (bad.length) { console.error(`usage: perf-preflight [--json] (unknown: ${bad.join(' ')})`); return EXIT_ERROR; }
  const r = await preflight();
  if (json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(r.ok ? 'preflight: ok' : 'preflight: SKIP');
    for (const x of r.reasons) console.log(`  skip: ${x}`);
    for (const x of r.errors) console.log(`  error: ${x}`);
    console.log(`  facts: ${JSON.stringify(r.facts)}`);
  }
  return r.reasons.length ? EXIT_SKIP : r.errors.length ? EXIT_ERROR : EXIT_OK;
}

if (process.argv[1] && /perf-preflight\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(EXIT_ERROR); });
}
