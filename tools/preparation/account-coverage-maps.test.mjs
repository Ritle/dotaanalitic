import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {coverageInventory} from './account-coverage.mjs';
import {mapEvidence,summarizeMapEvidence} from './account-coverage-maps.mjs';
import {audit} from './account-coverage-report.mjs';
import {mapNameEvidence,summarizeMapNames} from './account-coverage-map-names.mjs';
import {checkPersonas,personaPlan,maxLookups} from './account-coverage-personas.mjs';

const now='2026-12-22T12:00:00.000Z';
const roster=(stage='1')=>({stage,team:'20',teamName:'Mock_Team',
  players:['Alpha','Bravo','Charlie','Delta','Echo'].map((name,i)=>({name,id:String(i+200),links:0,account:null}))});
const side=(side,name,offset)=>({side,name,externalTeamId:String(offset),
  players:Array.from({length:5},(_,i)=>({accountId:String(offset+i),name:null,persona:null,heroId:null}))});
const game=()=>({mapId:'9001',status:'ready',startedAt:'2026-12-20T14:00:00.000Z',
  source:{provider:'opendota',fetchedAt:now,payloadSha256:'a'.repeat(64)},
  sides:[side('radiant','Away',100),side('dire','mock-team',110)]});
function list(stage='1',maps=[game()]){
  const body=JSON.stringify({leagueId:'5',leagueName:'Mock',checkedAt:now,maps});
  return {stage,league_id:'5',body,checked:now,digest:createHash('sha256').update(body).digest('hex')};
}
const archive=maps=>({format:'descriptive-pro-slots-v1',checkedAt:now,maps});
function check({rows=[roster()],maps=[list()],pro=archive([]),local=[],accounts=['110'],reserved=[]}={}){
  const inventory=coverageInventory(rows,{local:accounts.map(account=>({account,names:['Alpha']}))},reserved);
  return mapEvidence(rows,inventory,maps,pro,local,now);
}

test('repeated league counts a player and a map once, preserves both placements and distinct pro history',()=>{
  const data=check({rows:[roster(),roster('2')],maps:[list(),list('2')],
    pro:archive([['9001',[[128,'110']]],['9002',[[0,'110']]]]),
    local:[{map:'9002',account:'110',slot:0},{map:'9003',account:'110',slot:130}]});
  const summary=summarizeMapEvidence(data);
  assert.equal(summary.reviewedMaps,1);
  assert.equal(summary.single.sameLabel,1);
  assert.deepEqual(summary.single.placements,{sameLabel:2});
  const [detail]=data.details;
  assert.equal(detail.sameLabel,1);
  assert.equal(detail.pro,3);
  assert.equal(detail.outsideReviewed,2);
  assert.equal(detail.localPro,2);
  assert.equal(detail.archivePro,2);
  assert.doesNotMatch(JSON.stringify(summary),/Mock|Alpha|9001|"110"|"200"/);
});

test('Valve roster-only maps support review but never become pro history by themselves',()=>{
  const g=game();
  g.source={...g.source,provider:'valve',scope:'roster_review_only',leagueId:'5',seriesId:'9',fixtureId:'8'};
  for(const s of g.sides)for(const p of s.players)p.heroId=p.accountId;
  const entry=list('1',[g]);
  entry.body=JSON.stringify({...JSON.parse(entry.body),tournamentId:'1',grid:{fetchedAt:now,payloadSha256:'c'.repeat(64)}});
  entry.digest=createHash('sha256').update(entry.body).digest('hex');
  const summary=summarizeMapEvidence(check({maps:[entry]}));
  assert.equal(summary.single.sameLabel,1);
  assert.equal(summary.single.anyPro,0);
  assert.throws(()=>check({rows:[roster('2')],maps:[{...entry,stage:'2'}]}),/invalid_review_source/);
});

test('one account with pro history or an exact team label still cannot break a tie or override a claim',()=>{
  const data=check({accounts:['110','101','123'],pro:archive([['9002',[[1,'101']]]])});
  const summary=summarizeMapEvidence(data);
  assert.equal(summary.ambiguous.players,1);
  assert.equal(summary.ambiguous.candidates,3);
  assert.equal(summary.ambiguous.onlyOtherLabel,1);
  assert.equal(summary.ambiguous.sameLabel,1);
  assert.equal(summary.ambiguous.anyPro,1);
  assert.equal(summary.single.players,0);
  assert.equal(summarizeMapEvidence(check({reserved:['110']})).collision.players,1);
});

