import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createProviderRuntime,PostgresProviderBudget,retryAfterMilliseconds} from '../../packages/ingestion/dist/index.js';
import {readSnapshot} from './bo5-first-map-timing.mjs';

const [rosterPath,dir,...extra]=process.argv.slice(2);
assert(rosterPath && dir && !extra.length,'Expected pinned round-two roster and private audit directory');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const roster = await readFile(rosterPath);
assert.equal(sha(roster),'f4f6f9fa26931fffbe86cf3bc1e88517515751fa1efdebba1762bed4d7275bb0');
const checkpoint=JSON.parse(roster);
const players = checkpoint.meetings.flatMap(m => m.teams.flatMap(t =>
  t.players.map(p => ({name:p.name,team:t.name,providerPlayer:p.id,selected:p.accountId}))));
assert.equal(new Set(players.map(p=>p.selected)).size,120);
const from='2026-01-01T00:00:00Z', until='2026-12-01T00:00:00Z';
const epoch = iso => Date.parse(iso)/1000;
const id = value => typeof value==='string' && /^[1-9]\d*$/.test(value);
function readBatch(body,batch){
  const {rows,err}=JSON.parse(body);
  assert.equal(err,null,'OpenDota Explorer error');
  assert.deepEqual(rows.map(row=>row.account_id).sort(),[...batch].sort());
  for(const row of rows)
    assert(Array.isArray(row.maps)&&row.maps.every(id)&&new Set(row.maps).size===row.maps.length);
  return rows;
}
await mkdir(dir,{recursive:true});
async function cached(name, fetchReceipt) {
  const file=join(dir,name);
  let receipt;
  try {receipt=JSON.parse(await readFile(file,'utf8'));}
  catch(e) {
    if(e.code!=='ENOENT') throw e;
    receipt=await fetchReceipt();
    await writeFile(file,JSON.stringify(receipt),{flag:'wx'});
  }
  assert.equal(sha(receipt.body),receipt.sha256);
  return receipt;
}

const runtime=createProviderRuntime(process.env);
const limits={rpm:Number(process.env.OPENDOTA_RPM_BUDGET||45),daily:Number(process.env.OPENDOTA_DAILY_BUDGET||2000),
  monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET||45000)};
