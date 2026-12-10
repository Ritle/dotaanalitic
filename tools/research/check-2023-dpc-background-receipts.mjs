import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {canonicalOwners} from './recheck-2023-bo3-coverage-on-pc2.mjs';
import {eligibleGroups} from './review-bo3-dpc-history.mjs';
import {lineup} from './review-earlier-bo3-history.mjs';
import {pinned,readSnapshot,sha} from './research-inputs.mjs';

const DIR='.tools/epl-monitor-preparation/';
const inputs={
  coverage:[DIR+'bo3-2023-pc2-coverage-after-ten.json','de66306165c249f6effe057ca75cd1202d501f4badaffd71242dd3568a33a6de'],
  identities:[DIR+'bo3-2023-pc2-coverage-identity-snapshot.json','357b323c341df21bbf55630419aa7f77be98847178aa3335d486af28263ca4b9'],
  dpc:[DIR+'s3-09-bo3-dpc-history-input.json','2a16cee5e25a7738e9352f51bfdb50e7a9e28ac0619158deb199d6b31cab81c8'],
  earlier:['.tools/panel503-s3-09-bo3-earlier-elo-input.json','1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925'],
  schedule:[DIR+'s3-09-bo3-2023-schedule-input.json','f95fad2322164b0b9fc82e16d65d4ebbd8c9120402a65edbbca31f417e26bb1b']
};
const targetOrder=['787858','842050','859108'];
const databases=['dota_analytics_current','pc2_epl_playin_bo3'];
const nsort=(a,b)=>a.length-b.length||a.localeCompare(b);
const ids=x=>new Set(x);
function receipt({body,sha256}){
  assert.equal(sha(body),sha256);
  const x=JSON.parse(body);
  assert(x.err===null&&x.rowCount===x.rows.length);
  return x.rows;
}

export function witnessGroups(targetPlayers,groups,minimum){
  const remaining=new Map(targetPlayers.map(p=>[p,minimum]));
  assert(remaining.size===10&&minimum>0,'need ten players and a positive floor');
  const pool=groups.map(g=>({...g})); const chosen=[];
  while([...remaining.values()].some(n=>n>0)){
    const gain=g=>[...remaining].reduce((n,[p,left])=>n+Math.min(left,g.counts[p]??0),0);
    pool.sort((a,b)=>gain(b)-gain(a)||a.maps.length-b.maps.length||a.completedAt-b.completedAt||nsort(a.seriesId,b.seriesId));
    const head=pool.shift();
    if(!head||!gain(head))return {chosen,unfilled:Object.fromEntries([...remaining].filter(([,n])=>n>0))};
    chosen.push(head);
    for(const [p,n] of remaining)remaining.set(p,Math.max(0,n-(head.counts[p]??0)));
  }
  return {chosen,unfilled:{}};
}

