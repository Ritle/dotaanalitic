import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {requestExplorer} from './clock-source-http.mjs';
import {panel} from './score-bo3-738-panel.mjs';
import {scoreVerifiedBo3} from './bo3-738-series-result.mjs';
import {pinned,sha} from './research-inputs.mjs';

const [root,mode]=process.argv.slice(2);
assert(['capture','verify'].includes(mode));
const freeze='922e09c5614536e1691d327beb6adbfc6a89b595c00379c7d58460a1a8311f21';
const forecasts=await pinned(join(root,'bo3-738-fixed-panel-pc1.json'),freeze);
await pinned(join(root,'bo3-738-fixed-panel-pc2.json'),freeze);
const {rows:series}=await panel();
const ids=series.filter(s=>s.period==='before').flatMap(s=>s.maps.map(m=>m.id)).sort();
assert(ids.length===27 && ids.every(id=>/^[1-9]\d+$/.test(id)));
const query=`SELECT m.match_id::text AS id, m.series_id::text AS series, m.leagueid::text AS league,
 m.start_time,m.duration,m.series_type,m.radiant_team_id::text AS radiant,m.dire_team_id::text AS dire,m.radiant_win,
 ARRAY(SELECT p.account_id::text FROM player_matches p WHERE p.match_id=m.match_id AND p.player_slot BETWEEN 0 AND 4 ORDER BY p.player_slot) AS radiant_accounts
 FROM matches m WHERE m.match_id IN (${ids.join(',')}) ORDER BY m.match_id`;
const receiptFile=join(root,'bo3-738-early-series-labels.json');
let receipt;
try {receipt=JSON.parse(await readFile(receiptFile));}
catch(e){
  if(mode!=='capture'||e.code!=='ENOENT')throw e;
  const uri=new URL(process.env.DATABASE_URL);
  assert(['localhost','127.0.0.1'].includes(uri.hostname)&&['/dota_analytics','/dota_analytics_current'].includes(uri.pathname));
  const db=createDatabase(uri.href);
  try{
    receipt=await requestExplorer(query,new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
      daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)}));
    assert.equal(JSON.parse(receipt.body).err,null);
    await writeFile(receiptFile,JSON.stringify(receipt)+'\n',{flag:'wx'});
  }finally{await db.destroy();}
}
assert.equal(receipt.query,query);assert.equal(sha(receipt.body),receipt.sha256);
const early=JSON.parse(receipt.body).rows;
assert.deepEqual(early.map(r=>r.id).sort(),ids);
const inv=await pinned(join(root,'capture/.tools/research-history-pc2-20261123-inventory.json'),'c14c493b62c919cb3b4edac56f255892c36319413fe2ae28ac82830cf6b7b5bb');
const dev=await pinned('.tools/s309-development-r1.json','3f2e106de2798fa93bcbff47f6dca6597b4d9063f1c6d6cbdc9381b00aebe35c');
function recoverMap(s,m){
  if(s.period==='before'){
    const r=early.find(r=>r.id===m.id);
    assert(r.series===s.id && r.league===s.league && r.start_time===m.start && r.duration===m.duration && r.series_type===1);
    return r;
  }
  const c=inv.source.candidates.find(c=>c.matchId===m.id), meta=inv.metadata.find(c=>c.matchId===m.id);
  assert(c.isPro && c.outcome.status==='verified' && c.outcome.teamAWon===c.radiantWin && c.seriesSourceMatched);
  assert.equal(meta.leagueId,s.league);
  return {radiant:meta.radiantProviderTeamId,dire:meta.direProviderTeamId,radiant_win:c.radiantWin,
    radiant_accounts:c.players.filter(p=>p.playerSlot<5).sort((a,b)=>a.playerSlot-b.playerSlot).map(p=>p.sourceAccountId)};
}
const rows=series.map(s=>{
  const f=forecasts.find(r=>r.series===s.id), maps=s.maps.map(m=>recoverMap(s,m)), first=maps[0];
  assert.equal(f.firstMap,s.maps[0].id);assert.deepEqual(f.radiantAccounts,first.radiant_accounts);
  const {teams, score, teamAWon}=scoreVerifiedBo3(maps);
  if(s.period==='after'){
    const key='opendota:'+s.id, label=dev.result.labels.find(l=>l.seriesKey===key);
    const input=dev.result.rows.find(r=>r.seriesKey===key).input;
    const c=inv.source.candidates.find(c=>c.matchId===f.firstMap);
    assert.deepEqual([label.teamAId,label.teamBId].sort(),[c.radiantTeamId,c.direTeamId].sort());
    assert.deepEqual(label.mapIds,s.maps.map(m=>m.id));
    const same=c.radiantTeamId===label.teamAId;
    assert.deepEqual((same?input.teamA:input.teamB).map(p=>p.accountId).sort(),[...f.radiantAccounts].sort());
    assert.equal(teamAWon,same?label.teamAWon:!label.teamAWon);
  }
  assert(f.probability!==null && !f.reasons.length);
  return {series:s.id,league:s.league,patch:s.maps[0].version,firstMap:f.firstMap,teamA:teams[0],teamB:teams[1],
    score,teamAWon,mapProbability:f.mapProbability,probability:f.probability,
    favoriteCorrect:f.probability===0.5?null:(f.probability>0.5)===teamAWon};
});
function metrics(group){
  function summarize(observations){
    const {reliability,...metrics}=forecastMetrics(observations);
    return metrics;
  }
  return {seriesModel:summarize(group),mapBaseline:summarize(group.map(r=>({...r,probability:r.mapProbability}))),
    evenBaseline:summarize(group.map(r=>({...r,probability:0.5})))};
}
function grouped(key){
  return Object.fromEntries([...Map.groupBy(rows,r=>r[key])].map(([value,group])=>[value,metrics(group)]));
}
const result={scope:'retrospective_development_reconstructed_first_fives',teamA:'first_map_radiant_team',forecastSha256:freeze,
  earlyLabelsSha256:receipt.sha256,overall:metrics(rows),byPatch:grouped('patch'),byLeague:grouped('league'),rows};
const bytes=JSON.stringify(result,null,2)+'\n',output='docs/evidence/s3-09-bo3-738-series-metrics.json';
if(mode==='capture')await writeFile(output,bytes,{flag:'wx'});
else assert.equal(await readFile(output,'utf8'),bytes);
console.log(result.overall,result.byPatch,sha(bytes));
