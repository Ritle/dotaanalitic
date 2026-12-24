// Offline, fixed 24 Dec 2026 metadata check. No protocol reader, network or writer.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './research-inputs.mjs';
import {compareFrozen} from './acl-china/exclusion-preview.mjs';

const unique = values => [...new Set(values)].sort();
const digest = values => sha(unique(values).join('\n'));
const positive = value => typeof value==='string' && /^[1-9]\d*$/.test(value);
const teams = row => [row.radiant,row.dire].sort();
const pair = row => teams(row).join('/');
const reportFile = 'docs/evidence/descriptive-r4-history-20261224.json';

export function screenGroups(targets, members, unbound, shared, checks, editions) {
  const groups = Object.groupBy(members,m=>positive(m.series)?m.series:'unbound-'+m.id);
  const hits = Object.values(checks);
  assert.equal(unique(members.map(m=>m.id)).length,members.length,'duplicate map');
  assert(targets.every(id=>members.some(m=>m.id===id)),'missing target');
  return Object.values(groups).map(rows=>{
    const first = rows[0], league=first.league, series=positive(first.series)?first.series:null;
    const mapIds = rows.map(m=>m.id).filter(id=>targets.includes(id));
    const siblings = rows.map(m=>m.id).filter(id=>!targets.includes(id));
    assert(mapIds.length>0,'unrelated series');
    const reasons=[];
    if (!series) reasons.push('NO_SERIES');
    else {
      if (!rows.every(m=>m.league===league && m.series_type===first.series_type &&
          teams(m).every(positive) && m.radiant!==m.dire && pair(m)===pair(first))) reasons.push('CONFLICT');
      if (!({1:[2,3],2:[3,4,5]})[first.series_type]?.includes(rows.length)) reasons.push('FORMAT_SIZE');
      if (unbound.some(m=>m.league===league && (!teams(m).every(positive)||pair(m)===pair(first))))
        reasons.push('UNBOUND_R4_MEMBER_POSSIBLE');
      if (shared.sharedOpenDotaIds.includes(series)) reasons.push('SHARED_SERIES');
    }
    if (rows.some(m=>shared.sharedMapIds.includes(m.id))) reasons.push('SHARED_MEMBER');
    if (hits.some(h=>h.openDota.includes(series)||h.direct.some(id=>mapIds.includes(id))||
        h.sibling.some(id=>siblings.includes(id)))) reasons.push('FROZEN_OVERLAP');
    if (siblings.length && !reasons.length) reasons.push('INCOMPLETE_SCOPE');
    const status = reasons.length?'hold':editions.includes(league)?'review_edition':'candidate';
    return {league,series,type:first.series_type,mapIds,siblings,status,reasons};
  }).sort((a,b)=>a.mapIds[0].localeCompare(b.mapIds[0]));
}

async function receipt(dir,kind,hash) {
  const file='r4-history-'+kind+'-20261224.json';
  const page=JSON.parse(await readFile(join(dir,file),'utf8'));
  assert.equal(sha(page.body),hash,file);
  const {rows,rowCount,err}=JSON.parse(page.body);
  assert.equal(err,null);
  assert.equal(rows.length,rowCount);
  assert.equal(unique(rows.map(m=>m.id)).length,rowCount);
  assert(rows.every(m=>m.total===rowCount && positive(m.id) && positive(m.league)));
  return {rows,source:{file,sha256:hash,fetchedAt:page.fetchedAt,rowCount}};
}

