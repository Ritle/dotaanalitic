import assert from 'node:assert/strict';
import test from 'node:test';
import {decideHistoryPath,partitionCounts,reconcileFocus} from '../../tools/research/audit-bo3-admission-capacity.mjs';

test('all played series partition without treating unresolved records as exposed',()=>{
  assert.deepEqual(partitionCounts({played:140,upper:110,linked:90,technical:2},0),{
    played:140,admitted:0,linkedNotAdmitted:90,missingMembershipLink:20,
    outsideCandidateUpperBound:30,technicalOutsideUpperBound:2
  });
  assert.throws(()=>partitionCounts({played:140,upper:88,linked:90,technical:0},0),/non-nested/);
  assert.throws(()=>partitionCounts({played:140,upper:140,linked:90,technical:1},0),/non-nested/);
});

test('whole-edition denominator can demand more than 100; ID links never grant admission',()=>{
  const gate={minimumSeriesPerFormat:100,minimumCoverage:0.8,minimumEventsPerFormat:2};
  const result=decideHistoryPath({linked:101,played:140,required:112,leagueIds:['1','2']},gate);
  assert.deepEqual(result,{required:112,linkShortfall:11,meetsMetadataGate:false,metadataAloneGrantsAdmission:false});
  const enough=decideHistoryPath({linked:100,played:118,required:100,leagueIds:['1','2']},gate);
  assert.equal(enough.meetsMetadataGate,true);
  assert.equal(enough.metadataAloneGrantsAdmission,false);
  assert.equal(decideHistoryPath({linked:100,played:118,required:100,leagueIds:['1']},gate).meetsMetadataGate,false);
});

const row=(meetingId,strict)=>({meetingId,cutoff:'2023-12-10',archivalPossibility:true,noRecordedOverlap:true,
  after:{lineups:true,strict}});
const rows=[row('1',true),row('2',true),row('3',false),row('4',false)];
const replay={target:{meetingId:'1',cutoff:rows[0].cutoff},audit:{prefixReferenceMatched:true,permutedInputMatched:true,minimumPlayerMaps:17}};
const dpc=[{meetingId:'1'},{meetingId:'2'}];

test('isolated proof and metadata shortlist are not counted as complete Elo replays',()=>{
  assert.deepEqual(reconcileFocus(rows,dpc,replay,[{meetingId:'3',cutoff:rows[2].cutoff}]),{
    candidates:4,reconstructedOpeningLineups:4,verifiedConditionalDpcReplay:['1'],dpcMetadataWithoutFullReplay:['2'],
    isolatedKualaHistoryGapRepaired:['3'],otherNotCleared:['4']
  });
});

test('rejects repeated meeting, overlapping progress buckets or changed cutoff',()=>{
  assert.throws(()=>reconcileFocus([...rows,rows[0]],dpc,replay,[]),/duplicate/);
  assert.throws(()=>reconcileFocus(rows,dpc,replay,[{meetingId:'2',cutoff:rows[1].cutoff}]),/overlapping/);
  assert.throws(()=>reconcileFocus(rows,dpc,replay,[{meetingId:'3',cutoff:'2025-01-01'}]),/Kuala cutoff/);
});
