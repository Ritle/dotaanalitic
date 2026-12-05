import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {prepareReleaseHistory,resolveIdentity} from '../../packages/db/dist/index.js';
import {createV1FeatureBuilder} from '../../packages/prediction/dist/v1-features.js';
import {verifyValveMapParticipants,leagueMapOriginal} from '../../packages/ingestion/dist/valve/league-lineup-evidence.js';
import {pinned,sha} from './research-inputs.mjs';
import {buildPatchPanel} from './score-bo3-738-panel.mjs';

const [root,mode]=process.argv.slice(2);
assert(['write','verify','panel','panel-verify'].includes(mode));
const capture=join(root,'capture'), source=join(capture,'.tools');
const read=async path=>JSON.parse(await readFile(path));
const gaps=await pinned(join(root,'bo3-738-pc1-history-gap-20261205.json'),'4d5521accec9d3e9677cf95311bfcf4e026e3f7b321093e67568166594a227c3');
const aomine=await pinned(join(root,'aomine-history-audit-r2.json'),'f78b3cabbba1ae3938e2a4251d76fa8076c6fb070b31f98fc6552c0fd64734ea');
const prior=await pinned(join(root,'bo3-738-valve-history.json'),'655a795e3ca38240742b98bd342e7cef294828ca4665d44add880f0af2177b22');
const manifest=await pinned(join(capture,'manifest.json'),'55465b35ee0ef01fd694a1d928f95ce8717b0abe6007e9276a2e0587e38c8060');
const results=[
  [prior.checked,'valve-history','bo3-738-history-results-explorer.json','3eb455b8c820430499474b071346fdbd31721760000817378f99a574a3b89cae'],
  [aomine.output.filter(r=>r.status==='participation_confirmed'),'aomine-valve','aomine-history-results-explorer.json','ae4f10a31788d1234fdb84671697076626f4eb486a2325182fa9456779880c7f']
];
const ids=new Set(results.flatMap(([rows])=>rows.map(r=>r.id)));
assert.equal(ids.size,63);
const last=await pinned(join(root,'remaining-sources.json'),'62142628cda5de8eba52206577064248b940fb8b79714a16cf7535267176adac');
assert.equal(sha(last.openDota.body),last.openDota.sha256);
const detail=JSON.parse(last.openDota.body);
assert.equal(String(detail.match_id),'8037707315');
const lastRow={id:String(detail.match_id),series:String(detail.series_id),league:String(detail.leagueid),
  duration:detail.duration,start_time:detail.start_time,radiant:String(detail.radiant_team_id),
  dire:String(detail.dire_team_id),radiant_win:detail.radiant_win};
