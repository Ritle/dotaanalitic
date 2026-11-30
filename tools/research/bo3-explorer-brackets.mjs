import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {completeSeries} from './series-five-history.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';
import {pinned,sha} from './bo3-premier-details.mjs';

const inputs={
  pilot:['.tools/s309-bo3-rematch-explorer-pilot-r1.json','081f25d93c04308ab501b6f75881825f1e57972f670c1f0a2fb38c462d005e33'],
  targets:['.tools/s309-bo3-four-edition-rematch-r1.json','5eee3d95be4d5a2f2ed4b7c8a689326396fb66941152374a59e9ab94ba3b1361'],
  valve:['.tools/s309-bo3-explorer-brackets-valve-r1.json','46c60e2c3f4dfb5f6498c84bf01214a3eadd0aec4971549d0b9fa4a5196b6d54'],
  opendota:['.tools/s309-bo3-explorer-brackets-maps-r1.json','8865f1b252a13972b09745c9514c014e1c6ac882adedfffea019e707097304b3'],
  stratz:['.tools/s309-bo3-explorer-brackets-stratz-r1.json','fe7fada0b152c63163fe5b2c4ce609ad7551d7a62ebac9dd41a3cbee6aba3a82']
};
const us=s=>String(BigInt(s)*1000000n);
const sorted=xs=>xs.map(String).sort();
function nodesOf(groups) {
  return groups.flatMap(group=>[...group.nodes,...nodesOf(group.node_groups)]);
}

function checkSecondMapSource(s,map) {
  assert(s && String(s.id)===map.id && String(s.leagueId)===map.league);
  assert.deepEqual([s.startDateTime,s.endDateTime,s.didRadiantWin],
    [map.start_time,map.start_time+map.duration,map.radiant_win]);
  assert.deepEqual([String(s.radiantTeamId),String(s.direTeamId)],[map.radiant,map.dire]);
  assert(s.players.every(p=>typeof p.isRadiant==='boolean'));
  for (const radiant of [true,false]) {
    const accounts=s.players.filter(p=>p.isRadiant===radiant).map(p=>String(p.steamAccountId)).sort();
    assert.deepEqual(accounts,map.players.filter(p=>(p[0]<128)===radiant).map(p=>p[1]).sort());
  }
}

export function verifySeries(target,candidates,raw,mapById,second) {
  const {league,series}=candidates[0];
  assert(candidates.every(m=>m.league===league && m.series===series));
  assert.equal(String(raw.info.league_id),league);
  const records=raw.series_infos.filter(s=>String(s.series_id)===series || s.match_ids.some(id=>candidates.some(m=>m.id===String(id))));
  assert.equal(records.length,1,'ambiguous Valve series listing');
  const [info]=records;
  const ids=info.match_ids.map(String);
  assert.equal(String(info.series_id),series);
  assert.deepEqual(ids.toSorted(),sorted(candidates.map(m=>m.id)),'missing or extra map in full series');
  const teams=[info.team_id_1,info.team_id_2].map(String);
  const bestOf=({0:1,1:3,2:5,3:2})[info.series_type];
  assert(bestOf);
  const matching=nodesOf(raw.node_groups).filter(n=>String(n.series_id)===series ||
    n.matches.some(m=>ids.includes(String(m.match_id))));
  assert(matching.length<=1,'ambiguous bracket membership');
  const [node]=matching;
  if (node) {
    assert(node.has_started===true && node.is_completed===true);
    assert.equal(String(node.series_id),series);
    assert.equal(node.node_type,info.series_type+1);
    assert.deepEqual(teams.toSorted(),sorted([node.team_id_1,node.team_id_2]));
    assert.deepEqual(ids.toSorted(),sorted(node.matches.map(m=>m.match_id)));
  }
  const maps=ids.map(id=>{
    const map=mapById.get(id),discovery=candidates.find(c=>c.id===id);
    assert(map && map.league===league && map.series===series && typeof map.radiant_win==='boolean');
    assert(map.lobby_type===1 && ['professional','premium'].includes(map.tier));
    assert.equal(map.start_time,discovery.start);
    assert(map.duration>0 && map.start_time+map.duration===discovery.end);
    const accounts=lineup(map.players.map(([player_slot,account_id])=>({player_slot,account_id})));
    assert(accounts,'missing or duplicate accounts');
    const teamA=accounts.slice(0,5),teamB=accounts.slice(5);
    assert.deepEqual([teamA,teamB].map(t=>t.sort().join('/')).sort(),target.keys.toSorted(),'target lineup differs');
    assert.deepEqual([map.radiant,map.dire].sort(),teams.toSorted());
    if (node) {
      const result=node.matches.find(m=>String(m.match_id)===id);
      assert.equal(map.radiant_win?map.radiant:map.dire,String(result.winning_team_id));
      assert.equal(map.duration,result.duration);
    } else checkSecondMapSource(second['m'+id],map);
    return {id,start:us(map.start_time),end:us(discovery.end),radiant:map.radiant,dire:map.dire,
      teamA,teamB,radiantWon:map.radiant_win};
  }).sort((a,b)=>Number(BigInt(a.start)-BigInt(b.start)));
  assert.equal(maps[0].start,us(info.start_time));
  assert(maps.every((m,i)=>BigInt(m.start)<BigInt(m.end) &&
    (i===0 || BigInt(m.start)>=BigInt(maps[i-1].end))));
  const end=maps.at(-1).end;
  assert(BigInt(end)<BigInt(target.cutoff),'series completed at or after target start');
  const wins=teams.map(team=>maps.filter(m=>(m.radiantWon?m.radiant:m.dire)===team).length);
  const sideKeys=teams.map(team=>{
    const keys=maps.map(m=>(m.radiant===team?m.teamA:m.teamB).join('/'));
    assert(keys.every(k=>k===keys[0]),'accounts changed team across the series');
    return keys[0];
  });
  if (node) {
    const byTeam=new Map([[String(node.team_id_1),node.team_1_wins],[String(node.team_id_2),node.team_2_wins]]);
    assert.deepEqual(wins,teams.map(team=>byTeam.get(team)));
  }
  if (bestOf===2) assert.equal(maps.length,2,'BO2 catalogue is missing a second map');
  const full=bestOf===2?null:completeSeries({id:series,league,teams,maps:ids,start:info.start_time},bestOf,maps);
  if (bestOf!==2) assert(full && full.keys.every(Boolean),'nonterminal score or roster change');
  const winner=full?.winner??(wins[0]===wins[1]?null:teams[wins[0]>wins[1]?0:1]);
  return {target:target.id,league,leagueName:raw.info.name,series,bestOf,node:node?String(node.node_id):null,
    evidence:node?'valve_bracket_and_opendota':'valve_catalogue_opendota_stratz',countsInHistory:bestOf!==2,
    maps,cutoff:target.cutoff,end,teams,wins,winner,winnerTargetSide:winner?(sideKeys[teams.indexOf(winner)]===target.keys[0]?'A':'B'):null};
}

