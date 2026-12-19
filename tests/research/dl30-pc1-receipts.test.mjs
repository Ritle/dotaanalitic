import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {checkDetail,checkSeriesOrder,requireAuditDatabase} from '../../tools/research/dl30-pc1-receipts.mjs';
import {windowReference,addContext} from '../../tools/research/dl30-pc1-window.mjs';
import {sha} from '../../tools/research/exposure-ledger-core.mjs';

const slots=[0,1,2,3,4,128,129,130,131,132];

test('PC1 evidence covers the reviewed BO3 in order and keeps the BO5 outside H2',()=>{
  const file=name=>readFileSync(new URL('../../docs/evidence/s3-09-dl30-'+name+'.json',import.meta.url));
  const bytes=file('pc1-receipts');
  assert.equal(sha(bytes),'8b88e03af84a86c8dd4fc4182a0059a207e8056d6d5a39568fe58bca1bdb1ee8');
  const report=JSON.parse(bytes),review=JSON.parse(file('playoff-review'));
  assert.equal(report.scoringAllowed,false);
  assert.equal(report.activationAllowed,false);
  assert.equal(report.results.length,13);
  assert.deepEqual(report.results.map(r=>[r.slot,r.seriesId,r.maps.map(m=>m.id),r.forecast]),
    review.results.map(r=>[r.slot,r.seriesId,r.mapIds,r.status==='matched'?'eligible':r.status]));
  const maps=report.results.flatMap(r=>r.maps);
  assert.equal(maps.length,30);
  assert(maps.every(m=>m.draft && m.heroes));
  const reserved=report.results.filter(r=>r.h2==='enrolled_for_h2');
  assert.deepEqual(reserved.map(r=>r.slot),['1847942','1847943','1847944','1847945','1847946','1847947','1847962']);
  assert.equal(reserved.flatMap(r=>r.maps).length,17);
  assert.equal(report.contextOnly.length,5);
  assert.equal(new Set([...maps.map(m=>m.id),...report.contextOnly]).size,35);
});

function fixture() {
  const match={match_id:44,series_id:78,series_type:1,leagueid:20635,lobby_type:1,duration:1500,
    start_time:10000,radiant_win:true,radiant_team_id:101,dire_team_id:102,
    players:slots.map((player_slot,i)=>({player_slot,account_id:i+1,hero_id:i+20})),
    picks_bans:slots.map((s,i)=>({order:i,team:s<128?0:1,is_pick:true,hero_id:i+20}))};
  const row={...match,players:slots.map((slot,i)=>[slot,String(i+1)]),tier:'premium'};
  for(const key of ['series_id','leagueid','match_id','radiant_team_id','dire_team_id'])row[key]=String(row[key]);
  return {match,row};
}

test('reversed player arrays preserve slots and the draft check stays separate from the outcome',()=>{
  const {match,row}=fixture();
  match.players.reverse();
  assert.equal(checkDetail(match,row,'78','44').draft,true);
  match.picks_bans[0].team=1;
  assert.equal(checkDetail(match,row,'78','44').draft,false);
  match.players[0].account_id=19;
  assert.throws(()=>checkDetail(match,row,'78','44'),/slot_mismatch/);
});

test('wrong series, winner, pro status or duration stop the import',()=>{
  const {match,row}=fixture();
  for(const change of [{match_id:45},{leagueid:42},{series_id:79},{series_type:2},{radiant_win:false},
    {duration:1499},{lobby_type:0},{dire_team_id:101}])
    assert.throws(()=>checkDetail({...match,...change},row,'78','44'));
  assert.throws(()=>checkDetail(match,{...row,tier:'excluded'},'78','44'));
});

