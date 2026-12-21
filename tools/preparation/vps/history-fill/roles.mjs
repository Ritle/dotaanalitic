import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {canonicalContextJson,estimateProjectedRoles,stableFivePositions,sql} from '../../../../packages/db/dist/index.js';
import {Steam32Schema,PreparationSelectionSchema} from '../../../../packages/contracts/dist/index.js';
import {roleProjectionEndpoint,RoleProjectionSchema,ProviderIdSchema} from '../../../../packages/ingestion/dist/index.js';

const sha=s=>createHash('sha256').update(s).digest('hex');
const unique=ids=>new Set(ids).size===ids.length;
const windowMs=30*86400000;
const freshnessMs=15*60000;
const order=(a,b)=>b.start_time-a.start_time||Number(BigInt(b.match_id)-BigInt(a.match_id));
const policy='opendota-relative-lane-roles-v1';

// The index must contain all appearances, not just the series selected for inspection.
// Never drop individual siblings to make the sample agree.
export function planRoles({teamId,providerTeamId,accounts,index,games,groups,cutoffAt}){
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
    assert(g.decision==='review_only'&&g.aligned&&g.r4&&g.reasons.length===0&&
      ProviderIdSchema.parse(g.series)===g.series&&ProviderIdSchema.parse(g.league)===g.league,'unreviewed_series');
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
  return {teamId,providerTeamId,accounts:accounts.toSorted(),targets,cutoffAt,endpoint,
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

export function evaluateRoles(plan,{source,rawBody},checkedAt){
  const {accounts,targets,teamId,providerTeamId,cutoffAt}=plan;
  const checked=Date.parse(checkedAt),fetched=Date.parse(source.fetchedAt);
  assert(Date.parse(cutoffAt)<=fetched&&fetched<=checked&&checked-Date.parse(cutoffAt)<freshnessMs,'stale_projection');
  assert(source.provider==='opendota'&&source.endpoint===roleProjectionEndpoint(teamId,targets.map(t=>t.id),cutoffAt)
    &&sha(rawBody)===source.payloadSha256,'wrong_receipt');
  const {rows}=RoleProjectionSchema.parse(JSON.parse(rawBody));
  assert(rows.length===targets.length*5,'incomplete_result');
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
  const proof=stable?{policy,teamId,providerTeamId,sides,
    lineup:accounts.map((accountId,i)=>({accountId,rolePos:stable.positions[i]}))}:null;
  return {complete,usable,proof,provenance:{cutoffAt,fetchedAt:source.fetchedAt,indexSha256:plan.indexSha256,
    payloadSha256:source.payloadSha256,querySha256:sha(source.endpoint),provider:source.provider}};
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
