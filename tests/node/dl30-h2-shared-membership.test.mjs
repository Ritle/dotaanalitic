import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';
import {buildSharedH2Membership,planSharedReservation,saveSharedH2Membership} from '../../tools/research/dl30-h2-shared-membership.mjs';

const empty=()=>({mapIds:[],pandaScoreMeetingIds:[],openDotaSeriesIds:[]});
const at='2026-12-11T03:01:00.000Z';
const reserve=()=>{
  const data=planSharedReservation(Date.parse(at),empty(),{...empty(),pandaScoreMeetingIds:['1847943']},{});
  return {data,storedAt:at,sha256:sha(JSON.stringify(data))};
};
const makeMaps=(n=3)=>Array.from({length:n},(_,i)=>({matchId:String(500+i),receiptId:String(20+i)}));
const review=(slot='1847942',maps=makeMaps())=>({slot,status:'no_forecast',h2Membership:{seriesId:'13',firstMapAt:'2026-12-11T11:00:00.000Z',maps}});

test('reserves upcoming registered BO3 slots only and excludes a known meeting',()=>{
  const {data}=reserve();
  assert.equal(data.slots.length,6);
  assert.equal(data.slots[0],'1847942');
  assert(!data.slots.includes('1847943'));
  assert(!data.slots.includes('1847966'));
});

test('verified maps enroll automatically regardless of BO3 forecast status',()=>{
  for(const count of [2,3]){
    const result=buildSharedH2Membership(reserve(),[review('1847942',makeMaps(count)),review('1847943')],empty());
    assert.equal(result.series,1);
    assert.deepEqual(result.mapIds,makeMaps(count).map(row=>row.matchId));
    assert.equal(result.rows.filter(row=>row.status==='awaiting_verified_maps').length,5);
    assert.equal(result.scoringAllowed,false);
  }
});

test('one exposure blocks the whole series; actual early start and identity conflicts are checked',()=>{
  const receipt=reserve();
  const exposure=buildSharedH2Membership(receipt,[review()],{...empty(),mapIds:['501']});
  assert.equal(exposure.rows[0].status,'excluded_whole_series');
  assert.deepEqual(exposure.mapIds,[]);
  const early=review();
  early.h2Membership.firstMapAt=at;
  assert.equal(buildSharedH2Membership(receipt,[early],empty()).rows[0].status,'reservation_after_actual_start');
  const overlap=review('1847944');
  overlap.h2Membership.seriesId='14';
  assert.throws(()=>buildSharedH2Membership(receipt,[review(),overlap],empty()),/map_claimed_by_two_slots/);
});

test('repeated or concurrent processing stores one immutable membership receipt',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'dl30-h2-membership-'));
  try{
    const directory=join(temp,'membership');
    await mkdir(directory);
    const report=buildSharedH2Membership(reserve(),[review()],empty());
    const [a,b]=await Promise.all([saveSharedH2Membership(directory,report),saveSharedH2Membership(directory,report)]);
    assert.deepEqual(a,b);
    assert.deepEqual(await readdir(directory),[a.sha256+'.json']);
    assert.equal(resolve(a.output),resolve(directory,a.sha256+'.json'));
    assert.deepEqual(JSON.parse(await readFile(a.output)),report);
  }finally{await rm(temp,{recursive:true,force:true});}
});
