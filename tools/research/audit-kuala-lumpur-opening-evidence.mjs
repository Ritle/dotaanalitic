import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {pinned,sha} from './research-inputs.mjs';
import {eligibleGroups,review as replayDpc} from './review-bo3-dpc-history.mjs';
import {historyWitness,lineup,review as replayEarlier} from './review-earlier-bo3-history.mjs';

const league='15910', edition='6783', DIR='.tools/epl-monitor-preparation/';
const inputs={
  whole:[DIR+'bo3-whole-edition-capacity-final.json','901c8edae10b77ae1914f3295c8e2dd5287501909e28d8ebc5b6244a357fe166'],
  union:['.tools/s3-09-pc2-historical-union-2020-2024-r1.json','c8b080d23e7ebc6f105677451cdf96ee42c1290d9e6c060762a88f775771d593'],
  panel:['.tools/s3-09-pc2-historical-panel-503-r1.json','43a492f14e1a4d70c536db482a37492ee1948a68d1d796d25e18e9e71aaadf76'],
  dpc:[DIR+'s3-09-bo3-dpc-history-input.json','2a16cee5e25a7738e9352f51bfdb50e7a9e28ac0619158deb199d6b31cab81c8'],
  dpcIdentities:[DIR+'s3-09-bo3-dpc-identities.json','7de4a909312d78347df204694ae66b2d7cd4e112a8bb362fa321373488d89d1b'],
  scheduleSource:[DIR+'s3-09-bo3-2023-schedule-input.json','f95fad2322164b0b9fc82e16d65d4ebbd8c9120402a65edbbca31f417e26bb1b'],
  schedule:['docs/evidence/s3-09-bo3-2023-schedule.json','d53db176be9e077cbbd202aba1837184832d4f6c826699165ae56e0c916fb9df'],
  earlier:['.tools/panel503-s3-09-bo3-earlier-elo-input.json','1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925'],
  policy:['docs/evidence/s3-09-direct-elo-bo3-spec.json','2c52583456d8c90ee369eef83b7aab7f91dee91203a56e74fc87fce62cfced2f']
};
const dbs=['dota_analytics_current','pc2_epl_playin_bo3'];
const id=v=>typeof v==='string'&&/^[1-9]\d{0,18}$/.test(v);
const steam=v=>id(v)&&BigInt(v)<4294967295n;
const sort=v=>[...v].sort();
function one(list,p) {const rows=list.filter(p);assert.equal(rows.length,1,'expected one row');return rows[0];}
function receiptRows({body,sha256}) {
  assert.equal(sha(body),sha256);
  const x=JSON.parse(body);
  assert(x.err===null&&x.rowCount===x.rows.length);
  return x.rows;
}

