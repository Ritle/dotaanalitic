import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { linkSiblings } from '../../tools/research/bo3-2026-map-series-links.mjs';

const group = {leagueId:'8',nodeId:'9',providerSeriesId:'777',mapIds:['11','12','13'],reasons:[]};
const row = (map,series,league='8') => ({match_id:map,series_id:series,leagueid:league});
const metadata = [row('11','44'),row('13','44'),row('12',null)];
const link = (rows,groups=[group])=>linkSiblings('12','8',groups,rows);

test('all other maps bind the OpenDota series independently of the Valve number',()=>{
  const result = link(metadata);
  assert.equal(result.openDotaSeriesId,'44');
  assert.equal(result.valveSeriesId,'777');
  assert.deepEqual(result.siblingMapIds,['11','13']);
  assert.equal(link([row('11','777'),row('13','777','99')]),null);
  assert.equal(link([row('11','0'),row('13',null)]),null);
});

test('conflicting membership, duplicate nodes and external members cannot bind the series',()=>{
  assert.throws(()=>link([row('11','44'),row('13','45')]),/conflicting/);
  assert.throws(()=>link([...metadata,row('17','44')]),/beyond/);
  assert.throws(()=>link([...metadata,row('12','45')]),/conflicts/);
  assert.throws(()=>link(metadata,[group,group]),/ambiguous/);
  assert.throws(()=>link(metadata,[group,{...group,mapIds:['11','19']}]),/another Valve node/);
  assert.throws(()=>link(metadata,[{...group,reasons:['SOURCE_MAP_LIST_DISAGREEMENT']}]),/inconsistent/);
});

test('score disagreement stays visible on a membership-only exclusion',()=>{
  const reasons=['SOURCE_SCORE_MAP_COUNT_MISMATCH'];
  assert.deepEqual(link(metadata,[{...group,reasons}]).sourceWarnings,reasons);
});

test('archived unresolved maps and PandaScore positions do not create native IDs',async()=>{
  const report = JSON.parse(await readFile(new URL('../../docs/evidence/s3-09-bo3-2026-map-series-links.json',import.meta.url)));
  assert.equal(report.links.filter(r=>r.seriesAlreadyExcluded===null && !r.viaBracket && r.directSeriesId===null).length,8);
  assert.equal(report.links.filter(r=>r.seriesAlreadyExcluded===true).length,3);
  assert.equal(report.blast.length,3);
  for (const meeting of report.blast) {
    assert.deepEqual(meeting.positions,[1,2]);
    assert.deepEqual(meeting.verifiedNativeMapIds,[]);
  }
});
