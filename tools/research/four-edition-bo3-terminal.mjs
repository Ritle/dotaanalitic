import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile,link,unlink} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';
import {setTimeout as delay} from 'node:timers/promises';
import {valveMembershipSource} from './series-membership-core.mjs';
import {assess} from './four-edition-bo3-assessment.mjs';
import {seriesLabel} from './wallachia-bo3-assessment.mjs';

const mode=process.argv[2];
assert(['capture','assess','verify'].includes(mode) && process.argv.length===3);
const base='docs/evidence/s3-09-four-edition-bo3-';
const registrationSha256='040a8de57c9fb4b5a7c0de5c208af4c18b358bf822cf33f4221ded6f171e4bbe';
const sha=b=>createHash('sha256').update(b).digest('hex');
const regBytes=await readFile(base+'registration.json');
assert.equal(sha(regBytes),registrationSha256);
const reg=JSON.parse(regBytes);
assert(reg.status==='registered' && reg.assessment.attempts===1 && Date.now()>=Date.parse(reg.assessment.earliestAt));
assert.equal(reg.candidate.id,'player-mean-elo-bo3-midpoint-v1');
assert.equal(reg.targetLabelsOpened,0);
const evaluator={};
for (const path of ['tools/research/four-edition-bo3-assessment.mjs','tools/research/bo3-midpoint-development.mjs','tools/research/wallachia-bo3-assessment.mjs','tools/research/series-membership-core.mjs',
  'tools/research/exposure-namespace-core.mjs','packages/analytics/dist/forecast-metrics.js','packages/prediction/dist/v1-candidate.js',
  'packages/prediction/dist/series/candidate.js']) evaluator[path]=sha(await readFile(path));