async function prepare(){
  const s=Object.fromEntries(await Promise.all(Object.entries(inputs).map(async([k,v])=>[k,await pinned(...v)])));
  const old=replayDpc(s.dpc,s.dpcIdentities,s.earlier,s.schedule,s.scheduleSource);
  assert.equal(sha(JSON.stringify(old,null,2)+'\n'),'6f2b2e66c4e86a116ebe9b0c4b15f102024535f5fa6fbbb31a6bedea5d5fd781');
  const earlier=replayEarlier(s.earlier);
  assert.equal(sha(JSON.stringify(earlier,null,2)+'\n'),'24f01f63fb33505bc3d9f2d9182a4f7ec56d2186499b8aca92f8b7703ef6349a');
  const se=one(s.schedule.editions,x=>x.leagueId===league&&x.edition===edition);
  const pe=one(s.panel.editions,x=>x.leagueId===league&&x.edition===edition);
  const whole=one(s.whole.editions,x=>x.leagueId===league&&x.edition===edition);
  const mids=s.union.rows.filter(x=>x.leagueId===league&&x.possible).map(x=>x.meetingId);
  assert.equal(mids.length,3); assert.equal(whole.linked,mids.length); assert.equal(whole.played,se.denominator);
  const before=one(earlier.editions,x=>x.leagueId===league);
  const dpcBefore=one(old.editions,x=>x.name===se.name);
  const slots=Map.groupBy(s.earlier.accounts.rows,p=>p.match_id);
  const priorSlots=Map.groupBy(s.earlier.priorSlots.rows,p=>p.match_id);
  const prior=Map.groupBy(s.earlier.priorHistory.flatMap(x=>x.rows),p=>p.account);
  const native=s.earlier.grids.flatMap(g=>[...g.grid.nodes,...g.grid.infos]);
  const protectedMaps=new Set([...s.earlier.metadata.rows.map(x=>x.match_id),...native.flatMap(n=>n.maps)]);
  const targetLeagues=new Set(s.earlier.leagues.map(x=>x.id));
  const heldMaps=new Set([...protectedMaps,...s.earlier.inventory.mapIds,...s.scheduleSource.registry.inventory.mapIds]);
  const heldSeries=new Set([...native.map(n=>n.seriesId),...s.earlier.metadata.rows.map(m=>m.series_id),
    ...s.earlier.inventory.openDotaSeriesIds,...s.scheduleSource.registry.inventory.openDotaSeriesIds]);
  const maps=s.dpc.batches.flatMap(receiptRows);
  const allowed=new Set(receiptRows(s.dpc.catalogue).filter(x=>['professional','premium'].includes(x.tier)).map(x=>x.leagueid));
  const {accepted}=eligibleGroups(maps,{maps:heldMaps,series:heldSeries},allowed,new Map());
  assert.equal(accepted.flatMap(g=>g.accounts).length,old.summary.acceptedMaps);
  const rows=mids.map(meetingId=>{
    const b=one(pe.rows,x=>x.meetingId===meetingId);
    const m=one(se.meetings,x=>x.meetingId===meetingId);
    assert.equal(m.status,'matched_candidate');
    assert.equal(m.parallelBinding?.seriesId??m.candidates[0],b.seriesId);
    const oldTarget=one(before.targets,x=>x.seriesId===b.seriesId);
    const first=one(s.earlier.metadata.rows,x=>x.match_id===oldTarget.firstMapId && String(x.leagueid)===league);
    assert(b.mapIds.includes(first.match_id)&&first.series_id===b.seriesId);
    const firstStart=Number(first.start_time);
    assert.equal(new Date(firstStart*1000).toISOString(),oldTarget.startedAt);
    const opening=lineup(slots.get(first.match_id)??[]);
    assert(opening&&opening.every(steam));
    const witnesses=Object.fromEntries(opening.map(account=>[account,[...new Set((prior.get(account)??[])
      .filter(x=>historyWitness(x,{account,start:firstStart},protectedMaps,targetLeagues,priorSlots.get(x.match_id)??[]))
      .map(x=>x.match_id))].sort()]));
    assert.equal(Math.min(...Object.values(witnesses).map(x=>x.length)),oldTarget.minimumObservedEarlierMaps);
    const oldDpc=one(dpcBefore.meetings,x=>x.meetingId===meetingId&&x.seriesId===b.seriesId);
    return {meetingId,seriesId:b.seriesId,openingMapId:first.match_id,cutoff:oldTarget.startedAt,opening,witnesses,
      oldDpcNumeric:oldDpc.fiveNumeric,oldDpcAllHistorySlotsVerified:oldDpc.fiveVerified};
  });
  const accounts=sort(new Set([...rows.flatMap(r=>r.opening),...accepted.flatMap(g=>g.accounts.flat())]));
  return {rows,accounts,accepted,min:s.policy.candidate.minCompletedProMapsPerPlayer};
}

