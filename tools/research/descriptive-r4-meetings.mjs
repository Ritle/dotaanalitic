// Offline replay of the bounded 24 December audit. No network or import action.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './research-inputs.mjs';
import {unique,intervals,screen,delayedStart} from './descriptive-r4-meeting-screen.mjs';

const historySha='80fe8177ea595a8c34bfd972bf4aed39abdec9891d30cbf7de1720a296c7b3c9';
const inputsSha='e626f8ca77e0262e93ccd7a212ff90b419bd8ab5514d460ac0ad7f648ea65c4d';
const oldSnapshot='03dfd1bd5a09603224d1a3a4d4c16b7105277c9afad891c4d32b71b7f135d32f';
const aclSha='752f044b50e20e8b3640ae3444aa6aebe5f91e0d4baf0fc131b190ba68d9314c';
const iso=s=>new Date(s*1000).toISOString();
const fingerprint=ids=>({count:ids.length,sha256:sha(ids.join('\n'))});
const load=(name,hash,dir='docs/evidence')=>pinned(join(dir,name+'.json'),hash);

export function replayCounts(input) {
  const values=new Map(),used=new Set();
  for(const [key,total,at] of input.head.counts) {
    assert(!values.has(key) && Number.isSafeInteger(total) && total>=0,'invalid receipt');
    assert(Date.parse(at)>=Date.parse(input.registry.before) && Date.parse(at)<=Date.parse(input.registry.after),
      'receipt outside registry checks');
    values.set(key,total);
  }
  return {
    count(params) {
      const key=sha(JSON.stringify(params));
      assert(values.has(key),'missing HEAD receipt');
      used.add(key);
      return values.get(key);
    },
    get size(){return used.size;},
    complete(){assert.equal(used.size,values.size,'unused receipt');}
  };
}

export function classify(group,span,window,risks) {
  if (risks.some(r=>r.series===group.series)) return 'hold_meeting';
  if (group.status==='candidate') return 'preview';
  assert(group.status==='review_edition' && group.league==='19944' && window.name==='development_test');
  // Half-open H3 horizon. Never split the series on the cutoff.
  assert(Number.isFinite(Date.parse(window.until)));
  return span.start*1000>=Date.parse(window.until)?'preview':'hold_h3';
}

function checkHint(hint,span,group,count) {
  assert(Date.parse(hint.observed)<Math.min(span.start*1000,Date.parse(hint.scheduled)));
  assert.equal(hint.bestOf,({1:3,2:5})[group.type]);
  assert.equal(hint.league,group.league==='19944'?'EPL Masters':'DreamLeague');
  const filter={'filter[id]':hint.meetingId,per_page:'1'};
  assert.equal(count(filter),1);
  const begins=count({...filter,'range[begin_at]':iso(span.start-900)+','+iso(span.start+900)});
  const ends=count({...filter,'range[end_at]':iso(span.end-900)+','+iso(span.end+900)});
  const delayed=count({...filter,'range[end_at]':iso(span.end+901)+','+iso(span.end+7200)});
  const earlier=count({...filter,'range[end_at]':'2000-01-01T00:00:00.000Z,'+iso(span.start-1)});
  const later=count({...filter,'range[begin_at]':iso(span.end+1)+',2100-01-01T00:00:00.000Z'});
  assert(begins<=1 && ends+delayed<=1 && earlier+later<=1 && !(earlier&&delayed) && !(later&&begins));
  return {meetingId:hint.meetingId,knownTeams:hint.knownTeamIds.length,
    startWithin15m:begins===1,endWithin15m:ends===1,endOver15Through120mLater:delayed===1,
    disjoint:earlier+later===1,confirmed:false};
}

