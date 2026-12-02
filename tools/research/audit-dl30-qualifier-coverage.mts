import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {open} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {createDatabase,sql} from '../../packages/db/dist/index.js';
import {createProviderRuntime} from '../../packages/ingestion/dist/index.js';
import {collectQualifiers} from '../../apps/worker/src/qualifier-worker.ts';
import {readQualifierStratz} from '../../apps/worker/src/qualifier-sources.ts';
import {testDatabase} from '../../tests/helpers/postgres.ts';

const regions = ['22193','22180','22179','22178','22177'];
const revision = '6d881e7ba09e05ac9a437c3ca5056b251f904c317f3ef86b0f79089429417787';
const output = process.argv[2];
assert(output && process.argv.length===3,'Pass a new JSON output file');
const url = new URL(process.env.DATABASE_URL ?? '');
assert(['127.0.0.1','localhost'].includes(url.hostname),'Audit requires local PostgreSQL for temporary databases and provider quotas');
const token = process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
assert(token,'STRATZ_API_TOKEN is required');
const codeRevision = execFileSync('git',['rev-parse','HEAD'],{cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'}).trim();

type SourceRead = {sha?:string;fetchedAt?:string;error?:string;retryAfterMs?:number};
type Attempt = {mapId:string;openDota?:SourceRead;stratz?:SourceRead;result:string;differences?:string[]};
type JobClient = ReturnType<ReturnType<typeof createProviderRuntime>['clientForJob']>;
type OpenData = Awaited<ReturnType<JobClient['getMatch']>>['data'];

function errorReceipt(error:unknown):SourceRead {
  if (!error || typeof error!=='object') return {error:'source_error'};
  const code = 'code' in error ? error.code : 'reason' in error ? error.reason : null;
  const wait = 'retryAfterMs' in error ? error.retryAfterMs : null;
  return {error:typeof code==='string' && /^[a-z_]{1,60}$/.test(code) ? code : 'source_error',
    retryAfterMs:typeof wait==='number' && Number.isFinite(wait) ? Math.max(0,wait) : undefined};
}

function differences(od:OpenData,native:unknown,expected:{seriesId:string;radiantId:string;direId:string}) {
  if (!native || typeof native!=='object') return ['stratz_map_missing'];
  const s = native as Record<string,unknown>;
  const facts = [
    ['match_id',od.match_id,String(s.id)],['league',od.leagueid,String(s.leagueId)],
    ['start',od.start_time,s.startDateTime],['duration',od.duration,s.durationSeconds],
    ['outcome',od.radiant_win,s.didRadiantWin],['radiant_team',od.radiant_team_id,String(s.radiantTeamId)],
    ['dire_team',od.dire_team_id,String(s.direTeamId)],['membership_radiant_team',od.radiant_team_id,expected.radiantId],
    ['membership_dire_team',od.dire_team_id,expected.direId],['membership_series',od.series_id??expected.seriesId,expected.seriesId],
  ];
  return facts.filter(([,a,b])=>a!==b).map(([field])=>String(field));
}

const runtime = createProviderRuntime(process.env,3);
let file:Awaited<ReturnType<typeof open>>|undefined;
try {
  file = await open(output,'wx',0o600);
  const startedAt = new Date().toISOString();
  const quota = (await sql<{remaining:number}>`SELECT CASE WHEN day_start=date_trunc('day',now(),'UTC')
    THEN greatest(0,250-requests_used) ELSE 250 END AS remaining FROM role_profile_stratz_quota`.execute(runtime.db)).rows[0];
  console.log('STRATZ local daily budget remaining',quota?.remaining??250);
  const audit = await testDatabase();
  try {
    await sql`INSERT INTO app_users(login,password_hash) VALUES('temporary-qualifier-audit',repeat('x',60))`.execute(audit.db);
    await sql`INSERT INTO closed_qualifier_stages
      (tournament_id,selection_id,league_id,label,bracket_url,starts_at,ends_at,confirmed_by,next_scan,scan_status)
      SELECT r.tournament_id,r.tournament_id,r.league_id,r.label,'https://www.opendota.com/leagues/20359',
        r.starts_at,r.ends_at,u.id,'infinity','reviewed_list'
      FROM closed_qualifier_selections r CROSS JOIN app_users u
      WHERE r.tournament_id=ANY(${regions}::bigint[]) AND r.source_sha=${revision}`.execute(audit.db);
    await sql`INSERT INTO closed_qualifier_candidates(stage_id,match_id,discovery_sha,discovered_at)
      SELECT s.id,m.match_id,r.valve_sha,r.valve_fetched_at FROM closed_qualifier_stages s
      JOIN closed_qualifier_selections r ON r.tournament_id=s.selection_id
      JOIN closed_qualifier_selection_maps m ON m.tournament_id=s.selection_id`.execute(audit.db);
    const selection = (await sql<{mapId:string;stageId:string;seriesId:string;radiantId:string;direId:string;membershipSha:string}>`
      SELECT match_id AS "mapId",m.tournament_id AS "stageId",series_id AS "seriesId",radiant_team_id AS "radiantId",
        dire_team_id AS "direId",membership_sha AS "membershipSha" FROM closed_qualifier_selection_maps m
      JOIN closed_qualifier_stages s ON s.selection_id=m.tournament_id ORDER BY match_id
    `.execute(audit.db)).rows;
    assert.equal(selection.length,161);
    const byId = new Map(selection.map(row=>[row.mapId,row]));
    const attempts:Attempt[] = [];

    async function tick() {
      const od = runtime.clientForJob();
      let attempt:Attempt|undefined;
      let stratzMap:unknown;
      const result = await collectQualifiers(audit.db,()=>({getMatch:async id=>{
        assert(attempt && id===attempt.mapId);
        try {
          const value = await od.getMatch(id);
          attempt.openDota = {sha:value.source.payloadSha256,fetchedAt:value.source.fetchedAt};
          attempt.differences = differences(value.data,stratzMap,byId.get(id)!);
          return value;
        }catch(error){attempt.openDota=errorReceipt(error);throw error;}
      }}),token,{
        discover:async()=>{throw new Error('Unexpected discovery for reviewed stage');},
        stratz:async(_db,credential,id)=>{
          attempt = {mapId:id,result:'attempting'};
          try {
            const value = await readQualifierStratz(runtime.db,credential,id);
            attempt.stratz = {sha:value.sha,fetchedAt:value.fetchedAt};
            stratzMap = value.map;
            return value;
          }catch(error){attempt.stratz=errorReceipt(error);throw error;}
        },
      });
      if (attempt) {
        attempt.result=result;
        attempts.push(attempt);
      }
      return attempt;
    }

    async function pass(max:number) {
      for (let i=0;i<max;i++) {
        const attempt = await tick();
        if (!attempt) break;
        if ((i+1)%25===0) console.log('Queue attempts',attempts.length,'last status',attempt.result);
        const wait = Math.max(attempt.stratz?.retryAfterMs??0,attempt.openDota?.retryAfterMs??0);
        if (wait>120000) break;
        await delay(Math.max(1400,wait));
      }
    }
    await pass(selection.length);
    // Retry transport and short quota failures once on this temporary queue.
    const extra = attempts.filter(a=>{
      const wait = Math.max(a.stratz?.retryAfterMs??0,a.openDota?.retryAfterMs??0);
      return wait<=120000 && ['rate_limited','source_error'].includes(a.result);
    }).map(a=>a.mapId);
    if (extra.length) {
      await sql`UPDATE closed_qualifier_candidates SET next_check=now() WHERE match_id=ANY(${extra}::bigint[])
        AND status IN ('rate_limited','source_error')`.execute(audit.db);
      await pass(selection.length);
    }
    const results = (await sql<{mapId:string;status:string;radiantComplete:boolean;direComplete:boolean;radiantWon:boolean|null}>`
      SELECT match_id AS "mapId",status,
        coalesce(jsonb_typeof(evidence#>'{map,radiant,accounts}')='array',false) AS "radiantComplete",
        coalesce(jsonb_typeof(evidence#>'{map,dire,accounts}')='array',false) AS "direComplete",
        (evidence#>>'{map,radiantWon}')::boolean AS "radiantWon"
      FROM closed_qualifier_candidates ORDER BY match_id
    `.execute(audit.db)).rows;
    assert.deepEqual(results.map(r=>r.mapId),selection.map(r=>r.mapId));
    const rows = selection.map((row,i)=>({...row,...results[i],attempts:attempts.filter(a=>a.mapId===row.mapId)}));
    const summary = regions.map(stageId=>{
      const scope = rows.filter(r=>r.stageId===stageId);
      const statuses:Record<string,number> = {};
      for (const row of scope) statuses[row.status]=(statuses[row.status]??0)+1;
      return {stageId,total:scope.length,verified:statuses.verified??0,
        bothLineups:scope.filter(r=>r.radiantComplete&&r.direComplete).length,
        onlyOneLineup:scope.filter(r=>r.radiantComplete!==r.direComplete).length,statuses};
    });
    const report = {format:'dl30-qualifier-detail-coverage-v1',revision,codeRevision,startedAt,
      finishedAt:new Date().toISOString(),summary,rows};
    await file.writeFile(JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify(summary));
  }finally{await audit.close();}
}finally{await runtime.close();await file?.close();}