async function readIdentity(connection,name,{rows,accounts}){
  const db=createDatabase(connection);
  try{
    return await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const {rows:[meta]}=await sql`SELECT current_database() AS database, now() AS at,
        current_setting('transaction_read_only') AS readonly`.execute(tx);
      assert.equal(meta.database,name); assert.equal(meta.readonly,'on');
      const {rows:aliases}=await sql`SELECT a.id::text AS "decisionId",p.id::text AS "primaryId",q.id::text AS "additionalId",
        p.opendota_account_id::text AS "primary",q.opendota_account_id::text AS "additional"
        FROM player_comparison_accounts a JOIN players p ON p.id=a.primary_id JOIN players q ON q.id=a.additional_id
        JOIN app_users u ON u.id=a.owner_id WHERE u.is_active AND u.account_role='owner'
          AND a.confirmed_at<now() AND (a.revoked_at IS NULL OR a.revoked_at>now())
        ORDER BY p.id,q.id,a.id`.execute(tx);
      const known=sort(new Set([...accounts,...aliases.flatMap(a=>[a.primary,a.additional]).filter(steam)]));
      const proofs=Map.groupBy((await readAccountEvidence(tx,known)).filter(r=>Date.parse(r.fetchedAt)<=meta.at.getTime()),r=>r.externalAccountId);
      const owners=Object.fromEntries(known.flatMap(account=>{
        const current=resolveIdentity(proofs.get(account)??[],account,null);
        return current.status==='verified'?[[account,current.playerId]]:[];
      }));
      const relevant=aliases.filter(a=>owners[a.primary]===a.primaryId&&owners[a.additional]===a.additionalId);
      const savedSelections=await Promise.all(rows.map(async r=>{
        const {rows:[x]}=await sql`SELECT count(*)::int AS count FROM v1_schedule_targets
        WHERE provider_match_id=${r.meetingId}::bigint AND recorded_at<${r.cutoff}::timestamptz`.execute(tx);
        return [r.meetingId,x.count];
      }));
      const openingProofs=Object.fromEntries(sort(new Set(rows.flatMap(r=>r.opening))).map(account=>
        [account,resolveIdentity(proofs.get(account)??[],account,null).observationIds]));
      return {observedAt:meta.at.toISOString(),owners,openingProofs,aliases:relevant,savedSelections:Object.fromEntries(savedSelections)};
    });
  }finally{await db.destroy();}
}
function ownershipMap(owners,aliases) {
  const alternate=new Map(), primary=new Set();
  for(const a of aliases) {
    assert([a.primaryId,a.additionalId].every(id)&&owners[a.primary]===a.primaryId&&owners[a.additional]===a.additionalId);
    assert(a.primaryId!==a.additionalId&&!alternate.has(a.additionalId),'inconsistent confirmed account groups');
    primary.add(a.primaryId); alternate.set(a.additionalId,a.primaryId);
  }
  assert([...primary].every(id=>!alternate.has(id)),'nested account groups');
  return account=>{const p=owners[account];return p?(alternate.get(p)??p):null;};
}

export function countPrior(opening,start,groups,owners,aliases,minimum) {
  assert(opening.length===10&&opening.every(steam)&&new Set(opening).size===10);
  assert(Number.isSafeInteger(start)&&Number.isSafeInteger(minimum)&&minimum>0);
  const player=ownershipMap(owners,aliases);
  const members=opening.map(account=>({account,playerId:player(account),dpcMaps:player(account)?0:null,ambiguousMaps:0}));
  const index=new Map(members.filter(m=>m.playerId).map(m=>[m.playerId,m]));
  if(index.size!==members.filter(m=>m.playerId).length)return {members,tenVerified:false,minimumDpcMaps:null,meetsDpcMinimum:false};
  for(const g of groups) {
    if(g.completedAt>=start)continue;
    for(const map of g.accounts) {
      const appearances=new Map();
      for(const a of map) {
        const owner=player(a);
        if(index.has(owner))appearances.set(owner,(appearances.get(owner)??0)+1);
      }
      for(const [owner,n] of appearances) {
        if(n===1)index.get(owner).dpcMaps++;
        else index.get(owner).ambiguousMaps++;
      }
    }
  }
  const tenVerified=index.size===10;
  const minimumDpcMaps=tenVerified?Math.min(...members.map(m=>m.dpcMaps)):null;
  return {members,tenVerified,minimumDpcMaps,meetsDpcMinimum:tenVerified&&minimumDpcMaps>=minimum};
}

