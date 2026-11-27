import {test} from 'node:test';
import assert from 'node:assert/strict';
import {previewBo3Binding,sha} from '../tools/research/bo3-binding-preview.mjs';

const iso=s=>new Date(s*1000).toISOString();
function syntheticArchive() {
  const fixture='71', series='81';
  const teams=['11','12'].map(id=>({providerTeamId:id,name:'Synthetic '+id}));
  const accounts=i=>Array.from({length:5},(_,p)=>String(100+i*5+p));
  const games=[0,1,2].map(i=>({id:21+i,position:i+1,match_id:71,status:'finished',finished:true,forfeit:false,
    begin_at:iso(101+i*120),end_at:iso(199+i*120),winner:{id:i===1?12:11,type:'Team'}}));
  const provider={id:71,name:'Synthetic BO3',videogame:{slug:'dota-2'},league_id:51,serie_id:52,tournament_id:53,
    status:'finished',forfeit:false,draw:false,number_of_games:3,match_type:'best_of',game_advantage:null,
    begin_at:iso(101),end_at:iso(439),winner_id:11,winner_type:'Team',results:[{team_id:11,score:2},{team_id:12,score:1}],
    games,opponents:teams.toReversed().map(t=>({type:'Team',opponent:{id:t.providerTeamId,name:t.name}}))};
  const observation_text=JSON.stringify({data:provider,source:{endpoint:'/matches/'+fixture,provider:'pandascore',
    payloadSha256:sha(JSON.stringify(provider)),fetchedAt:iso(450)}});
  const snapshot_text=JSON.stringify({data:[{providerMatchId:fixture,status:'not_started',seriesBestOf:3,
    opponents:teams,league:{providerLeagueId:'51'},eventSeries:{providerEventSeriesId:'52'},tournament:{providerTournamentId:'53'}}],
    source:{provider:'pandascore',fetchedAt:iso(80)}});
  const metadata=games.map((_,i)=>({match_id:String(31+i),series_id:series,leagueid:61,series_type:1,start_time:String(100+i*120),duration:99}));
  const details=metadata.map((row,i)=>{
    const radiant=i%2,dire=1-radiant;
    const body=JSON.stringify({...row,start_time:Number(row.start_time),lobby_type:1,radiant_win:true,
      radiant_team_id:41+radiant,dire_team_id:41+dire,players:[radiant,dire].flatMap((t,s)=>accounts(t).map((a,p)=>({
        player_slot:s*128+p,account_id:a,hero_id:s*5+p+1})))});
    return {body,source:{provider:'opendota',endpoint:'/matches/'+row.match_id,adapterVersion:'synthetic-test',
      fetchedAt:iso(460),knownAt:null,payloadSha256:sha(body)}};
  });
  const bindings=teams.map((t,i)=>{
    const players=accounts(i).map(accountId=>({accountId})),rosterSha256=sha(JSON.stringify(players));
    return {provider_team_id:t.providerTeamId,owner_user_id:'owner',team_id:String(i+1),revision:1,recorded_at:iso(90),
      request:JSON.stringify({teamId:t.providerTeamId,players,rosterSha256,confirmedByOwner:true}),
      binding:JSON.stringify({providerTeamId:t.providerTeamId,players,usable:true,source:{rosterSha256}})};
  });
  return {receipts:[{id:'1',provider_match_id:fixture,observation_text,observation_sha256:sha(observation_text),recorded_at:iso(451)}],
    schedules:[{id:'1',recorded_at:iso(81),cache_key:'schedule',snapshot_text,snapshot_sha256:sha(snapshot_text)}],
    bindings,teams:[],metadata,details,aliases:[{pandaScoreMatchId:fixture,openDotaSeriesId:series,openDotaFirstMapId:'31'}],
    scopes:[{pandaLeagueId:'51',editionId:'52',openDotaLeagueId:'61'}]};
}

test('preview maps a three-game series by roster and position despite reversed sides and shuffled input',()=>{
  const a=syntheticArchive();
  a.metadata.reverse();a.details.reverse();
  const p=previewBo3Binding('71',a);
  assert.deepEqual(p.reasons,[]);
  assert.equal(p.status,'ready_for_review');
  assert.deepEqual(p.maps.map(m=>[m.position,m.openDotaMatchId,m.winnerTeamId]),[[1,'31','11'],[2,'32','12'],[3,'33','11']]);
  assert.deepEqual(p.teams.map(t=>t.openDotaTeamId),['41','42']);
});

