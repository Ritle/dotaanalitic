import assert from 'node:assert/strict';
import test from 'node:test';
import {projectOfficialSlotIds} from '../../tools/research/audit-blast-x-official-slots.mjs';

const uuid=i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
const groupNames=['UB Semi Final 1','UB Semi Final 2','UB Final','LB Semi Final','LB Final'];
const stageSlots=[...['A','B','C','D'].map(g=>['Group '+g,groupNames]),
  ['Seeding Matches',['Seeding Match 1','Seeding Match 2']],['Last Chance',['Match 1','Match 2']],
  ['Playoffs',['UB Quarter Final 1','UB Quarter Final 2','UB Semi Final 1','UB Semi Final 2','UB Final',
    'LB Quarter Final 1','LB Quarter Final 2','LB Semi Final','LB Final','Grand Final']]];
const atDay=d=>'2027-02-'+d+'T10:00:00.000Z';

function packed(mutate=n=>n){
  const table=[];
  function encode(v){
    if(v===null)return -5;
    const ref=table.length;table.push(null);
    if(Array.isArray(v))table[ref]=v.map(encode);
    else if(typeof v==='object')table[ref]=Object.fromEntries(Object.entries(v).map(([k,x])=>['_'+encode(k),encode(x)]));
    else table[ref]=v;
    return ref;
  }
  const groupTree=stageSlots.map(([label,names],s)=>({label,tournamentName:label,parentTournamentName:'BLAST SLAM X',
    tournamentUuid:uuid(s+1),matches:names.map((name,i)=>mutate({name,uuid:uuid(20+s*11+i),
      timeOfSeries:atDay(s<4?'16':s<6?'20':'25'),type:name==='Grand Final'?'BO5':'BO3',
      teamA:null,teamB:null,maps:[],isLive:false,isCompleted:false},s,i))}));
  const root=encode({loaderData:{'sites/blast/routes/$gameId.tournaments.$tournamentId_.$view':{
    gameId:'dota',tournament:{id:'blast-slam-x',name:'BLAST SLAM X',externalId:null},tournamentBracketsPromise:[]}}});
  assert.equal(root,0);
  const p=table.findIndex(v=>Array.isArray(v)&&v.length===0);table[p]=['P',353];
  const before=table.length;
  encode(groupTree);
  const enqueue=s=>'<script>window.__reactRouterContext.streamController.enqueue('+JSON.stringify(s+'\n')+');</script>';
  return enqueue(JSON.stringify(table.slice(0,before)))+enqueue('P351:-5')+
    enqueue('P353:'+JSON.stringify(table.slice(before)))+'<script>throw new Error("never execute")</script>';
}

test('reads seven stages and 34 public slots without executing script or using placeholders as deadlines',()=>{
  const a=projectOfficialSlotIds(packed());
  assert.equal(a.stages.length,7);
  assert.equal(a.slots.length,34);
  assert.equal(a.slots.filter(r=>r.format==='BO3').length,33);
  assert.equal(a.slots.filter(r=>r.stage==='last-chance'&&r.format==='BO3').length,2);
  assert.deepEqual(a.placeholderClocks.map(c=>c.slots),[20,4,10]);
  assert(a.slots.every(s=>s.lockout&&s.confirmedScheduledAtUtc===null&&s.deadlineAtUtc===null&&
    s.pandaScoreFixtureId===null&&s.valveNodeId===null&&s.openDotaSeriesId===null&&!s.eligible));
});

test('rejects duplicate IDs across groups and duplicate positions within a group',()=>{
  assert.throws(()=>projectOfficialSlotIds(packed((n,s,i)=>s===1&&i===0?{...n,uuid:uuid(20)}:n)),/duplicate/);
  assert.throws(()=>projectOfficialSlotIds(packed((n,s,i)=>s===0&&i===1?{...n,name:groupNames[0]}:n)),/duplicate/);
});

test('a clock pattern change, populated lineup, or unexpected BO format requires fresh review',()=>{
  assert.throws(()=>projectOfficialSlotIds(packed((n,s,i)=>s===0&&i===0?{...n,timeOfSeries:atDay('17')}:n)),/clock pattern/);
  assert.throws(()=>projectOfficialSlotIds(packed((n,s,i)=>s===0&&i===0?{...n,teamA:{id:123}}:n)),/placeholder fixtures/);
  assert.throws(()=>projectOfficialSlotIds(packed((n,s,i)=>s===4&&i===0?{...n,type:'BO1'}:n)),/format changed/);
});
