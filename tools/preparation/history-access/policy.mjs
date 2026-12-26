import assert from 'node:assert/strict';
import {z} from '../../../packages/contracts/node_modules/zod/index.js';
import {members} from '../vps/history-fill/audit.mjs';

const id=z.string().regex(/^[1-9]\d{0,18}$/).refine(x=>BigInt(x)<=9223372036854775807n);
const hash=z.string().regex(/^[a-f0-9]{64}$/),clock=z.iso.datetime({precision:3});
const ids=z.array(id).max(100000).refine(a=>new Set(a).size===a.length);
export const policySchema=z.object({format:z.literal('history-access-policy-v1'),reviewedAt:clock,expiresAt:clock,
 coverageComplete:z.boolean(),sourceRefs:z.array(hash).min(1).max(100),protectedMaps:ids,protectedSeries:ids,
 protectedLeagues:ids,protectedWindows:z.array(z.object({from:clock,until:clock.nullable(),leagueIds:ids}).strict()).max(1000)
}).strict();
const metadataSchema=z.object({format:z.literal('history-access-membership-v1'),
 seeds:z.array(z.object({id,league:id,start:z.number().int().positive(),tier:z.enum(['professional','premium'])}).strict()).min(1).max(200),
 query:z.string().max(100000),body:z.string().max(2097152),sha256:hash,fetchedAt:clock}).strict();
const native=z.union([id,z.literal('0'),z.null()]);
const game=z.tuple([id,id,native,z.number().int().positive(),z.number().int().nullable(),native,native,
 z.number().int(),z.string().max(100).nullable(),z.string().max(500).nullable()]);
const bodySchema=z.object({err:z.null(),rowCount:z.literal(1),rows:z.array(z.object({
 n:z.number().int().min(1).max(20000),games:z.array(game).min(1).max(20000)}).strict()).length(1)}).strict();
const claimSchema=z.array(z.object({namespace:z.enum(['map','opendota_series','pandascore_meeting']),id}).strict()).max(200000);
const positive=x=>x!==null&&x!=='0';
const blocked=reason=>({status:'blocked',mapIds:[],seriesIds:[],reasons:{[reason]:1},groups:[]});

// Metadata only: never load an intake payload or an outcome to decide admission.
export function decide({policy:rawPolicy,metadata:rawMetadata,claimsInstalled,claims:rawClaims,now}){
 clock.parse(now);assert.equal(typeof claimsInstalled,'boolean');
 if(!claimsInstalled)return blocked('protection_registry_unavailable');
 const policy=policySchema.parse(rawPolicy),metadata=metadataSchema.parse(rawMetadata),claims=claimSchema.parse(rawClaims);
 const at=Date.parse(now),reviewed=Date.parse(policy.reviewedAt),expires=Date.parse(policy.expiresAt);
 assert(expires>reviewed&&expires-reviewed<=86400000,'invalid_policy_window');
 assert(policy.protectedWindows.every(w=>w.until===null||w.from<w.until),'invalid_protected_window');
 if(!policy.coverageComplete)return blocked('protection_inventory_incomplete');
 if(reviewed>at||expires<=at)return blocked('policy_not_current');
 const fetched=Date.parse(metadata.fetchedAt);
 if(fetched>at||at-fetched>=6*3600000)return blocked('membership_not_current');
 bodySchema.parse(JSON.parse(metadata.body));
 const games=members(metadata);
 // A PandaScore-only reservation may name the same meeting with a different namespace.
 // Until a verified binding contract exists, its presence cannot be ignored.
 if(claims.some(c=>c.namespace==='pandascore_meeting'))return blocked('meeting_reservation_requires_binding');
 const protectedMaps=new Set([...policy.protectedMaps,...claims.filter(c=>c.namespace==='map').map(c=>c.id)]);
 const observedMaps=new Set(games.map(g=>g[0]));
 if([...protectedMaps].some(id=>!observedMaps.has(id)))return blocked('map_reservation_requires_binding');
 const protectedSeries=new Set([...policy.protectedSeries,...claims.filter(c=>c.namespace==='opendota_series').map(c=>c.id)]);
 const protectedLeagues=new Set(policy.protectedLeagues),groups=[];
 for(const rows of Map.groupBy(games,g=>positive(g[2])?g[2]:'unbound-'+g[0]).values()){
  const [first]=rows,[,league,series,,type,a,b]=first,reasons=[];
  const maps=rows.map(g=>g[0]).sort();
  if(!positive(series))reasons.push('series_unknown');
  if(!positive(a)||!positive(b)||a===b||![0,1,2].includes(type)||rows.some(g=>
    g[1]!==league||g[4]!==type||g[7]!==1||!['professional','premium'].includes(g[8])||
    !((g[5]===a&&g[6]===b)||(g[5]===b&&g[6]===a))))reasons.push('membership_conflict');
  if(maps.some(m=>protectedMaps.has(m)))reasons.push('protectedMaps');
  if(protectedSeries.has(series))reasons.push('protectedSeries');
  if(rows.some(g=>protectedLeagues.has(g[1])))reasons.push('protectedLeagues');
  const lo=Math.min(...rows.map(g=>g[3]*1000)),hi=Math.max(...rows.map(g=>g[3]*1000));
  if(policy.protectedWindows.some(w=>(!w.leagueIds.length||rows.some(g=>w.leagueIds.includes(g[1])))&&
    hi>=Date.parse(w.from)&&(w.until===null||lo<Date.parse(w.until))))reasons.push('protected_window');
  groups.push({seriesId:positive(series)?series:null,mapIds:maps,reasons});
 }
 const clear=groups.filter(g=>!g.reasons.length),mapIds=clear.flatMap(g=>g.mapIds).sort();
 return {status:mapIds.length?'ready':'held',mapIds,seriesIds:clear.map(g=>g.seriesId).sort(),groups,
  reasons:Object.fromEntries([...new Set(groups.flatMap(g=>g.reasons))].sort().map(r=>[r,groups.filter(g=>g.reasons.includes(r)).length]))};
}
