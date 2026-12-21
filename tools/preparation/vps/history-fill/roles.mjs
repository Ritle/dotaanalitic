import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {canonicalContextJson,estimateProjectedRoles,stableFivePositions,sql} from '../../../../packages/db/dist/index.js';
import {Steam32Schema,PreparationSelectionSchema} from '../../../../packages/contracts/dist/index.js';
import {roleProjectionEndpoint,RoleProjectionSchema,ProviderIdSchema} from '../../../../packages/ingestion/dist/index.js';
import {review} from './audit.mjs';

const sha=s=>createHash('sha256').update(s).digest('hex');
const unique=ids=>new Set(ids).size===ids.length;
const windowMs=30*86400000;
const freshnessMs=15*60000;
const order=(a,b)=>b.start_time-a.start_time||Number(BigInt(b.match_id)-BigInt(a.match_id));
const policy='opendota-relative-lane-roles-v1';

export function planRoles(request){
  assert(request.purpose===undefined&&request.groups.every(g=>
    g.decision==='review_only'&&g.aligned&&g.r4&&g.reasons.length===0),'unreviewed_series');
  return buildPlan(request,request.groups,'trial');
}

// A hold remains a hold. Only inspect the narrowly projected fields of unlisted BO3s.
// Recompute the review from all siblings, never trust caller-supplied admission flags.
export function planRecentRoleCheck(request){
  const {purpose,seriesIds,games,grids,registry,observations,monitorCheckedAt,cutoffAt}=request;
  assert(purpose==='diagnostic_only'&&request.groups===undefined&&seriesIds.length&&unique(seriesIds),'invalid_scope');
  for(const stamp of [registry.checkedAt,monitorCheckedAt]){
    const age=Date.parse(cutoffAt)-Date.parse(stamp);
    assert(age>=0&&age<freshnessMs,'stale_review');
  }
  const monitored=observations.flatMap(w=>{
    assert(Array.isArray(w.ids)&&w.ids.every(id=>ProviderIdSchema.parse(id)===id),'invalid_monitor');
    return w.ids;
  });
  assert(registry.claims===null||registry.claims.every(c=>
    ['map','opendota_series'].includes(c.namespace)&&ProviderIdSchema.parse(c.id)===c.id),'invalid_claims');
  const groups=review(games,grids,registry,monitored).filter(g=>seriesIds.includes(g.series));
  assert(groups.length===seriesIds.length,'unknown_series');
  for(const g of groups){
    assert(g.decision==='hold'&&g.aligned&&g.reasons.length===1&&g.reasons[0]==='no_full_inventory'&&
      games.filter(row=>row[2]===g.series).every(row=>row[4]===1),'protected_or_unaligned');
    assert(!registry.r4Series.includes(g.series)&&!registry.listedSeries.includes(g.series)&&
      g.maps.every(id=>![registry.r4Maps,registry.listedMaps,registry.pointers].some(ids=>ids.includes(id))),
      'inventory_overlap');
  }
  const plan=buildPlan(request,groups,purpose);
  assert(plan.targets.every(t=>t.slots.every(s=>s.position<=20)),'outside_recent_index');
  return plan;
}

// The index must contain all appearances, not just the series selected for inspection.
// Never drop individual siblings to make the sample agree.
function buildPlan({teamId,providerTeamId,accounts,index,games,cutoffAt},groups,purpose){
  const cutoff=Date.parse(cutoffAt);
  assert(new Date(cutoff).toISOString()===cutoffAt);
  assert([teamId,providerTeamId].every(id=>ProviderIdSchema.parse(id)===id));
  assert(accounts.length===5&&unique(accounts)&&index.length===5);
  const histories=accounts.toSorted().map(account=>{
    Steam32Schema.parse(account);
    const entry=index.find(i=>i.account===account);
    const at=Date.parse(entry?.cutoff_at),fetched=Date.parse(entry?.fetched_at);
    assert(at<=fetched&&fetched<=cutoff&&at>cutoff-6*3600000,'stale_index');
    const rows=entry.candidates.toSorted(order);
    assert(rows.length<=60&&unique(rows.map(r=>r.match_id))&&rows.every(r=>
      r.account_id===account&&ProviderIdSchema.parse(r.match_id)===r.match_id&&
      ['professional','premium'].includes(r.tier)&&Number.isSafeInteger(r.start_time)&&
      r.start_time*1000>=Math.floor(at/1000)*1000-windowMs&&r.start_time*1000<at),
      'invalid_index');
    return {account,rows};
  });
  const targets=groups.flatMap(g=>{
    assert(ProviderIdSchema.parse(g.series)===g.series&&ProviderIdSchema.parse(g.league)===g.league,'unreviewed_series');
    const members=games.filter(r=>r[2]===g.series);
    assert(g.maps.length===members.length&&unique(g.maps)&&unique(members.map(r=>r[0]))&&
      uniqueOpponent(members,teamId)&&
      members.every(r=>g.maps.includes(r[0])),'partial_series');
    return members.map(([id,league,series,start,type,radiant,dire,lobby,tier])=>{
      assert([0,1,2].includes(type)&&g.maps.length>=type+1&&g.maps.length<=2*type+1);
      assert(lobby===1&&league===g.league&&radiant!==dire&&[radiant,dire].includes(teamId),'team_mismatch');
      assert(start*1000>=cutoff-windowMs&&start*1000<cutoff,'outside_window');
      const base=teamId===radiant?0:128;
      const slots=histories.map(({account,rows})=>{
        const position=rows.findIndex(r=>r.match_id===id);
        const row=rows[position];
        assert(row&&row.leagueid===league&&row.start_time===start&&row.tier===tier&&
          Number.isInteger(row.player_slot)&&row.player_slot>=base&&row.player_slot<base+5,'index_mismatch');
        return {account,slot:row.player_slot,position:position+1};
      });
      assert(unique(slots.map(r=>r.slot)),'duplicate_slot');
      return {id,league,series,start,tier,base,slots,seriesMaps:g.maps.length};
    });
  }).sort((a,b)=>a.id.localeCompare(b.id));
  const ids=targets.map(t=>t.id);
  const endpoint=roleProjectionEndpoint(teamId,ids,cutoffAt);
  return {purpose,teamId,providerTeamId,accounts:accounts.toSorted(),targets,cutoffAt,endpoint,
    indexSha256:sha(canonicalContextJson(index))};
}

