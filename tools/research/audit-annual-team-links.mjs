import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {createDatabase,PandaScoreQuotaRepository,sql} from '../../packages/db/dist/index.js';
import {DurablePandaScoreBudget,retryAfterMilliseconds} from '../../packages/ingestion/dist/index.js';

const id=value=>Number.isSafeInteger(value)&&value>0;
const time=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
const nullableText=value=>value===null||typeof value==='string';
function validStage(s){
  return id(s?.id)&&typeof s.name==='string'&&time(s.begin_at)&&(s.end_at===null||time(s.end_at))&&
    nullableText(s.tier)&&id(s.serie?.id)&&nullableText(s.serie.full_name)&&typeof s.league?.name==='string'&&
    Array.isArray(s.teams)&&s.teams.every(t=>id(t?.id)&&typeof t.name==='string'&&t.name.trim());
}
const positiveAccount=/^[1-9][0-9]{0,9}$/;
const sortId=(a,b)=>a.localeCompare(b,'en',{numeric:true});
const normalize=name=>name.normalize('NFKC').trim().replace(/\s+/gu,' ').toLowerCase();
const [year,output,...extra]=process.argv.slice(2);
assert(/^20[0-9]{2}$/.test(year??'')&&/^\.tools\/[a-zA-Z0-9_-]+\.json$/.test(output??'')&&!extra.length,
  'Usage: audit-annual-team-links.mjs YYYY .tools/NEW_REPORT.json');
const from=new Date(`${year}-01-01T00:00:00+03:00`).toISOString();
const until=new Date(`${Number(year)+1}-01-01T00:00:00+03:00`).toISOString();

async function catalogue(budget,ranges){
  const stages=[],counts=[];
  let total=null;
  for(let page=1;page<=30;page++){
    const url=new URL('https://api.pandascore.co/dota2/tournaments');
    url.search=new URLSearchParams({...ranges,per_page:'100',sort:'begin_at,id',page:String(page)});
    await budget.beforeRequest();
    const response=await fetch(url,{headers:{Authorization:`Bearer ${process.env.PANDASCORE_API_TOKEN}`},
      redirect:'error',signal:AbortSignal.timeout(20000)});
    const remaining=response.headers.get('x-ratelimit-remaining');
    await budget.observe(response.status,retryAfterMilliseconds(response.headers.get('retry-after'),Date.now()),
      remaining===null?null:Number(remaining));
    assert(response.ok,`PandaScore HTTP ${response.status}`);
    const header=response.headers.get('x-total');
    assert(/^\d+$/.test(header??''),'PandaScore catalogue count unavailable');
    total??=Number(header);
    assert.equal(Number(header),total,'Catalogue changed during pagination');
    const parsed=await response.json();
    assert(Array.isArray(parsed)&&parsed.length<=100&&parsed.every(validStage),'Invalid PandaScore stage page');
    counts.push(parsed.length);
    stages.push(...parsed);
    if(stages.length>=total)break;
    assert.equal(parsed.length,100,'Catalogue pagination ended before advertised total');
  }
  assert.equal(stages.length,total,'Catalogue exceeds page budget');
  assert.equal(new Set(stages.map(s=>s.id)).size,total,'Duplicate stage IDs');
  return {stages,counts};
}

