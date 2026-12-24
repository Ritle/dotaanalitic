import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {review,reviewSql} from './organization-account-review.mjs';

const sha=s=>createHash('sha256').update(s).digest('hex');
const now='2026-12-24T10:00:00.000Z';
const start='2026-12-20T08:00:00.000Z';
const slots=[0,1,2,3,4,128,129,130,131,132].map((s,i)=>[s,String(300+i)]);
function fixture(name='Example'){
  const players=['Alpha','Bravo','Three','Four','Five'].map((name,i)=>
    ({id:String(i+1),name,links:0,account:null,overlap:false}));
  const lookup=players.flatMap((p,i)=>[true,false].map(history=>({q:p.name.toLowerCase(),history,
    cards:i<2?[{name:p.name,aliases:[],id:i?'305':'300'}]:[]})));
  const row={stage:'42',team:'8',teamName:name,players,sha256:sha('roster'),fetchedAt:now};
  const coverage={scope:{capturedAt:now,rows:[row],reserved:[]},lookup,consistent:true,reviewed:1,
    readOnly:true,ownerCount:1,catalogueOk:true};
  const side={map:'9007199254740993',source_map:'9007199254740993',provider_map:'9007199254740993',
    side:'dire',org:'77',nested_id:'77',league:'99',name:'Example',source_start:start,started_at:start,
    fetched_at:now,digest:sha('map'),slots:structuredClone(slots),source_slots:structuredClone(slots)};
  return [{stage:'42',coverage,labels:[name],leagues:[]},{checkedAt:now,readOnly:true,sides:[side]}];
}

function league(org='77',name='Example',mapId='91',startedAt=start){
  const sides=['radiant','dire'].map((side,i)=>({side,name:i?name:'Other',externalTeamId:i?org:'88',
    players:slots.slice(i*5,i*5+5).map(([,accountId],j)=>({accountId,heroId:String(1+i*5+j),name:null,persona:null}))}));
  const body=JSON.stringify({leagueId:'99',leagueName:'League',startsAt:'2026-10-01T00:00:00.000Z',
    endsAt:'2027-01-01T00:00:00.000Z',checkedAt:now,grid:{fetchedAt:now,payloadSha256:sha('grid')},
    maps:[{status:'ready',mapId,startedAt,sides,source:{provider:'valve',leagueId:'99',
      seriesId:'1',scope:'league_roster_only',fetchedAt:now,payloadSha256:sha(mapId)}}]});
  return {body,digest:sha(body),league_id:'99',checked:now};
}

test('archive uses raw slots, never an opponent or a repeated receipt',()=>{
  const [input,archive]=fixture();
  archive.sides.push(structuredClone(archive.sides[0]));
  const result=review(input,archive);
  const [team]=result.teams;
  assert.equal(team.singles,2);
  assert.equal(team.observed,1);
  assert.equal(team.absent,1);
  assert.equal(team.groups[0].maps,1);
  assert.deepEqual(result.summary,{singles:2,observed:1,absent:1,unassessed:0});
  assert.equal(team.groups[0].evidence[0].map,'9007199254740993');
  assert.equal(result.automaticLinks,0);
  assert.doesNotMatch(JSON.stringify(result),/Alpha|Bravo|accountId|"305"|"300"/);
  assert.deepEqual(review(input,archive,true).teams[0].groups[0].appearances,[0,1]);
  archive.sides=[{...archive.sides[0],side:'radiant'}];
  assert.deepEqual(review(input,archive,true).teams[0].groups[0].appearances,[1,0]);
});

test('a suffix is a different name, missing evidence is not a negative',()=>{
  const [input,archive]=fixture('Example.QuestionMark');
  input.leagues=[league()];
  const [team]=review(input,archive).teams;
  assert.deepEqual(team.groups,[]);
  assert.equal(team.unassessed,2);
  assert.equal(team.absent,0);
});

test('same name under two organization IDs stays separate, counts each suggestion once',()=>{
  const [input,archive]=fixture();
  input.leagues=[league('78'),league('77','Example','92')];
  const [team]=review(input,archive).teams;
  assert.equal(team.observed,1);
  assert.deepEqual(team.groups.map(g=>[g.source,g.organization,g.all]),[
    ['opendota','77',1],['valve','78',1],['valve','77',1]]);
});

test('cross-source repeats count once, conflicting map identities fail closed',()=>{
  const [input,archive]=fixture();
  const map=archive.sides[0].map;
  input.leagues=[league('77','Example',map)];
  assert.equal(review(input,archive).teams[0].groups.length,1);
  input.leagues=[league('78','Example',map)];
  assert.throws(()=>review(input,archive),/conflicting_map/);
});

test('old league receipts, corrupt cache, bad sides and inconsistent protocol are not accepted',()=>{
  const [input,archive]=fixture();
  input.leagues=[league('77','Example','90','2026-10-02T10:00:00.000Z')];
  assert.equal(review(input,archive).teams[0].groups.length,1);
  input.leagues[0].digest=sha('bad');
  assert.throws(()=>review(input,archive));
  input.leagues=[];
  for(const change of [{side:'other'},{org:'80'},{source_map:'2'},{source_start:now},
    {slots:slots.slice(1)},{fetched_at:'2026-12-25T10:00:00.000Z'}]){
    assert.throws(()=>review(input,{...archive,sides:[{...archive.sides[0],...change}]}));
  }
  archive.sides[0].slots[5][1]='301';
  assert.throws(()=>review(input,archive));
});

test('both reads are restricted and stage interpolation accepts only a decimal ID',async()=>{
  for(const stage of ['1;','0','-1','1\n\\quit'])await assert.rejects(reviewSql(stage));
  const sql=await reviewSql('42');
  assert.equal(sql.match(/REPEATABLE READ READ ONLY/g)?.length,2);
  assert.match(sql,/m.is_pro IS TRUE AND m.ingest_state='accepted'/);
  assert.match(sql,/\\connect dota_descriptive_history/);
  const [input,archive]=fixture();
  assert.throws(()=>review(input,{...archive,readOnly:false}));
  assert.throws(()=>review({...input,stage:'13'},archive));
  input.coverage.consistent=false;
  assert.throws(()=>review(input,archive));
});

test('withholds side hints for reserved IDs or accounts claimed by multiple players',()=>{
  const [input,archive]=fixture();
  input.coverage.scope.reserved=['300'];
  assert.throws(()=>review(input,archive),/contested_candidates/);
  input.coverage.scope.reserved=[];
  input.coverage.lookup[2].cards[0].id='300';
  assert.throws(()=>review(input,archive),/contested_candidates/);
});
