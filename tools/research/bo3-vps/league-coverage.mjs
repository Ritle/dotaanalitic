import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../../packages/db/dist/index.js';
import {PostgresProviderBudget,ProMatchesSchema,ProviderIdSchema} from '../../../packages/ingestion/dist/index.js';
import {requestExplorer} from '../clock-source-http.mjs';
import {readSnapshot,sha} from '../research-inputs.mjs';

function utc(value) {
  const ms=Date.parse(value);
  assert(ms>0 && ms<=Date.now() && new Date(ms).toISOString()===value,'invalid UTC time');
  return ms;
}
function id(value) {
  assert.equal(typeof value,'string');
  return ProviderIdSchema.parse(value);
}
const optionalId=v=>v===null || v==='0'?null:id(v);

// Discovery only. A map can be missing both organizations and its series ID.
export function leagueQuery(league,cutoff) {
  const end=utc(cutoff)/1000;
  return `SELECT count(*)::int AS n,coalesce(json_agg(json_build_array(m.match_id::text,m.start_time,m.series_id::text,m.radiant_team_id::text,m.dire_team_id::text) ORDER BY m.match_id),'[]') AS games
FROM matches m WHERE m.leagueid=${id(league)} AND m.lobby_type=1 AND m.duration>0
AND m.radiant_win IS NOT NULL AND m.start_time+m.duration<${end}`;
}

export function parseLeague(receipt,league,cutoff) {
  assert.equal(receipt.query,leagueQuery(league,cutoff));
  assert.equal(sha(receipt.body),receipt.sha256);
  const end=utc(cutoff);
  assert(utc(receipt.fetchedAt)>=end);
  const {rows,rowCount,err}=JSON.parse(receipt.body);
  assert(err===null && rowCount===1 && Array.isArray(rows) && rows.length===1);
  const [{n,games}]=rows;
  assert(Array.isArray(games) && games.length===n,'truncated league');
  const seen=new Set();
  return games.map(fields=>{
    assert(Array.isArray(fields) && fields.length===5);
    const [map,start,series,a,b]=fields;
    id(map);
    assert(!seen.has(map) && Number.isSafeInteger(start) && start>0 && start*1000<end);
    seen.add(map);
    const radiant=optionalId(a),dire=optionalId(b);
    assert(!radiant || radiant!==dire);
    return {map,start,series:optionalId(series),radiant,dire};
  });
}

// Optional cross-check of a previously captured, completed league. No scores in the report.
export function comparePage(rows,page,league,cutoff) {
  const {source,rawBody}=page;
  assert.equal(source.provider,'opendota');
  assert.equal(source.endpoint,'/leagues/'+id(league)+'/matches');
  assert.equal(sha(rawBody),source.payloadSha256);
  assert(utc(source.fetchedAt)>=utc(cutoff));
  const expected=new Map(rows.map(r=>[r.map,r]));
  for(const m of ProMatchesSchema.parse(JSON.parse(rawBody))) {
    assert.equal(m.leagueid,league);
    const map=m.match_id;
    assert.deepEqual(expected.get(map),{map,start:m.start_time,series:m.series_id??null,
      radiant:m.radiant_team_id??null,dire:m.dire_team_id??null},'league sources disagree');
    expected.delete(map);
  }
  assert.equal(expected.size,0,'incomplete league page');
}

export function coverage(rows,league,local,received,qualifiers=[]) {
  const stages=new Map(qualifiers.map(q=>[q.map,q]));
  assert.equal(stages.size,qualifiers.length,'duplicate qualifier map');
  const index=new Map(local.map(m=>[m.map,m]));
  assert.equal(index.size,local.length);
  const maps=rows.map(r=>{
    const db=index.get(r.map);
    index.delete(r.map);
    const accepted=db && db.league===league && db.start===r.start && db.pro===true && db.complete;
    const status=accepted?'accepted':db?'review':received.has(r.map)?'receipt_only':'absent';
    const q=stages.get(r.map);
    const matched=q && q.sourceMap===r.map && q.start===r.start && r.series && q.series===r.series &&
      r.radiant && r.dire && q.radiant===r.radiant && q.dire===r.dire;
    return {...r,status,known:accepted?db.known:null,stage:matched?q.stage:null,
      catalogConflict:!!q && !matched,tenAccounts:matched?q.tenAccounts:null};
  });
  const localOnly=[...index.keys()].sort();
  const count=fn=>maps.filter(fn).length;
  const totals={maps:maps.length,accepted:count(m=>m.status==='accepted'),full:count(m=>m.known===10),
    absent:count(m=>m.status==='absent'),receiptOnly:count(m=>m.status==='receipt_only'),
    review:count(m=>m.status==='review'),localOnly:localOnly.length};
  // This measures coverage of observed IDs only. It never certifies a whole series.
  const groups=Map.groupBy(maps.filter(m=>m.series),m=>m.series);
  const incompleteSeries=[...groups.values()].filter(g=>g.some(m=>m.status==='accepted') &&
    g.some(m=>m.status!=='accepted')).length;
  const only=m=>m.stage!==null && m.status==='absent';
  const catalogue={matched:count(m=>m.stage!==null),alsoAccepted:count(m=>m.stage!==null && m.status==='accepted'),
    only:count(only),onlyWithTenAccounts:count(m=>only(m) && m.tenAccounts),conflict:count(m=>m.catalogConflict),
    absentFromBoth:count(m=>m.status==='absent' && !m.stage && !m.catalogConflict)};
  return {totals,catalogue,numberedSeries:groups.size,incompleteSeries,localOnly,maps};
}

