// Standalone offline audit of this closed window. No database writes or model activation.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {canonicalSides,score} from './bo3-canonical-elo-development.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {chooseFive} from './dl30-playoff-bo3.mjs';
import {decodeHistory,feedHistoryRevision} from './dl30-shared-history.mjs';
import {beforeScheduledStart,reconcilePlayoffSlot,study} from './reconcile-dl30-playoff-bo3.mjs';
import {valveMembershipSource} from './series-membership-core.mjs';
import {checkPandaSeriesResult} from '../../apps/api/dist/modules/upcoming/series-result.js';
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};
import mapping from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};

const [dir,identityFile]=process.argv.slice(2);
const sha=b=>createHash('sha256').update(b).digest('hex');
const pinned=(path,digest)=>{
  const b=readFileSync(path);
  assert.equal(sha(b),digest,path);
  return b;
};
const file=name=>join(dir,name);
const bytes=x=>Buffer.from(JSON.stringify(x));
const micros=ms=>BigInt(ms)*1000n;
const records=JSON.parse(pinned(file('receipts.json'),'dc5826e61c223063fadbecb6fac873c52337360da8d013cf0fb91e4ab4e08ca3'));
const receiptFor=id=>records['pc2-dl30-playoff-bo3-'+id+'.json'];
const registration=receiptFor('registration');
assert.equal(sha(bytes(registration.data)),study);
assert.equal(registration.sha256,study);
assert.deepEqual(registration.data.policy,policy);
const initial=JSON.parse(pinned('docs/evidence/dl30-playoff-bo3-upcoming-20261208.json',registration.data.initialScheduleSha256));
assert.deepEqual(initial.rows.filter(x=>x.stage===22557&&x.format===3),registration.data.slots);
for(const [path,digest] of Object.entries(registration.data.inputs)) pinned(path,digest);
const {owners}=verifiedLinks(JSON.parse(pinned(identityFile,policy.identitySha)));
const bindings=JSON.parse(pinned(file(policy.bindingsSha),policy.bindingsSha));
const frame=decodeHistory(pinned(file(policy.historySha),policy.historySha),feedHistoryRevision);
const at=Date.parse(registration.storedAt);
assert(Date.parse(frame.frozenAt)<at);
const maps=frame.history.maps;
const blocked=new Set(maps.filter(m=>!m.seriesKey||BigInt(m.completedAtUs)>=micros(Date.parse(policy.historyEndsBefore))||
  BigInt(m.fetchedAtUs)>=micros(at)||BigInt(m.labelVerifiedAtUs)>=micros(at)).map(m=>m.seriesKey));
const history=maps.filter(m=>!blocked.has(m.seriesKey)).flatMap(m=>{
  const sides=canonicalSides(m,owners);
  return sides?[{...m,...sides}]:[];
});

// Reproduce the exact serialized request using only registered data and receipt metadata.
function restore(slot,receipt){
  const r=receipt.data;
  assert.equal(sha(bytes(r)),receipt.sha256);
  assert(receipt.storedAt>registration.storedAt&&Date.parse(receipt.storedAt)<Date.parse(policy.captureEndsBefore));
  assert(beforeScheduledStart(slot,receipt));
  const current={id:slot,format:3,scheduledAt:r.scheduledAt,teams:r.teamIds.map(id=>({id:Number(id)}))};
  const sides=current.teams.map(t=>chooseFive(bindings,t.id,owners,at));
  assert(sides.every(Boolean));
  const cutoffAtUs=String(micros(Date.parse(r.observedAt)));
  const scored=score(history,{mapIds:[],seriesKey:'pandascore:'+slot,cutoffAtUs,teamA:sides[0].players,teamB:sides[1].players});
  const p=scored.direct;
  const frozen={format:'private-dl30-playoff-bo3-v1',study,slot,current,cutoffAtUs,source:r.providerSha256,
    bindings:sides.map(b=>b.id),features:[scored.teamA,scored.teamB],
    candidate:scored.candidate,direct:p,iid:p*p*(3-2*p),constant:0.5};
  assert.equal(sha(bytes(frozen)),r.privateSha256,slot);
  validateReceipt(slot,receipt,bytes(frozen));
  return frozen;
}
const conflicts=new Set();
function validateReceipt(slot,receipt,snapshot){
  const row=reconcilePlayoffSlot({slot,receipt,snapshot,owners,match:null});
  if(row.status==='clock_conflict')conflicts.add(slot);
  else assert.equal(row.status,'pending');
}

