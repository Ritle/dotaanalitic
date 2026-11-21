import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolveIdentity } from '../../packages/db/dist/index.js';
import { createProviderRuntime, parseSource, completedObservation, classifyLeague } from '../../packages/ingestion/dist/index.js';
import { captureCached, cache } from './wallachia-prior-replay-inputs.mjs';
import { loadProfile } from './wallachia-profile-history.mjs';
import { readSource, root, sha, study, prefix } from './bo3-gap-source.mjs';
import { verifiedSlots } from './bo3-summer-screen.mjs';

const auditSha = 'a25c633d8c72c1b14d9747bc5882686e0b9ade1b60a6d338e438e5d505e15d2e';
const output = new URL(prefix + 'gap-details.json',root);
const outcomePath = new URL(prefix + 'gap-detail-outcomes.json',root);
const positive = id => typeof id === 'string' && /^[1-9]\d*$/.test(id);

export function selectDetails(rows, maps) {
  const selected = new Map();
  for (const r of rows) {
    const ids = r.byReason.absent_from_frozen_inventory;
    if (!ids?.length) continue;
    const ordered = ids.map(id => maps.get(id)).sort((a,b) =>
      (b.start_time+b.duration) - (a.start_time+a.duration) || Number(BigInt(b.match_id)-BigInt(a.match_id)));
    const m = ordered[0], end = m.start_time+m.duration;
    assert(positive(m.match_id) && m.match_id===ids[0] && end>r.after && end<r.before &&
      m.series_id!==r.series && verifiedSlots(m.slots) && m.slots.some(p=>p[1]===r.account));
    const uses = selected.get(m.match_id) ?? [];
    uses.push({account:r.account,series:r.series,edition:r.edition,before:r.before});
    selected.set(m.match_id,uses);
  }
  return selected;
}

async function outcomes(ids,online) {
  const sql = `SELECT m.match_id::text,m.leagueid::text,l.tier,m.series_id::text,m.series_type,
    m.radiant_team_id::text,m.dire_team_id::text,m.radiant_win,m.start_time,m.duration,m.lobby_type
    FROM matches m JOIN leagues l ON l.leagueid=m.leagueid WHERE m.match_id IN (${ids.join(',')})
    ORDER BY m.match_id LIMIT ${ids.length+1}`;
  let bytes;
  try { bytes = await readFile(outcomePath); }
  catch (e) {
    if (!online || e.code!=='ENOENT') throw e;
    const url = new URL('https://api.opendota.com/api/explorer');
    url.searchParams.set('sql',sql);
    for (let i=0; i<3; i++) {
      const response = await fetch(url,{redirect:'error', signal:AbortSignal.timeout(45000)});
      if ((response.status===429 || response.status>=500) && i<2) {
        const retry=response.headers.get('retry-after');
        const ms=retry===null?2000*(i+1):/^\d+$/.test(retry)?1000*Number(retry):Date.parse(retry)-Date.now();
        await response.body.cancel();
        assert(Number.isFinite(ms) && ms<=60000,'Provider requested a later retry');
        await delay(Math.max(0,ms));
        continue;
      }
      assert.equal(response.status,200);
      const raw=Buffer.from(await response.arrayBuffer()),content=raw.toString('utf8');
      assert.equal(sha(raw),sha(content));
      assert.equal(JSON.parse(content).err,null);
      bytes=Buffer.from(JSON.stringify({url:url.href,fetchedAt:new Date().toISOString(),sha256:sha(raw),content})+'\n');
      await writeFile(outcomePath,bytes,{flag:'wx'});
      break;
    }
  }
  const receipt=JSON.parse(bytes),url=new URL(receipt.url);
  assert.equal(url.origin+url.pathname,'https://api.opendota.com/api/explorer');
  assert.equal(url.searchParams.get('sql'),sql);
  assert.equal(sha(receipt.content),receipt.sha256);
  const body=JSON.parse(receipt.content);
  assert.equal(body.err,null);
  const rows=new Map(body.rows.map(r=>[r.match_id,r]));
  assert(rows.size===body.rows.length && [...rows.keys()].every(id=>ids.includes(id)));
  return {rows,sha256:sha(bytes)};
}

export function checkDetail(m,meta,result,fetchedAt) {
  const reasons=[];
  const slots=(m.players??[]).map(p=>[p.player_slot,p.account_id]).sort((a,b)=>a[0]-b[0]);
  if (!verifiedSlots(slots) || JSON.stringify(slots)!==JSON.stringify(meta.slots)) reasons.push('LINEUP_DISAGREEMENT');
  if (!completedObservation(m,fetchedAt) || m.start_time!==meta.start_time || m.duration!==meta.duration) reasons.push('MAP_CLOCK');
  if (m.match_id!==meta.match_id || m.leagueid!==meta.leagueid || m.lobby_type!==1 ||
      classifyLeague(meta.tier)!==true) reasons.push('PRO_MAP_CONTEXT');
  if (!positive(m.series_id) || m.series_id!==meta.series_id) reasons.push('SERIES_ID');
  if (!positive(m.radiant_team_id) || !positive(m.dire_team_id) || m.radiant_team_id===m.dire_team_id) reasons.push('TEAM_IDENTITIES');
  if (typeof m.radiant_win!=='boolean') reasons.push('OUTCOME_UNKNOWN');
  if (!result || ['match_id','leagueid','series_id','series_type','radiant_team_id','dire_team_id','radiant_win',
    'start_time','duration','lobby_type'].some(k=>result[k]!==m[k]) || result.tier!==meta.tier) reasons.push('EXPLORER_DISAGREEMENT');
  return reasons;
}