test('no list, missing team, partial side, another label, duplicate team labels and absence remain distinct',()=>{
  const status=opts=>check(opts).details[0].placements[0].status;
  assert.equal(status({maps:[]}), 'noMaps');
  assert.equal(status({accounts:['120']}),'absent');
  const g=game();
  delete g.sides[1].players;
  assert.equal(status({maps:[list('1',[g])]}),'partial');
  g.sides[1].name='Unknown';
  assert.equal(status({maps:[list('1',[g])]}),'noTeam');
  assert.equal(status({accounts:['100']}),'otherLabel');
  const duplicate=game();
  duplicate.sides[0].name='Mock Team';
  assert.equal(status({maps:[list('1',[duplicate])]}),'ambiguousTeam');
});

test('rejects tampered, future or misassigned lists and invalid pro evidence',()=>{
  for(const entry of [{...list(),body:'{}'},{...list(),league_id:'7'},{...list(),checked:'2027-01-01'}])
    assert.throws(()=>check({maps:[entry]}));
  assert.throws(()=>check({maps:[list(),list()]}),/invalid_review_snapshot/);
  assert.throws(()=>check({pro:{...archive([]),checkedAt:'2027-01-01'}}),/invalid_pro_archive/);
  assert.throws(()=>check({pro:archive([['1',[[6,'110']]]])}),/invalid_pro_slot/);
  assert.throws(()=>check({pro:archive([['1',[[1,'110'],[2,'110']]]])}),/invalid_pro_map/);
  for(const [slot,account] of [[2,'110'],[1,'111']]){
    assert.throws(()=>check({pro:archive([['1',[[slot,account]]]]),local:[{map:'1',slot:1,account:'110'}]}),
      /conflicting_pro_slot/);
  }
});

test('map audit cannot accidentally enable provider queries',async()=>{
  for(const flags of [[true,false,false,false],[false,true,false,false],[false,false,true,false],[false,false,false,'live']])
    for(const mode of [true,'names','personas','personas-live'])await assert.rejects(audit({},...flags,mode),/incompatible_cache_mode/);
});

test('a misspelled map mode or mixed live and cache flags stop before reading catalogues',()=>{
  const file=fileURLToPath(new URL('./account-coverage-report.mjs',import.meta.url));
  for(const flags of [['--map-persona'],['--map-personas-live','--map-personas']]){
    const result=spawnSync(process.execPath,[file,...flags],{input:'{}',encoding:'utf8',windowsHide:true,timeout:30000});
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/Запускайте каждый режим/);
  }
});

function names({rows=[roster()],maps=[list()],profiles=[],reserved=[],localClaims=[]}={}){
  const inventory=coverageInventory(rows,{local:profiles},reserved);
  return summarizeMapNames(mapNameEvidence(rows,inventory,maps,now,{profiles,localClaims}));
}

test('name audit counts a repeated account once, protects ties, occupied IDs and directory claims',()=>{
  const g=game(),[away,home]=g.sides;
  Object.assign(home.players[0],{name:' Ａlpha ',persona:'ALPHA'});
  home.players[1].persona='Bravo';
  home.players[2].name='Charlie';
  away.players[0].name='Charlie';
  home.players[3].name='Delta';
  home.players[4].name='Echo';
  const maps=[list('1',[g,{...g,mapId:'9002'}])];
  const r=names({maps,profiles:[{account:'114',names:['Echo']}],reserved:['111'],
    localClaims:[{id:'203',account:'400'}]});
  assert.deepEqual(r.control,{players:1,matched:1,sameAccount:1});
  assert.equal(r.players,4);
  assert.equal(r.free,1);
  assert.equal(r.freeSameTeam,1);
  assert.equal(r.occupied,2);
  assert.equal(r.ambiguous,1);
  assert.equal(r.namedSlots,12);
  assert.equal(r.personas,4);
  assert.equal(r.namedAccounts,6);
  assert.equal(r.accountsWithAdditionalNames,5);
  assert.doesNotMatch(JSON.stringify(r),/Alpha|Bravo|Mock|9001|"110"|"200"/);
});

