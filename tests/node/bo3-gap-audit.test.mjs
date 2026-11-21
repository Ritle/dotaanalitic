import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gaps, root } from '../../tools/research/bo3-gap-source.mjs';
import { newerMaps, reason } from '../../tools/research/bo3-gap-audit.mjs';

test('ninety-day ties persist per series and comparisons are strictly between completions', () => {
  const before=100*86400, after=10*86400, us=s=>String(BigInt(s)*1000000n);
  const players=['11','12','13'].map((accountId,i)=>({accountId,lastCompletedAtUs:us(i===2?after+1:after)}));
  const gapRows=gaps({rows:[{seriesId:'1',edition:'2',cutoffAtUs:us(before),players}]});
  assert.deepEqual(gapRows.map(g=>g.account),['11','12']);
  const fixtures=[after,after+1,before-1,before].map((end,i)=>({match_id:String(i+1),start_time:end-20,duration:20,slots:[[0,'11']]}));
  assert.deepEqual(newerMaps(gapRows[0],fixtures).map(m=>m.match_id),['3','2']);
  assert.deepEqual(newerMaps(gapRows[1],fixtures),[]);
});

test('a held edition overrides missing inventory and source differences stay explicit', () => {
  const m={match_id:'100',leagueid:'42',start_time:10,duration:2,slots:[[0,'11']]}, gap={account:'11',series:'99'};
  const scope={excluded:new Map([['100','42']]),candidates:new Map(),metadata:new Map([['100',{leagueId:'42'}]]),
    assessments:new Map([['100',{reasons:['SERIES_UNKNOWN']}]]),exclusionReasons:()=>[]};
  assert.equal(reason(m,gap,scope),'held_edition_map');
  scope.excluded.clear();
  assert.equal(reason(m,gap,scope),'absent_from_frozen_inventory');
  const local={startedAtUs:'10000000',endedAtUs:'12000000',players:[{sourceAccountId:'11',playerSlot:0}]};
  scope.candidates.set('100',local);
  assert.equal(reason(m,gap,scope),'archived_quality:SERIES_UNKNOWN');
  scope.assessments.get('100').reasons=[];
  assert.throws(()=>reason(m,gap,scope),/Unexpected eligible/);
  local.endedAtUs=null;
  assert.equal(reason(m,gap,scope),'archived_metadata_disagrees_or_incomplete');
});

test('report retains all tied accounts, empty intervals and deduplicated map identities', async () => {
  const report=JSON.parse(await readFile(new URL('docs/evidence/s3-09-bo3-gap-audit.json',root)));
  assert.equal(report.rows.length,290);
  assert.equal(new Set(report.rows.map(r=>r.series+'/'+r.account)).size,290);
  const maps=new Set();
  for(const r of report.rows) {
    const ids=Object.values(r.byReason).flat();
    assert.equal(ids.length,new Set(ids).size);
    if(r.latest) {
      assert(ids.includes(r.latest.id));
      assert(r.latest.completedAt>r.after && r.latest.completedAt<r.before);
    } else assert.equal(ids.length,0);
    ids.forEach(id=>maps.add(id));
  }
  assert.equal(maps.size,report.summary.distinctMaps);
  assert.equal(report.rows.filter(r=>!r.latest).length,3);
});