for(const [reason,mutate] of [
  ['RESULT_RECEIPT_INVALID',a=>{a.receipts[0].observation_text+=' ';}],
  ['RESULT_RECEIPT_MISSING',a=>{a.receipts=[];}],
  ['SCHEDULE_INVALID',a=>{a.schedules[0].snapshot_sha256='a'.repeat(64);}],
  ['PRESTART_SCHEDULE_MISSING',a=>{a.schedules[0].recorded_at=iso(100);}],
  ['ROSTER_MISSING',a=>{a.bindings[0].recorded_at=iso(100);}],
  ['ORGANIZATION_CONFLICT',a=>{a.teams=[{id:'1',opendota_team_id:'99'}];}],
  ['SERIES_CANDIDATE_CONFLICT',a=>{a.aliases.push({...a.aliases[0],pandaScoreMatchId:'72'});}],
  ['MAP_INTERVAL_AMBIGUOUS',a=>{a.metadata.push({...a.metadata[0],match_id:'34'});}],
  ['MAP_SERIES_CONFLICT',a=>{a.metadata.push({...a.metadata[0],series_id:'82'});}],
  ['MAP_METADATA_INVALID',a=>{a.metadata[0].leagueid=62;}],
  ['MAP_ORDER_CONFLICT',a=>{a.aliases[0].openDotaFirstMapId='32';}],
  ['DETAIL_HASH_MISMATCH',a=>{a.details[1].body+=' ';}],
  ['MAP_WINNER_CONFLICT',a=>{const d=a.details[0];d.body=JSON.stringify({...JSON.parse(d.body),radiant_win:false});d.source.payloadSha256=sha(d.body);}]
]) test('refuses incomplete or conflicting evidence: '+reason,()=>{
  const a=syntheticArchive();mutate(a);
  const p=previewBo3Binding('71',a);
  assert.equal(p.status,'incomplete');assert(p.reasons.includes(reason),JSON.stringify(p.reasons));
});

test('reports the exact missing game, keeps independently matched positions and names the missing detail',()=>{
  const a=syntheticArchive();
  a.metadata.splice(1,1);a.details.pop();
  const p=previewBo3Binding('71',a);
  assert.deepEqual(p.maps.map(m=>[m.openDotaMatchId,m.reason]),[['31',undefined],[null,'MAP_METADATA_MISSING'],['33','DETAIL_MISSING']]);
  assert(p.reasons.includes('MAP_COUNT_MISMATCH'));
});

function bracketArchive() {
  const a=syntheticArchive(),mapIds=['31','32','33'];
  a.valve={source:{fetchedAt:iso(455),sha256:'a'.repeat(64)},seriesInfos:[{seriesId:'81',mapIds:[...mapIds]}],
    rows:[{providerSeriesId:'81',nodeId:'1',leagueId:'61',bestOf:3,mapIds,teams:['41','42'],reasons:[],
      matches:mapIds.map((id,i)=>({id,duration:99,winner:i===1?'42':'41'}))}]};
  const row=a.metadata[1],detail=a.details[1];
  row.series_id=null;
  row.series_type=null;
  detail.body=JSON.stringify({...JSON.parse(detail.body),series_id:null,series_type:null});
  detail.source.payloadSha256=sha(detail.body);
  return a;
}

test('Valve corroborates missing series fields without changing the OpenDota receipt',()=>{
  const a=bracketArchive(),before=structuredClone(a);
  const report=previewBo3Binding('71',a);
  assert.equal(report.status,'ready_for_review');
  assert.deepEqual(report.maps.map(m=>m.openDotaMatchId),['31','32','33']);
  assert.deepEqual(a,before);
  a.details.splice(1,1);
  assert.deepEqual(previewBo3Binding('71',a).reasons,['DETAIL_MISSING']);
});

for(const [scenario,reason,change] of [
  ['order disagreement','VALVE_MEMBERSHIP_CONFLICT',a=>a.valve.seriesInfos[0].mapIds.reverse()],
  ['map in two series','VALVE_MEMBERSHIP_CONFLICT',a=>a.valve.seriesInfos.push({seriesId:'82',mapIds:['32']})],
  ['unfinished bracket node','VALVE_MEMBERSHIP_CONFLICT',a=>a.valve.rows[0].reasons.push('SOURCE_NODE_NOT_COMPLETED')],
  ['different league','VALVE_SERIES_CONFLICT',a=>a.valve.rows[0].leagueId='62'],
  ['early receipt','VALVE_SERIES_CONFLICT',a=>a.valve.source.fetchedAt=iso(101)],
  ['different winner','VALVE_MAP_CONFLICT',a=>a.valve.rows[0].matches[1].winner='41'],
  ['different duration','VALVE_MAP_CONFLICT',a=>a.valve.rows[0].matches[1].duration++],
  ['conflicting metadata','MAP_SERIES_CONFLICT',a=>a.metadata[1].series_id='82'],
  ['conflicting OpenDota detail','DETAIL_METADATA_CONFLICT',a=>{
    const d=a.details[1];
    d.body=JSON.stringify({...JSON.parse(d.body),series_id:'82'});
    d.source.payloadSha256=sha(d.body);
  }]
]) test('Valve evidence rejects '+scenario,()=>{
  const a=bracketArchive();change(a);
  assert(previewBo3Binding('71',a).reasons.includes(reason));
});