async function prepare(){
  const s=Object.fromEntries(await Promise.all(Object.entries(inputs).map(async([k,v])=>[k,await pinned(...v)])));
  assert.equal(s.coverage.captureSha256,inputs.identities[1]);
  const source=s.earlier, owners=canonicalOwners(s.identities.dbProofs);
  const native=source.grids.flatMap(g=>[...g.grid.nodes,...g.grid.infos]);
  const protectedIds={maps:ids([...source.inventory.mapIds,...s.schedule.registry.inventory.mapIds,
    ...source.metadata.rows.map(m=>m.match_id),...native.flatMap(n=>n.maps)]),
    series:ids([...source.inventory.openDotaSeriesIds,...s.schedule.registry.inventory.openDotaSeriesIds,
      ...source.metadata.rows.map(m=>m.series_id),...native.map(n=>n.seriesId)])};
  const maps=s.dpc.batches.flatMap(receipt);
  const rowsBySeries=Map.groupBy(maps,m=>m.series_id);
  const accepted=eligibleGroups(maps,protectedIds,
    ids(receipt(s.dpc.catalogue).filter(x=>['professional','premium'].includes(x.tier)).map(x=>x.leagueid)),new Map()).accepted;
  const strict=accepted.filter(g=>g.accounts.every(map=>
    map.every(a=>owners[a])&&ids(map.map(a=>owners[a])).size===10));
  const opening=Map.groupBy(source.accounts.rows,p=>p.match_id);
  const targets=targetOrder.map(id=>{
    const row=s.coverage.rows.find(x=>x.meetingId===id);
    assert(row?.archivalPossibility&&row.noRecordedOverlap&&row.after.strict,'target does not pass prior screen');
    const slots=lineup(opening.get(row.firstMapId)??[]);
    assert(slots&&slots.every(a=>owners[a]));
    const targets=slots.map(a=>owners[a]), wanted=ids(targets), cutoff=Date.parse(row.cutoff)/1000;
    const relevant=strict.filter(g=>g.completedAt<cutoff).flatMap(g=>{
      const counts={};
      for(const map of g.accounts)for(const a of map)if(wanted.has(owners[a]))counts[owners[a]]=(counts[owners[a]]??0)+1;
      if(!Object.keys(counts).length)return [];
      const members=rowsBySeries.get(g.series).toSorted((a,b)=>a.start_time-b.start_time);
      assert(members.length===g.accounts.length&&members.every(m=>!protectedIds.maps.has(m.match_id))&&
        members.at(-1).start_time+members.at(-1).duration===g.completedAt);
      return [{seriesId:g.series,completedAt:g.completedAt,counts,maps:members.map(m=>m.match_id)}];
    });
    const selection=witnessGroups(targets,relevant,5);
    assert(!Object.keys(selection.unfilled).length,'current archive does not support prior coverage');
    return {meetingId:id,cutoff:row.cutoff,name:row.name,firstMapId:row.firstMapId,
      allBackgroundSeries:relevant.length,allBackgroundMaps:relevant.flatMap(g=>g.maps).length,
      chosen:selection.chosen.map(({counts:_counts,...g})=>g)};
  });
  const ordered=xs=>sortUnique(xs.flatMap(g=>g.maps));
  // Query all relevant pre-target groups, keeping the smaller bounded shortlist separate.
  const relevantSeries=ids(strict.filter(g=>targets.some(t=>{
    const participants=ids(lineup(opening.get(t.firstMapId)).map(a=>owners[a]));
    return g.completedAt<Date.parse(t.cutoff)/1000&&g.accounts.some(as=>as.some(a=>participants.has(owners[a])));
  })).map(g=>g.series));
  const allMapIds=sortUnique([...relevantSeries].flatMap(id=>rowsBySeries.get(id).map(m=>m.match_id)));
  const denied=ids(s.coverage.rows.flatMap(r=>r.mapIds));
  assert(allMapIds.every(id=>!denied.has(id)),'target map in historical scope');
  return {targets,allMapIds,shortlist:ordered(targets.flatMap(t=>t.chosen))};
}
function sortUnique(xs){return [...ids(xs)].sort(nsort);}

const query=hasProtocols=>`
WITH wanted AS (SELECT unnest($1::bigint[]) AS id)
SELECT w.id::text AS "mapId", m.id IS NOT NULL AS "mapPresent",
  EXISTS(SELECT 1 FROM provider_ingest_receipts r WHERE r.provider='opendota' AND r.provider_match_id=w.id::text)
    AS "ingestReceiptPresent",
  ${hasProtocols?'EXISTS(SELECT 1 FROM tournament_map_protocol_receipts p WHERE p.match_id=w.id)':'NULL::boolean'} AS "mapProtocolPresent",
  EXISTS(SELECT 1 FROM provider_ingest_receipts r
    JOIN match_field_observations o ON o.receipt_id=r.id AND o.match_id=w.id AND o.field_name='pro_classification'
    JOIN provider_reference_snapshots ref ON ref.id::text=o.value->>'reference_id' AND ref.provider='opendota'
    JOIN leagues l ON l.id=m.league_id JOIN teams a ON a.id=m.radiant_team_id JOIN teams b ON b.id=m.dire_team_id
    WHERE m.id=w.id AND m.is_pro IS TRUE AND m.ingest_state<>'conflict' AND m.radiant_win IS NOT NULL
      AND m.duration_seconds>0 AND r.provider='opendota' AND r.status IN ('accepted','partial') AND r.canonical_match_id=w.id
      AND r.provider_match_id=w.id::text AND r.source_payload->>'match_id'=w.id::text
      AND r.source_payload->>'lobby_type'='1' AND r.source_payload->>'radiant_win'=m.radiant_win::text
      AND r.source_payload->>'radiant_team_id'=a.opendota_team_id::text AND r.source_payload->>'dire_team_id'=b.opendota_team_id::text
      AND r.source_payload->>'leagueid'=l.opendota_league_id::text
      AND r.source_payload->>'start_time'=extract(epoch FROM m.started_at)::bigint::text
      AND r.source_payload->>'duration'=m.duration_seconds::text AND r.fetched_at>=m.started_at+make_interval(secs=>m.duration_seconds)
      AND o.value->'value'='true'::jsonb AND o.value->>'league_tier' IN ('professional','premium'))
    AS "locallyVerifiedReceipt"
FROM wanted w LEFT JOIN matches m ON m.id=w.id ORDER BY w.id`;

