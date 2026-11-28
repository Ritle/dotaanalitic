import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const pins={
  official:['.tools/blast6-organizer.html','f52512697cd2c862bcdf775f5e5675e8218063245373fc943c08ea91735b8942'],
  valve:['.tools/h3-gqueue-brackets/19099.json','6a55cf032acfd6580ea0c7c85ae120f9ad5446f77d74503e52c8da781b065400'],
  corpus:['.tools/s309-corpus-r2.json','ecf8fefa6b70eb513e00cec59d18c8c1e111f7b47c6fbe434e539253a2b73c9a'],
  clocks:['.tools/bo3-historical-map-metadata-20261123-r2.json','386fba6080da92a2a60f7ce456f68b22ef687c952e797baa68fc8ece9422fded'],
  inventory:['.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'],
  unlisted:['.tools/blast6-unlisted-match.json','efb2804e3c1218802404c07fe293aadbb3d77e78032257132220fbd07788fad7'],
  prior:['.tools/s3-09-bo5-separate-semifinals.json','2f2521aa11f679d676156657e48e904051b26a08b23247d280776bf1244167c2']
};
const officialUrl='https://blast.tv/dota/tournaments/blast-slam-vi/series/a3d29058/liquid-navi';
const mapIds=['8692381181','8692497249','8692691067','8692761931'];
const league='19099', teams=['2163','36'];
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const same=(a,b)=>a.length===b.length && a.toSorted().join('/')===b.toSorted().join('/');
const iso=s=>new Date(s*1000).toISOString();
const seconds=t=>Date.parse(t)/1000;

export function scoreSeries(maps,teams) {
  const score=Object.fromEntries(teams.map(t=>[t,0]));
  assert.equal(new Set(maps.map(m=>m.id)).size,maps.length);
  let end=-Infinity;
  for (const map of maps) {
    const start=seconds(map.startedAt), finish=seconds(map.endedAt);
    assert(Number.isSafeInteger(start) && start>=end && finish>start,'invalid map chronology');
    assert(Object.hasOwn(score,map.winner) && !Object.values(score).includes(3),'invalid series outcome');
    score[map.winner]++;
    end=finish;
  }
  assert(Object.values(score).includes(3),'incomplete series');
  return score;
}