assert.equal(evaluator['tools/research/bo3-midpoint-development.mjs'],reg.candidate.midpointExecutableSha256);
const captureFile=base+'outcome-sources.json.gz', reportFile=base+'terminal-assessment.json';
async function save(path,bytes) {
  const temp=join(dirname(path),randomUUID()+'.tmp');
  try {await writeFile(temp,bytes,{flag:'wx',flush:true}); await link(temp,path);}
  finally {await unlink(temp).catch(e=>{if(e.code!=='ENOENT') throw e;});}
}
function urls(edition) {
  const ids=reg.rows.filter(r=>r.edition===edition && r.included).flatMap(r=>r.mapIds);
  assert(ids.every(id=>/^[1-9]\d+$/.test(id)) && new Set(ids).size===ids.length);
  const sql=`SELECT m.match_id::text,m.series_id::text,m.leagueid::text,m.series_type,m.start_time,m.duration,
    m.radiant_team_id::text,m.dire_team_id::text,m.radiant_win,l.tier,
    array_agg(p.player_slot ORDER BY p.player_slot) AS slots,array_agg(p.account_id::text ORDER BY p.player_slot) AS players
    FROM matches m JOIN leagues l ON l.leagueid=m.leagueid LEFT JOIN player_matches p ON p.match_id=m.match_id
    WHERE m.leagueid=${edition} AND m.match_id IN (${ids.join(',')})
    GROUP BY m.match_id,m.series_id,m.leagueid,m.series_type,m.start_time,m.duration,m.radiant_team_id,m.dire_team_id,m.radiant_win,l.tier
    ORDER BY m.match_id LIMIT ${ids.length+1}`;
  const od=new URL('https://api.opendota.com/api/explorer');
  od.searchParams.set('sql',sql);
  return {opendota:od.href,valve:'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+edition+'&delay_seconds=0'};
}
async function source(url,edition,provider) {
  const file='.tools/four-edition-terminal-'+provider+'-'+sha(url).slice(0,16)+'.json';
  try {return JSON.parse(await readFile(file));} catch(e) {if(e.code!=='ENOENT')throw e;}
  for (let attempt=0;attempt<3;attempt++) {
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000),headers:{Accept:'application/json'}});
    if (attempt<2 && (response.status===429 || response.status>=500)) {
      const retry=response.headers.get('retry-after');
      const seconds=retry===null?2**attempt:Number(retry);
      assert(Number.isFinite(seconds) && seconds>=0 && seconds<=60,'retry later');
      await response.body.cancel(); await delay(seconds*1000); continue;
    }
    assert.equal(response.status,200,provider+' HTTP '+response.status);
    const raw=Buffer.from(await response.arrayBuffer());
    assert(raw.length>0 && raw.length<=16_000_000);
    const content=raw.toString('utf8'); assert.equal(sha(content),sha(raw));
    const json=JSON.parse(content);
    if (provider==='opendota') assert.equal(json.err,null,'Explorer returned an error');
    const record={edition,provider,url,fetchedAt:new Date().toISOString(),sha256:sha(raw),content};
    await save(file,JSON.stringify(record)); return record;
  }
}
function validate(s,edition,provider,url) {
  assert(s.edition===edition && s.provider===provider && s.url===url && sha(s.content)===s.sha256);
  assert(Date.parse(s.fetchedAt)>=Date.parse(reg.registeredAt) && Date.parse(s.fetchedAt)<=Date.now());
}
if (mode==='capture') {
  const records=[];
  for (const edition of reg.window.editionIds) {
    for (const [provider,url] of Object.entries(urls(edition))) {
      const s=await source(url,edition,provider);
      validate(s,edition,provider,url); records.push(s);
    }
  }
  await save(captureFile,gzipSync(Buffer.from(JSON.stringify({registrationSha256,evaluator,records}))));
  console.log('Captured provider responses for the four registered editions.');
} else {
  const blob=await readFile(captureFile), pack=JSON.parse(gunzipSync(blob));
  assert.equal(pack.registrationSha256,registrationSha256);
  assert.deepEqual(pack.evaluator,evaluator);
  assert.equal(pack.records.length,2*reg.window.editionIds.length);
  const labels=[];
  for (const edition of reg.window.editionIds) {
    const sources={};
    for (const [provider,url] of Object.entries(urls(edition))) {
      const record=pack.records.find(r=>r.edition===edition && r.provider===provider);
      validate(record,edition,provider,url); sources[provider]=record;
    }
    const v=sources.valve;
    const bracket=valveMembershipSource(Buffer.from(v.content),{...v,file:v.url},v.url).rows;
    const od=JSON.parse(sources.opendota.content);
    assert.equal(od.err,null);
    const targets=reg.rows.filter(r=>r.edition===edition && r.included);
    const expected=new Set(targets.flatMap(r=>r.mapIds));
    const maps=new Map(od.rows.map(m=>[m.match_id,m]));
    assert(maps.size===od.rows.length && od.rows.every(m=>expected.has(m.match_id)));
    for (const r of targets) {
      const nodes=bracket.filter(n=>n.providerSeriesId===r.seriesId);
      labels.push(seriesLabel(r,nodes.length===1 && nodes[0].nodeId===r.nodeId?nodes[0]:null,maps,sources.opendota.fetchedAt));
    }
  }
  const previous=mode==='verify'?JSON.parse(await readFile(reportFile)):null;
  const report={format:'four-edition-terminal-midpoint-bo3-v1',assessedAt:previous?.assessedAt??new Date().toISOString(),
    candidateId:reg.candidate.id,registrationSha256,outcomeSourcesSha256:sha(blob),evaluator,runnerSha256:sha(await readFile(new URL(import.meta.url))),
    sources:pack.records.map(({content,...ref})=>ref),denominator:reg.denominator,registeredInputs:reg.included,
    verifiedMaps:labels.reduce((sum,l)=>sum+(l.maps?.length??0),0),assessment:assess(reg,labels),labels,
    cohort:'historical_conditional_first_map_lineup',prospective:false,activated:false};
  if (previous) assert.deepEqual(report,previous);
  else await save(reportFile,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({mode,sha256:sha(await readFile(reportFile)),verifiedMaps:report.verifiedMaps,passed:report.assessment.passed}));
}