const budget=new PostgresProviderBudget(runtime.db,limits);
try {
  const registry=await cached('pro-players.json',async()=>{
    const r=await runtime.client.getProPlayers();
    return {fetchedAt:r.source.fetchedAt,sha256:r.source.payloadSha256,body:r.rawBody};
  });
  const names=JSON.parse(registry.body);
  const normalize = s => s.trim().normalize('NFKC').toLowerCase();
  for(const p of players){
    p.otherNameMatches=[...new Set(names.filter(n=>n.name && normalize(n.name)===normalize(p.name))
      .map(n=>String(n.account_id)).filter(n=>n!==p.selected))];
  }
  // These two accounts were separately identified on PlayTime tournament maps.
  const documented={ '407321629':'252737052','1805510664':'1171243748' };
  const {rows:bindingHistory}=await readSnapshot(process.env.DATABASE_URL,db=>db.query(`
    SELECT DISTINCT member->>'providerPlayerId' AS player, member->>'accountId' AS account
    FROM expected_roster_catalogue_bindings b CROSS JOIN LATERAL jsonb_array_elements(b.binding->'players') member
    WHERE b.recorded_at <= $1 AND b.binding->'usable'='true'::jsonb AND member->>'identityStatus'='verified'
      AND member->>'providerPlayerId'=ANY($2::text[]) ORDER BY player,account`,
    [checkpoint.firstPaired.recordedAt,players.map(p=>p.providerPlayer)]));
  for(const p of players){
    const saved=bindingHistory.filter(b=>b.player===p.providerPlayer).map(b=>b.account);
    assert(saved.includes(p.selected),'Selected account missing from saved revisions for '+p.name);
    p.priorSelections=saved.filter(account=>account!==p.selected);
  }
  const accounts=[...new Set(players.flatMap(p=>[p.selected,...p.otherNameMatches,...(documented[p.selected]?[documented[p.selected]]:[])]))].sort();
  const priorOnly=[...new Set(players.flatMap(p=>p.priorSelections).filter(a=>!accounts.includes(a)))].sort();
  const external=new Map(),receipts=[];
  const batches=ids=>Array.from({length:Math.ceil(ids.length/20)},(_,i)=>ids.slice(i*20,i*20+20));
  for(const batch of [...batches(accounts),...batches(priorOnly)]){
    assert(batch.every(a=>id(a)&&BigInt(a)<=4294967295n));
    const query=`SELECT a.account_id::text,ARRAY(SELECT DISTINCT m.match_id::text FROM player_matches p
      JOIN matches m ON m.match_id=p.match_id JOIN leagues l ON l.leagueid=m.leagueid
      WHERE p.account_id=a.account_id AND l.tier IN ('professional','premium') AND m.radiant_win IS NOT NULL
      AND m.lobby_type=1 AND p.player_slot IN (0,1,2,3,4,128,129,130,131,132)
      AND m.duration>0 AND m.start_time>=${epoch(from)} AND m.start_time+m.duration<${epoch(until)}
      ORDER BY m.match_id::text) AS maps FROM (VALUES ${batch.map(a=>'('+a+'::bigint)').join(',')}) a(account_id)`;
    const receipt=await cached('ids-'+sha(query).slice(0,20)+'.json',async()=>{
      await budget.beforeRequest();
      const headers={Accept:'application/json'};
      if(process.env.OPENDOTA_API_KEY) headers.Authorization='Bearer '+process.env.OPENDOTA_API_KEY;
      const r=await fetch('https://api.opendota.com/api/explorer?'+new URLSearchParams({sql:query}),
        {headers,redirect:'error',signal:AbortSignal.timeout(45000)});
      const remaining=p=>{const v=r.headers.get('x-rate-limit-remaining-'+p);return v!==null&&/^\d+$/.test(v)?Number(v):null;};
      await budget.observe(r.status,retryAfterMilliseconds(r.headers.get('retry-after'),Date.now()),
        {minute:remaining('minute'),day:remaining('day'),month:remaining('month')});
      assert.equal(r.status,200,'OpenDota Explorer HTTP '+r.status);
      const body=await r.text();
      readBatch(body,batch);
      return {query,fetchedAt:new Date().toISOString(),body,sha256:sha(body)};
    });
    assert.equal(receipt.query,query);
    for(const row of readBatch(receipt.body,batch)){
      external.set(row.account_id,row.maps);
    }
    receipts.push({sha256:receipt.sha256,fetchedAt:receipt.fetchedAt});
  }
  const pairs=[...external].flatMap(([account,maps])=>maps.map(map=>({account,map})));
  const audit=await readSnapshot(process.env.DATABASE_URL,async db=>{
    const {rows}=await db.query(`SELECT e.account,e.map,CASE WHEN m.id IS NULL THEN 'absent'
      WHEN m.is_pro IS NOT TRUE OR m.detail_status<>'complete' OR m.ingest_state='conflict'
        OR m.radiant_win IS NULL OR coalesce(m.duration_seconds,0)<=0 THEN 'ineligible'
      WHEN EXISTS (SELECT FROM match_players mp JOIN players p ON p.id=mp.player_id
        WHERE mp.match_id=m.id AND p.opendota_account_id=e.account::bigint) THEN 'linked'
      ELSE 'missing_player' END AS status FROM jsonb_to_recordset($1::jsonb) e(account text,map text)
      LEFT JOIN matches m ON m.id=e.map::bigint`,[JSON.stringify(pairs)]);
    const byAccount=Map.groupBy(rows,r=>r.account);
    const counts=account=>{
      const entries=byAccount.get(account)??[];
      const n=status=>entries.filter(r=>r.status===status).length;
      return {account,source:entries.length,linked:n('linked'),absent:n('absent'),ineligible:n('ineligible'),
        missingPlayer:n('missing_player'),absentMapIds:entries.filter(r=>r.status==='absent').map(r=>r.map).sort()};
    };
    const selected=new Set(players.map(p=>p.selected));
    const primary=rows.filter(r=>selected.has(r.account));
    const played=new Set([...selected,...Object.values(documented)]);
    const withDocumented=rows.filter(r=>played.has(r.account));
    const absent=[...new Set(primary.filter(r=>r.status==='absent').map(r=>r.map))].sort();
    const {rows:[runs]}=await db.query(`SELECT count(DISTINCT r.id)::int AS jobs,
      count(DISTINCT member->>'accountId')::int AS "selectedAccounts"
      FROM player_history_runs r CROSS JOIN LATERAL jsonb_array_elements(r.bindings) member
      WHERE r.operation='import' AND member->>'accountId'=ANY($1::text[])`,[[...selected]]);
    const {rows:[trace]}=await db.query(`WITH personal AS (
        SELECT DISTINCT entry->>'matchId' AS map FROM player_history_runs r
        CROSS JOIN LATERAL jsonb_array_elements(r.report->'maps') entry WHERE r.operation='import'
      )
      SELECT count(*) FILTER(WHERE EXISTS(SELECT FROM personal p WHERE p.map=m.id))::int AS "inPersonalReports",
        count(*) FILTER(WHERE EXISTS(SELECT FROM provider_ingest_receipts r WHERE r.provider='opendota'
          AND r.provider_match_id=m.id))::int AS "withImportReceipt"
      FROM unnest($1::text[]) m(id)`,[absent]);
    return {from,until,checkedAt:new Date().toISOString(),rosterSha256:sha(roster),registrySha256:registry.sha256,receipts,
      selectedMaps:new Set(primary.map(r=>r.map)).size,absentMaps:absent.length,absentMapIds:absent,trace,runs,
      includingDocumented:{maps:new Set(withDocumented.map(r=>r.map)).size,
        absent:new Set(withDocumented.filter(r=>r.status==='absent').map(r=>r.map)).size},
      players:players.map(p=>({name:p.name,team:p.team,selected:counts(p.selected),priorSelections:p.priorSelections.map(counts),
        sameNameCandidates:p.otherNameMatches.map(counts),documentedAccount:documented[p.selected]?counts(documented[p.selected]):null}))};
  });
  const path=join(dir,'coverage-'+audit.checkedAt.replace(/[:.]/g,'-')+'.json');
  await writeFile(path,JSON.stringify(audit,null,2)+'\n',{flag:'wx'});
  console.log(path);
}finally{await runtime.close();}
