import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,readAccountEvidence,resolveIdentity,sql} from '../../packages/db/dist/index.js';
import {frozenExposures,idOverlap} from './bo3-independent-capacity.mjs';
import {sharedExposure} from './shared-exposure.mjs';
import {countPrior} from './audit-kuala-lumpur-opening-evidence.mjs';
import {eligibleGroups} from './review-bo3-dpc-history.mjs';
import {historyWitness,lineup,review as replayOpenings} from './review-earlier-bo3-history.mjs';
import {pinned,sha} from './research-inputs.mjs';

const DIR='.tools/epl-monitor-preparation/', working='dota_analytics_current';
const inputs={
  applied:[DIR+'bo3-2023-pc2-player-card-apply-20261210.json','c862425b19ede543dd2e407f92556107e47a51432e7610afbf78b62172136ee9'],
  whole:['.tools/s3-09-pc2-historical-union-2020-2024-r1.json','c8b080d23e7ebc6f105677451cdf96ee42c1290d9e6c060762a88f775771d593'],
  schedule:['docs/evidence/s3-09-bo3-2023-schedule.json','d53db176be9e077cbbd202aba1837184832d4f6c826699165ae56e0c916fb9df'],
  earlier:['.tools/panel503-s3-09-bo3-earlier-elo-input.json','1a09dd7700738e3cb234fc709beeba057ab2b3a7188fa46b179571e11e554925'],
  dpc:[DIR+'s3-09-bo3-dpc-history-input.json','2a16cee5e25a7738e9352f51bfdb50e7a9e28ac0619158deb199d6b31cab81c8'],
  scheduleSource:[DIR+'s3-09-bo3-2023-schedule-input.json','f95fad2322164b0b9fc82e16d65d4ebbd8c9120402a65edbbca31f417e26bb1b'],
  beforeArchive:['docs/evidence/s3-09-bo3-dpc-history.json','6f2b2e66c4e86a116ebe9b0c4b15f102024535f5fa6fbbb31a6bedea5d5fd781'],
  archiveTwo:['docs/evidence/s3-09-bo3-2023-background-review.json','e4cf9cddce1e70b52cbb072c3e54281db7b2d26c9a15f7c02df33c61b4390cdd'],
  localIdLists:[DIR+'pc1-bo3-20261210-id-inventory.json','48db21a64a226094bd1fced28d3a3af919c0fcf6578a9f147977ea0fe5414663']
};
const steam=a=>typeof a==='string'&&/^[1-9]\d{0,9}$/.test(a)&&BigInt(a)<4294967295n;
const sort=v=>[...v].sort();
function receipt({body,sha256}){
  assert.equal(sha(body),sha256);
  const x=JSON.parse(body);
  assert(x.err===null&&x.rowCount===x.rows.length);
  return x.rows;
}
export function canonicalOwners(source, exclude=new Set()){
  const owners=Object.fromEntries(Object.entries(source.owners).filter(([a])=>!exclude.has(a)));
  const ids=new Map(), primaries=new Set();
  for(const a of source.aliases){
    if(exclude.has(a.primary)||exclude.has(a.additional))continue;
    assert(owners[a.primary]===a.primaryId&&owners[a.additional]===a.additionalId,'unverified alias ownership');
    assert(a.primaryId!==a.additionalId&&!ids.has(a.additionalId),'conflicting confirmed alternative account');
    ids.set(a.additionalId,a.primaryId);
    primaries.add(a.primaryId);
  }
  assert([...primaries].every(id=>!ids.has(id)),'nested account groups');
  return Object.fromEntries(Object.entries(owners).map(([a,id])=>[a,ids.get(id)??id]));
}
export function summarize(rows){
  const n=key=>rows.filter(key).length;
  return {rows:rows.length,before:{lineups:n(r=>r.before.lineups),dpcPersonal:n(r=>r.before.personal),
    dpcStrict:n(r=>r.before.strict),earlierWitnesses:n(r=>r.before.witnesses)},
    after:{lineups:n(r=>r.after.lineups),dpcPersonal:n(r=>r.after.personal),
      dpcStrict:n(r=>r.after.strict),earlierWitnesses:n(r=>r.after.witnesses)},
    newlyConfirmedLineups:n(r=>!r.before.lineups&&r.after.lineups),
    involvedNewAccounts:n(r=>r.newAccounts.length>0)};
}

