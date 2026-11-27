import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {link,mkdir,readFile,readdir,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/opendota/client.js';
import {project,tieReceipt} from './bo3-provider-watch-core.mjs';

const bytes = await readFile(new URL('./bo3-provider-watch-plan.json',import.meta.url));
const plan = JSON.parse(bytes);
const hash = data => createHash('sha256').update(data).digest('hex');
const journal = '.tools/bo3-provider-watch-'+plan.fixture;
const [mode] = process.argv.slice(2);
assert(['once','watch','report'].includes(mode));
const iso = () => new Date().toISOString();
const start = Date.parse(plan.start), end = Date.parse(plan.end), step = plan.intervalSeconds*1000;
const extensionBytes=await readFile(new URL('./bo3-provider-watch-tiebreak.json',import.meta.url));
const extension=JSON.parse(extensionBytes), latest=Date.parse(extension.end);
assert(extension.planSha256===hash(bytes) && latest>end && latest-end<=2*3600000);
const prefix = route => route.replace(/(Detail|Live)$/,'');
const fields = 'id leagueId startDateTime endDateTime didRadiantWin radiantTeamId direTeamId players { steamAccountId heroId kills deaths assists goldPerMinute }';
const headers = {'Content-Type':'application/json','User-Agent':'STRATZ_API',Authorization:'Bearer '+process.env.STRATZ_API_TOKEN};
const graph = query => ({method:'POST',headers,body:JSON.stringify({query})});
const panda = {headers:{Authorization:'Bearer '+process.env.PANDASCORE_API_TOKEN}};

async function ledger() {
  const files = (await readdir(journal)).filter(f=>/^\d+-\w+(-\d+)?\.json$/.test(f));
  const rows = [];
  for (const file of files) {
    const row = JSON.parse(await readFile(join(journal,file)));
    assert.equal(row.plan,hash(bytes));
    if(Number(file.split('-')[0])*step+start>=end) assert.equal(row.extension,hash(extensionBytes));
    rows.push(row);
  }
  return rows.sort((a,b)=>a.at.localeCompare(b.at));
}

async function request(slot,route,url,options,rows,target=null) {
  if (rows.some(r=>prefix(r.route) === prefix(route) && Date.parse(r.retryAt)>Date.now())) return;
  if (rows.some(r=>r.route === route && [401,403].includes(r.status))) return;
  const sent = iso(), result = {plan:hash(bytes),route,target,url,sent,status:null,at:null};
  if(start+slot*step>=end) result.extension=hash(extensionBytes);
  if (options?.body) result.query = JSON.parse(options.body).query;
  try {
    const response = await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(14000)});
    result.status = response.status;
    if (response.status === 429 || response.status === 503) {
      const wait = retryAfterMilliseconds(response.headers.get('retry-after'),Date.now());
      result.retryAt = new Date(Date.now() + Math.max(step,wait ?? 600000)).toISOString();
    }
    if (response.ok) {
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        assert(size <= 8*1024*1024,'oversize');
        chunks.push(chunk);
      }
      result.at = iso();
      const data = Buffer.concat(chunks);
      result.sha256 = hash(data);
      await writeFile(join(journal,result.sha256+'.body'),data,{flag:'wx'}).catch(e=>{if(e.code!=='EEXIST')throw e;});
      result.value = project(route,JSON.parse(data),plan,target);
    }
  } catch(e) {
    result.error = e.code ?? e.name;
  }
  result.at ??= iso();
  const name=join(journal,slot+'-'+route+(target?'-'+target:'')+'.json');
  const tmp=name+'.'+process.pid+'.tmp';
  await writeFile(tmp,JSON.stringify(result)+'\n',{flag:'wx',flush:true});
  await link(tmp,name);
  await unlink(tmp);
  rows.push(result);
}