async function localData(db){
  return db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    const {snapshot}= (await sql`SELECT transaction_timestamp() AS snapshot`.execute(tx)).rows[0];
    const {rows:organizations}=await sql`SELECT id AS local_id,opendota_team_id AS native_id,name
      FROM teams WHERE opendota_team_id IS NOT NULL ORDER BY opendota_team_id`.execute(tx);
    const {rows:links}=await sql`SELECT panda_team_id AS panda,opendota_team_id AS native,revoked_at IS NULL AS active
      FROM tournament_history_organizations ORDER BY panda_team_id,confirmed_at`.execute(tx);
    const {rows:cards}=await sql`SELECT p.external_team_id AS panda,p.team_id AS local_id,t.opendota_team_id AS native_id,t.name
      FROM provider_team_catalogue p JOIN teams t ON t.id=p.team_id WHERE p.provider='pandascore'`.execute(tx);
    const {rows:bindings}=await sql`SELECT DISTINCT ON (b.provider_team_id) b.provider_team_id AS panda,b.team_id AS local_id,
      t.opendota_team_id AS native_id,b.binding->'players' AS players
      FROM expected_roster_catalogue_bindings b JOIN teams t ON t.id=b.team_id
      ORDER BY b.provider_team_id,b.recorded_at DESC,b.id DESC`.execute(tx);
    const {rows:history}=await sql`
      WITH pro AS (
        SELECT id,started_at,league_id,radiant_team_id,dire_team_id
        FROM matches
        WHERE is_pro IS TRUE AND ingest_state<>'conflict' AND radiant_win IS NOT NULL AND duration_seconds>0
          AND started_at>=${from}::timestamptz AND started_at<${until}::timestamptz
          AND started_at+make_interval(secs=>duration_seconds)<=${snapshot}::timestamptz
      )
      SELECT m.id,m.started_at,l.opendota_league_id AS league,l.name AS league_name,
        s.side,t.opendota_team_id AS native,
        ARRAY(SELECT p.source_account_id::text FROM match_players p WHERE p.match_id=m.id AND p.side=s.side
          AND p.source_account_id IS NOT NULL ORDER BY p.player_slot) AS accounts
      FROM pro m CROSS JOIN LATERAL (VALUES ('radiant',m.radiant_team_id),('dire',m.dire_team_id)) s(side,team)
        LEFT JOIN teams t ON t.id=s.team LEFT JOIN leagues l ON l.id=m.league_id ORDER BY m.started_at,m.id,s.side
    `.execute(tx);
    return {snapshot,organizations,links,cards,bindings,history};
  });
}

function listTeams(stages){
  const teams=new Map();
  for(const s of stages)for(const t of s.teams){
    const id=String(t.id);
    if(!teams.has(id))teams.set(id,{id,name:t.name,names:new Set(),stages:new Set()});
    const team=teams.get(id);
    team.name=t.name;
    team.names.add(t.name);
    team.stages.add(s.id);
  }
  return [...teams.values()].sort((a,b)=>sortId(a.id,b.id));
}

function compare(team,local,byName,byNative){
  const card=local.cards.find(r=>r.panda===team.id);
  const binding=local.bindings.find(r=>r.panda===team.id);
  const decisions=local.links.filter(r=>r.panda===team.id);
  const activeIds=[...new Set([card?.native_id,binding?.native_id,...decisions.filter(r=>r.active).map(r=>r.native)].filter(Boolean))].sort(sortId);
  const rejected=new Set(decisions.filter(r=>!r.active).map(r=>r.native));
  const candidates=new Map();
  const candidate=id=>{
    if(!candidates.has(id))candidates.set(id,{id,name:byNative.get(id).name,exactName:false,annualMaps:0,fourOrFiveMaps:0,examples:[]});
    return candidates.get(id);
  };
  for(const name of team.names)for(const id of byName.get(normalize(name))??[])candidate(id).exactName=true;
  const verified=new Set(binding?.players.filter(p=>p.identityStatus==='verified'&&p.localPlayerId&&positiveAccount.test(p.accountId)&&
    Number(p.accountId)<=4294967295).map(p=>p.accountId)??[]);
  if(verified.size>=4)for(const side of local.history){
    if(!side.native||side.accounts.length!==5||new Set(side.accounts).size!==5||side.accounts.filter(id=>verified.has(id)).length<4)continue;
    const row=candidate(side.native);
    row.fourOrFiveMaps++;
    row.examples.unshift({matchId:side.id,leagueId:side.league,startedAt:side.started_at});
    if(row.examples.length>3)row.examples.pop();
  }
  for(const id of activeIds)if(byNative.has(id))candidate(id);
  for(const entry of candidates.values()){
    entry.annualMaps=local.annualByTeam.get(entry.id)?.size??0;
    entry.rejected=rejected.has(entry.id);
  }
  const available=[...candidates.values()].filter(c=>!c.rejected);
  const observed=available.filter(c=>c.fourOrFiveMaps>0);
  const status=activeIds.length>1?'link_conflict':activeIds.length===1?'linked':
    observed.length>1?'ambiguous':observed.length===1?(observed[0].exactName?'roster_and_name':'roster_only'):
    available.length>1?'ambiguous':
    available.length===1?'single_hint':'no_candidate';
  return {pandaId:team.id,name:team.name,stageCount:team.stages.size,cardId:card?.local_id??null,bindingId:binding?.local_id??null,
    status,activeIds,candidates:[...candidates.values()].sort((a,b)=>b.fourOrFiveMaps-a.fourOrFiveMaps||sortId(a.id,b.id))};
}

