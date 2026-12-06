// Read-only planning rules from the reviewed ACL r5 package.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstat,readFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';

const sha=value=>createHash('sha256').update(value).digest('hex');
const stable=value=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)
  ?Object.fromEntries(Object.keys(v).sort().map(key=>[key,v[key]])):v);
const equalSet=(left,right)=>stable([...left].sort())===stable([...right].sort());
const ids=list=>Array.isArray(list)&&list.every(id=>typeof id==='string'&&/^[1-9][0-9]{0,18}$/.test(id))&&new Set(list).size===list.length;
const hex=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const format={0:1,1:3,2:5,3:2};
const files=['ACL-China-apply-PC2-20261206-r4.zip','README.md','acl-series-preview.mjs','reviewed-series.json','valve.json'];
const pandaIds=['8794511950','8794593044'];

export async function verifyPackage(dir){
  const bytes=await readFile(join(dir,'manifest.json'));
  const manifest=JSON.parse(bytes);
  assert.equal(manifest.format,'acl-china-package-r5-v1');
  assert.deepEqual((await readdir(dir)).sort(),[...files,'manifest.json'].sort());
  assert.deepEqual(Object.keys(manifest.files).sort(),[...files].sort());
  const payload=new Map();
  for(const name of files){
    const path=join(dir,name);
    assert((await lstat(path)).isFile());
    const data=await readFile(path);
    assert.deepEqual({sha256:sha(data),bytes:data.length},manifest.files[name],name);
    payload.set(name,data);
  }
  const proof=JSON.parse(payload.get('reviewed-series.json'));
  const valve=JSON.parse(payload.get('valve.json'));
  assert.equal(proof.format,'acl-china-retrospective-series-proof-v1');
  assert.equal(proof.scope,'descriptive_post_match');
  assert.equal(proof.leagueId,'19575');
  assert.equal(String(valve.info.league_id),proof.leagueId);
  assert.equal(proof.valveSha256,manifest.files['valve.json'].sha256);
  assert.equal(proof.manifestSha256,manifest.baseManifestSha256);
  const sourceIds=valve.series_infos.map(row=>String(row.series_id));
  assert(ids(sourceIds));
  const groups=[];
  assert(ids(proof.groups.map(g=>g.providerSeriesId)));
  assert(equalSet(sourceIds,[...proof.groups.map(g=>g.providerSeriesId),'1093258']));
  for(const group of proof.groups){
    const source=valve.series_infos.find(r=>String(r.series_id)===group.providerSeriesId);
    assert(source&&group.providerSeriesId!=='1093258');
    assert.deepEqual(group.reasons,[]);
    assert.equal(group.bestOf,format[source.series_type]);
    assert(ids(group.valveTeams)&&group.valveTeams.length===2);
    assert(equalSet(group.valveTeams,[source.team_id_1,source.team_id_2].map(String)));
    assert.deepEqual(group.valveMatchIds,source.match_ids.map(String));
    assert(ids(group.valveMatchIds)&&group.valveMatchIds.length>0&&group.valveMatchIds.length<=group.bestOf);
    assert(equalSet(group.valveMatchIds,group.receipts.map(row=>row.matchId)));
    const maps=group.receipts.map(row=>{
      assert(row.details.length>0&&row.details.every(r=>hex(r.sha256)&&['accepted','partial'].includes(r.status)));
      return {id:row.matchId,hashes:[...new Set(row.details.map(r=>r.sha256))].sort()};
    });
    groups.push({nativeId:group.providerSeriesId,bestOf:group.bestOf,teams:group.valveTeams,maps});
  }
  const mapIds=groups.flatMap(g=>g.maps.map(m=>m.id));
  assert.equal(groups.length,25);
  assert.equal(mapIds.length,44);
  assert(ids([...mapIds,...pandaIds]));
  assert.deepEqual(valve.series_infos.find(r=>String(r.series_id)==='1093258').match_ids,['8794511950']);
  return {manifestSha256:sha(bytes),proofSha256:manifest.files['reviewed-series.json'].sha256,baseZipSha256:manifest.files[files[0]].sha256,
    league:proof.leagueId,groups,pandaIds,files:files.length};
}

function mapReceiptReasons(row,group,receipts,allowedHashes){
  const reasons=new Set();
  for(const r of receipts){
    if(r.mapId!==row.id || r.canonicalId!==null&&r.canonicalId!==row.id || r.payloadId!==row.id)
      reasons.add('RECEIPT_MAP_ID_CONFLICT');
    if(r.nativeId!==group.nativeId || format[r.seriesType]!==group.bestOf || r.league!==row.league ||
      r.radiant!==row.radiant || r.dire!==row.dire)reasons.add('RECEIPT_CONTEXT_CONFLICT');
    if(['conflict','quarantined'].includes(r.status))reasons.add('RECEIPT_CONFLICT');
    if(r.afterSnapshot)reasons.add('RECEIPT_AFTER_SNAPSHOT');
  }
  const exact=receipts.filter(r=>r.canonicalId===row.id&&['accepted','partial'].includes(r.status)&&!r.afterSnapshot&&
    r.radiantWin===String(row.radiantWin)&&r.duration===row.duration&&r.startedEpoch===row.startedEpoch);
  if(!exact.some(r=>allowedHashes.includes(r.sha256)))reasons.add('REVIEWED_OUTCOME_RECEIPT_MISSING');
  if(receipts.some(r=>r.radiantWin!==String(row.radiantWin)||r.duration!==row.duration||r.startedEpoch!==row.startedEpoch))
    reasons.add('RECEIPT_OUTCOME_CONFLICT');
  return {reasons:[...reasons],receipts:receipts.map(r=>({id:r.id,sha256:r.sha256,status:r.status,fetchedAt:r.fetchedAt}))};
}