function uniqueOpponent(games,teamId){
  return new Set(games.map(r=>r[5]===teamId?r[6]:r[5])).size===1&&
    games.every(r=>r[4]===games[0][4]&&r[5]!==r[6]&&[r[5],r[6]].includes(teamId)
      &&[r[5],r[6]].every(id=>ProviderIdSchema.parse(id)===id));
}

export async function collectRoles(client,plan){
  const age=Date.now()-Date.parse(plan.cutoffAt);
  if(!(age>=0&&age<freshnessMs))return null;
  if(plan.targets.filter(t=>t.slots.every(s=>s.position<=20)).length<3)return null;
  const {source,rawBody}=await client.getProRoleProjection(plan.teamId,plan.targets.map(t=>t.id),plan.cutoffAt);
  return {source,rawBody};
}

function verifyProjection({teamId,targets,cutoffAt},{source,rawBody},checkedAt){
  const checked=Date.parse(checkedAt),fetched=Date.parse(source.fetchedAt);
  assert(Date.parse(cutoffAt)<=fetched&&fetched<=checked&&checked-Date.parse(cutoffAt)<freshnessMs,'stale_projection');
  assert(source.provider==='opendota'&&source.endpoint===roleProjectionEndpoint(teamId,targets.map(t=>t.id),cutoffAt)
    &&sha(rawBody)===source.payloadSha256,'wrong_receipt');
  const {rows}=RoleProjectionSchema.parse(JSON.parse(rawBody));
  assert(rows.length===targets.length*5,'incomplete_result');
  assert(rows.every(row=>targets.some(t=>t.id===row.match_id)),'wrong_batch');
  return rows;
}

export function evaluateRoles(plan,receipt,checkedAt){
  assert(plan.purpose!=='diagnostic_batch','incomplete_batches');
  const rows=verifyProjection(plan,receipt,checkedAt);
  const {source}=receipt;
  return assess(plan,rows,checkedAt,{cutoffAt:plan.cutoffAt,fetchedAt:source.fetchedAt,indexSha256:plan.indexSha256,
    payloadSha256:source.payloadSha256,querySha256:sha(source.endpoint),provider:source.provider});
}

// Keep series intact under Explorer query limits. Reconcile all batches before counting any votes.
export function recentRoleBatches(plan,batches){
  assert(plan.purpose==='diagnostic_only'&&batches.every(Array.isArray)&&unique(batches.flat()),'invalid_batches');
  const expected=new Set(plan.targets.map(t=>t.series));
  assert.deepEqual(new Set(batches.flat()),expected,'incomplete_batches');
  return batches.map(ids=>{
    const targets=plan.targets.filter(t=>ids.includes(t.series));
    const endpoint=roleProjectionEndpoint(plan.teamId,targets.map(t=>t.id),plan.cutoffAt);
    return {...plan,purpose:'diagnostic_batch',targets,endpoint};
  });
}

export async function collectRecentBatches(client,plan,batches){
  const parts=recentRoleBatches(plan,batches);
  const receipts=[];
  for(const part of parts){
    const receipt=await collectRoles(client,part);
    if(!receipt)return null;
    verifyProjection(part,receipt,new Date().toISOString());
    receipts.push(receipt);
  }
  return receipts;
}

