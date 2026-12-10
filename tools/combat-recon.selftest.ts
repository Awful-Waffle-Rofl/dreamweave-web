/**
 * Self-test for tools/combat-recon.ts: every page-side script it injects must at least parse (they are template strings, so tsc cannot see a syntax error in them).
 * Usage: npx tsx tools/combat-recon.selftest.ts   (exit 1 on a failed check)
 */
import { Script } from 'node:vm';
import { pageScripts } from './combat-recon.ts';

let fail = 0;
const scripts = pageScripts();
if (Object.keys(scripts).length < 5) { fail++; console.error(`FAIL expected at least 5 page scripts, got ${Object.keys(scripts).length}`); }
for (const [name, src] of Object.entries(scripts)) {
  try { new Script(src, { filename: `page-${name}.js` }); console.log(`ok   ${name} parses (${src.length} chars)`); }
  catch (e) { fail++; console.error(`FAIL ${name}: ${(e as Error).message}`); }
}
process.exit(fail ? 1 : 0);