const targetDigest=rows=>sha(JSON.stringify(rows.map(r=>[r.meetingId,r.seriesId,r.openingMapId,r.cutoff,r.opening])));
async function capture(file,input){
  const local=new URL(process.env.DATABASE_URL);
  assert.equal(local.pathname,'/'+dbs[0]);
  assert(['127.0.0.1','localhost','[::1]'].includes(local.hostname)&&!local.searchParams.has('host')&&!local.searchParams.has('options'));
  const sources={};
  for(const n of dbs){const u=new URL(local);u.pathname='/'+n;sources[n]=await readIdentity(u.href,n,input);}
  await writeFile(file,JSON.stringify({targetSha256:targetDigest(input.rows),sources},null,2)+'\n',{flag:'wx'});
}
async function screen(file,out,input){
  const bytes=await readFile(file), cap=JSON.parse(bytes);
  assert.equal(cap.targetSha256,targetDigest(input.rows));
  assert.deepEqual(Object.keys(cap.sources),dbs);
  const rows=input.rows.map(r=>{
    const dpc=Object.fromEntries(Object.entries(cap.sources).map(([k,v])=>[k,
      countPrior(r.opening,Date.parse(r.cutoff)/1000,input.accepted,v.owners,v.aliases,input.min)]));
    const savedSelections=Object.fromEntries(Object.entries(cap.sources).map(([k,v])=>[k,v.savedSelections[r.meetingId]]));
    assert(Object.values(savedSelections).every(n=>Number.isSafeInteger(n)&&n>=0));
    return {...r,minimumEarlierMapWitnesses:Math.min(...Object.values(r.witnesses).map(x=>x.length)),dpc,savedSelections,
      lineupBasis:'retrospective_first_map_slots',verifiedPreStartLineup:false,releaseHistoryVerified:false};
  });
  const report={format:'bo3-kuala-lumpur-opening-evidence-audit-v1',leagueId:league,editionId:edition,
    inputs:Object.fromEntries(Object.entries(inputs).map(([k,[,v]])=>[k,v])),captureSha256:sha(bytes),
    currentIdentityObservedAt:Object.fromEntries(Object.entries(cap.sources).map(([k,v])=>[k,v.observedAt])),
    identityBasis:'current_verified_steam32_with_confirmed_aliases_retrospective_only',
    dpcCompletedSeries:input.accepted.length,historyMinimumPerPlayer:input.min,rows,
    independentlyAdmitted:0,targetOutcomesRead:false,registrationPerformed:false,scoringPerformed:false};
  const json=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,json,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(json),rows:rows.map(r=>({meetingId:r.meetingId,cutoff:r.cutoff,
    minEarlier:r.minimumEarlierMapWitnesses,selections:r.savedSelections,
    dpc:Object.fromEntries(Object.entries(r.dpc).map(([k,v])=>[k,{ten:v.tenVerified,min:v.minimumDpcMaps,
      short:v.members.filter(p=>p.dpcMaps===null||p.dpcMaps<input.min).map(p=>[p.account,p.dpcMaps])}]))}))}));
}
async function main(){
  const [mode,file,out,...extra]=process.argv.slice(2);
  assert(file&&!extra.length&&((mode==='capture'&&!out)||(mode==='screen'&&out)),'capture ID_FILE | screen ID_FILE OUTPUT');
  const input=await prepare();
  if(mode==='capture')await capture(file,input);else await screen(file,out,input);
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)main().catch(e=>{
  console.error(e.name==='AssertionError'?e.message.split('\n')[0]:/^[A-Z0-9_]{2,24}$/.test(e.code??'')?e.code:'Kuala Lumpur evidence audit failed');
  process.exitCode=1;
});