assert.equal(lastRow.series,'926062');
results.push([[{id:lastRow.id,valveSha256:last.valve.sha256}],null,null,null]);
ids.add(lastRow.id);
const pages=new Map();
for(const [file,ref] of Object.entries(manifest.files).filter(([f])=>f.startsWith('.tools/bo3-history-pages/')&&f.endsWith('.gz'))){
  const bytes=await readFile(join(capture,file));
  assert.equal(sha(bytes),ref.sha256);
  const page=JSON.parse(gunzipSync(bytes));
  assert.equal(sha(page.content),page.payloadSha256);
  for(const row of JSON.parse(page.content).rows.filter(r=>ids.has(r.match_id))){
    if(pages.has(row.match_id)) assert.deepEqual(pages.get(row.match_id),row);
    pages.set(row.match_id,row);
  }
}
const maps=[], firstStart=Math.min(...gaps.series.map(s=>Date.parse(s.cutoffUtc)));
const micros=ms=>String(BigInt(ms)*1000n);
for(const [list,dir,file,digest] of results){
  const receipt=file ? await pinned(join(root,file),digest) : last.openDota;
  assert.equal(sha(receipt.body),receipt.sha256);
  const rows=file ? JSON.parse(receipt.body).rows : [lastRow];
  assert.deepEqual(rows.map(r=>r.id).sort(),list.map(r=>r.id).sort());
  for(const ref of list){
    const r=rows.find(row=>row.id===ref.id), page=pages.get(r.id);
    const v=dir ? await read(join(root,dir,r.id+'.json')) : last.valve;
    assert.equal(sha(v.body),ref.valveSha256??ref.proofSha256);
    assert.equal(v.url,leagueMapOriginal(r.league,r.id));
    const proof=verifyValveMapParticipants({bytes:Buffer.from(v.body),sourceUrl:v.url,fetchedAt:v.fetchedAt,encoding:'identity'},r.league,r.id);
    const raw=JSON.parse(v.body);
    assert(['professional','premium'].includes(page.tier)&&page.lobby_type===1&&raw.lobby_type===1);
    assert.equal(r.series,page.series_id);assert.equal(r.league,page.leagueid);
    assert.equal(r.start_time,page.start_time);assert.equal(r.duration,page.duration);
    assert.equal(raw.start_time,r.start_time);assert.equal(raw.duration,r.duration);
    assert.equal(proof.radiantTeamId,r.radiant);assert.equal(proof.direTeamId,r.dire);
    assert.equal(typeof r.radiant_win,'boolean');assert.equal(raw.match_outcome,r.radiant_win?2:3);
    assert.deepEqual(proof.players.map(p=>[p.playerSlot,p.accountId]),[...page.slots].sort((a,b)=>a[0]-b[0]));
    if(!file) assert.deepEqual(detail.players.map(p=>[p.player_slot,String(p.account_id)]).sort((a,b)=>a[0]-b[0]),proof.players.map(p=>[p.playerSlot,p.accountId]));
    assert((r.start_time+r.duration)*1000<firstStart);
    maps.push({...r,accounts:proof.players.map(p=>p.accountId),payloadSha256:sha(v.body),
      fetchedAt:v.fetchedAt,verifiedAt:[v.fetchedAt,receipt.fetchedAt].sort().at(-1)});
  }
}
const snapshot=maps.map(m=>m.verifiedAt).sort().at(-1);
for(const siblings of Map.groupBy(maps,m=>m.series).values()){
  assert.equal(new Set(siblings.map(m=>[m.league,...[m.radiant,m.dire].sort()].join('/'))).size,1);
}
const catalogMeta=await pinned('.tools/s301-identity/opendota-proplayers-2023-20230411210628.source.json','117ac44ff854492d5c6564bdc2a9d1b453b8b411b0d4a77a262620035015e083');
const catalogBytes=await readFile('.tools/s301-identity/opendota-proplayers-2023-20230411210628.bin');
assert.equal(sha(catalogBytes),'60b72bb589a33f988fb4025ad6856594352c1f23f7a891f60ff7beb02d05d321');
const catalog=JSON.parse(gunzipSync(catalogBytes));
const oldBytes=await readFile('.tools/s301-identity/opendota-proplayers-20220221113525.bin');
assert.equal(sha(oldBytes),'83e062d718cc9b2a4312334595321cd292d1980a56fc20b7ba92be532f419587');
const older=JSON.parse(gunzipSync(oldBytes));
const report={scope:'retrospective_same_account_research_only',snapshot,archives:{}};
for(const [pc,file] of [['pc1','research-history-pc1-copy-pc2/files/.tools/research-history-pc1-20261123-inventory.json'],['pc2','research-history-pc2-20261123-inventory.json']]){
  const ref=gaps.sources.inventories.find(row=>row.pc===pc);
  const inventory=await pinned(join(source,file),ref.sha256);
  const {history}=prepareReleaseHistory(inventory);
  assert.equal(history.sourceFingerprint,ref.sourceFingerprint);
  const baseIds=new Set(inventory.source.candidates.map(m=>m.matchId));
  const identities=[...history.identities];
  // Use account-scoped IDs in an isolated research namespace for previously absent accounts.
  for(const id of [...aomine.identityChecks.map(r=>r.id),'59463394']){
    assert(!identities.some(i=>i.externalAccountId===id));
    const playerId=String(8000000000000000000n+BigInt(id));
    assert(!identities.some(i=>i.playerId===playerId));
    const matches=catalog.filter(p=>String(p.account_id)===id);
    assert.equal(matches.length,1);assert.equal(matches[0].is_pro,true);
    const previous=older.filter(p=>String(p.account_id)===id);
    assert.equal(previous.length,1);
    assert(previous[0].is_pro===true && previous[0].steamid===matches[0].steamid &&
      matches[0].steamid===String(76561197960265728n+BigInt(id)));
    identities.push({playerId,provider:'opendota',externalAccountId:id,status:'verified',eventAt:null,
      knownAt:new Date(catalogMeta.headers.mementoDatetime).toISOString(),fetchedAt:catalogMeta.fetchedAt,
      source:catalogMeta.url,evidenceRef:sha(catalogBytes)+':'+id,observationId:'archived-pro:'+id});
  }
  const additions=maps.map(m=>{
    assert(!baseIds.has(m.id)&&!history.maps.some(r=>r.outcomeReceiptId===m.id));
    const players=m.accounts.map(accountId=>{
      const {playerId,status}=resolveIdentity(identities,accountId,null);
      assert(status==='verified'&&playerId);
      assert.equal(new Set(identities.filter(i=>i.status==='verified'&&i.playerId===playerId).map(i=>i.externalAccountId)).size,1);
      return {playerId,accountId};
    });
    return {matchId:m.id,seriesKey:'opendota:'+m.series,startedAtUs:micros(m.start_time*1000),
      completedAtUs:micros((m.start_time+m.duration)*1000),isPro:true,teamA:players.slice(0,5),teamB:players.slice(5),
      teamAWon:m.radiant_win,outcomeReceiptId:m.id,payloadSha256:m.payloadSha256,fetchedAtUs:micros(Date.parse(m.fetchedAt)),
      labelVerifiedAtUs:micros(Date.parse(m.verifiedAt)),factClocks:[]};
  });
  const allMaps=[...history.maps,...additions];
  if(mode.startsWith('panel')){
    await buildPatchPanel(root,pc,mode,{...history,maps:allMaps,identities,snapshotAtUs:micros(Date.parse(snapshot)),
      sourceFingerprint:sha(JSON.stringify([ref.sourceFingerprint,additions,identities,snapshot]))},inventory,gaps);
    continue;
  }
  const blocked=new Set(gaps.series.map(s=>'opendota:'+s.seriesId));
  const historyMaps=allMaps.filter(m=>!blocked.has(m.seriesKey));
  const fingerprint=sha(JSON.stringify([ref.sourceFingerprint,historyMaps.map(m=>[m.matchId,m.payloadSha256]),identities,snapshot]));
  const build=createV1FeatureBuilder({...history,maps:historyMaps,identities,snapshotAtUs:micros(Date.parse(snapshot)),sourceFingerprint:fingerprint});
  report.archives[pc]=gaps.series.map(series=>{
    const members=[...series.players].sort((a,b)=>a.slot-b.slot).map(p=>({playerId:p[pc].playerId,accountId:p.accountId}));
    const out=build({schemaVersion:1,cutoffAtUs:micros(Date.parse(series.cutoffUtc)),targetMatchId:null,teamA:members.slice(0,5),teamB:members.slice(5),
      lineup:{basis:'actual_lineup_reconstructed',source:'archived first map',revision:'patch-window-v1',selectedAtUs:micros(Date.parse(snapshot))}});
    assert(additions.every(m=>out.history.usedMatchIds.includes(m.matchId)));
    return {seriesId:series.seriesId,cutoffUtc:series.cutoffUtc,status:out.status,reasons:out.reasons,features:out.features,
      members:[...out.teamA,...out.teamB].map(p=>({accountId:p.accountId,maps:p.maps,rating:p.rating})),fingerprint:out.fingerprint};
  });
}
if(mode.startsWith('panel')) process.exit(0);
const bytes=JSON.stringify(report,null,2)+'\n',path=join(root,'bo3-738-elo-replay-r2.json');
if(mode==='write') await writeFile(path,bytes,{flag:'wx'});
else {
  assert.equal(sha(bytes),'19a6164a6fbd6a859b7a977964716fb3c851b60f6b707d73abc1b1e3f1902199');
  assert.equal(await readFile(path,'utf8'),bytes);
}
for(const [pc,rows] of Object.entries(report.archives))console.log(pc,rows.filter(r=>r.status==='ready').length,
  rows.flatMap(r=>r.members.filter(m=>m.maps<5)), rows.find(r=>r.seriesId==='949139').members.find(m=>m.accountId==='250199344'));
console.log(sha(bytes));