async function prepare(){
  const s=Object.fromEntries(await Promise.all(Object.entries(inputs).map(async([k,v])=>[k,await pinned(...v)])));
  const earlier=s.earlier, opened=replayOpenings(earlier);
  assert.equal(sha(JSON.stringify(opened,null,2)+'\n'),'24f01f63fb33505bc3d9f2d9182a4f7ec56d2186499b8aca92f8b7703ef6349a');
  const bo3=s.whole.rows.filter(r=>r.year===2023);
  assert.equal(bo3.length,194);
  const unresolved=new Set(bo3.filter(r=>r.possible).map(r=>r.meetingId));
  assert.equal(unresolved.size,13);
  const scope=s.schedule.editions.flatMap(e=>e.meetings.filter(m=>m.status==='matched_candidate').map(m=>({
    meetingId:m.meetingId,editionId:e.edition,leagueId:e.leagueId,name:e.name,seriesId:m.parallelBinding?.seriesId??m.candidates[0]
  })));
  const bySeries=new Map(opened.editions.flatMap(e=>e.targets.map(m=>[m.seriesId,m])));
  const mapGroups=Map.groupBy(earlier.metadata.rows,m=>m.series_id);
  const firstSlots=Map.groupBy(earlier.accounts.rows,r=>r.match_id);
  const earlierSlots=Map.groupBy(earlier.priorSlots.rows,r=>r.match_id);
  const earlierBy=Map.groupBy(earlier.priorHistory.flatMap(p=>p.rows),r=>r.account);
  const targetLeagues=new Set(earlier.leagues.map(l=>l.id));
  const grid=earlier.grids.flatMap(g=>[...g.grid.nodes,...g.grid.infos]);
  const protectedMaps=new Set([...earlier.inventory.mapIds,...s.scheduleSource.registry.inventory.mapIds,
    ...earlier.metadata.rows.map(m=>m.match_id),...grid.flatMap(n=>n.maps)]);
  const protectedSeries=new Set([...earlier.inventory.openDotaSeriesIds,...s.scheduleSource.registry.inventory.openDotaSeriesIds,
    ...earlier.metadata.rows.map(m=>m.series_id),...grid.map(n=>n.seriesId)]);
  const accepted=eligibleGroups(s.dpc.batches.flatMap(receipt),{maps:protectedMaps,series:protectedSeries},
    new Set(receipt(s.dpc.catalogue).filter(x=>['professional','premium'].includes(x.tier)).map(x=>x.leagueid)),new Map()).accepted;
  assert.equal(accepted.flatMap(g=>g.accounts).length,s.beforeArchive.summary.acceptedMaps);
  const targets=scope.map(r=>{
    const seed=bySeries.get(r.seriesId), maps=mapGroups.get(r.seriesId);
    assert(seed&&maps&&maps.every(m=>String(m.leagueid)===r.leagueId));
    const accounts=lineup(firstSlots.get(seed.firstMapId)??[]);
    assert(accounts&&accounts.every(steam));
    return {...r,accounts,firstMapId:seed.firstMapId,cutoff:seed.startedAt,
      mapIds:maps.map(m=>m.match_id),archivalPossibility:unresolved.has(r.meetingId)};
  });
  assert.equal(targets.length,126);
  assert.equal(targets.filter(x=>x.archivalPossibility).length,13);
  const applied=new Set(s.applied.mainReadback.rows.map(x=>x.account));
  assert(applied.size===10&&s.applied.mainReadback.rows.every(x=>x.status==='verified'));
  const allAccounts=sort(new Set([...targets.flatMap(r=>r.accounts),...accepted.flatMap(g=>g.accounts.flat()),
    ...earlierBy.keys()]));
  return {s,bo3,targets,applied,accepted,earlierSlots,earlierBy,protectedMaps,protectedSeries,targetLeagues,allAccounts};
}

