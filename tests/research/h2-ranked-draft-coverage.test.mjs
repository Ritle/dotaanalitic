import {test} from 'node:test';
import assert from 'node:assert/strict';
import {measureRankedDraft} from '../../tools/research/measure-ranked-draft-coverage.mjs';

function inputs(){
  const picks=Array.from({length:10},(_,i)=>({accountId:String(100+i),heroId:String(10+i),teamId:i<5?'1':'2'}));
  const early='2026-11-01T00:00:00Z',draftEndedAt='2026-11-01T01:00:00Z';
  const draft={tournamentId:'21',fixtureId:'31',matchId:'41',draftEndedAt,picks};
  const players=picks.map(p=>({...p,fixtureId:'31',observationId:'test',fetchedAt:early,recordedAt:early,
    games:3,heroes:[{heroId:p.heroId,games:3,wins:1,lastPlayedAt:early}],status:'partial'}));
  return [{format:'h2-ranked-blast-pilot-v1',tournamentId:'21',fixtures:[{fixtureId:'31',
    opponents:[{providerTeamId:'1'},{providerTeamId:'2'}]}],players},draft];
}
test('coverage retains all slots including stand-ins, empty histories, unobserved picks and late receipts',()=>{
  const [p,d]=inputs();
  p.players[0].recordedAt=d.draftEndedAt;
  p.players[1].fetchedAt=d.draftEndedAt;
  p.players[2].heroes=[];
  p.players[3].heroes=[];p.players[3].games=0;
  p.players[4].accountId='91';
  p.players[5].stale=true;
  const actual=measureRankedDraft(p,d);
  assert.equal(actual.observedSlots,4);
  assert.deepEqual(actual.slots.slice(0,6).map(s=>s.status),['snapshot_too_late','snapshot_too_late','hero_not_observed',
    'empty_snapshot','outside_expected_five','no_usable_snapshot']);
  assert(actual.slots.slice(0,6).every(s=>s.games===null));
});
test('rejects wrong fixture, duplicate picks and mismatched teams',()=>{
  for(const change of [d=>d.fixtureId='32',d=>d.picks[0].heroId=d.picks[1].heroId,d=>d.picks[0].teamId='2']){
    const [p,d]=inputs();change(d);assert.throws(()=>measureRankedDraft(p,d));
  }
});