test('a league-wide hit on another side is distinct and never breaks a shared nickname tie',()=>{
  const g=game();
  g.sides[0].players[0].persona='Alpha';
  const maps=[list('1',[g])];
  assert.equal(names({maps}).freeOtherTeam,1);
  const r=roster();
  r.players[1].name='alpha';
  assert.equal(names({maps,rows:[r]}).ambiguous,2);
  assert.equal(names({maps,profiles:[{account:'100',names:['Bravo']}]}).ambiguous,1);
  r.players[1].name='Bravo';r.players[0].overlap=true;
  assert.equal(names({maps,rows:[r]}).ambiguous,1);
});

test('name coverage separates missing lists, unknown teams, blank and incomplete sides',()=>{
  assert.equal(names({maps:[]}).coverage.noMaps,5);
  assert.equal(names().coverage.noNames,5);
  const g=game();
  delete g.sides[1].players;
  assert.equal(names({maps:[list('1',[g])]}).coverage.noSlots,5);
  g.sides[1].name='Other';
  assert.equal(names({maps:[list('1',[g])]}).coverage.noTeam,5);
  assert.throws(()=>names({maps:[{...list(),digest:'0'.repeat(64)}]}),/invalid_review_snapshot/);
});

test('shared stages never multiply maps or invent repeated participation and claims do not enter the lookup pool',()=>{
  const rows=[roster(),roster('2')];
  const r=names({rows,maps:[list(),list('2')]});
  assert.equal(r.players,5);
  assert.equal(r.applications,10);
  assert.equal(r.reviewedMaps,1);
  assert.equal(r.slots,10);
  assert.deepEqual(r.unclaimed,{accounts:5,repeated:0,repeatedUnnamed:0});
  const g=game();g.mapId='9010';g.sides[1].players[3].name='Different';
  const repeated=names({rows,maps:[list('1',[game(),g]),list('2')],reserved:['110'],
    profiles:[{account:'111',names:['Bravo']}]});
  assert.deepEqual(repeated.unclaimed,{accounts:3,repeated:3,repeatedUnnamed:2});
  g.mapId='9001';
  assert.throws(()=>names({rows,maps:[list(),list('2',[g])]}),/conflicting_map_sides/);
});

test('no spelling leakage across stages and no arbitrary resolution of two matching accounts',()=>{
  const rows=[roster(),roster('2')];
  const g=game();g.sides[1].players[0].name='New name';
  rows[1].players[0].name='New name';
  const r=names({rows,maps:[list('1',[g])]});
  assert.equal(r.none,5);
  const h=game();h.mapId='9020';h.sides[1].players[1].persona='Alpha';
  rows[1].players[0].name='Alpha';
  g.sides[1].players[0].name='Alpha';
  const result=names({rows,maps:[list('1',[g]),list('2',[h])],reserved:['110']});
  assert.equal(result.ambiguous,1);
  assert.equal(result.free,0);
});

