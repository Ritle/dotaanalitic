import assert from 'node:assert/strict';
import test from 'node:test';
import {screenFutureBo3} from './bo3-future-window-screen.mjs';

const fixture={fixtureId:'42',edition:'10',stage:'20',teamIds:['5','8'],bestOf:3,
  scheduledAt:'2026-12-10T12:00:00Z',sourceFetchedAt:'2026-12-10T08:00:00Z'};
const initial={...fixture,sourceFetchedAt:'2026-12-09T08:00:00Z'};
const options={checkAt:'2026-12-10T09:00:00Z',historyCutoff:'2026-12-08T15:00:00Z',
  rows:[fixture],prior:[initial],reserved:new Set(),exposedPanda:new Set(),approvedStages:new Set(['10:20'])};
const run=o=>screenFutureBo3({...options,...o});

test('a valid slot remains a candidate and team order can change',()=>{
  const [row]=run({rows:[{...fixture,teamIds:['8','5']}]});
  assert.equal(row.status,'candidate_pending_independence_and_registration');
  assert.deepEqual(row.reasons,[]);
});

test('an earlier published deadline cannot be moved later',()=>{
  const [row]=run({prior:[{...initial,scheduledAt:options.checkAt}]});
  assert.equal(row.deadline,'2026-12-10T09:00:00.000Z');
  assert.deepEqual(row.reasons,['prestart_deadline_elapsed']);
});

test('an earlier revised start also closes the slot',()=>{
  assert.deepEqual(run({rows:[{...fixture,scheduledAt:options.checkAt}]})[0].reasons,['prestart_deadline_elapsed']);
});

test('reserved and exposed IDs stay excluded independently',()=>{
  assert.deepEqual(run({reserved:new Set(['42']),exposedPanda:new Set(['42'])})[0].reasons,
    ['already_reserved','previous_result_exposure']);
});

test('a new or changed context needs independent review',()=>{
  assert.deepEqual(run({prior:[],approvedStages:new Set()})[0].reasons,['stage_not_approved','first_schedule_not_pinned']);
  assert.deepEqual(run({rows:[{...fixture,teamIds:['5','9']}]})[0].reasons,['fixture_context_changed']);
});

test('BO5, duplicate records and an unresolved pair are blocked',()=>{
  assert(run({rows:[fixture,fixture]}).every(r=>r.reasons.includes('duplicate_calendar_fixture')));
  assert(run({rows:[{...fixture,bestOf:5,teamIds:[]} ]})[0].reasons.includes('teams_unresolved'));
  assert(run({rows:[{...fixture,bestOf:5}]})[0].reasons.includes('not_bo3'));
});

test('history and calendar must already exist at the check',()=>{
  assert.throws(()=>run({historyCutoff:options.checkAt}),/history_not_frozen_before_check/);
  assert.throws(()=>run({rows:[{...fixture,sourceFetchedAt:'2026-12-10T10:00:00Z'}]}),/calendar_observed_after_check/);
});