export async function review(privateDir,archives) {
  const history=await load('descriptive-r4-history-20261224',historySha);
  const input=await load('descriptive-r4-meeting-inputs-20261224',inputsSha);
  const prior=(name,dir)=>load(name,history.sources[name],dir);
  const registry=await prior('descriptive-r4-registry-20261224');
  assert.equal(input.registry.revisionSetSha256,registry.revisionSetSha256);
  // Reconstruct just the meeting namespace, then compare it to both live reads.
  const snapshot=await load(oldSnapshot,oldSnapshot,archives);
  const acl=await load('acl-exclusion-preview',aclSha);
  const shared=unique([...snapshot.inventory.pandaScoreMeetingIds,...acl.proposed.pandaScoreMeetingIds]);
  const r4=unique((await load(registry.r4Sha256,registry.r4Sha256,archives)).pandaScoreMeetingIds);
  const union=unique([...shared,...r4]);
  for(const [name,ids] of Object.entries({shared,r4,union})) assert.deepEqual(fingerprint(ids),input.registry[name]);
  const v2=await prior('s3-09-bo3-v2-inventory',privateDir);
  const early=await prior('s3-09-bo3-2024-screen');
  const recent=await prior('s3-09-bo3-2026-candidates');
  const meetings=unique([...union,...v2.rows.map(r=>r.meetingId),
    ...early.editions.flatMap(e=>e.rows.map(r=>r.meetingId)),...recent.pandaAliases.map(r=>r.pandaScoreMatchId)]);
  const groups=history.groups.filter(g=>g.status!=='hold');
  const rows=input.openDota.rows.map(([id,series,league,start_time,end_time])=>({id,series,league,start_time,end_time}));
  const spans=intervals(groups,rows);
  assert(!recent.pandaAliases.some(a=>groups.some(g=>g.series===a.openDotaSeriesId||g.mapIds.includes(a.openDotaFirstMapId))));
  const replay=replayCounts(input);
  const {proofs,risks}=await screen(meetings,spans,replay.count);
  const batchRequests=replay.size;
  assert.equal(proofs.reduce((n,p)=>n+p.ids*p.series.length,0)+risks.length,meetings.length*spans.length);
  const protocol=await prior('s3-04-conditional-protocol'),revision=await prior('s3-04-r2-protocol');
  const expansion=await prior('s3-04-h3-expansion'),bracket=await prior('s3-04-h3-bracket-request-plan');
  assert.deepEqual(protocol.policy.windows,revision.inheritedPolicy.windows);
  assert.equal(bracket.inputs['docs/evidence/s3-04-h3-expansion.json'],history.sources['s3-04-h3-expansion']);
  const lookup=new Map(protocol.dispositions.map(d=>[d.matchId,d.partition]));
  assert(expansion.maps.every(m=>lookup.get(m.id)===m.window));
  const epl=bracket.events.filter(e=>e.providerLeagueId==='19944');
  assert.equal(epl.length,1);
  const window=protocol.policy.windows.find(w=>w.name===epl[0].window);
  const hints=input.upcoming.hints;
  assert.equal(unique(hints.map(h=>h.series)).length,hints.length);
  assert.equal(unique(hints.map(h=>h.meetingId)).length,hints.length);
  const decisions=spans.map(span=>{
    const g=groups.find(g=>g.series===span.series);
    const hint=hints.find(h=>h.series===span.series);
    if(hint) assert(!meetings.includes(hint.meetingId));
    assert(!expansion.maps.some(m=>g.mapIds.includes(m.id)||m.series===JSON.stringify(['opendota',g.series])));
    return {league:g.league,series:span.series,mapIds:g.mapIds,start:iso(span.start),end:iso(span.end),
      status:classify(g,span,window,risks),hint:hint?checkHint(hint,span,g,replay.count):null};
  });
  const hintRequests=replay.size-batchRequests;
  const delayed=delayedStart(proofs,spans,replay.count);
  assert.equal(delayed.length,1);
  const nearby=input.upcoming.nearby;
  const hint=hints.find(h=>h.series===delayed[0].series);
  const alias=recent.pandaAliases.find(a=>a.pandaScoreMatchId===nearby.meetingId);
  assert.equal(delayed[0].meetingId,nearby.meetingId);
  assert(Date.parse(nearby.observed)<Date.parse(nearby.scheduled));
  assert(hint && hint.league!==nearby.league && hint.knownTeamIds.length===2 &&
    nearby.knownTeamIds.length===2 && unique([...nearby.knownTeamIds,...hint.knownTeamIds]).length===4);
  assert(alias && alias.openDotaSeriesId!==hint.series && !groups.some(g=>g.mapIds.includes(alias.openDotaFirstMapId)));
  const delayCheck={extraSeconds:7200,extraRequests:replay.size-batchRequests-hintRequests,
    ...delayed[0],otherSeries:alias.openDotaSeriesId,aliasConfidence:alias.confidence,otherLeague:nearby.league};
  replay.complete();
  const candidates=decisions.filter(g=>g.status==='preview');
  const preview={mapIds:unique(candidates.flatMap(g=>g.mapIds)),openDotaSeriesIds:unique(candidates.map(g=>g.series)),
    pandaScoreMeetingIds:[]};
  return {format:'descriptive-r4-meeting-review-v1',historySha,inputsSha,oldSnapshot,aclSha,
    checkedMeetings:fingerprint(meetings),batchRequests,hintRequests,delayCheck,
    disjointPairs:meetings.length*spans.length-risks.length,risks,eplWindow:window,decisions,preview,
    registrationAllowed:false,protocolReadAllowed:false,publicationAllowed:false};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [privateDir,archives,mode,...extra]=process.argv.slice(2);
  assert(privateDir && archives && (!mode||mode==='--verify') && !extra.length);
  const result=await review(privateDir,archives);
  if(mode) {
    assert.deepEqual(result,JSON.parse(await readFile('docs/evidence/descriptive-r4-meetings-20261224.json','utf8')));
    console.log(JSON.stringify({verified:true,pairs:result.disjointPairs,maps:result.preview.mapIds.length}));
  } else console.log(JSON.stringify(result,null,2));
}