export async function review(privateDir,receiptDir) {
  const sources={};
  async function evidence(name,hash) {
    sources[name]=hash;
    return pinned('docs/evidence/'+name+'.json',hash);
  }
  const base=await evidence('descriptive-r4-coverage-20261224','dd478afacc35c0330758de6aeb6f13add7a99ef00527cb73b7f1586435af59bd');
  const shared=await evidence('descriptive-r4-registry-20261224','914825cb1ccf5a0a72c2da53de79f92e5fff5ba50749a1248a393be04677eb9b');
  const membership=await receipt(receiptDir,'membership','8e69bcfbb3ff5842daf03b7c73be98bff02d27157d77fcd3aa031a2f2e7f6518');
  const leagues=await receipt(receiptDir,'leagues','06557fcfb0b8ca564f571d4ca082cd0926ceacf74ded67c88c45f1d29a2a839b');
  const targets=unique(base.playerHistory.bySelectedPlayer.flatMap(p=>p.mapIds));
  const members=membership.rows, series=unique(members.map(m=>m.series).filter(positive));
  const unbound=leagues.rows.filter(m=>!positive(m.series));
  assert.equal(targets.length,49);
  assert.equal(shared.revisionSetSha256,base.sharedSnapshots.revisionSetSha256);
  assert.equal(shared.verifiedSnapshots,shared.snapshots);
  assert.equal(shared.r4Sha256,base.r4Sha256);
  assert.equal(shared.checkedMapIdsSha256,digest(members.map(m=>m.id)));
  assert.equal(shared.checkedOpenDotaIdsSha256,digest(series));
  assert.equal(shared.r4MatchedKeys,members.length+series.length);
  assert.equal(shared.unboundIdsSha256,digest(unbound.map(m=>m.id)));
  assert.equal(shared.unboundChecked,unbound.length);
  const linked=leagues.rows.filter(m=>targets.includes(m.id)||series.includes(m.series));
  assert.deepEqual(linked.map(({total,name,tier,...row})=>row),members.map(({total,...row})=>row));
  const siblings=members.map(m=>m.id).filter(id=>!targets.includes(id));
  const scope={proposed:{mapIds:targets,openDotaSeriesIds:series,pandaScoreMeetingIds:[]},siblings};
  const frozen=await compareFrozen(privateDir,scope);
  // An edition may also contain unrelated maps selected as history. Resolve by external
  // map ID because internal league IDs and provider league IDs are different namespaces.
  const context=await compareFrozen(privateDir,{proposed:{mapIds:leagues.rows.map(m=>m.id),
    openDotaSeriesIds:[],pandaScoreMeetingIds:[]},siblings:[]});
  const contextHits=unique([...Object.values(context.checks).flatMap(c=>c.direct),...context.bo3Held.map(m=>m.id)]);
  const leagueContext=Object.entries(Object.groupBy(leagues.rows,m=>m.league)).map(([league,rows])=>({
    league,name:rows[0].name.trim(),maps:rows.length,
    mapHits:Object.fromEntries(Object.entries(context.checks).map(([name,c])=>
      [name,rows.filter(m=>c.direct.includes(m.id)).length]).filter(([,n])=>n>0)),
    held:context.bo3Held.filter(h=>rows.some(m=>m.id===h.id)).map(h=>h.id)
  }));
  assert(leagues.rows.filter(m=>contextHits.includes(m.id)).every(m=>
    (!targets.includes(m.id) && !series.includes(m.series)) || siblings.includes(m.id)),
    'unexpected protected member');
  const audit=await evidence('s3-05-v1-registry','2ccd0a4662dad473944959316418bb39faf05f11f7586a939b880812434214dd');
  const history=await evidence('s3-06-v1-runtime-snapshots','f80c2d884863a2fc4afdd8115cad5931f8c3ae5014503ab4416764d75975b445');
  const auditHits=unique([...audit.liveAudit.matchIds,...history.liveAudit.matchIds].filter(id=>members.some(m=>m.id===id)));
  const relevant=unbound.filter(m=>shared.unboundR4.includes(m.id)||shared.unboundShared.includes(m.id));
  assert(unbound.every(m=>!contextHits.includes(m.id)||relevant.includes(m)),'unregistered frozen map without series');
  const groups=screenGroups(targets,members,relevant,shared,frozen.checks,frozen.editions);
  assert.deepEqual(groups.flatMap(g=>g.mapIds).sort(),targets);
  const byStatus=Object.fromEntries(['candidate','review_edition','hold'].map(k=>{
    const ids=groups.filter(g=>g.status===k).flatMap(g=>g.mapIds);
    return [k,{maps:ids.length,priority:base.playerHistory.atLeastNineSelectedAccounts.filter(p=>ids.includes(p.mapId)).length,
      accountLinks:base.playerHistory.bySelectedPlayer.flatMap(p=>p.mapIds).filter(id=>ids.includes(id)).length}];
  }));
  return {format:'descriptive-r4-history-v1',registrationAllowed:false,publicationAllowed:false,
    pandaScoreAliasesChecked:false,sources:{...sources,...frozen.sources},membership:membership.source,leagues:leagues.source,
    byStatus,groups,leagueContext,liveAuditMapHits:auditHits,checks:frozen.checks,
    draftOriginalPartitions:frozen.draftOriginalPartitions,bo3Held:frozen.bo3Held};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [privateDir,receiptDir,mode,...extra]=process.argv.slice(2);
  assert(privateDir && receiptDir && (!mode||mode==='--verify') && !extra.length);
  const result=await review(privateDir,receiptDir);
  if (mode) {
    assert.deepEqual(result,JSON.parse(await readFile(reportFile,'utf8')));
    console.log(JSON.stringify(result.byStatus));
  } else console.log(JSON.stringify(result,null,2));
}
