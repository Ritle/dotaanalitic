import assert from 'node:assert/strict';
import test from 'node:test';
import {bindOpening, evidenceStatus} from '../../tools/research/audit-blast-slam-v-opening-evidence.mjs';

const target={meetingId:'31',seriesId:'41',mapIds:['52','51']};
const schedule={rows:[{id:31,stage:3,status:'finished',format:3,forfeit:false,
  games:[{position:1,status:'finished',beginAt:'2025-11-30T12:06:00Z'}]}]};
const iso='2025-11-30T12:00:00.000Z', first=Date.parse(iso)/1000;
const archive={fixtures:{data:[{id:31,stageId:3,status:'finished',bestOf:3,forfeit:false,firstStart:'2025-11-30T12:06:01Z'}]},
  valve:{data:{nodes:[{series:'41',maps:['51','52']}],series:[{id:'41',maps:['52','51']}]}},
  maps:{data:[{match_id:'51',series_id:'41',start_time:first,radiant_team_id:'21',dire_team_id:'22'},
    {match_id:'52',series_id:'41',start_time:first+3600,radiant_team_id:'22',dire_team_id:'21'}]}};
const index={rows:archive.maps.data.map(x=>({match_id:x.match_id,series_id:x.series_id,start_time:x.start_time,leagueid:'17420'}))};
const empty={localOpeningMapPresent:false,localNumericOpeningSlots:0,localOpeningReceiptCount:0,
  earlierSavedMeetingSelections:0,earlierDatedTeamMembers:[0,0],earlierRosterBindings:[0,0]};

test('uses the first native map clock, not the later provider display time or candidate array order', ()=>{
  const r=bindOpening(target,schedule,archive,index);
  assert.equal(r.cutoff,iso);
  assert.equal(r.openingMapId,'51');
  assert.equal(r.pandaObservedFirstGameAt,'2025-11-30T12:06:00Z');
  assert.deepEqual(r.teamIds,['21','22']);
});

test('rejects a partial node, a contradictory native clock and a changed organization', ()=>{
  const a=structuredClone(archive);
  a.valve.data.nodes[0].maps=['51'];
  assert.throws(()=>bindOpening(target,schedule,a,index),/node map set/);
  const b=structuredClone(index);
  b.rows[0].start_time++;
  assert.throws(()=>bindOpening(target,schedule,archive,b),/native start differs/);
  const c=structuredClone(archive);
  c.maps.data[1].dire_team_id='23';
  assert.throws(()=>bindOpening(target,schedule,c,index),/opponents change/);
});

test('no saved lineup keeps player history unknown, not zero', ()=>{
  const r=evidenceStatus([empty,empty]);
  assert.equal(r.openingEvidence,'not_found_in_checked_sources');
  assert.equal(r.earlierLineupEvidence,'not_found_in_checked_sources');
  assert.equal(r.historyPerPlayer,null);
});

test('a later opening map or many dated team members never prove a pre-start lineup', ()=>{
  const r=evidenceStatus([{...empty,localOpeningMapPresent:true,localNumericOpeningSlots:10},
    {...empty,earlierDatedTeamMembers:[5,5]}]);
  assert.equal(r.openingEvidence,'unreviewed_local_metadata');
  assert.equal(r.earlierLineupEvidence,'unreviewed_earlier_metadata');
  assert.equal(r.confirmedKnownBeforeStart,false);
  assert.equal(r.verifiedOpeningLineup,false);
  assert.equal(r.historyPerPlayer,null);
});

test('rejects malformed or negative evidence counts', ()=>{
  assert.throws(()=>evidenceStatus([{...empty,earlierRosterBindings:[0,-1]}]));
  assert.throws(()=>evidenceStatus([{...empty,localNumericOpeningSlots:'0'}]));
});