async function build(online) {
  const auditBytes=await readFile(new URL(prefix+'gap-audit.json',root));
  assert.equal(sha(auditBytes),auditSha);
  const audit=JSON.parse(auditBytes),source=await readSource(await study());
  assert.equal(source.sourceSha256,audit.sourceSha256);
  const selected=selectDetails(audit.rows,source.maps);
  const ids=[...selected.keys()].sort((a,b)=>Number(BigInt(a)-BigInt(b)));
  assert.equal(ids.length,30);
  assert.equal([...selected.values()].flat().length,269);
  const scopes=new Map();
  for (const [slug,suffix] of [['wallachia',''],['four-edition','-four-edition']]) {
    const path='.tools/s309-wallachia-replayed-inventory-profiles'+suffix+'.json';
    const bytes=await readFile(new URL(path,root));
    assert.equal(sha(bytes),audit.snapshotSources[path]);
    const inventory=JSON.parse(bytes);
    const {identities}=inventory.source;
    const existing=new Set(inventory.source.candidates.map(m=>m.matchId));
    const regPath='docs/evidence/s3-09-'+slug+'-bo3-registration.json';
    const regBytes=await readFile(new URL(regPath,root));
    assert.equal(sha(regBytes),audit.snapshotSources[regPath]);
    const editions=JSON.parse(regBytes).window.editionIds;
    scopes.set(slug,{editions,existing,identities,inventorySha256:sha(bytes)});
  }
  const projection=await outcomes(ids,online);
  const runtime=online?createProviderRuntime(process.env,100):null;
  const profiles=new Map(), assessments=[], identityCache=new Map();
  try {
    for(const id of ids) {
      const meta=source.maps.get(id),uses=selected.get(id);
      const obs=await captureCached(id,runtime,new Map());
      const {match,issues}=parseSource(obs,id);
      const reasons=match?checkDetail(match,meta,projection.rows.get(id),obs.source.fetchedAt):issues;
      const contexts=[];
      for (const [slug,scope] of scopes) {
        const targetUses=uses.filter(u=>scope.editions.includes(u.edition));
        if(!targetUses.length) continue;
        assert(!scope.existing.has(id) && !scope.editions.includes(meta.leagueid));
        const players=[],blocks=[...reasons];
        for (const [slot,account] of meta.slots) {
          const key=slug+'/'+account;
          if(!identityCache.has(key)) {
            const resolved=resolveIdentity(scope.identities,account,null);
            const otherAccount=resolved.playerId && scope.identities.some(e=>e.status==='verified' && e.playerId===resolved.playerId && e.externalAccountId!==account);
            identityCache.set(key,{playerId:resolved.playerId,proof:resolved.observationIds,status:otherAccount?'cross_account':resolved.status});
          }
          const binding=identityCache.get(key);
          let basis=binding.status;
          if(basis==='unknown') {
            if(!profiles.has(account)) profiles.set(account,await loadProfile(account,runtime));
            const profile=profiles.get(account);
            basis=profile.review?'numeric_profile_to_provision':profile.reason;
          }
          if(!['verified','numeric_profile_to_provision'].includes(basis)) blocks.push('IDENTITY:'+basis);
          players.push({slot,account,playerId:binding.playerId,basis,proof:binding.proof});
        }
        const canonical=players.filter(p=>p.playerId!==null).map(p=>p.playerId);
        if(new Set(canonical).size!==canonical.length) blocks.push('DUPLICATE_CANONICAL_PLAYER');
        const status=blocks.length?'blocked':players.some(p=>p.basis==='numeric_profile_to_provision')?'needs_profile_provision':'ready_for_copy_import';
        contexts.push({scope:slug,uses:targetUses,players,status,reasons:[...new Set(blocks)]});
      }
      assert.equal(contexts.flatMap(c=>c.uses).length,uses.length);
      assessments.push({matchId:id,leagueId:meta.leagueid,seriesId:meta.series_id,source:obs.source,
        detailPath:cache+'/'+id+'.json.gz',start:meta.start_time,end:meta.start_time+meta.duration,
        winnerTeamId:match && !reasons.length?(match.radiant_win?match.radiant_team_id:match.dire_team_id):null,
        detailReasons:reasons,contexts});
    }
  } finally { await runtime?.close(); }
  return {format:'bo3-gap-full-map-review-v1',auditSha256:auditSha,metadataSha256:audit.sourceSha256,
    outcomeProjectionSha256:projection.sha256,inventories:Object.fromEntries([...scopes].map(([k,v])=>[k,v.inventorySha256])),
    profiles:[...profiles.values()].map(p=>({...p.ref,reason:p.reason})),assessments,
    basis:'Retrospective, verified-source readiness prior to isolated import; numeric profiles still require provisioning. Both match and Explorer observations are from OpenDota.',
    imported:false,deployable:false};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const mode=process.argv[2];
  assert(process.argv.length===3 && ['capture','verify'].includes(mode));
  const result=await build(mode==='capture');
  if(mode==='capture') await writeFile(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  else assert.deepEqual(result,JSON.parse(await readFile(output)));
  console.log(mode,result.assessments.length,'maps,',result.profiles.length,'profile receipts,',sha(await readFile(output)));
}