// First batch was captured before PC2 switched the scheduled job to Node 22.
// Runtime selection depends only on the batch timestamp. A mismatch stops the audit.
assert(['v24.17.0','v22.15.0'].includes(process.version));
const restored=new Map();
for(const slot of policy.slots){
  const receipt=receiptFor(slot);
  if(!receipt)continue;
  const early=receipt.data.observedAt==='2026-12-08T13:22:22.469Z';
  if(process.version==='v24.17.0'&&!early)continue;
  assert.match(receipt.data.privateSha256,/^[a-f0-9]{64}$/);
  const path=file(receipt.data.privateSha256+'.json');
  if(process.version==='v22.15.0'&&early){
    const snapshot=pinned(path,receipt.data.privateSha256);
    validateReceipt(slot,receipt,snapshot);
    restored.set(slot,JSON.parse(snapshot));
  }else{
    const frozen=restore(slot,receipt);
    if(!existsSync(path))writeFileSync(path,bytes(frozen),{flag:'wx',mode:0o600});
    else pinned(path,receipt.data.privateSha256);
    restored.set(slot,frozen);
  }
}
if(process.version==='v24.17.0'){
  assert.equal(restored.size,4);
  console.log('Verified four initial commitments. Run the same command under Node 22.15.0.');
  process.exit(0);
}
assert.equal(Object.keys(records).length,restored.size+1);
const manifest=JSON.parse(pinned(file('panda/manifest.json'),'ce8856b292a68176639ee8f1ff68e88db05722be763d632f8b29376cd143b89f'));
const page=manifest.pages[0];
const fixtures=JSON.parse(pinned(file('panda/'+page.bodySha256+'.json'),page.bodySha256));
assert.deepEqual(fixtures.filter(m=>m.number_of_games===3).map(m=>String(m.id)).sort(),policy.slots);
const v=JSON.parse(pinned(file('valve.json'),'38676d010fd87c6dedceac4037ab7d1aef938facfc43119e2942fa39e75536e2'));
const od=JSON.parse(pinned(file('od.json'),'d22c71d72c317e1b61a3b59d1dacf4c8920df01e986b8f58228de9f5592476ad'));
assert.equal(v.sha256,'0e76c7b09b806e9401efa74200c73e731dbb2470a1285e8589002ae2d72b2c79');
const graph=valveMembershipSource(Buffer.from(v.body),{...v,file:'graph'},'graph').rows;
assert.equal(sha(od.body),'a6f44599b44e836bbea2c3a7a60234f7c169bcd24690f4fcb75cfc797d3391ee');
const native=JSON.parse(od.body).rows;
const series=Map.groupBy(native,m=>m.series_id);
const iso=s=>new Date(1000*s).toISOString();
const used=new Set(),results=[],sample=[];
const samePair=(a,b)=>a.length===2&&new Set(a).size===2&&b.length===2&&a.every(id=>b.includes(id));