async function capture(file,input){
  const base=new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(base.hostname)&&base.pathname==='/'+databases[0]&&
    !base.searchParams.has('host')&&!base.searchParams.has('options'));
  const sources={};
  for(const name of databases){
    const u=new URL(base);u.pathname='/'+name;
    sources[name]=await readSnapshot(u.href,async c=>{
      const {rows:[clock]}=await c.query('SELECT now() AS at,current_database() AS database');
      assert.equal(clock.database,name);
      const {rows:[schema]}=await c.query("SELECT to_regclass('tournament_map_protocol_receipts') IS NOT NULL AS mapped");
      const {rows}=await c.query(query(schema.mapped),[input.allMapIds]);
      return {observedAt:clock.at.toISOString(),protocolInventoryAvailable:schema.mapped,rows};
    },{connectionTimeoutMillis:10000,statement_timeout:20000});
  }
  const bytes=JSON.stringify({inputMapListSha256:sha(JSON.stringify(input.allMapIds)),sources},null,2)+'\n';
  await writeFile(file,bytes,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(bytes),maps:input.allMapIds.length,shortlist:input.shortlist.length}));
}
async function report(file,out,input){
  const bytes=await readFile(file), s=JSON.parse(bytes);
  assert.equal(s.inputMapListSha256,sha(JSON.stringify(input.allMapIds)));
  assert.deepEqual(Object.keys(s.sources),databases);
  const fields=['mapPresent','ingestReceiptPresent','mapProtocolPresent','locallyVerifiedReceipt'];
  const numbers=(rows,list)=>Object.fromEntries(fields.map(k=>[k,k==='mapProtocolPresent'&&rows.every(r=>r[k]===null)?null:rows.filter(r=>list.has(r.mapId)&&r[k]).length]));
  const sources=Object.fromEntries(Object.entries(s.sources).map(([k,v])=>{
    assert.deepEqual(sortUnique(v.rows.map(r=>r.mapId)),input.allMapIds);
    assert.equal(v.rows.length,input.allMapIds.length);
    assert(v.rows.every(r=>fields.every(field=>field==='mapProtocolPresent'&&!v.protocolInventoryAvailable?
      r[field]===null:typeof r[field]==='boolean')));
    const shortlist=ids(input.shortlist);
    return [k,{observedAt:v.observedAt,protocolInventoryAvailable:v.protocolInventoryAvailable,all:numbers(v.rows,ids(input.allMapIds)),shortlist:numbers(v.rows,shortlist),
      byTarget:input.targets.map(t=>{
        const set=ids(t.chosen.flatMap(g=>g.maps));
        const complete=t.chosen.filter(g=>g.maps.every(m=>v.rows.some(r=>r.mapId===m&&r.locallyVerifiedReceipt))).length;
        return {meetingId:t.meetingId,completeChosenSeries:complete,...numbers(v.rows,set)};
      })}];
  }));
  const r={format:'bo3-2023-dpc-background-receipt-availability-v1',inputs:Object.fromEntries(Object.entries(inputs).map(([k,[,d]])=>[k,d])),
    captureSha256:sha(bytes),targets:input.targets,allMapIds:input.allMapIds,shortlist:input.shortlist,sources,
    shortlistPurpose:'bounded_coverage_witnesses_not_frozen_elo_dataset',
    completeGlobalArchiveChecked:false,targetOutcomesRead:false,backgroundOutcomeValuesRead:false,scoringPerformed:false,
    independentlyAdmitted:0,workingDatabaseWrites:0};
  const json=JSON.stringify(r,null,2)+'\n';
  await writeFile(out,json,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(json),allMaps:input.allMapIds.length,shortlist:input.shortlist.length,sources,
    targets:input.targets.map(t=>[t.meetingId,t.allBackgroundSeries,t.allBackgroundMaps,t.chosen.length,t.chosen.flatMap(g=>g.maps).length])}));
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [mode,file,out,...extra]=process.argv.slice(2);
  assert(file&&!extra.length&&((mode==='capture'&&!out)||(mode==='screen'&&out)),'capture ID_FILE | screen ID_FILE OUTPUT');
  const input=await prepare();
  if(mode==='capture')await capture(file,input);else await report(file,out,input);
}