async function capture(file,input){
  const url=new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(url.hostname)&&url.pathname==='/'+working&&
    !url.searchParams.has('host')&&!url.searchParams.has('options'),'unexpected local database');
  const db=createDatabase(url.href);
  try{
    const [dbProofs,registry]=await Promise.all([
      db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
        await sql`SET TRANSACTION READ ONLY`.execute(tx);
        const {rows:[at]}=await sql`SELECT current_database() AS database,transaction_timestamp() AS "observedAt",
          revision::text AS "identityRevision" FROM identity_registry_state WHERE singleton`.execute(tx);
        assert.equal(at.database,working);
        const {rows:links}=await sql`SELECT p.opendota_account_id::text AS "primary",q.opendota_account_id::text AS additional,
          p.id::text AS "primaryId",q.id::text AS "additionalId" FROM player_comparison_accounts l
          JOIN players p ON p.id=l.primary_id JOIN players q ON q.id=l.additional_id
          JOIN app_users u ON u.id=l.owner_id WHERE u.is_active AND u.account_role='owner'
          AND l.confirmed_at<now() AND (l.revoked_at IS NULL OR l.revoked_at>now()) ORDER BY l.id`.execute(tx);
        const all=sort(new Set([...input.allAccounts,...links.flatMap(l=>[l.primary,l.additional]).filter(steam)]));
        const grouped=Map.groupBy((await readAccountEvidence(tx,all)).filter(r=>Date.parse(r.fetchedAt)<=at.observedAt.getTime()),
          r=>r.externalAccountId);
        const owners=Object.fromEntries(all.flatMap(a=>{
          const p=resolveIdentity(grouped.get(a)??[],a,null);
          return p.status==='verified'?[[a,p.playerId]]:[];
        }));
        for(const row of input.s.applied.mainReadback.rows)assert.equal(owners[row.account],row.playerId,'saved identity no longer matches');
        return {...at,observedAt:at.observedAt.toISOString(),owners,
          aliases:links.filter(l=>owners[l.primary]===l.primaryId&&owners[l.additional]===l.additionalId)};
      }),
      sharedExposure(process.env.RESEARCH_DATABASE_URL)
    ]);
    const out=JSON.stringify({scopeSha256:sha(JSON.stringify(input.targets)),dbProofs,registry},null,2)+'\n';
    await writeFile(file,out,{flag:'wx'});
    console.log(JSON.stringify({sha256:sha(out),identityRevision:dbProofs.identityRevision,registryRevisions:registry.revisions.length}));
  }finally{await db.destroy();}
}

function assess(roster,cutoff,owners,allGroups,strictGroups,input){
  const personal=countPrior(roster,cutoff,allGroups,owners,[],5);
  const strict=countPrior(roster,cutoff,strictGroups,owners,[],5);
  const aliases=Map.groupBy(Object.keys(owners),a=>owners[a]);
  const coverage=roster.map(a=>{
    const known=owners[a];
    if(!known)return {account:a,earlierWitnesses:null};
    const five=new Set((aliases.get(known)??[]).flatMap(account=>(input.earlierBy.get(account)??[])
      .filter(x=>{
        const slots=input.earlierSlots.get(x.match_id)??[];
        return !input.protectedSeries.has(x.series_id)&&historyWitness(x,{account,start:cutoff},input.protectedMaps,input.targetLeagues,slots)
          &&slots.filter(s=>owners[s.account_id]===known).length===1;
      }).map(x=>x.match_id)));
    return {account:a,earlierWitnesses:five.size};
  });
  return {lineups:personal.tenVerified,personal:personal.meetsDpcMinimum,strict:strict.meetsDpcMinimum,
    witnesses:personal.tenVerified&&coverage.every(x=>x.earlierWitnesses>=5),
    unresolved:personal.members.filter(p=>!p.playerId).map(p=>p.account),
    personalShort:personal.members.filter(p=>p.playerId&&p.dpcMaps<5).map(({account,dpcMaps})=>({account,dpcMaps})),
    strictShort:strict.members.filter(p=>p.playerId&&p.dpcMaps<5).map(({account,dpcMaps})=>({account,dpcMaps})),
    earlierShort:coverage.filter(x=>x.earlierWitnesses!==null&&x.earlierWitnesses<5)};
}