function sample(rows=[roster()],reserved=[]){
  const second={...game(),mapId:'9002',startedAt:'2026-12-21T14:00:00.000Z'};
  const data=mapNameEvidence(rows,coverageInventory(rows,{},reserved),[list('1',[game(),second])],now);
  return {data,selection:personaPlan(data.lookup,new Set(),new Set())};
}
function detail(mapId,change=()=>{}){
  const raw={match_id:mapId,start_time:Date.parse(mapId==='9001'?game().startedAt:'2026-12-21T14:00:00.000Z')/1000,
    duration:1500,radiant_win:true,radiant_team_id:100,dire_team_id:110,
    players:[' Alpha ','BRAVO','Different',null,''].map((personaname,i)=>({
      player_slot:128+i,account_id:110+i,personaname
    })).reverse()};
  change(raw);
  const rawBody=JSON.stringify(raw);
  return {rawBody,source:{endpoint:'/matches/'+mapId,fetchedAt:now,payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
}
test('one completed map covers several repeated accounts by numeric ID, never by order',async()=>{
  const {data,selection}=sample();
  assert.equal(selection.requests,1);
  const calls=[];
  const {summary,evidence}=await checkPersonas(data,selection,id=>{calls.push(id);return detail(id);},true);
  assert.deepEqual(calls,['9002']);
  assert.equal(summary.named,3);
  assert.equal(summary.blank,2);
  assert.equal(summary.matchingPlayers,2);
  assert.equal(summary.ambiguousPlayers,0);
  assert.deepEqual([...evidence.find(e=>e.account==='110').players],['200']);
  assert.doesNotMatch(JSON.stringify(summary),/Alpha|BRAVO|9002|"110"|"200"|radiant_win/);
});
test('cache-only replay never requests a missing map and prefers a cached map over a newer one',async()=>{
  const {data,selection}=sample(undefined,['111']);
  let calls=0;
  const read=id=>{calls++;return detail(id);};
  const dry=await checkPersonas(data,selection,read,false);
  assert.equal(dry.summary.notRead,4);
  assert.equal(calls,0);
  const cached=personaPlan(data.lookup,new Set(['110']),new Set(['9001']));
  assert.equal(cached.requests,0);
  const {summary}=await checkPersonas(data,cached,read,false);
  assert.equal(summary.selected,3);
  assert.equal(summary.matchingPlayers,0);
  assert.equal(calls,1);
});
test('rejects source substitution and does not use a changed team, side or five',async()=>{
  const {data,selection}=sample();
  for(const change of [r=>r.dire_team_id=42,r=>r.players[0].account_id=888,r=>r.players[0].player_slot=0]){
    const {summary}=await checkPersonas(data,selection,id=>detail(id,change),true);
    assert.equal(summary.missingSide,5);
    assert.equal(summary.matchingPlayers,0);
  }
  for(const read of [()=>detail('9001'),id=>detail(id,r=>r.start_time--),
    id=>({...detail(id),rawBody:'{}'}),()=>{throw Error('source_rate_limited');}]){
    let calls=0;
    const {summary}=await checkPersonas(data,{...selection,plan:[...selection.plan,...selection.plan]},
      id=>{calls++;return read(id);},true);
    assert.equal(summary.failed,true);
    assert.equal(calls,1);
    assert.equal(summary.notRead,10);
  }
});
test('two accounts or two players with the same spelling stay ambiguous',async()=>{
  const r=roster();
  r.players[1].name='alpha';
  const {data,selection}=sample([r]);
  const {summary}=await checkPersonas(data,selection,id=>detail(id,g=>g.players[0].personaname='Alpha'),true);
  assert.equal(summary.matchingAccounts,2);
  assert.equal(summary.ambiguousPlayers,2);
});
test('shared player remains under review and already linked players cannot trigger a lookup',async()=>{
  const r=roster();
  r.players[0].overlap=true;
  const {data,selection}=sample([r]);
  const {summary}=await checkPersonas(data,selection,detail,true);
  assert.equal(summary.matchingPlayers,2);
  assert.equal(summary.ambiguousPlayers,1);
  const localClaims=r.players.map((p,i)=>({id:p.id,account:String(i+500)}));
  const maps=[list('1',[game(),{...game(),mapId:'9002'}])];
  assert.equal(mapNameEvidence([r],coverageInventory([r],{}),maps,now,{localClaims}).lookup.size,0);
});
test('a repeated Valve roster cannot schedule OpenDota requests',()=>{
  const r=roster();
  const maps=[game(),{...game(),mapId:'9002'}];
  for(const g of maps){
    g.source={...g.source,provider:'valve',scope:'roster_review_only',leagueId:'5',seriesId:'9',fixtureId:'8'};
    for(const s of g.sides)for(const p of s.players)p.heroId=p.accountId;
  }
  const entry=list('1',maps);
  entry.body=JSON.stringify({...JSON.parse(entry.body),tournamentId:'1',grid:{fetchedAt:now,payloadSha256:'c'.repeat(64)}});
  entry.digest=createHash('sha256').update(entry.body).digest('hex');
  const data=mapNameEvidence([r],coverageInventory([r],{}),[entry],now);
  assert.equal(data.unclaimed.repeated,5);
  assert.equal(data.lookup.size,0);
});
test('plan maximizes covered accounts per call, skips single appearances and limits the number of maps',()=>{
  const r=roster();
  assert.equal(mapNameEvidence([r],coverageInventory([r],{}),[list()],now).lookup.size,0);
  const lookup=new Map(Array.from({length:maxLookups+3},(_,i)=>[String(i),[{map:{...game(),mapId:String(i)}}]]));
  lookup.get('0').push({map:{...game(),mapId:'2'}});
  const {plan,requests,deferred}=personaPlan(lookup,new Set(),new Set());
  assert.equal(plan[0].map.mapId,'2');
  assert.equal(requests,maxLookups);
  assert.equal(deferred,2);
});
