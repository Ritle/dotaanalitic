import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../packages/db/dist/index.js';
import {MatchSchema,parseSource,replaySharedPlayerMap,SharedPlayerMapRegistry} from '../../packages/ingestion/dist/index.js';
import {readSnapshot} from './bo5-first-map-timing.mjs';
import {sha} from './exposure-ledger-core.mjs';

export async function readScope(path){
  const bytes=await readFile(path);
  assert.equal(sha(bytes),'ef02dbd6596e47c7b09da975b6953e4a1740dd729b3de47d6f5dc77904e32cbf','unexpected_audit_scope');
  return JSON.parse(bytes);
}

export async function exposedIds(ids){
  const {rows}=await readSnapshot(process.env.RESEARCH_DATABASE_URL,db=>db.query(
    `SELECT DISTINCT id FROM research_exposure_snapshots CROSS JOIN LATERAL
       jsonb_array_elements_text(snapshot_text::jsonb->'inventory'->'mapIds') id WHERE id=ANY($1::text[])`,[ids]));
  return new Set(rows.map(r=>r.id));
}

export function receiptMap(row){
  // JSONB reorders object keys. Verify the projection on its own bytes and retain
  // the original response digest separately. Never manufacture original bytes.
  const rawBody=JSON.stringify(row.payload);
  const source={provider:'opendota',endpoint:'/matches/'+row.id,adapterVersion:'opendota-projection-replay-v1',
    payloadSha256:sha(rawBody),fetchedAt:row.fetched.toISOString(),knownAt:null};
  const {match,projection}=parseSource({rawBody,source},row.id);
  assert(match && isDeepStrictEqual(projection,row.payload),'invalid_projection');
  assert.deepEqual([match.start_time*1000,match.duration,match.radiant_win,match.leagueid],
    [row.started.getTime(),row.duration,row.winner,row.league],'canonical_result_mismatch');
  const players=match.players.map(p=>[p.player_slot,p.account_id,p.hero_id]).sort((a,b)=>a[0]-b[0]);
  assert.deepEqual(players,row.slots,'canonical_slots_mismatch');
  const record={format:'shared-player-map-v1',matchId:row.id,fetchedAt:source.fetchedAt,
    originalSha256:row.original,projection};
  replaySharedPlayerMap(record,row.id);
  return record;
}

// Compare complete historical observations by slot. A later parse may fill a
// missing lane_role. Every previously reported value must still agree.
export function archiveAgrees(earlier,later){
  const project=(m,prior)=>({...m,players:[...m.players].sort((a,b)=>a.player_slot-b.player_slot).map(p=>{
    const observed=prior?.players.find(old=>old.player_slot===p.player_slot);
    return {...p,lane_role:prior && observed?.lane_role==null?null:p.lane_role??null};
  })});
  return isDeepStrictEqual(project(earlier,null),project(later,earlier));
}

async function loadLocal(ids){
  return readSnapshot(process.env.DATABASE_URL,async db=>(await db.query(`
    SELECT m.id::text AS id,m.started_at AS started,m.duration_seconds AS duration,m.radiant_win AS winner,
      l.opendota_league_id::text AS league,r.fetched_at AS fetched,r.payload_sha256 AS original,r.source_payload AS payload,
      (SELECT jsonb_agg(jsonb_build_array(p.player_slot,p.source_account_id::text,p.hero_id) ORDER BY p.player_slot)
       FROM match_players p WHERE p.match_id=m.id) AS slots
    FROM matches m JOIN leagues l ON l.id=m.league_id
    JOIN LATERAL (SELECT * FROM provider_ingest_receipts r WHERE r.canonical_match_id=m.id
       AND r.provider_match_id=m.id::text AND r.provider='opendota' AND r.adapter_version='opendota-provider-v2'
       AND r.status='accepted' AND r.known_at IS NULL ORDER BY r.fetched_at DESC,r.id DESC LIMIT 1) r ON true
    WHERE m.id=ANY($1::bigint[]) AND m.is_pro IS TRUE AND m.ingest_state='accepted' AND m.detail_status='complete'
    ORDER BY m.id`,[ids])).rows);
}

async function run(mode,scopeFile,output){
  assert(['check','publish'].includes(mode) && scopeFile && output,'expected check|publish SCOPE.json NEW_REPORT.json');
  const scope=await readScope(scopeFile),exposed=await exposedIds(scope.mapIds),ids=[...exposed].sort();
  const remote=new SharedPlayerMapRegistry(createDatabase(process.env.RESEARCH_DATABASE_URL));
  const report={format:'dl30-local-player-map-backfill-v1',mode,checkedAt:new Date().toISOString(),scope:scope.mapIds.length,
    exposed:ids.length,localReceipts:0,eligible:0,existing:0,added:0,rejected:{},conflicts:[],indexedGapIds:[]};
  const missing=new Set(scope.originallyMissing);
  try{
    const local=await loadLocal(ids);
    report.localReceipts=local.length;
    const records=new Map();
    for(const row of local){
      try{records.set(row.id,receiptMap(row));}
      catch(error){const reason=error.code==='ERR_ASSERTION'?error.message.split('\n')[0]:String(error.message).split('\n')[0];
        (report.rejected[reason]??=[]).push(row.id);}
    }
    report.eligible=records.size;
    for(let i=0;i<ids.length;i+=100){
      const batch=ids.slice(i,i+100),before=await remote.find(batch);
      for(const id of batch){
        const row=records.get(id),prior=before.get(id);
        if(!row)continue;
        if(prior){
          if(!isDeepStrictEqual(MatchSchema.parse(prior.projection),MatchSchema.parse(row.projection)))report.conflicts.push(id);
          else report.existing++;
        }else if(mode==='publish'){await remote.publish(row);report.added++;}
      }
      const after=mode==='publish'?await remote.find(batch):before;
      for(const id of batch){
        if(mode==='publish' && records.has(id) && !before.has(id)){
          assert(after.has(id) && isDeepStrictEqual(MatchSchema.parse(after.get(id).projection),
            MatchSchema.parse(records.get(id).projection)),'published_map_readback_mismatch');
        }
        if(missing.has(id)&&after.has(id))report.indexedGapIds.push(id);
      }
    }
    await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    console.log(JSON.stringify({...report,rejected:Object.fromEntries(Object.entries(report.rejected).map(([k,v])=>[k,v.length])),
      conflicts:report.conflicts.length,indexedGapIds:report.indexedGapIds.length}));
  }finally{await remote.close();}
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  assert.equal(process.argv.length,5,'expected check|publish SCOPE.json NEW_REPORT.json');
  await run(...process.argv.slice(2));
}
