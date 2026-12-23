import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {aclScope,compare,preview} from './exclusion-preview.mjs';
import {sha} from '../exposure-ledger-core.mjs';

const scope = {
  proposed:{mapIds:['9100000000000000001'],openDotaSeriesIds:['11'],pandaScoreMeetingIds:['12']},
  siblings:['9100000000000000002']
};

test('separates direct IDs from other maps of the same series without rounding or double counting',()=>{
  const result = compare(scope,[...scope.siblings,...scope.proposed.mapIds,...scope.siblings],[]);
  assert.deepEqual(result.direct,scope.proposed.mapIds);
  assert.deepEqual(result.sibling,scope.siblings);
  assert.equal(result.mapsChecked,2);
});

test('finds whole-series intersections even with no map ID and keeps providers separate',()=>{
  const result = compare(scope,[],['["opendota","11"]','["pandascore","12"]']);
  assert.deepEqual(result.openDota,['11']);
  assert.deepEqual(result.pandaScore,['12']);
  const swapped = compare(scope,[],['["opendota","12"]','["pandascore","11"]']);
  assert.deepEqual(swapped.openDota,[]);
  assert.deepEqual(swapped.pandaScore,[]);
});

test('rejects invalid identifiers and unrecognised providers',()=>{
  assert.throws(()=>compare(scope,[null],[]),/invalid_decimal_id/);
  assert.throws(()=>compare(scope,[],['["other","11"]']),/unknown series provider/);
});

test('rejects an incomplete league or a map assigned to two groups',()=>{
  assert.throws(()=>aclScope({leagueId:'19575',groups:[]}));
  const groups = Array.from({length:25},(_,i)=>({
    providerSeriesId:String(i+1),valveMatchIds:i<19?[String(i+1),'99']:[String(i+1)]
  }));
  assert.throws(()=>aclScope({leagueId:'19575',groups}),/duplicate ACL map/);
});

test('a replaced source cannot produce a clean preview',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'acl-preview-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,'acl-r5-pc1-package'));
  await writeFile(join(dir,'acl-r5-pc1-package','reviewed-series.json'),'{}');
  await assert.rejects(preview(dir),/reviewed-series.json/);
});

test('checked-in scope keeps the original Draft Lab split and all aliases outside publication',async()=>{
  const evidence = async name=>JSON.parse(await readFile(new URL('../../../docs/evidence/'+name+'.json',import.meta.url)));
  const report = await evidence('acl-exclusion-preview');
  const {proposed,siblings} = report;
  assert.equal(sha(proposed.mapIds.join('\n')),'e0872c2336e830763bd7a278c0fe0ef3596ee312bd446cfaaf182ca4fe8dde1b');
  assert.equal(proposed.openDotaSeriesIds.length,14);
  assert(proposed.openDotaSeriesIds.includes('1093258'));
  assert.deepEqual(proposed.pandaScoreMeetingIds,['1467989']);
  assert.equal(new Set([...proposed.mapIds,...siblings]).size,24);
  const {dispositions} = await evidence('s3-04-conditional-protocol');
  const linked = dispositions.filter(d=>d.seriesKey && proposed.openDotaSeriesIds.some(s=>
    d.seriesKey===JSON.stringify(['opendota',s])));
  assert.deepEqual(linked.map(d=>d.matchId).sort(),siblings);
  assert.deepEqual(linked.map(d=>d.partition).sort(),['train','validation','validation','validation']);
  assert.deepEqual(report.bo3Held.map(d=>d.id).sort(),['8794844055','8794924854','8796227220','8796321705']);
  assert(Object.values(report.checks).every(c=>c.direct.length===0));
  assert.equal(report.registrationAllowed,false);
  assert.equal(report.publicationAllowed,false);
});
