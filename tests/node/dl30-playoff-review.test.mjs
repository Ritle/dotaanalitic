import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prepareUnrevealedCohort} from '../../tools/research/prepare-unrevealed-conditional-cohort.mjs';
import {screenExposure} from '../../tools/research/dl30-swiss-h2-retrospective-screen.mjs';
import report from '../../docs/evidence/s3-09-dl30-playoff-review.json' with {type:'json'};
import observed from '../../docs/evidence/s3-09-dl30-playoff-exposure.json' with {type:'json'};
import policy from '../../tools/research/dl30-playoff-bo3-policy.json' with {type:'json'};

test('all played slots remain in coverage, only verified forecasts contribute once',()=>{
  const {results}=report;
  assert.deepEqual(results.map(x=>x.slot),policy.slots);
  assert.equal(new Set(results.flatMap(x=>x.mapIds)).size,report.maps);
  assert.equal(new Set(results.map(x=>x.seriesId)).size,policy.slots.length);
  const included=results.filter(x=>x.status==='matched');
  assert.equal(included.length,report.comparison.candidate.n);
  assert.equal(included.filter(x=>x.correct).length,report.comparison.candidate.correct);
  for(const row of results){
    assert.equal(row.mapIds.length,row.score[0]+row.score[1]);
    if(row.status!=='matched')assert.equal(row.correct,null);
    if(!row.storedAt){assert.equal(row.status,'no_forecast');continue;}
    assert(Date.parse(row.storedAt)<Date.parse(row.firstAt));
    assert.equal(row.sameLineups.length,row.mapIds.length);
    assert(row.sameLineups.every(Boolean));
    const input=row.observedAt.replace('Z','000Z');
    assert.equal(row.status,input>row.storedAt?'clock_conflict':'matched');
  }
});

test('each observed identifier blocks future reuse, including slots without a forecast',()=>{
  const sets=Object.fromEntries(Object.entries(observed.inventory).map(([k,ids])=>[k,new Set(ids)]));
  for(const row of report.results){
    for(const keys of [{meetingId:row.slot},{seriesId:row.seriesId},...row.mapIds.map(id=>({mapIds:[id]}))]){
      const hit=screenExposure({meetingId:null,seriesId:null,mapIds:[],...keys},sets);
      assert.equal(hit.status,'excluded_whole_series');
    }
  }
  // Synthetic selection request, deliberately claiming unknown-to-the-selector outcomes.
  const hash='a'.repeat(64),at='2026-12-19T10:00:00.000Z';
  for(const mode of ['bo3','draft_lab_h2']){
    const targets=report.results.map(x=>({editionId:policy.edition,meetingId:x.slot,seriesId:x.seriesId,
      firstStartedAt:x.firstAt,bestOf:3,mapIds:x.mapIds,review:'unrevealed'}));
    const draft=prepareUnrevealedCohort({format:'unrevealed-conditional-cohort-review-v1',mode,targets,
      fromInclusive:'2026-12-09T00:00:00.000Z',untilExclusive:'2026-12-14T00:00:00.000Z',
      editionIds:[policy.edition],reviewedAt:at,metadataSha256:hash,candidateManifestSha256:hash,evaluationPolicySha256:hash},
      [observed.inventory],at);
    assert.equal(draft.candidates,0);
    assert(draft.rows.every(row=>row.decision==='excluded_whole_series'));
  }
});