export async function inspectLeague(url,league,rows) {
  const ids=rows.map(r=>r.map);
  return readSnapshot(url,async client=>{
    const local=await client.query(`SELECT m.id::text AS map,l.opendota_league_id::text AS league,
        (extract(epoch from m.started_at))::float8 AS start,m.is_pro AS pro,
        m.detail_status='complete' AND m.ingest_state='accepted' AS complete,
        count(DISTINCT p.player_id)::int AS known
      FROM matches m LEFT JOIN leagues l ON l.id=m.league_id LEFT JOIN match_players p ON p.match_id=m.id
      WHERE l.opendota_league_id=$1 OR m.id=ANY($2::bigint[])
      GROUP BY m.id,l.opendota_league_id`,[league,ids]);
    const receipts=await client.query(`SELECT DISTINCT provider_match_id AS map FROM provider_ingest_receipts
      WHERE provider='opendota' AND provider_match_id=ANY($1::text[])`,[ids]);
    // The comparison catalogue stores verified five-player sides separately from matches.
    const qualifiers=await client.query(`SELECT c.match_id::text AS map,s.tournament_id::text AS stage,
        x.series_id::text AS series,c.evidence#>>'{map,matchId}' AS "sourceMap",
        extract(epoch from (c.evidence#>>'{map,startedAt}')::timestamptz)::float8 AS start,
        c.evidence#>>'{map,radiant,teamId}' AS radiant,c.evidence#>>'{map,dire,teamId}' AS dire,
        (jsonb_array_length(a)=5 AND jsonb_array_length(b)=5 AND
          (SELECT count(DISTINCT value) FROM jsonb_array_elements_text(a || b)
           WHERE value ~ '^[1-9][0-9]{0,9}$' AND value::numeric<=4294967295)=10) AS "tenAccounts"
      FROM closed_qualifier_candidates c JOIN closed_qualifier_stages s ON s.id=c.stage_id
      JOIN closed_qualifier_selection_maps x ON x.tournament_id=s.selection_id AND x.match_id=c.match_id
      CROSS JOIN LATERAL (SELECT nullif(c.evidence#>'{map,radiant,accounts}','null'::jsonb) AS a,
        nullif(c.evidence#>'{map,dire,accounts}','null'::jsonb) AS b) accounts
      WHERE s.enabled AND s.league_id=$1 AND c.status='verified' AND c.match_id=ANY($2::bigint[])`,[league,ids]);
    return coverage(rows,league,local.rows,new Set(receipts.rows.map(r=>r.map)),qualifiers.rows);
  },{connectionTimeoutMillis:5000,statement_timeout:30000});
}

async function collect(file,league,cutoff) {
  const query=leagueQuery(league,cutoff);
  const db=createDatabase(process.env.DATABASE_URL);
  try {
    const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET||45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET||2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET||45000)});
    const receipt=await requestExplorer(query,budget);
    parseLeague(receipt,league,cutoff);
    await writeFile(file,JSON.stringify(receipt),{flag:'wx'});
    return receipt;
  } finally {await db.destroy();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,league,cutoff,file,out,pageFile,...extra]=process.argv.slice(2);
  assert(['collect','replay'].includes(mode) && out && !extra.length);
  const url=new URL(process.env.DATABASE_URL);
  assert(url.hostname==='127.0.0.1' && url.port==='55440' && !url.search);
  const read=async path=>JSON.parse(await readFile(path));
  let receipt;
  try {receipt=await read(file);}
  catch(e) {
    if(mode!=='collect' || e.code!=='ENOENT')throw e;
    receipt=await collect(file,league,cutoff);
  }
  const rows=parseLeague(receipt,league,cutoff);
  const page=pageFile?await read(pageFile):null;
  if(pageFile)comparePage(rows,page,league,cutoff);
  const result=await inspectLeague(url.href,league,rows);
  const {maps,localOnly,...counts}=result;
  const summary={format:'bo3-league-coverage-v1',purpose:'review_only',league,cutoff,
    checkedAt:new Date().toISOString(),fetchedAt:receipt.fetchedAt,sourceSha:receipt.sha256,
    pageFetchedAt:page?.source.fetchedAt??null,
    pageSha:page?.source.payloadSha256??null,...counts};
  await writeFile(out,JSON.stringify({...summary,localOnly,maps})+'\n',{flag:'wx'});
  console.log(JSON.stringify(summary));
}
