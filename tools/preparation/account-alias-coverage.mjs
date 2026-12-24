// Read-only diagnostic. Raw query output includes private roster and catalogue
// data. Pipe it to this process, never log it or store it with the report.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {json} from 'node:stream/consumers';
import {pathToFileURL} from 'node:url';
import {Steam32Schema} from '../../packages/contracts/dist/index.js';
import {discoveryQuery} from '../../packages/ingestion/dist/index.js';
import {rosterNameCandidates} from '../../apps/api/dist/modules/upcoming/roster-name-candidates.js';
import {coverageInventory} from './account-coverage.mjs';

export async function aliasSelect(){
  const read=async file=>(await readFile(new URL(file,import.meta.url),'utf8')).trim();
  const scope=await read('account-coverage.sql');
  return `WITH scope(input) AS (
${scope.replace(/;$/,'')}
)
${(await read('account-alias-coverage.sql')).replace(/;$/,'')}`;
}

export async function auditSql(){
  return `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout='30s';
${await aliasSelect()};
ROLLBACK;
`;
}

// SQL returns a superset for the trailing dash. Restrict it to the same
// queries as PlayerCatalogueRepository.search before the exact-first filter.
function candidates(cards,q,history){
  assert(Array.isArray(cards)&&cards.length<=25,'missing_or_truncated_lookup');
  const variant=/^[\p{L}\p{N}]{3,}-$/u.test(q)&&/\p{L}/u.test(q)?q.slice(0,-1):null;
  const found=cards.map(p=>({id:Steam32Schema.parse(p.id),name:p.name,aliases:history?p.aliases:[]}))
    .filter(p=>p.id===q||[p.name,...p.aliases].some(value=>{
      const label=discoveryQuery(value);
      return label.includes(q)||label===variant;
    }));
  const ids=[...new Set(rosterNameCandidates(found,q).map(p=>p.id))].sort();
  const exact=found.some(p=>[p.name,...p.aliases].some(name=>discoveryQuery(name)===q));
  return {ids,found:found.length,exact};
}

function counts(sets){
  return {none:sets.filter(s=>!s.length).length,one:sets.filter(s=>s.length===1).length,
    multiple:sets.filter(s=>s.length>1).length};
}

// Keep raw candidates inside the process. The public report never includes account IDs.
export function compare(input){
  return inspectAliases(input).report;
}

export function inspectAliases(input){
  const {scope,lookup,readOnly,ownerCount,catalogueOk,consistent,reviewed,entries,stages,
    accounts,aliasPairs,rawDifferences,differentNames,rostersPending}=input;
  assert(readOnly===true&&ownerCount===1&&catalogueOk===true,'unverified_catalogue');
  assert(consistent===true&&scope.rows.length===reviewed,'incomplete_worker_pass');
  const {missing,taken,claimed}=coverageInventory(scope.rows,{},scope.reserved);
  const index=new Map();
  for(const {q,history,cards} of lookup){
    assert(typeof history==='boolean'&&typeof q==='string','invalid_lookup');
    const key=history+':'+q;
    assert(!index.has(key),'duplicate_lookup');
    index.set(key,candidates(cards,q,history));
  }
  const slots=[],teams=[],byTeam=new Map();
  for(const row of scope.rows){
    assert(row.players.every(p=>!p.overlap&&p.links<=1),'ambiguous_roster');
    const open=row.players.filter(p=>p.links===0);
    assert(open.length>0,'stale_reason');
    const current=open.map(p=>{
      const q=discoveryQuery(p.name??'');
      const get=mode=>q?index.get(mode+':'+q):{ids:[],found:0,exact:false};
      const base=get(false),extended=get(true);
      assert(base&&extended,'incomplete_lookup');
      const primary=base.ids,history=extended.ids;
      for(const id of history){
        if(!claimed.has(id))claimed.set(id,new Set());
        claimed.get(id).add(p.id);
      }
      return {id:p.id,primary,history,hasName:!!q,found:extended.found,exact:extended.exact};
    });
    slots.push(...current);
    byTeam.set(row.stage+':'+row.team,current);
    teams.push({stage:row.stage,team:row.teamName,fetchedAt:row.fetchedAt,missing:open.length,
      primary:counts(current.map(p=>p.primary)),history:counts(current.map(p=>p.history))});
  }
  const singles=slots.filter(p=>p.history.length===1);
  const reserved=p=>taken.has(p.history[0]);
  const shared=p=>claimed.get(p.history[0]).size>1;
  const report={format:'catalogue-alias-coverage-v1',capturedAt:scope.capturedAt,entries,stages,rostersPending,
    accounts,aliasPairs,rawDifferences,differentNames,missingSlots:slots.length,distinctPlayers:missing.size,
    primary:counts(slots.map(p=>p.primary)),history:counts(slots.map(p=>p.history)),
    historyDetail:{
      unnamed:slots.filter(p=>!p.hasName).length,
      noCatalogueHit:slots.filter(p=>p.hasName&&!p.found).length,
      filtered:slots.filter(p=>p.found&&!p.history.length).length,
      exact:slots.filter(p=>p.exact).length,
      variant:slots.filter(p=>!p.exact&&p.history.length).length
    },
    changedSets:slots.filter(p=>p.primary.join(',')!==p.history.join(',')).length,
    newSingles:slots.filter(p=>!p.primary.length&&p.history.length===1).length,
    reservedSingles:singles.filter(reserved).length,sharedSingles:singles.filter(shared).length,
    reviewableSingles:singles.filter(p=>!reserved(p)&&!shared(p)&&missing.get(p.id).names.size===1).length,
    teams,automaticLinks:0};
  return {report,byTeam};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    if(process.argv[2]==='--sql')process.stdout.write(await auditSql());
    else if(process.argv[2]==='--summarize')console.log(JSON.stringify(compare(await json(process.stdin)),null,2));
    else throw Error('usage');
  }catch{console.error('Alias coverage failed. Check source, scope and catalogue.');process.exitCode=1;}
}
