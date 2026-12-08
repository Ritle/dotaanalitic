import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};
import {canonicalSides,score} from './bo3-canonical-elo-development.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {decodeHistory,feedHistoryRevision} from './dl30-shared-history.mjs';
import {readScheduleBody} from './collect-series-upcoming-stages.mjs';

const dir='.tools/dl30-playoff-bo3';
const sha=b=>createHash('sha256').update(b).digest('hex');
const bytes=obj=>Buffer.from(JSON.stringify(obj));
const micros=ms=>BigInt(ms)*1000n;
const inputDir='../dl30-round2-input-coverage/.tools/';
const schedulePath='.tools/dl30-playoffs-upcoming-1208.json';
const sourceFiles=['tools/research/dl30-playoff-bo3-policy.json','tools/research/bo3-player-history-contract.mjs',
  'tools/research/bo3-rolling-core.mjs','tools/research/bo3-canonical-elo-development.mjs',
  'tools/research/canonical-opening-history.mjs','packages/prediction/dist/v1-candidate.js',
  'packages/prediction/dist/v1-features.js','docs/evidence/s3-09-direct-elo-bo3-spec.json',
  'docs/S3_09_BO3_PLAYER_HISTORY_CONTRACT.md','tools/research/dl30-playoff-bo3.mjs'];
const url='https://api.pandascore.co/dota2/matches?filter[serie_id]=11243&filter[status]=not_started&sort=scheduled_at,id&page=1&per_page=100';

async function pinned(path,expected){
  const buf=await readFile(path); assert.equal(sha(buf),expected,'changed frozen input');return buf;
}
async function archive(buf){
  const digest=sha(buf),path=dir+'/'+digest+'.json';
  try {await writeFile(path,buf,{flag:'wx',flush:true});}
  catch(e){if(e.code!=='EEXIST')throw e;await pinned(path,digest);}
  return digest;
}
export function eligibleSlot(initial,current,now){
  if(!current)return 'awaiting_schedule_or_started';
  if(current.format!==3)return 'changed_format';
  if(!(Math.min(Date.parse(initial.scheduledAt),Date.parse(current.scheduledAt))>now))return 'closed';
  return current.teams.length===2?'ready':'awaiting_opponents';
}
export function chooseFive(bindings,id,owners,at){
  const b=bindings.filter(x=>x.providerTeamId===String(id)&&Date.parse(x.recordedAt)<at)
    .sort((a,b)=>b.revision-a.revision)[0];
  if(!b?.usable||b.players.length!==5||!b.players.every(p=>p.identityStatus==='verified'&&owners.get(p.accountId)===p.playerId))return null;
  return b;
}
async function upcoming(){
  assert(process.env.PANDASCORE_API_TOKEN,'provider credential missing');
  const response=await fetch(url,{headers:{Authorization:'Bearer '+process.env.PANDASCORE_API_TOKEN},redirect:'error',signal:AbortSignal.timeout(18000)});
  assert.equal(response.status,200,'upcoming schedule unavailable');
  const raw=await readScheduleBody(response), rows=JSON.parse(raw);
  assert(Array.isArray(rows)&&response.headers.has('x-total')&&Number(response.headers.get('x-total'))===rows.length&&rows.length<=100);
  const seen=new Set(),mapped=[];
  for(const r of rows){
    assert(r.status==='not_started'&&r.serie_id===11243&&r.league_id===4125&&r.videogame?.slug==='dota-2');
    if(r.tournament_id!==22557||!policy.slots.includes(String(r.id)))continue;
    assert(!seen.has(r.id));seen.add(r.id);
    if(r.begin_at && Date.parse(r.begin_at)<=Date.now() || r.games?.some(g=>g.begin_at&&Date.parse(g.begin_at)<=Date.now()||['running','finished'].includes(g.status)))continue;
    const teams=r.opponents.map(o=>{assert(o.type==='Team'&&Number.isSafeInteger(o.opponent.id)&&o.opponent.id>0);return {id:o.opponent.id};});
    assert(teams.length<=2&&new Set(teams.map(t=>t.id)).size===teams.length&&Number.isFinite(Date.parse(r.scheduled_at)));
    mapped.push({id:String(r.id),format:r.number_of_games,scheduledAt:r.scheduled_at,teams});
  }
  return {rawSha256:sha(raw),observedAt:new Date().toISOString(),rows:mapped};
}

