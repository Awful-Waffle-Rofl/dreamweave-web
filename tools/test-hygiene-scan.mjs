#!/usr/bin/env node
/**
 * Pre-push / local run of the source-grep ratchet (the same logic
 * tests/verify-test-suite-hygiene.ts runs in CI, via tools/lib/source-grep-detector.mjs).
 * Exit 1 when a tests/*.ts file source-greps packages/ and is not in the
 * grandfathered baseline, or when a baseline entry went stale; 0 otherwise.
 */
import {
  currentOffenders, readBaseline, freshOffenders, staleBaselineEntries, freshMessage, staleMessage,
} from './lib/source-grep-detector.mjs';

const offenders = currentOffenders();
const baseline = readBaseline();
const fresh = freshOffenders(offenders, baseline);
const stale = staleBaselineEntries(offenders, baseline);

if (fresh.length > 0) console.error('BLOCKED: new source-grep test(s).\n' + freshMessage(fresh));
if (stale.length > 0) console.error('BLOCKED: stale source-grep baseline entries.\n' + staleMessage(stale));
process.exit(fresh.length > 0 || stale.length > 0 ? 1 : 0);