async function evaluate(replay) {
  const [pilot,targets]=await Promise.all([pinned(...inputs.pilot),pinned(...inputs.targets)]);
  const sources={};
  for(const name of ['valve','opendota','stratz']) {
    if (replay) {
      const body=replay.sources[name];
      assert.equal(sha(body),inputs[name][1]);
      sources[name]=body;
    } else {
      const body=await readFile(inputs[name][0],'utf8');
      assert.equal(sha(body),inputs[name][1]);
      sources[name]=body;
    }
  }
  const leagues=new Map(JSON.parse(sources.valve).receipts.map(r=>{
    assert.equal(sha(r.body),r.sha256);
    const url=new URL(r.url);
    assert.equal(url.origin+url.pathname,'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001');
    assert.equal(url.searchParams.get('league_id'),r.league);
    return [r.league,JSON.parse(r.body)];
  }));
  const candidates=pilot.rows.flatMap(r=>r.candidates.filter(m=>!r.expected.includes(m.id)).map(m=>({...m,target:r.id})));
  const ids=[...new Set(candidates.map(m=>m.id))].sort();
  const maps=verifyPage(JSON.parse(sources.opendota),sourceQuery('outcomes',ids));
  assert.deepEqual(maps.map(m=>m.id).sort(),ids);
  const byMap=new Map(maps.map(m=>[m.id,m]));
  const stratz=JSON.parse(sources.stratz);
  assert.equal(stratz.url,'https://api.stratz.com/graphql');
  assert.equal(sha(stratz.body),stratz.sha256);
  const stratzData=JSON.parse(stratz.body);
  assert(!stratzData.errors);
  const rows=[...Map.groupBy(candidates,m=>m.target+'/'+m.series).values()].map(group=>{
    const {target,league}=group[0],row=targets.rows.find(r=>r.id===target);
    assert(!targets.excludedEditions.includes(league));
    return verifySeries(row,group,leagues.get(league),byMap,stratzData.data);
  });
  assert.deepEqual([rows.length,ids.length],[9,25]);
  return {format:'bo3-explorer-brackets-v1',purpose:'development_only',independent:false,deployable:false,
    registration:'b27ff6f',availability:targets.availability,inputs,rows,sources};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [out,replayPath,...rest]=process.argv.slice(2);
  assert(out && !rest.length);
  const replay=replayPath?JSON.parse(await readFile(replayPath,'utf8')):null;
  const result=await evaluate(replay);
  if (replay) assert.deepEqual(result,replay);
  const body=JSON.stringify(result,null,2)+'\n';
  await writeFile(out,body,{flag:'wx'});
  console.log(sha(body),JSON.stringify(result.rows.map(r=>[r.series,r.target,r.bestOf,r.wins,r.evidence,r.winnerTargetSide])));
}