// Only neutral registration and timestamped commitments enter the shared catalogue.
const nameFor=key=>'pc2-dl30-playoff-bo3-'+key+'.json';
function prefix(name){return Buffer.from('{"format":"shared-research-report-v1","name":'+JSON.stringify(name)+',');}
async function lookup(db,name){
  const p=prefix(name);
  const {rows}=await db.query('SELECT body,stored_at FROM public.research_artifacts WHERE octet_length(body)<4096 AND substring(body from 1 for $1)=$2',[p.length,p]);
  assert(rows.length<=1,'conflicting receipt');
  if(!rows.length)return null;
  const {sha256}=JSON.parse(rows[0].body);
  const result=await db.query('SELECT body FROM public.research_artifacts WHERE sha256=$1',[sha256]);
  const buf=result.rows[0].body;assert.equal(sha(buf),sha256);
  return {sha256,storedAt:rows[0].stored_at.toISOString(),data:JSON.parse(buf)};
}
async function seal(db,name,data,deadline){
  await db.query('BEGIN');
  try{
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[name]);
    let row=await lookup(db,name);
    if(!row){
      const buf=bytes(data), id=sha(buf);
      const pointer=bytes({format:'shared-research-report-v1',name,reportFormat:data.format,sha256:id});
      for(const b of [buf,pointer])await db.query('INSERT INTO public.research_artifacts(sha256,body) VALUES($1,$2) ON CONFLICT DO NOTHING',[sha(b),b]);
      row=await lookup(db,name);
      assert(Date.parse(row.storedAt)<deadline && (await db.query('SELECT clock_timestamp() < $1::timestamptz AS early',[new Date(deadline)])).rows[0].early,'registration or forecast deadline passed');
    }
    await db.query('COMMIT');return row;
  }catch(e){await db.query('ROLLBACK');throw e;}
}
async function run(action){
  assert(['register','capture','status'].includes(action));
  assert(process.env.RESEARCH_DATABASE_URL);
  const db=new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL,connectionTimeoutMillis:6000,statement_timeout:20000});
  await db.connect();
  try{
    await mkdir(dir,{recursive:true});
    const initialBytes=await readFile(schedulePath),initial=JSON.parse(initialBytes);
    const slots=initial.rows.filter(r=>r.stage===22557&&r.format===3);
    assert.deepEqual(slots.map(r=>r.id).sort(),[...policy.slots].sort());
    const inputs=Object.fromEntries(await Promise.all(sourceFiles.map(async path=>[path,sha(await readFile(path))])));
    const registration={format:'dl30-playoff-bo3-registration-v1',policy,inputs,initialScheduleSha256:sha(initialBytes),
      providerSha256:initial.rawSha256,observedAt:initial.fetchedAt,slots};
    const name=nameFor('registration');
    const registered=action==='register'?await seal(db,name,registration,Math.min(...slots.map(s=>Date.parse(s.scheduledAt)))):await lookup(db,name);
    assert(registered&&registered.sha256===sha(bytes(registration)),'registered protocol missing or changed');
    const study=registered.sha256;
    if(action==='register')return {study,at:registered.storedAt,slots:slots.length};
    let schedule,bindings,owners,history;
    if(action==='capture'){
      const at=Date.parse(registered.storedAt);
      assert(Date.now()<Date.parse(policy.captureEndsBefore),'window closed');
      bindings=JSON.parse(await pinned(inputDir+'dl30-round2-bindings-audit-r1.json',policy.bindingsSha));
      owners=verifiedLinks(JSON.parse(await pinned(inputDir+'bo3-identity-1452.json',policy.identitySha))).owners;
      const frame=decodeHistory(await pinned('.tools/dl30-playoff-history-r2.gz',policy.historySha),feedHistoryRevision);
      assert(Date.parse(frame.frozenAt)<at);
      const maps=frame.history.maps,blocked=new Set(maps.filter(m=>!m.seriesKey||BigInt(m.completedAtUs)>=micros(Date.parse(policy.historyEndsBefore))||
        BigInt(m.fetchedAtUs)>=micros(at)||BigInt(m.labelVerifiedAtUs)>=micros(at)).map(m=>m.seriesKey));
      history=maps.filter(m=>!blocked.has(m.seriesKey)).flatMap(m=>{const sides=canonicalSides(m,owners);return sides?[{...m,...sides}]:[];});
      schedule=await upcoming();
    }
    const result=[];
    for(const slot of slots){
      const key=nameFor(slot.id);
      let receipt=await lookup(db,key);
      const current=schedule?.rows.find(r=>r.id===slot.id);
      let status=action==='status'?'no_receipt':eligibleSlot(slot,current,Date.now());
      if(!receipt&&status==='ready'){
        const sides=current.teams.map(t=>chooseFive(bindings,t.id,owners,Date.parse(registered.storedAt)));
        if(sides.some(b=>!b))status='unverified_lineup';
        else if(new Set(sides.flatMap(b=>b.players.map(p=>p.playerId))).size!==10)status='non_distinct_players';
        else{
          const cutoffAtUs=String(micros(Date.parse(schedule.observedAt)));
          const scored=score(history,{mapIds:[],seriesKey:'pandascore:'+slot.id,cutoffAtUs,teamA:sides[0].players,teamB:sides[1].players});
          if(scored.candidate===null)status='insufficient_history';
          else{
            const p=scored.direct;
            const privateSha256=await archive(bytes({format:'private-dl30-playoff-bo3-v1',study,slot:slot.id,current,
              cutoffAtUs,source:schedule.rawSha256,bindings:sides.map(b=>b.id),features:[scored.teamA,scored.teamB],
              candidate:scored.candidate,direct:p,iid:p*p*(3-2*p),constant:0.5}));
            receipt=await seal(db,key,{format:'dl30-playoff-bo3-commitment-v1',study,slot:slot.id,
              privateSha256,teamIds:current.teams.map(t=>String(t.id)),scheduledAt:current.scheduledAt,observedAt:schedule.observedAt,
              providerSha256:schedule.rawSha256},Math.min(Date.parse(slot.scheduledAt),Date.parse(current.scheduledAt)));
          }
        }
      }
      if(receipt){
        assert(receipt.data.study===study&&receipt.data.slot===slot.id);
        await pinned(dir+'/'+receipt.data.privateSha256+'.json',receipt.data.privateSha256);
        status='sealed';
      }
      result.push({slot:slot.id,status,storedAt:receipt?.storedAt});
    }
    return {study,registeredAt:registered.storedAt,result};
  }finally{await db.end();}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  run(process.argv[2]).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e.message);process.exitCode=1;});
}