for(const slot of policy.slots){
  const m=fixtures.find(x=>String(x.id)===slot);
  const receipt=receiptFor(slot),frozen=restored.get(slot);
  assert(String(m.tournament_id)===policy.stage&&String(m.serie_id)===policy.edition&&m.league_id===4125);
  const ids=receipt?.data.teamIds??m.opponents.map(t=>String(t.opponent.id));
  const [teamA,teamB]=ids;
  const checked=checkPandaSeriesResult(m,{id:slot,teamA,teamB},page.fetchedAt);
  assert.equal(checked.status,'verified_provider_result',slot+' '+checked.reason);
  const teams=ids.map(id=>mapping.teams[id]);
  const games=checked.providerGameIds.map(id=>m.games.find(g=>String(g.id)===id));
  const candidates=graph.filter(n=>n.bestOf===3&&samePair(n.teams,teams)&&n.reportedSeriesStartAt>='2026-12-09'&&
    n.reportedSeriesStartAt<'2026-12-14');
  assert.equal(candidates.length,1,slot);
  const [node]=candidates;
  assert.deepEqual(node.reasons,[]);
  assert.equal(node.leagueId,mapping.league);
  const rows=series.get(node.providerSeriesId);
  assert.deepEqual(node.mapIds,rows.map(r=>r.match_id));
  assert.deepEqual(JSON.parse(v.body).series_infos.find(s=>String(s.series_id)===node.providerSeriesId).match_ids.map(String),node.mapIds);
  assert.equal(rows.length,games.length);
  assert.equal(node.reportedSeriesStartAt,iso(rows[0].start_time));
  const sameLineups=[];
  for(const [i,r] of rows.entries()){
    const g=games[i],end=r.start_time+r.duration;
    assert(!used.has(r.match_id));
    used.add(r.match_id);
    assert(r.leagueid===mapping.league&&['professional','premium'].includes(r.tier)&&r.lobby_type===1);
    assert(samePair(teams,[r.radiant_team_id,r.dire_team_id]));
    assert(typeof r.radiant_win==='boolean'&&r.duration>0&&Number.isSafeInteger(end));
    assert(end*1000<=Math.min(Date.parse(v.fetchedAt),Date.parse(od.fetchedAt)));
    assert(!i||rows[i-1].start_time+rows[i-1].duration<=r.start_time);
    assert(r.start_time*1000<Date.parse(g.end_at)&&end*1000>Date.parse(g.begin_at));
    const winner=r.radiant_win?r.radiant_team_id:r.dire_team_id;
    assert.equal(winner,node.matches[i].winner);
    assert.equal(winner,mapping.teams[String(g.winner.id)]);
    assert.deepEqual(r.players.map(p=>p[0]),[0,1,2,3,4,128,129,130,131,132]);
    const players=r.players.map(p=>owners.get(p[1]));
    if(frozen){
      const known=players.every(Boolean)&&new Set(players).size===10;
      sameLineups.push(known?teams.every((t,j)=>{
        const offset=t===r.radiant_team_id?0:5;
        const expected=frozen.features[j].map(p=>p.playerId);
        return players.slice(offset,offset+5).every(id=>expected.includes(id));
      }):null);
    }
  }
  const firstAt=new Date(Math.min(Date.parse(games[0].begin_at),rows[0].start_time*1000)).toISOString();
  const names=ids.map(id=>m.opponents.find(t=>String(t.opponent.id)===id).opponent.name);
  const status=!frozen?'no_forecast':Date.parse(receipt.storedAt)>=Date.parse(firstAt)?'late':
    conflicts.has(slot)?'clock_conflict':sameLineups[0]===null?'unverified':!sameLineups[0]?'changed':'matched';
  const correct=status==='matched'&&frozen.candidate!==0.5?(frozen.candidate>0.5)===checked.teamAWon:null;
  if(status==='matched')sample.push({frozen,y:Number(checked.teamAWon),reverse:BigInt(teamA)>BigInt(teamB)});
  results.push({slot,seriesId:node.providerSeriesId,teams:names,score:[checked.scoreA,checked.scoreB],
    mapIds:node.mapIds,firstAt,storedAt:receipt?.storedAt??null,observedAt:receipt?.data.observedAt??null,status,sameLineups,correct});
}
function metrics(key){
  const n=sample.length;
  if(!n)return null;
  const bins=Array.from({length:5},()=>({n:0,residual:0}));
  const byId=Array.from({length:5},()=>({n:0,residual:0}));
  let correct=0,ties=0,brier=0,loss=0;
  for(const {frozen,y,reverse} of sample){
    const p=frozen[key];
    assert(Number.isFinite(p)&&p>0&&p<1);
    if(p===0.5)ties++;
    else if(Number(p>0.5)===y)correct++;
    const bin=bins[Math.floor(p*5)];
    bin.n++;
    bin.residual+=p-y;
    const aligned=byId[Math.floor((reverse?1-p:p)*5)];
    aligned.n++;
    aligned.residual+=reverse?y-p:p-y;
    brier+=(p-y)**2;
    loss-=Math.log(y?p:1-p);
  }
  return {n,correct:ties===n?null:correct,ties,brier:brier/n,logLoss:loss/n,
    eceReceiptOrder:bins.reduce((sum,b)=>sum+Math.abs(b.residual),0)/n,binCounts:bins.map(b=>b.n),
    eceLowerPandaIdFirst:byId.reduce((sum,b)=>sum+Math.abs(b.residual),0)/n,binCountsLowerId:byId.map(b=>b.n)};
}
const comparison=Object.fromEntries(['candidate','direct','iid','constant'].map(k=>[k,metrics(k)]));
console.log(JSON.stringify({study,model:policy.model,slots:results.length,restored:restored.size,
  maps:used.size,firstListedWins:sample.reduce((n,r)=>n+r.y,0),
  favoriteChanges:sample.filter(({frozen:f})=>Math.sign(f.candidate-0.5)!==Math.sign(f.direct-0.5)).length,
  scope:'offline_source_crosscheck',deployable:false,results,comparison},null,2));
