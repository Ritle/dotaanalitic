import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { reconcileDay, replay } from '../../tools/research/bo3-blast-ix-native-maps.mjs';
import { sha } from '../../tools/research/exposure-ledger-core.mjs';

const read = path=>readFile(new URL('../../'+path,import.meta.url));
const evidence = name=>read('docs/evidence/s3-09-'+name+'.json').then(JSON.parse);
const [inputs,schedule,original,report] = await Promise.all([
  evidence('blast-ix-native-map-sources'),evidence('blast-ix-stage-membership-audit'),
  evidence('blast-nov20-results'),evidence('blast-ix-native-map-review'),
]);
const resolve = data=>reconcileDay(data,schedule,original);

test('numbered match cards bind six maps even where the first map lacks a direct series ID',()=>{
  const links = resolve(inputs).filter(r=>r.card);
  assert.equal(links.length,3);
  assert.equal(links.flatMap(r=>r.maps).length,6);
  const yandex = links.find(r=>r.meeting==='1816442'), spirit = links.find(r=>r.meeting==='1816452');
  for (const l of [yandex,spirit]) {
    assert.equal(l.maps[0].directSeriesId,null);
    assert.equal(l.maps[1].directSeriesId,l.openDotaSeriesId);
  }
  assert.deepEqual(yandex.maps.map(m=>m.nativeMapId),['9097783398','9097870389']);
});

test('conflicting card order, swapped winner, wrong duration or wrong edition prevents a link',()=>{
  for (const mutate of [
    d=>d.cards[0].gameIds.reverse(),
    d=>{d.sources.od.rows[0].radiant_win=!d.sources.od.rows[0].radiant_win;},
    d=>{d.sources.panda.rows[0].games[0].duration++;},
    d=>{d.sources.panda.rows[0].edition='11188';},
    d=>{d.sources.od.rows[0].series_id='42';d.sources.od.rows[0].series_type=1;},
    d=>{d.sources.od.rows.find(r=>r.match_id==='9097940178').series_id=null;},
  ]) {
    const data = structuredClone(inputs);
    mutate(data);
    assert.throws(()=>resolve(data));
  }
});

test('all observed first-day outcomes are excluded once and the plan pins that revision',async()=>{
  const {report:rebuilt,ledger,nextPlan} = await replay(report.capturedAt);
  assert.deepEqual(rebuilt,report);
  assert.deepEqual(ledger.added,{maps:13,openDotaSeries:6,pandaScoreSeries:3});
  const prior = await evidence('series-exposure-review-r8');
  assert.deepEqual(ledger.mapIds,[...new Set([...prior.mapIds,...report.links.flatMap(r=>r.maps.map(m=>m.nativeMapId))])].sort());
  assert.deepEqual(ledger.seriesKeys,[...new Set([...prior.seriesKeys,...report.links.flatMap(r=>[
    JSON.stringify(['pandascore',r.meeting]),JSON.stringify(['opendota',r.openDotaSeriesId]),
  ])])].sort());
  const bytes = await read(nextPlan.exposure.inventory.path);
  assert.equal(sha(bytes),nextPlan.exposure.inventory.sha256);
  assert.deepEqual(JSON.parse(bytes),ledger);
  assert.deepEqual(JSON.parse(await read('tools/research/bo3-direct-esl-registration-plan-r6.json')),nextPlan);
});