async function screen(file,out,input){
  const bytes=await readFile(file), snap=JSON.parse(bytes);
  assert.equal(snap.scopeSha256,sha(JSON.stringify(input.targets)));
  assert.equal(snap.dbProofs.database,working);
  const original=snap.dbProofs;
  const before=canonicalOwners(original,input.applied), after=canonicalOwners(original);
  const strictGroups=owners=>input.accepted.filter(g=>g.accounts.every(map=>
    map.every(a=>owners[a])&&new Set(map.map(a=>owners[a])).size===10));
  const strictBefore=strictGroups(before), strictAfter=strictGroups(after);
  const exclusions=await frozenExposures();
  const old=input.s.localIdLists;
  assert(old.registry.revisions.every(x=>snap.registry.revisions.includes(x))&&snap.registry.observedAt>=old.registry.observedAt);
  for(const source of [snap.registry.inventory,old.localMain,old.localEpl])
    for(const k of Object.keys(exclusions))for(const id of source[k])exclusions[k].add(id);
  const archiveTwo=new Map(input.s.archiveTwo.meetings.map(m=>[m.meetingId,m]));
  const rows=input.targets.map(r=>{
    const {accounts,...row}=r;
    const floor=Date.parse(r.cutoff)/1000;
    const checked=archiveTwo.get(r.meetingId);
    return {...row,newAccounts:accounts.filter(a=>input.applied.has(a)),noRecordedOverlap:!idOverlap(exclusions,r),
      before:assess(accounts,floor,before,input.accepted,strictBefore,input),
      after:assess(accounts,floor,after,input.accepted,strictAfter,input),
      earlierWholeSeriesArchive:checked?{minimumMaps:checked.minimumMaps,minimumVerifiedMaps:checked.minimumVerifiedMaps}:null};
  });
  const prospects=rows.filter(r=>r.archivalPossibility&&r.noRecordedOverlap);
  const overviews={historicallyBound:summarize(rows),currentCandidateSubset:summarize(prospects)};
  const report={format:'bo3-2023-pc2-coverage-after-ten-identities-v1',captures:{identityRevision:original.identityRevision,
    identityObservedAt:original.observedAt,registryRevisions:snap.registry.revisions.length,registryObservedAt:snap.registry.observedAt},
    inputs:Object.fromEntries(Object.entries(inputs).map(([k,[,v]])=>[k,v])),captureSha256:sha(bytes),
    denominators:{olderEightEditions:input.s.schedule.summary.denominator,broaderTenEditions:input.bo3.length},
    retrospectiveOnly:true,historicalPreStartLineupsVerified:0,independentlyAdmitted:0,forecastingPerformed:false,targetOutcomesRead:false,
    overviews,byEdition:Object.fromEntries([...Map.groupBy(rows,r=>r.name)].map(([k,v])=>[k,summarize(v)])),rows};
  const json=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,json,{flag:'wx'});
  console.log(JSON.stringify({sha256:sha(json),overviews,byEdition:report.byEdition,
    newlyConfirmed:rows.filter(r=>!r.before.lineups&&r.after.lineups).map(r=>[r.meetingId,r.name,r.archivalPossibility,r.after.personal,r.after.strict,r.after.witnesses]),
    candidateHistory:prospects.map(r=>[r.meetingId,r.after.lineups,r.after.personal,r.after.strict,r.after.witnesses,r.earlierWholeSeriesArchive])}));
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const [mode,file,out,...extra]=process.argv.slice(2);
  assert(file&&!extra.length&&((mode==='capture'&&!out)||(mode==='screen'&&out)),'capture ID_FILE | screen ID_FILE OUTPUT');
  const input=await prepare();
  if(mode==='capture')await capture(file,input);else await screen(file,out,input);
}
