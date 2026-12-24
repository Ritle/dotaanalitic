// Compare catalogue hints to observed sides. Membership alone never identifies a person.
import assert from 'node:assert/strict';
import {json} from 'node:stream/consumers';
import {pathToFileURL} from 'node:url';
import {aliasSelect,inspectAliases} from '../account-alias-coverage.mjs';
import {parseReviewList,teamLabel,steamNameKey} from '../../../apps/api/dist/modules/upcoming/tournament-map-receipt.js';

export async function crosscheckSql(){
  return `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout='30s';
WITH coverage(input) AS (
${await aliasSelect()}
)
SELECT json_build_object('coverage',input,'receipts',coalesce((
  SELECT json_agg(a) FROM (
    SELECT stage::text,league_id::text,checked,body,digest FROM tournament_maps.available
    WHERE stage IN (SELECT r->>'stage' FROM jsonb_array_elements(input#>'{scope,rows}') r)
  ) a
),'[]')) FROM coverage;
ROLLBACK;
`;
}

function inspectSide(row,slots,list,at){
  const label=teamLabel(row.teamName);
  assert(label);
  const recent=list.maps.filter(m=>Date.parse(m.startedAt)>=at-30*86400000);
  const sides=recent.flatMap(m=>m.sides.filter(s=>teamLabel(s.name)===label));
  if(!sides.length)return {status:'no_side'};
  const org=sides[0].externalTeamId;
  if(!org||recent.some(m=>m.sides.some(s=>(s.externalTeamId===org)!==(teamLabel(s.name)===label))))
    return {status:'ambiguous_organization'};
  if(sides.some(s=>s.players?.length!==5))return {status:'incomplete'};
  const ids=new Set(sides.flatMap(s=>s.players.map(p=>p.accountId)));
  const others=new Set(recent.flatMap(m=>m.sides.filter(s=>s.externalTeamId!==org)
    .flatMap(s=>(s.players??[]).map(p=>p.accountId))));
  const singles=slots.filter(p=>p.history.length===1).map(p=>p.history[0]);
  const always=id=>sides.every(s=>s.players.some(p=>p.accountId===id));
  const names=slots.map(p=>steamNameKey(row.players.find(q=>q.id===p.id).name??'')).filter(Boolean);
  return {status:'observed',maps:sides.length,distinctAccounts:ids.size,
    knownOnAll:row.players.filter(p=>p.links===1&&always(p.account)).length,
    singlesOnAll:singles.filter(always).length,singlesOnSome:singles.filter(id=>ids.has(id)&&!always(id)).length,
    singlesAbsent:singles.filter(id=>!ids.has(id)).length,singlesElsewhere:singles.filter(id=>others.has(id)).length,
    namedAccounts:new Set(sides.flatMap(s=>s.players.filter(p=>p.name).map(p=>p.accountId))).size,
    namesSeen:names.filter(name=>sides.some(s=>s.players.some(p=>steamNameKey(p.name??'')===name))).length};
}

export function crosscheck({coverage,receipts}){
  const {byTeam,report}=inspectAliases(coverage);
  const at=Date.parse(report.capturedAt);
  assert(Number.isFinite(at));
  const lists=new Map();
  for(const r of receipts){
    assert(!lists.has(r.stage));
    const list=parseReviewList({...r,checked:new Date(r.checked)},r.stage);
    assert(Date.parse(list.checkedAt)<=at);
    lists.set(r.stage,{list,digest:r.digest});
  }
  const teams=coverage.scope.rows.map(row=>{
    const slots=byTeam.get(row.stage+':'+row.team);
    const base={stage:row.stage,team:row.team,name:row.teamName,rosterSha256:row.sha256,
      missing:slots.length,singles:slots.filter(p=>p.history.length===1).length};
    const receipt=lists.get(row.stage);
    if(!receipt)return {...base,status:'no_list'};
    const {list,digest}=receipt;
    return {...base,source:'grid' in list?'valve':'opendota',mapSha256:digest,mapCheckedAt:list.checkedAt,
      ...(at-Date.parse(list.checkedAt)>=21600000?{status:'stale'}:inspectSide(row,slots,list,at))};
  });
  return {capturedAt:report.capturedAt,sharedSingles:report.sharedSingles,reservedSingles:report.reservedSingles,teams};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    if(process.argv[2]==='--sql')process.stdout.write(await crosscheckSql());
    else if(process.argv[2]==='--summarize')console.log(JSON.stringify(crosscheck(await json(process.stdin)),null,2));
    else throw Error('usage');
  }catch{console.error('Invalid stage, roster or catalogue.');process.exitCode=1;}
}