test('the whole series must match the Valve order and the full Explorer series',()=>{
  const row={mapIds:['12','13'],seriesId:'10'};
  const node={complete:true,seriesId:'10',matches:[{id:'12'},{id:'13'}]};
  const rows=[{match_id:'12'},{match_id:'13'}];
  checkSeriesOrder(row,node,rows);
  assert.throws(()=>checkSeriesOrder(row,node,rows.toReversed()));
  assert.throws(()=>checkSeriesOrder(row,node,[...rows,{match_id:'14'}]));
  assert.throws(()=>checkSeriesOrder(row,{...node,complete:false},rows));
  assert.throws(()=>checkSeriesOrder(row,{...node,matches:node.matches.toReversed()},rows));
});

test('collector refuses production and remote databases',()=>{
  const local='postgresql://127.0.0.1:55440/dota_dl30_pc1_receipts_20261219';
  requireAuditDatabase(local);
  for(const url of [local.replace('127.0.0.1','remote.example'),local.replace('55440','5432'),
    local+'?host=elsewhere','postgresql://127.0.0.1:55440/dota_analytics'])
    assert.throws(()=>requireAuditDatabase(url));
});

test('a later catalogue may supply a missing target league but may not change history or arrive after the snapshot',()=>{
  const prior={leagueid:1,tier:'professional'},dl30={leagueid:20635,tier:'professional'};
  const archive={recordedAt:'2026-12-19T10:00:00.000Z',historyMapIds:['100'],
    receipts:[{matchId:'100',rawBody:'{"leagueid":1}'}],leagues:{rawBody:JSON.stringify([prior])}};
  const obs=rows=>{
    const rawBody=JSON.stringify(rows);
    return {rawBody,source:{provider:'opendota',endpoint:'/leagues',fetchedAt:archive.recordedAt,payloadSha256:sha(rawBody)}};
  };
  assert.equal(windowReference(archive,obs([prior,dl30])).rawBody,JSON.stringify([prior,dl30]));
  assert.throws(()=>windowReference(archive,obs([prior])),/missing_professional/);
  assert.throws(()=>windowReference(archive,obs([prior,dl30,dl30])),/missing_professional/);
  assert.throws(()=>windowReference(archive,obs([{...prior,tier:'amateur'},dl30])),/history_tier_changed/);
  const late=obs([prior,dl30]);
  late.source.fetchedAt='2026-12-19T10:00:00.001Z';
  assert.throws(()=>windowReference(archive,late),/invalid_league_receipt/);
});

test('all five final maps remain excluded from prepared targets and history, in verified order',()=>{
  const rawBody=JSON.stringify({closed:true,editionKey:'dreamleague-30-playoffs-h2-supplement',series:Array(7).fill({})});
  const at='2026-12-19T00:00:00.000Z',ids=['1','2','3','4','5'];
  const input={registers:[{rawBody,bodySha256:sha(rawBody),reviewedAt:at}],preparedTargetIds:['7'],
    window:{until:at},exposure:{mapIds:ids,seriesKeys:['["opendota","1178900"]']}};
  const archive={targetMapIds:['7'],historyMapIds:['6'],receipts:[]};
  const context={seriesId:'1178900',bestOf:5,maps:ids.map(id=>({id,m:{start_time:1,duration:20}}))};
  const receipts=ids.map(matchId=>({matchId}));
  const build=()=>addContext(input,archive,context,receipts,at,{bodySha256:'a'.repeat(64)});
  const result=build();
  assert.equal(JSON.parse(result.input.registers[0].rawBody).series.length,8);
  assert.deepEqual(result.archive.historyMapIds,['6']);
  assert.deepEqual(result.archive.targetMapIds,['7']);
  assert.deepEqual(result.input.exposure.mapIds,ids);
  receipts.reverse();
  assert.throws(build,/final_order_mismatch/);
  receipts.reverse();
  archive.historyMapIds.push('5');
  assert.throws(build,/final_must_stay_excluded/);
  archive.historyMapIds.pop();
  input.exposure.seriesKeys=[];
  assert.throws(build,/final_must_stay_excluded/);
});