export function planSeries(pkg,{maps,bindings,receipts,observations,datasetRefs=[]}){
  const rows=new Map(maps.map(m=>[m.id,m]));
  const contexts=new Map(observations.map(r=>[r.matchId,r]));
  const mapRefs=new Map(datasetRefs.map(r=>[r.matchId,r.n]));
  const expected=new Set([...pkg.groups.flatMap(g=>g.maps.map(m=>m.id)),...pkg.pandaIds]);
  const missing=[...expected].filter(id=>!rows.has(id)).sort();
  const outsiderMaps=maps.filter(r=>r.league===pkg.league&&!expected.has(r.id)).map(r=>r.id).sort();
  const globals=outsiderMaps.length?['TOURNAMENT_MAP_OUTSIDE_PACKAGE']:[];
  const unrelated=new Set();
  const planned=pkg.groups.flatMap(group=>{
    const existing=bindings.filter(b=>b.nativeId===group.nativeId);
    const knownGroupIds=new Set(group.maps.map(m=>m.id));
    for(const r of receipts.filter(r=>r.nativeId===group.nativeId||existing.some(b=>r.linkedSeries===b.id))){
      if(!knownGroupIds.has(r.mapId))unrelated.add(r.mapId);
    }
    for(const r of maps.filter(r=>existing.some(b=>r.seriesId===b.id))){
      if(!knownGroupIds.has(r.id))unrelated.add(r.id);
    }
    return group.maps.map(entry=>{
      const {id,hashes}=entry,row=rows.get(id);
      if(!row)return {id,nativeId:group.nativeId,status:'missing_base_map',reasons:[],expectedRevision:null,nextRevision:null};
      const reasons=[];
      if(!row.seriesId)reasons.push('BASE_SERIES_LINK_MISSING');
      if(existing.length>1)reasons.push('LOCAL_SERIES_AMBIGUOUS');
      const binding=existing[0];
      if(row.seriesId&&(existing.length!==1||binding.id!==row.seriesId||binding.league!==pkg.league||
        binding.bestOf!==group.bestOf||!equalSet(binding.teams,group.teams)))reasons.push('LOCAL_SERIES_LINK_CONFLICT');
      if(row.league!==pkg.league||!equalSet([row.radiant,row.dire],group.teams))reasons.push('LOCAL_MAP_CONTEXT_CONFLICT');
      if(row.isPro!==true||row.ingestState!=='accepted'||!row.completed||row.radiantWin===null)reasons.push('LOCAL_OUTCOME_UNVERIFIED');
      const read=mapReceiptReasons(row,group,receipts.filter(r=>r.mapId===id||r.canonicalId===id),hashes);
      reasons.push(...read.reasons);
      const context=contexts.get(id);
      if(context?.conflict||context?.values.some(value=>value!==row.seriesId))reasons.push('LOCAL_SERIES_EVIDENCE_CONFLICT');
      const onlyBase=reasons.length===1&&reasons[0]==='BASE_SERIES_LINK_MISSING';
      const status=reasons.length?(onlyBase?'missing_base_link':'blocked'):context?.values.length?'already_verified':'would_record';
      return {id,nativeId:group.nativeId,localSeriesId:row.seriesId,status,reasons:reasons.sort(),
        expectedRevision:row.revision,nextRevision:status==='would_record'?String(BigInt(row.revision)+1n):null,
        frozenDatasetReferences:mapRefs.get(id)??0,receipts:read.receipts,existingProofIds:context?.proofIds??[]};
    });
  });
  const panda=pkg.pandaIds.map(id=>rows.get(id)).filter(Boolean);
  if(panda.some(r=>r.league!==pkg.league||r.provider!=='pandascore'||r.nativeId!=='1467989'||r.isPro!==true||
    r.ingestState!=='accepted'||!r.completed||!r.seriesId||contexts.get(r.id)?.conflict||
    !contexts.get(r.id)?.values.length||contexts.get(r.id).values.some(value=>value!==r.seriesId))||
    new Set(panda.map(r=>r.seriesId)).size>1)globals.push('PANDASCORE_PREREQUISITE_CONFLICT');
  if(unrelated.size)globals.push('MAP_OUTSIDE_REVIEWED_SERIES_MEMBERSHIP');
  const by=status=>planned.filter(row=>row.status===status).length;
  const status=globals.length||by('blocked')?'blocked':missing.length||by('missing_base_link')?'needs_base_import'
    :by('would_record')?'ready':'already_verified';
  const plan={format:'acl-china-series-target-preview-v1',status,packageSha256:pkg.manifestSha256,proofSha256:pkg.proofSha256,
    groups:pkg.groups.length,scopeMaps:expected.size,missingBaseMaps:missing,globalReasons:globals,outsiderMaps,
    unexpectedSeriesMembers:[...unrelated].sort(),alreadyVerified:by('already_verified'),proposedRevisions:status==='ready'?by('would_record'):0,
    rows:planned,pandaMaps:panda.map(r=>({id:r.id,localSeriesId:r.seriesId,revision:r.revision,proofIds:contexts.get(r.id)?.proofIds??[]})),
    historicalAvailability:'not_assessed',trainingReady:false,workingWrites:0};
  return {...plan,planSha256:sha(stable(plan))};
}
