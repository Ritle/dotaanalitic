import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createProviderRuntime,MatchSchema,prepareSharedPlayerMap,replaySharedPlayerMap} from '../../packages/ingestion/dist/index.js';
import {readSnapshot} from './bo5-first-map-timing.mjs';
import {sha} from './exposure-ledger-core.mjs';
import {combineSeriesExposure} from './review-series-exposure.mjs';

// Published closed South American qualifier. The DreamLeague 30 main stage
// has a separate holdout and is outside this league and tournament selection.
const leagueId='20359',tournamentId='22178';
const idsDigest='89be8de8dfce009cc34b6ae0a5fedb82990f81b802aaa9697af6405d8a44c28d';
const isDigest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const write=(path,data)=>writeFile(path,JSON.stringify(data,null,2)+'\n',{flag:'wx'});
async function cached(path,build){
  try{return JSON.parse(await readFile(path));}
  catch(error){if(error.code!=='ENOENT')throw error;}
  const data=await build();
  await write(path,data);
  return data;
}

export function verifyExistingOutcome(id,series,observation,protocol){
  replaySharedPlayerMap(protocol,id);
  const map=MatchSchema.parse(protocol.projection);
  assert.deepEqual([map.match_id,map.series_id,map.leagueid,map.radiant_team_id,map.dire_team_id],
    [id,series,leagueId,observation.radiant.teamId,observation.dire.teamId],'qualifier_identity_changed');
  assert.deepEqual([new Date(map.start_time*1000).toISOString(),
    new Date((map.start_time+map.duration)*1000).toISOString(),map.radiant_win],
  [observation.startedAt,observation.endedAt,observation.radiantWon],'qualifier_result_changed');
  const accounts=[...map.players].sort((a,b)=>a.player_slot-b.player_slot).map(p=>p.account_id);
  assert.deepEqual(accounts,[...observation.radiant.accounts,...observation.dire.accounts],'qualifier_accounts_changed');
}

async function main(idsFile,directory){
  assert(/^\.tools[/\\][a-zA-Z0-9_-]+$/.test(directory),'expected private output directory');
  const bytes=await readFile(idsFile);
  assert.equal(sha(bytes),idsDigest,'unexpected input map IDs');
  const ids=bytes.toString().trim().split(/\s+/);
  const url=new URL(process.env.DATABASE_URL);
  assert(['localhost','127.0.0.1'].includes(url.hostname) && url.pathname==='/dota_analytics');
  const registryUrl=new URL(process.env.RESEARCH_DATABASE_URL);
  assert(['postgres:','postgresql:'].includes(registryUrl.protocol),'shared registry URL required');
  const rows=await readSnapshot(process.env.DATABASE_URL,async client=>(await client.query(`
    SELECT c.match_id::text id,m.series_id::text series,c.evidence,c.verified_at AS "verifiedAt"
    FROM closed_qualifier_candidates c
    JOIN closed_qualifier_stages s ON s.id=c.stage_id
    JOIN closed_qualifier_selection_maps m ON m.match_id=c.match_id AND m.tournament_id=s.tournament_id
    WHERE c.match_id=ANY($1::bigint[]) AND c.status='verified' AND s.enabled
      AND s.league_id=$2 AND s.tournament_id=$3 ORDER BY c.match_id`,[ids,leagueId,tournamentId])).rows);
  assert.equal(rows.length,12,'qualifier audit coverage changed');
  for(const {id,series,evidence,verifiedAt} of rows){
    const {map,sources}=evidence;
    assert.deepEqual([map.matchId,sources.membership.seriesId,sources.membership.tournamentId,
      sources.valve.leagueId,sources.opendota.endpoint,sources.stratz.matchId],
    [id,series,tournamentId,leagueId,'/matches/'+id,id]);
    assert(typeof map.radiantWon==='boolean' && map.radiant.accounts.length===5 && map.dire.accounts.length===5);
    assert.equal(new Set([...map.radiant.accounts,...map.dire.accounts]).size,10);
    assert(map.endedAt<map.fetchedAt && map.fetchedAt<=verifiedAt.toISOString());
    assert([sources.opendota.sha,sources.stratz.sha,sources.membership.sourceSha,sources.valve.sha].every(isDigest));
  }
  const seriesKeys=[...new Set(rows.map(r=>JSON.stringify(['opendota',r.series])))].sort();
  assert.equal(seriesKeys.length,5,'unexpected qualifier series count');
  await mkdir(directory,{recursive:true});
  const proofs=await cached(join(directory,'qualifier-provenance.json'),()=>JSON.parse(JSON.stringify(rows)));
  assert.deepEqual(proofs,JSON.parse(JSON.stringify(rows)),'qualifier evidence changed');
  const exposure=await combineSeriesExposure({mapIds:rows.map(r=>r.id),seriesKeys},{
    auditIds:idsDigest,qualifierEvidence:sha(Buffer.from(JSON.stringify(proofs))),adapter:sha(await readFile(new URL(import.meta.url))),
  },registryUrl.href);
  assert(rows.every(r=>exposure.known.mapIds.includes(r.id)) && seriesKeys.every(k=>exposure.known.seriesKeys.includes(k)));
  const runtime=createProviderRuntime(process.env,rows.length+6);
  try{
    for(const {id,series,evidence} of rows){
      const protocol=await cached(join(directory,id+'.json'),async()=>{
        const map=prepareSharedPlayerMap(id,await runtime.client.getMatchSource(id));
        assert(map,'qualifier_detail_incomplete');
        verifyExistingOutcome(id,series,evidence.map,map);
        return map;
      });
      verifyExistingOutcome(id,series,evidence.map,protocol);
    }
    console.log(JSON.stringify({maps:rows.length,series:seriesKeys.length,requestStats:runtime.client.requestStats}));
  }finally{await runtime.close();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  assert.equal(process.argv.length,4,'expected AUDIT_IDS.txt .tools/OUTPUT');
  await main(...process.argv.slice(2));
}
