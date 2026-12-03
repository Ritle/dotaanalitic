import assert from 'node:assert/strict';
import {runCycle} from './dl30-shadow-cycle.mjs';

const [page,bundle,...extra]=process.argv.slice(2);
assert(page && extra.length===0,'Usage: run-dl30-shadow-cycle.mjs latest|SAVED_PAGE [REFERENCE_BUNDLE_SHA256]');
console.log(JSON.stringify(await runCycle(page,bundle,process.env.RESEARCH_DATABASE_URL)));
