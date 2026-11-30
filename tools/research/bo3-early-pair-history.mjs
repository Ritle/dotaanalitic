import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {prepareReleaseHistory} from '../../packages/db/dist/v1-release-inventory.js';
import {completeSeries} from './series-five-history.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';

const inputs={
  targets:['.tools/s309-bo3-four-edition-rematch-r1.json','5eee3d95be4d5a2f2ed4b7c8a689326396fb66941152374a59e9ab94ba3b1361'],
  inventory:['.tools/s309-wallachia-replayed-inventory-profiles.json','a48a89f8c05f8edaee7ff3183dc688d8a0c9054ef1437de4658c1d69079bfab1'],
  valve:['.tools/s309-bo3-early-pair-valve-r1.json','21f6c2d3552517e5a276fd37f75fe4d020f588f345f0ddb07da9f17918b97464']
};
const scopes=[
  {target:'968836',league:'18046',maps:['8249212334','8249293464']},
  {target:'987996',league:'18309',maps:['8335553484','8335641604']}
];

function leagueNodes(groups) {
  return groups.flatMap(group=>[...(group.nodes??[]),...leagueNodes(group.node_groups??[])]);
}

export function confirmPrior(scope,target,raw,mapsById,metadata) {
  assert.equal(String(raw.info.league_id),scope.league);
  assert.equal(target.id,scope.target);
  assert.equal(target.eligibleHistorySeries,0);
  const nodes=leagueNodes(raw.node_groups).filter(n=>n.matches?.some(m=>scope.maps.includes(String(m.match_id))));
  const records=raw.series_infos.filter(s=>s.match_ids?.some(id=>scope.maps.includes(String(id))));
  assert.equal(nodes.length,1,'ambiguous bracket membership');
  assert.equal(records.length,1,'ambiguous series catalogue membership');
  const [node]=nodes,[record]=records;
  assert(node.has_started===true && node.is_completed===true && node.node_type===2);
  assert.equal(node.series_id,record.series_id);
  assert.equal(record.series_type,1);
  const maps=record.match_ids.map(String);
  assert.deepEqual(maps.toSorted(),scope.maps.toSorted(),'different full series map list');
  assert.deepEqual(maps.toSorted(),node.matches.map(m=>String(m.match_id)).sort(),'catalogue and bracket map list differ');
  const teams=[node.team_id_1,node.team_id_2].map(String);
  assert.deepEqual(teams.toSorted(),[record.team_id_1,record.team_id_2].map(String).sort());
  const proofs=node.matches.map(result=>{
    const id=String(result.match_id),map=mapsById.get(id),meta=metadata.get(id);
    assert(map?.isPro===true && meta && String(meta.leagueId)===scope.league);
    assert.equal(map.seriesKey,'opendota:'+record.series_id);
    assert.equal(BigInt(map.completedAtUs)-BigInt(map.startedAtUs),BigInt(result.duration)*1000000n);
    const radiant=meta.radiantProviderTeamId,dire=meta.direProviderTeamId;
    assert.equal(map.teamAWon?radiant:dire,String(result.winning_team_id));
    return {id,start:map.startedAtUs,end:map.completedAtUs,radiant,dire,
      teamA:map.teamA.map(p=>p.accountId),teamB:map.teamB.map(p=>p.accountId),radiantWon:map.teamAWon,
      receiptId:map.outcomeReceiptId,payloadSha256:map.payloadSha256};
  });
  const series=completeSeries({id:String(record.series_id),league:scope.league,teams,maps,start:record.start_time},3,proofs);
  assert(series && series.keys.every(Boolean),'incomplete series or roster change');
  assert.deepEqual(series.keys.toSorted(),target.keys.toSorted(),'target lineups differ');
  assert.deepEqual(series.wins,[node.team_1_wins,node.team_2_wins]);
  assert(BigInt(series.end)<BigInt(target.cutoff),'series not completed before target');
  const winnerKey=series.keys[series.teams.indexOf(series.winner)];
  return {target:{id:target.id,league:target.league,cutoff:target.cutoff},leagueName:raw.info.name,
    node:String(node.node_id),nodeGroup:String(node.node_group_id),series,
    targetSideWon:winnerKey===target.keys[0]?'A':'B',proofs};
}

export async function evaluate() {
  const [targets,inventory,source]=await Promise.all(Object.values(inputs).map(pin=>pinned(...pin)));
  assert.equal(source.format,'bo3-early-pair-valve-v1');
  const {history}=prepareReleaseHistory(inventory);
  const wanted=new Set(scopes.flatMap(s=>s.maps));
  const mapById=new Map(history.maps.filter(m=>wanted.has(m.matchId)).map(m=>[m.matchId,m]));
  const metadata=new Map(inventory.metadata.filter(m=>wanted.has(m.matchId)).map(m=>[m.matchId,m]));
  const rows=scopes.map(scope=>{
    assert(!targets.excludedEditions.includes(scope.league));
    const target=targets.rows.find(r=>r.id===scope.target),receipt=source.receipts.find(r=>r.league===scope.league);
    assert.equal(sha(receipt.body),receipt.sha256);
    const url=new URL(receipt.url);
    assert.equal(url.origin+url.pathname,'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001');
    assert.equal(url.searchParams.get('league_id'),scope.league);
    const {body,...valve}=receipt;
    return {...confirmPrior(scope,target,JSON.parse(body),mapById,metadata),valve};
  });
  return {format:'bo3-early-pair-history-v1',purpose:'development_only',independent:false,deployable:false,
    availability:targets.availability,registration:'c964b6b',inputs,rows};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,...extra]=process.argv.slice(2);
  assert(out && !extra.length,'expected a new output path');
  const result=await evaluate(),body=JSON.stringify(result,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(result.rows.map(r=>({target:r.target.id,series:r.series.id,wins:r.series.wins,end:r.series.end}))));
}
