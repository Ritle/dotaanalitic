import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,IdentityProvisioner,sql} from '../../../packages/db/dist/index.js';
import {sha,pinned} from '../research-inputs.mjs';
import {parseReceipt} from './history-coverage.mjs';
import {profileReview} from './priority-accounts-8482.mjs';

const guardSha='533c4a09e22e12afda87b40ab17c126ff6959c5408748b6c41e57cce18cd038e';
const digest=v=>sha(JSON.stringify(v));

// Check every unresolved slot against a second source. No inference from display names.
export function checkHistory(rows,archive,match,league) {
  assert.equal(archive.map,match.map);
  const target=rows.filter(r=>r.map===match.map);
  const positions=list=>list.map(({slot,account})=>[slot,account]).sort(([a],[b])=>a-b);
  assert.deepEqual(positions(target),positions(archive.unresolved),'archive slot mismatch');
  const games=new Map();
  for(const row of rows) {
    const {map,series,start,slot,account}=row;
    if(map===match.map)assert(row.league===league && series===match.series && start===match.start,'archive metadata mismatch');
    if(!games.has(map))games.set(map,{league:row.league,series,start,slots:new Map()});
    const game=games.get(map);
    assert(game.league===row.league && game.series===series && game.start===start,'inconsistent history');
    assert(!game.slots.has(slot) && ![...game.slots.values()].includes(account),'duplicate position');
    game.slots.set(slot,account);
  }
  return games;
}

export function earlierTeammates(games,start) {
  const shared=[];
  for(const [map,game] of games) {
    if(game.start>=start)continue;
    for(const first of [0,128]) {
      const accounts=[];
      for(let slot=first;slot<first+5;slot++)if(game.slots.has(slot))accounts.push(game.slots.get(slot));
      if(accounts.length>1)shared.push({map,league:game.league,side:first?'dire':'radiant',accounts});
    }
  }
  return shared.sort((a,b)=>a.map.localeCompare(b.map)||a.side.localeCompare(b.side));
}

// A manual shortlist for archive lookup only. Missing series IDs stay null.
export function shortlist(games,start,leagues) {
  const rows=[];
  for(const [map,game] of games) {
    if(game.start>=start || !leagues.has(game.league))continue;
    rows.push({map,league:game.league,series:game.series,start:game.start});
  }
  return rows.sort((a,b)=>a.start-b.start || a.map.localeCompare(b.map));
}

export async function review(dir,url) {
  const guard=await pinned('docs/evidence/s3-09-league-20359-guard.json',guardSha);
  const parent=await pinned('docs/evidence/s3-09-league-20359.json',guard.parentSha);
  const local=await pinned(join(dir,'league20359-checked.json'),parent.localReportSha);
  const {archive,league}=guard;
  const match=local.maps.find(m=>m.map===archive.map);
  assert(guard.decisions.some(d=>d.action==='review_archive' && d.series===match.series && d.maps.includes(match.map)));
  const ids=archive.unresolved.map(r=>r.account);
  const read=async name=>JSON.parse(await readFile(join(dir,name+'.json')));
  const history=await read('egoHistory');
  const rows=parseReceipt(history,ids,parent.cutoff);
  const games=checkHistory(rows,archive,match,league);
  const qualifiers=shortlist(games,match.start,new Set(['12717','17135','17299','17628','17874','19089','19090','19885']));
  const reviewedAt=new Date().toISOString();
  const profiles=await Promise.all(ids.map(async account=>{
    const od=await read('lookup13-'+account),role=await read('stratz13-'+account);
    const p=JSON.parse(od.rawBody).profile;
    const source={account,openDota:p.name?.trim()||p.personaname?.trim(),openDotaSha:od.source.payloadSha256,
      openDotaAt:od.source.fetchedAt,stratz:role.players[0]?.name??null,stratzObservationSha:digest(role),stratzAt:role.fetchedAt};
    const batch=profileReview(source,od,role,reviewedAt);
    assert.equal(batch.accounts[0].steam64,String(76561197960265728n+BigInt(account)));
    return {source,batch};
  }));
  const db=createDatabase(url);
  try {
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const provision=new IdentityProvisioner(tx);
      const maps=[...games.keys()].sort();
      const {rows:locations}=await sql`SELECT id::text AS map,'matches' AS origin FROM matches WHERE id=ANY(${maps}::bigint[])
        UNION SELECT c.match_id::text,'qualifiers' FROM closed_qualifier_candidates c
        JOIN closed_qualifier_stages s ON s.id=c.stage_id JOIN closed_qualifier_selection_maps x
          ON x.tournament_id=s.selection_id AND x.match_id=c.match_id
        WHERE s.enabled AND c.status='verified' AND c.match_id=ANY(${maps}::bigint[])
        UNION SELECT provider_match_id,'receipt' FROM provider_ingest_receipts
          WHERE provider='opendota' AND provider_match_id=ANY(${maps}::text[]) ORDER BY 1,2`.execute(tx);
      const accounts=[];
      for(const {source,batch} of profiles) {
        const plan=await provision.preview(batch);
        const [item]=plan.rows;
        const seen=rows.filter(r=>r.account===source.account);
        const leagues=[...Map.groupBy(seen,r=>r.league)].map(([id,list])=>({id,name:list[0].name,count:list.length}));
        accounts.push({...source,steam64:item.steam64,slot:seen.find(r=>r.map===archive.map).slot,
          status:plan.status,action:item.action,reasons:item.reasons,revision:plan.identityRevision,
          maps:seen.length,earlierStarts:seen.filter(r=>r.start<match.start).length,leagues});
      }
      return {format:'bo3-archive-profile-review-v1',purpose:'review_only',guardSha,reviewedAt,
        map:archive.map,league,series:match.series,cutoff:parent.cutoff,sourceSha:history.sha256,
        fetchedAt:history.fetchedAt,observations:rows.length,distinctMaps:maps.length,mapIdsSha:digest(maps),
        locations,earlierSharedSides:earlierTeammates(games,match.start),qualifiers,accounts};
    });
  } finally {await db.destroy();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [dir,out,...rest]=process.argv.slice(2);
  assert(dir && out && !rest.length);
  const url=new URL(process.env.DATABASE_URL);
  assert(url.hostname==='127.0.0.1' && url.port==='55440' && !url.search);
  const report=await review(dir,url.href);
  await writeFile(out,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(report.distinctMaps,report.locations.length,report.accounts.map(r=>[r.account,r.status,r.action,r.maps]));
}