export function evaluateRecentBatches(plan,batches,receipts,checkedAt){
  const parts=recentRoleBatches(plan,batches);
  assert.equal(receipts.length,parts.length,'missing_receipt');
  const rows=parts.flatMap((part,i)=>verifyProjection(part,receipts[i],checkedAt));
  return assess(plan,rows,checkedAt,{cutoffAt:plan.cutoffAt,indexSha256:plan.indexSha256,provider:'opendota',
    batches:receipts.map(({source})=>({fetchedAt:source.fetchedAt,payloadSha256:source.payloadSha256,
      querySha256:sha(source.endpoint)}))});
}

function assess(plan,rows,checkedAt,provenance){
  const {accounts,targets,teamId,providerTeamId}=plan;
  const checked=Date.parse(checkedAt);
  const evidence=accounts.map(()=>new Map()),sides=[];
  let complete=0,usable=0;
  for(const t of targets){
    assert(t.start*1000>=checked-windowMs&&t.start*1000<checked,'outside_window');
    const players=rows.filter(r=>r.match_id===t.id).map(r=>{
      const slot=t.slots.find(p=>p.account===r.account_id);
      assert(slot&&slot.slot===r.player_slot&&t.start===r.start_time&&t.tier===r.tier&&
        t.league===r.leagueid&&t.series===r.series_id&&t.seriesMaps===r.series_maps,'source_mismatch');
      assert(r.lane===1||r.lane===3||r.farm_order===null,'invalid_lane_order');
      return {accountId:r.account_id,playerSlot:r.player_slot,laneRole:r.lane,farmOrder:r.farm_order,
        position:slot.position,recent:r.recent};
    }).sort((a,b)=>a.playerSlot-b.playerSlot);
    assert(players.length===5&&unique(players.map(p=>p.accountId))&&unique(players.map(p=>p.playerSlot)),'invalid_side');
    const roles=estimateProjectedRoles(players,t.base);
    if(roles.size===5)complete++;
    let known=0;
    for(const player of players){
      const rolePos=roles.get(player.playerSlot);
      if(rolePos&&player.position<=20&&player.recent){
        evidence[accounts.indexOf(player.accountId)].set(t.id,{rolePos});
        known++;
      }
    }
    if(known===5)usable++;
    sides.push({matchId:t.id,leagueId:t.league,seriesId:t.series,startedAt:new Date(t.start*1000).toISOString(),players});
  }
  const stable=stableFivePositions(evidence);
  if(plan.purpose==='diagnostic_only'){
    const counts=evidence.map(rows=>{
      const positions=[0,0,0,0,0];
      for(const row of rows.values())positions[row.rolePos-1]++;
      return positions;
    });
    return {complete,usable,proof:null,stable:!!stable,counts,provenance};
  }
  assert(plan.purpose==='trial','invalid_scope');
  const proof=stable?{policy,teamId,providerTeamId,sides,
    lineup:accounts.map((accountId,i)=>({accountId,rolePos:stable.positions[i]}))}:null;
  return {complete,usable,proof,provenance};
}

// Trial runs reuse the worker's existing lock, command and immutable receipt.
// No network operations while the database transaction is open.
export function roleTrial(request,receipt){
  if(!receipt)return async()=>null;
  const {plan,source}=structuredClone({plan:planRoles(request),source:receipt});
  return async(tx,scope,preview)=>{
    const {selection,proofs,checkedAt}=preview;
    if(Date.parse(checkedAt)-Date.parse(plan.cutoffAt)>=freshnessMs||
       plan.targets.some(t=>t.start*1000<Date.parse(checkedAt)-windowMs))return null;
    if(scope.providerTeamId!==plan.providerTeamId||preview.status!=='review'||
      preview.reasons.length!==1||preview.reasons[0]!=='roles_missing'||!selection||
      !proofs||proofs.roles||selection.players.some(p=>p.rolePos!==null))return null;
    const accounts=JSON.stringify(plan.accounts);
    if(JSON.stringify(selection.players.map(p=>p.accountId).sort())!==accounts)return null;
    // A competing archive observation must be reconciled, never ignored.
    const [coverage]=(await sql`SELECT 1 FROM preparation_authority.history_coverage
      WHERE accounts=${accounts}::jsonb AND exact_maps=0 AND NOT stable
        AND checked_at<=${checkedAt}::timestamptz AND checked_at>clock_timestamp()-interval '15 minutes'`.execute(tx)).rows;
    if(!coverage)return null;
    const {proof,provenance}=evaluateRoles(plan,source,checkedAt);
    if(!proof)return null;
    const roleProofSha256=sha(canonicalContextJson(proof));
    return {
      selection:PreparationSelectionSchema.parse({...selection,policyVersion:policy,
        source:{...selection.source,roleProofSha256},players:selection.players.map(p=>({...p,
          rolePos:proof.lineup.find(r=>r.accountId===p.accountId).rolePos}))}),
      proofs:{...proofs,roles:proof,roleSource:provenance}
    };
  };
}