const terminal = rows => rows.find(r=>r.route==='panda' && r.value?.terminal);
async function poll() {
  if (Date.now()<start || Date.now()>=latest) return false;
  const rows = await ledger();
  if (Date.now()>=end && !tieReceipt(rows,end)) return false;
  if (terminal(rows) && Date.now()-Date.parse(terminal(rows).at)>20*60000) return false;
  const slot = Math.floor((Date.now()-start)/step);
  try {await writeFile(join(journal,'slot-'+slot),iso(),{flag:'wx'});}
  catch(e){if(e.code==='EEXIST')return true;throw e;}
  const lookup = 'SELECT match_id,leagueid,series_id,radiant_team_id,dire_team_id,radiant_win FROM matches WHERE series_id='+plan.series+' AND leagueid='+plan.league+' ORDER BY match_id LIMIT 6';
  // All four independent discovery requests start in the same slot. Direct details
  // are explicitly marked as lookups after an ID has been observed.
  await Promise.all([
    request(slot,'valve','https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+plan.league+'&delay_seconds=0',{},rows),
    request(slot,'od','https://api.opendota.com/api/explorer?sql='+encodeURIComponent(lookup),{},rows),
    request(slot,'odLive','https://api.opendota.com/api/live',{},rows),
    request(slot,'stratzLive','https://api.stratz.com/graphql',graph('query { live { matches(request:{leagueId:'+plan.league+',take:20}) { matchId leagueId radiantTeamId direTeamId players { steamAccountId heroId } } } }'),rows),
    request(slot,'stratz','https://api.stratz.com/graphql',graph('query { league(id:'+plan.league+') { series(seriesId:'+plan.series+',take:1,skip:0){id matches { '+fields+' } } } }'),rows),
    request(slot,'panda','https://api.pandascore.co/matches/'+plan.fixture,panda,rows)
  ]);
  const mapIds = [...new Set(rows.filter(r=>['valve','od','odLive','stratz'].includes(r.route)).flatMap(r=>r.value?.maps ?? []).map(m=>m.native).filter(Boolean))];
  assert(mapIds.length<=3,'unexpected map set');
  for (const map of mapIds) {
    const jobs = [
      ['valveDetail','https://www.dota2.com/webapi/IDOTA2DPC/GetLeagueMatchMinimal/v001?league_id='+plan.league+'&match_id='+map,{}],
      ['odDetail','https://api.opendota.com/api/matches/'+map,{}],
      ['stratzDetail','https://api.stratz.com/graphql',graph('query { match(id:'+map+') { '+fields+' } }')]
    ];
    await Promise.all(jobs.filter(([route])=>!rows.some(r=>r.route===route &&
      r.value?.maps.some(m=>m.native===map && (route==='valveDetail'?m.detail:route==='odDetail'?m.parsed:m.stats)))).map(([route,url,opts])=>request(slot,route,url,opts,rows,map)));
  }
  const game = plan.games.find((g,i)=>rows.some(r=>r.route==='panda' && r.value?.maps.some(m=>m.key===String(i+1) && m.winner)) &&
    !rows.some(r=>r.route==='pandaDetail' && r.target===g && r.value));
  if(game) await request(slot,'pandaDetail','https://api.pandascore.co/dota2/games/'+game,panda,rows,game);
  return true;
}

async function verifiedReport(){
  const {summarize}=await import('./bo3-provider-watch-report.mjs');
  const rows=await ledger();
  const checked=new Set();
  for(const row of rows.filter(r=>r.sha256)){
    assert.match(row.sha256,/^[a-f0-9]{64}$/);
    const key=JSON.stringify([row.route,row.target,row.sha256,row.value]);
    if(!checked.has(key)){
      const data=await readFile(join(journal,row.sha256+'.body'));
      assert.equal(hash(data),row.sha256);
      if(row.value) assert.deepEqual(project(row.route,JSON.parse(data),plan,row.target),row.value);
      checked.add(key);
    }
  }
  const extra=rows.filter(r=>r.extension);
  const tie=tieReceipt(rows,end);
  if(extra.length) assert(tie,'overtime requires a tie observed in the original window');
  return {...summarize(rows,plan),planSha256:hash(bytes),
    tiebreak:{originalEnd:plan.end,extendedEnd:extension.end,tieReceiptSha256:tie?.sha256??null,
      extensionSha256:hash(extensionBytes),extraRequests:extra.length},
    observationSha256:hash(JSON.stringify(rows.slice().sort((a,b)=>a.sent.localeCompare(b.sent)||a.route.localeCompare(b.route))))};
}

await mkdir(journal,{recursive:true});
if(mode==='report'){
  console.log(JSON.stringify(await verifiedReport(),null,2));
} else {
  assert(process.env.STRATZ_API_TOKEN && process.env.PANDASCORE_API_TOKEN,'provider tokens required');
  while(await poll() && mode==='watch') await delay(Math.min(latest-Date.now(),step-(Date.now()-start)%step+1000));
  if(mode==='watch' && Date.now()>=start){
    const report=JSON.stringify(await verifiedReport(),null,2)+'\n';
    const final=join(journal,'final.json');
    await writeFile(final,report,{flag:'wx'}).catch(async e=>{
      if(e.code!=='EEXIST')throw e;
      assert.equal(await readFile(final,'utf8'),report,'existing final differs');
    });
  }
}