const db=createDatabase(process.env.DATABASE_URL);
try{
  assert(process.env.PANDASCORE_API_TOKEN,'PandaScore token unavailable');
  const budget=new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db));
  const lastSecond=new Date(Date.parse(until)-1000).toISOString();
  const starts=await catalogue(budget,{'range[begin_at]':`${from},${lastSecond}`});
  assert(starts.stages.every(s=>Date.parse(s.begin_at)>=Date.parse(from)&&Date.parse(s.begin_at)<Date.parse(until)),'Stage outside start range');
  const carryOver=await catalogue(budget,{
    'range[begin_at]':`2010-01-01T00:00:00Z,${new Date(Date.parse(from)-1000).toISOString()}`,
    'range[end_at]':`${from},${lastSecond}`
  });
  assert(carryOver.stages.every(s=>Date.parse(s.begin_at)<Date.parse(from)&&Date.parse(s.end_at)>=Date.parse(from)&&
    Date.parse(s.end_at)<Date.parse(until)),'Stage outside carry-over range');
  const stages=[...carryOver.stages,...starts.stages];
  const local=await localData(db);
  const byNative=new Map(local.organizations.map(r=>[r.native_id,r])),byName=new Map(),annualByTeam=new Map();
  for(const t of local.organizations){
    const key=normalize(t.name);
    if(!byName.has(key))byName.set(key,[]);
    byName.get(key).push(t.native_id);
  }
  for(const h of local.history)if(h.native){
    if(!annualByTeam.has(h.native))annualByTeam.set(h.native,new Set());
    annualByTeam.get(h.native).add(h.id);
  }
  const teams=listTeams(stages);
  const rows=teams.map(t=>compare(t,{...local,annualByTeam},byName,byNative));
  const statusCounts=Object.fromEntries([...new Set(rows.map(r=>r.status))].map(s=>[s,rows.filter(r=>r.status===s).length]));
  const localLeagues=new Map(local.history.filter(r=>r.league).map(r=>[r.league,r.league_name]));
  const report={format:'pandascore-annual-team-link-audit-v1',snapshotAt:local.snapshot,year:Number(year),from,until,
    source:'https://api.pandascore.co/dota2/tournaments',pageCounts:{startedInYear:starts.counts,carriedOver:carryOver.counts},
    statusCounts,localMapCount:new Set(local.history.map(r=>r.id)).size,
    localLeagues:[...localLeagues].map(([id,name])=>({id,name})),stages:stages.map(s=>({
      id:String(s.id),name:s.name,editionId:String(s.serie.id),edition:s.serie.full_name,league:s.league.name,
      beginAt:s.begin_at,endAt:s.end_at,tier:s.tier,teams:s.teams.map(t=>String(t.id))
    })),teams:rows};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({stages:stages.length,editions:new Set(stages.map(s=>s.serie.id)).size,teams:rows.length,statusCounts,
    localMaps:report.localMapCount,localLeagues:localLeagues.size},null,2));
}finally{await db.destroy();}