async function run() {
  const input=Object.fromEntries(await Promise.all(Object.entries(pins).map(async ([key,[path,digest]])=>{
    const bytes=await readFile(path);
    assert.equal(sha(bytes),digest,path);
    return [key,key==='official'?bytes.toString('utf8'):JSON.parse(bytes)];
  })));
  const {official,valve,corpus,clocks,inventory,unlisted,prior}=input;
  assert(official.includes('/series/a3d29058/liquid-navi') && official.includes('ID: <!-- -->'+mapIds[0]));
  assert(mapIds.every(id=>official.includes(id)));
  const excludedId=String(unlisted.match_id);
  assert(!official.includes(excludedId) && String(valve.info.league_id)===league);
  const fragments=valve.series_infos.filter(s=>[1064947,1065068].includes(s.series_id));
  assert.equal(fragments.length,2);
  assert(fragments.every(s=>s.series_type===2 && same([s.team_id_1,s.team_id_2].map(String),teams)));
  assert(same([...mapIds,excludedId],fragments.flatMap(s=>s.match_ids.map(String))));
  const groups=corpus.plans.flatMap(p=>p.groups).filter(g=>fragments.some(f=>String(f.series_id)===g.providerSeriesId));
  assert.equal(groups.length,2);
  for (const g of groups) {
    const a=corpus.audit.rows.find(a=>a.providerSeriesId===g.providerSeriesId);
    assert(a.independence==='exposed' && a.terminalObserved===false);
  }
  const byId=new Map(groups.flatMap(g=>g.maps).map(m=>[m.id,m]));
  assert(same([...byId.keys()],mapIds));
  const maps=mapIds.map(id=>{
    const m=byId.get(id), o=m.outcome;
    const rows=clocks.rows.filter(r=>r.match_id===id);
    assert.equal(rows.length,1);
    const [clock]=rows;
    assert(m.isPro && m.ingestState==='accepted' && o.status==='verified' && o.teamAId===m.radiant && o.teamBId===m.dire);
    assert(String(clock.leagueid)===league && m.externalLeague===league && clock.series_type===2);
    assert.equal(clock.series_id,m.linkedProviderSeriesId);
    assert(fragments.some(s=>String(s.series_id)===clock.series_id && s.match_ids.includes(id)));
    assert.equal(m.startedAt,iso(Number(clock.start_time)));
    assert.equal(o.completedAt,iso(Number(clock.start_time)+clock.duration));
    assert(same([m.externalRadiant,m.externalDire],teams));
    return {id,providerSeries:clock.series_id,startedAt:m.startedAt,endedAt:o.completedAt,
      radiant:m.externalRadiant,dire:m.externalDire,winner:o.teamAWon?m.externalRadiant:m.externalDire,
      receiptSha256:o.sourceEvidence.payloadSha256};
  });
  const score=scoreSeries(maps,teams);
  assert.deepEqual(score,{'2163':3,'36':1});
  const game3=maps[2];
  assert(String(unlisted.leagueid)===league && unlisted.series_id===1064947);
  assert(same([unlisted.radiant_team_id,unlisted.dire_team_id].map(String),teams));
  const unlistedEnd=unlisted.start_time+unlisted.duration;
  assert(unlisted.start_time<seconds(game3.startedAt) && unlistedEnd>seconds(game3.startedAt),'expected overlapping lobby');

  const players=inventory.source.candidates.find(m=>m.matchId===mapIds[0]);
  assert.equal(players.outcome.sourceEvidence.payloadSha256,maps[0].receiptSha256);
  const slots=players.players.toSorted((a,b)=>a.playerSlot-b.playerSlot);
  assert.deepEqual(slots.map(p=>p.playerSlot),[0,1,2,3,4,128,129,130,131,132]);
  const accounts=slots.map(p=>p.sourceAccountId);
  assert(new Set(accounts).size===10 && accounts.every(a=>/^[1-9]\d*$/.test(a) && Number(a)<4294967295));
  assert.deepEqual(accounts,players.receiptPlayers.toSorted((a,b)=>a.playerSlot-b.playerSlot).map(p=>p.sourceAccountId));
  const links=inventory.source.identities.filter(i=>i.provider==='opendota');
  const lineups=slots.map(({playerSlot,sourceAccountId})=>{
    const bindings=links.filter(i=>i.externalAccountId===sourceAccountId);
    const verified=bindings.filter(i=>i.status==='verified' && i.evidenceRef);
    assert(verified.length===1 && bindings.every(i=>['verified','provisional'].includes(i.status)));
    const [identity]=verified;
    assert(links.filter(i=>i.status==='verified' && i.playerId===identity.playerId).every(i=>i.externalAccountId===sourceAccountId));
    const aliases=[...official.matchAll(/(?<!\d)(\d+),\\"([^"\\]+)\\"/g)]
      .filter(([,account])=>account===sourceAccountId).map(([,account,name])=>name);
    assert.equal(new Set(aliases).size,1);
    return {team:playerSlot<128?maps[0].radiant:maps[0].dire,playerSlot,account:sourceAccountId,
      playerId:identity.playerId,name:aliases[0]};
  });
  assert.equal(new Set(lineups.map(p=>p.playerId)).size,10);
  const start=maps[0].startedAt;
  const rest=prior.supplemental.rest.map(r=>({...r,seconds:seconds(start)-seconds(r.endedAt)}));
  assert(rest.every(r=>r.seconds>0) && same(rest.map(r=>r.team),teams));
  return {format:'bo5-blast6-final-v1',purpose:'development_reconciliation',registration:'ac7b661',independent:false,
    inputs:pins,officialUrl,league,providerFragments:fragments.map(f=>String(f.series_id)).sort(),maps,score,
    excludedLobby:{id:excludedId,startedAt:iso(unlisted.start_time),endedAt:iso(unlistedEnd),overlaps:game3.id,
      disposition:'absent_from_organizer_and_overlaps_official_map'},
    lineupBasis:'actual_first_map',lineups,previousCutoff:prior.supplemental.cutoff,start,rest,
    restDifferenceSeconds:Math.abs(rest[0].seconds-rest[1].seconds)};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const bytes=JSON.stringify(await run(),null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});
  console.log(sha(bytes));
}
