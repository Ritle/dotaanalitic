import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {createProviderRuntime,MatchSchema,parseSource,replaySharedPlayerMap,SharedPlayerMapRegistry} from '../../packages/ingestion/dist/index.js';
import {readQualifierStratz,verifyQualifierMap} from '../../apps/worker/dist/qualifier-sources.js';
import {exposedIds} from './backfill-shared-player-history.mjs';
import bracket from '../../docs/evidence/blast-ix-china-qualifier-brackets.json' with {type:'json'};
import staticStages from '../../packages/db/src/reviewed-qualifiers.json' with {type:'json'};

const [output,reviewedOutput]=process.argv.slice(2);
assert(output && process.argv.length<=4,'expected new report path and optional reviewed stage output');
const directory='.tools/blast-ix-china-qualifier-protocols';
const digest=value=>createHash('sha256').update(value).digest('hex');
async function cached(name,read){
  const path=directory+'/'+name+'.json';
  try{return JSON.parse(await readFile(path,'utf8'));}
  catch(error){if(error.code!=='ENOENT')throw error;}
  const data=await read();
  await writeFile(path,JSON.stringify(data),{flag:'wx',mode:0o600});
  return data;
}

const league='20389',stage=bracket.stage;
const reviewed=bracket.leagues.find(x=>String(x.leagueId)===league);
const packet=JSON.parse((await readFile('.tools/blast-qualifier-grids-20261202.json','utf8')).trimStart());
const valve=packet.grids.find(g=>g.sha256===bracket.sources.find(s=>s.url.includes('league_id='+league+'&')).sha256);
assert.equal(digest(valve.raw),valve.sha256);
const native=JSON.parse(valve.raw);
assert.equal(String(native.info.league_id),league);
const ids=reviewed.meetings.flatMap(m=>m.nativeMaps);
assert.equal(ids.length,14);
assert.equal(new Set(ids).size,14);
const exposed=await exposedIds(ids);
const registry=new SharedPlayerMapRegistry(createDatabase(process.env.RESEARCH_DATABASE_URL));
const runtime=createProviderRuntime(process.env,45);
const maps=[],verifiedMaps=[],counts=new Map();
try{
  await mkdir(directory,{recursive:true});
  const shared=await registry.find(ids);
  const catalogue=await cached('league',async()=>{
    const response=await runtime.client.getLeagues();
    return {entry:response.data.find(x=>x.leagueid===league),source:response.source};
  });
  assert.equal(catalogue.entry.leagueid,league);
  const token=process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
  for(const meeting of reviewed.meetings){
    for(const id of meeting.nativeMaps){
      const segments=native.series_infos.filter(s=>s.match_ids?.map(String).includes(id));
      assert.equal(segments.length,1,'ambiguous Valve map');
      const series=segments[0];
      assert(meeting.nativeSegments.includes(Number(series.series_id)));
      const open=await cached(id+'-od',async()=>{
        const record=shared.get(id);
        const obs=record?replaySharedPlayerMap(record,id):await runtime.client.getMatchSource(id);
        const {projection,match}=parseSource(obs,id);
        assert(match,'invalid OpenDota protocol');
        return {projection,sha256:record?.originalSha256??obs.source.payloadSha256,fetchedAt:obs.source.fetchedAt};
      });
      const stratz=await cached(id+'-stratz',async()=>{
        assert(token,'STRATZ token required for uncached maps');
        for(let attempt=0;;attempt++){
          try{return await readQualifierStratz(runtime.db,token,id);}
          catch(error){
            if(attempt>=2||error.reason!=='rate_limited'||error.retryAfterMs<=0||error.retryAfterMs>60000)throw error;
            await delay(error.retryAfterMs+100);
          }
        }
      });
      const od=MatchSchema.parse(open.projection);
      assert(!od.series_id||od.series_id===String(series.series_id));
      assert.deepEqual([od.radiant_team_id,od.dire_team_id].sort(),meeting.nativeTeams.map(String).sort());
      const map=verifyQualifierMap(od,stratz.map,league,id,new Date(stage.from),new Date(stage.until),open.fetchedAt);
      assert(map.radiant.accounts && map.dire.accounts,'incomplete qualifier lineup');
      verifiedMaps.push(map);
      const previous=staticStages.filter(s=>s.externalLeagueId===league).flatMap(s=>s.maps).find(m=>m.matchId===id);
      if(previous){
        assert.deepEqual([map.startedAt,map.endedAt,map.radiantWon],[previous.startedAt,previous.endedAt,previous.radiantWon]);
        for(const side of ['radiant','dire']){
          assert.equal(map[side].teamId,previous[side].teamId);
          assert.deepEqual([...map[side].accounts].sort(),[...previous[side].accounts].sort());
        }
      }
      for(const side of [map.radiant,map.dire]){
        for(const account of side.accounts??[])counts.set(account,(counts.get(account)??0)+1);
      }
      maps.push({id,series:String(series.series_id),meeting:String(meeting.matchId),exposed:exposed.has(id),
        completeSides:Number(Boolean(map.radiant.accounts))+Number(Boolean(map.dire.accounts)),
        openDotaSha256:open.sha256,openDotaFetchedAt:open.fetchedAt,stratzSha256:stratz.sha,stratzFetchedAt:stratz.fetchedAt});
    }
  }
  const data=await runtime.db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const accepted=await sql`SELECT id FROM matches WHERE id=ANY(${ids}::bigint[]) AND is_pro IS TRUE AND ingest_state='accepted'`.execute(tx);
    const collected=await sql`SELECT c.match_id AS id FROM closed_qualifier_candidates c JOIN closed_qualifier_stages s ON s.id=c.stage_id
      WHERE s.enabled AND s.tournament_id=${stage.id} AND c.status='verified' AND c.match_id=ANY(${ids}::bigint[])`.execute(tx);
    const visible=new Set([...staticStages.filter(s=>s.externalLeagueId===league).flatMap(s=>s.maps.map(m=>m.matchId)),...collected.rows.map(r=>r.id)]);
    const evidence=await readAccountEvidence(tx,[...counts.keys()]);
    const accounts=[...counts].map(([account,maps])=>({account,maps,...resolveIdentity(evidence.filter(e=>e.externalAccountId===account),account,null)}));
    const playerIds=accounts.flatMap(a=>a.playerId?[a.playerId]:[]);
    const names=await sql`SELECT id,nickname FROM players WHERE id=ANY(${playerIds}::bigint[])`.execute(tx);
    return {workingProMaps:accepted.rows.map(r=>r.id).sort(),existingComparisonMaps:ids.filter(id=>visible.has(id)).sort(),
      players:accounts.map(a=>({account:a.account,maps:a.maps,status:a.status,playerId:a.playerId,
        name:names.rows.find(n=>n.id===a.playerId)?.nickname??null})).sort((a,b)=>b.maps-a.maps||a.account.localeCompare(b.account))};
  });
  const report={stage:String(stage.id),league,checkedAt:new Date().toISOString(),tier:catalogue.entry.tier,
    leagueSourceSha256:catalogue.source.payloadSha256,valveSha256:valve.sha256,sharedProtocols:shared.size,maps,...data};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  if(reviewedOutput){
    const previous=staticStages.find(s=>s.externalLeagueId===league);
    assert(previous);
    const reviewedAt=new Date().toISOString();
    const revision=digest(JSON.stringify([bracket.revision,maps]));
    const stageEvidence={tournamentId:String(stage.id),externalLeagueId:league,stage:previous.stage,reviewedAt,revision,
      maps:verifiedMaps.map(({matchId,startedAt,endedAt,radiant,dire})=>({matchId,startedAt,endedAt,
        accounts:[...radiant.accounts,...dire.accounts]}))};
    await writeFile(reviewedOutput,JSON.stringify([stageEvidence],null,2)+'\n',{flag:'wx'});
  }
  console.log({maps:maps.length,complete:maps.filter(m=>m.completeSides===2).length,accounts:counts.size,
    verified:data.players.filter(p=>p.status==='verified').length,openDotaCalls:runtime.client.requestsUsed,tier:report.tier});
}finally{await registry.close();await runtime.close();}
