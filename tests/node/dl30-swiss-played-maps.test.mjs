import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {reconcileSwissPlayedMaps,swissFinalPageUrl} from '../../tools/research/review-dl30-swiss-played-maps.mjs';

const stageId='901',editionId='700',sourceFetchedAt='2026-12-09T01:00:00.000Z';
const firstScheduledAt='2026-12-03T11:00:00.000Z';
const at=(start,minutes)=>new Date(Date.parse(start)+minutes*60_000).toISOString();
const opponents=[11,22].map(id=>({type:'Team',opponent:{id,name:null}}));

function meeting(id,changes) {
  return {id,serie_id:700,tournament_id:901,league_id:4125,videogame:{slug:'dota-2'},name:null,
    number_of_games:3,match_type:'best_of',opponents,forfeit:false,scheduled_at:firstScheduledAt,...changes};
}

function played(id,start) {
  return meeting(id,{status:'finished',scheduled_at:start,begin_at:start,end_at:at(start,90),draw:false,
    game_advantage:null,winner_id:11,winner_type:'Team',results:[{team_id:11,score:2},{team_id:22,score:0}],
    games:[0,1].map(index=>({id:id*10+index,match_id:id,position:index+1,status:'finished',finished:true,
      forfeit:false,begin_at:at(start,index*60),end_at:at(start,index*60+30),winner:{id:11,type:'Team'},
      dota_match_id:300000+id*10+index}))});
}

function run(rows,scheduledIds=rows.map(row=>row.id)) {
  const receiptSha256=sha('synthetic Swiss receipt');
  const scope={status:'swiss_schedule_archive_reviewed',receiptSha256,pandaScoreEditionId:editionId,
    stages:[{id:stageId,round:2}],observedAt:'2026-12-09T02:00:00.000Z',
    window:{fromInclusive:'2026-12-01T00:00:00.000Z',untilExclusive:'2026-12-09T00:00:00.000Z'},
    firstSeriesStartLowerBound:'2026-12-02T00:00:00.000Z',matches:scheduledIds.map(id=>({matchId:String(id),
      round:2,roundConflict:false,observations:[{stageId,scheduledAt:firstScheduledAt,teamIds:['11','22']}]}))};
  const bytes=Buffer.from(JSON.stringify(rows));
  const bodySha256=sha(bytes);
  const manifest={format:'dl30-swiss-final-pages-v1',receiptSha256,pages:[{stageId,bodySha256,
    url:swissFinalPageUrl(stageId,1).href,httpStatus:200,page:1,perPage:100,total:rows.length,hasNext:false,
    fetchedAt:sourceFetchedAt}]};
  return reconcileSwissPlayedMaps(scope,manifest,async digest=>{
    assert.equal(digest,bodySha256);
    return bytes;
  });
}

test('counts a rescheduled BO3 once inside the window and separates pending and no-map meetings',async()=>{
  const movedStart='2026-12-04T11:00:00.000Z';
  const report=await run([
    played(41,movedStart),
    meeting(42,{status:'canceled',opponents:[],games:[]}),
    meeting(43,{status:'postponed',scheduled_at:null,opponents:[],games:[]}),
    meeting(44,{status:'finished',forfeit:true,games:[{id:440,match_id:44,position:1,status:'canceled',finished:false}]}),
    played(45,'2026-12-08T22:30:00.000Z'),
    meeting(46,{status:'not_started',games:[]})
  ],[41,42,43,44,45,46,47]);
  const [moved,cancelled,postponed,technical,outside,pending]=report.meetings;
  assert.equal(moved.status,'played');
  assert.deepEqual(moved.schedule,{firstObservedScheduledAt:firstScheduledAt,finalScheduledAt:movedStart,changed:true});
  assert.equal(moved.playedMapCount,2);
  assert.equal(moved.startedAt,movedStart);
  assert.equal(moved.completedAt,at(movedStart,90));
  assert.deepEqual([cancelled.status,cancelled.playedMapCount],['cancelled',0]);
  assert.deepEqual([postponed.status,postponed.playedMapCount],['postponed',null]);
  assert.deepEqual([technical.status,technical.playedMapCount],['technical_no_maps',0]);
  assert.deepEqual([outside.status,outside.playedMapCount],['outside_window',null]);
  assert(outside.reasons.includes('SERIES_OUTSIDE_WINDOW'));
  assert.equal(outside.maps.length,2);
  assert.equal(pending.status,'pending');
  assert.deepEqual(report.missingFromFinalPages,['47']);
  assert.deepEqual(report.providerEvidenceCounts,{played:1,cancelled:1,postponed:1,technical_no_maps:1,
    outside_window:1,pending:1,requires_review:0,playedMaps:2});
  assert.equal(report.denominatorVerified,false);
  assert.equal(report.evaluationAllowed,false);
});

test('withholds both claims of a reused map and rejects ambiguous administrative zeroes',async()=>{
  const first=played(41,firstScheduledAt),second=played(42,firstScheduledAt);
  second.games[0].dota_match_id=first.games[0].dota_match_id;
  const cancellationWithMap=meeting(43,{status:'canceled',games:[{id:430,match_id:43,position:1,
    status:'not_started',dota_match_id:12345}]});
  const unreportedGames=meeting(44,{status:'cancelled'});
  const report=await run([first,second,cancellationWithMap,unreportedGames]);
  assert(report.meetings.every(row=>row.status==='requires_review' && row.playedMapCount===null));
  assert(report.meetings.slice(0,2).every(row=>row.reasons.includes('DUPLICATE_MAP_ID')));
  assert(report.meetings.slice(2).every(row=>row.reasons.includes('ADMINISTRATIVE_MAPS_UNVERIFIED')));
  assert.equal(report.providerEvidenceCounts.playedMaps,0);
  assert.equal(report.providerEvidenceCounts.cancelled,0);
  assert.equal(report.providerEvidenceCounts.requires_review,4);
});

test('a provider score with an unbound map stays outside the played tally',async()=>{
  const missingMap=played(41,firstScheduledAt);
  missingMap.scheduled_at='2026-12-03T14:00:00+03:00';
  delete missingMap.games[1].dota_match_id;
  const report=await run([missingMap]);
  const [row]=report.meetings;
  assert.equal(row.schedule.changed,false);
  assert.equal(row.status,'requires_review');
  assert.equal(row.playedMapCount,null);
  assert.equal(row.maps[1].nativeMapId,null);
  assert(row.reasons.includes('NATIVE_MAP_ID_UNVERIFIED'));
  assert.equal(report.providerEvidenceCounts.playedMaps,0);
});
