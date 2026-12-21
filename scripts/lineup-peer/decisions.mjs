import {createHash,sign,verify,createPublicKey} from 'node:crypto';
import {createRequire} from 'node:module';
import {CatalogIdSchema,Steam32Schema} from '../../packages/contracts/dist/index.js';
import {originSchema} from '../../apps/api/dist/modules/lineup-sync/snapshot.js';

const {z}=createRequire(new URL('../../apps/api/package.json',import.meta.url))('zod');
export const hash=b=>createHash('sha256').update(b).digest('hex');
const digest=z.string().regex(/^[0-9a-f]{64}$/),instant=z.iso.datetime({precision:3});
const unique=(values,n)=>new Set(values).size===n;
const five=z.array(Steam32Schema).length(5).refine(a=>unique(a,5));
const pair=z.object({providerPlayerId:CatalogIdSchema,accountId:Steam32Schema}).strict();
const team=z.object({provider:z.enum(['pandascore','opendota']),externalTeamId:CatalogIdSchema,
  fetchedAt:instant,payloadSha256:digest}).strict();
const label=z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/);
const row=z.object({id:CatalogIdSchema,name:label,team,context:CatalogIdSchema.nullable(),rosterSha256:digest,rosterFetchedAt:instant,
  binding:z.number().int().positive(),boundAt:instant,revision:z.number().int().nonnegative(),
  confirmedAt:instant.nullable(),players:z.array(pair).length(5),roles:five.nullable()}).strict()
  .refine(r=>unique(r.players.map(p=>p.providerPlayerId),5)&&unique(r.players.map(p=>p.accountId),5)&&
    (r.team.provider!=='pandascore'||r.team.externalTeamId===r.id)&&
    (r.roles!==null)===(r.revision>0)&&(r.roles!==null)===(r.confirmedAt!==null));
export const manifest=z.object({format:z.literal('owner-lineup-peer-v1'),origin:originSchema,
  main:digest,extra:digest,rows:z.array(row).max(2000)}).strict()
  .refine(m=>unique(m.rows.map(r=>r.id),m.rows.length));
export function seal(input,key){
  const data=manifest.parse(input);
  return {data,signature:sign(null,Buffer.from(JSON.stringify(data)),key).toString('base64')};
}
export function open(file,peer,publicKey){
  const key=createPublicKey({type:'spki',format:'der',key:Buffer.from(publicKey,'base64')});
  const data=manifest.parse(file.data);
  if(data.origin!==peer||key.asymmetricKeyType!=='ed25519'||
    !verify(null,Buffer.from(JSON.stringify(data)),key,Buffer.from(file.signature,'base64')))throw Error('peer_signature');
  return data;
}
export function pairs(players){return players.map(p=>p.providerPlayerId+'/'+p.accountId).sort().join(',');}
export function sameFive(r){return r.roles&&r.roles.every(id=>r.players.some(p=>p.accountId===id));}
export const fingerprint=r=>hash(JSON.stringify([r.id,pairs(r.players),r.roles]));
export const stamp=r=>({binding:r.binding,revision:r.revision,hash:fingerprint(r),boundAt:r.boundAt,confirmedAt:r.confirmedAt});
function advanced(r,old){
  if(r.binding<old.binding||r.revision<old.revision)return false;
  if(r.binding===old.binding&&r.boundAt!==old.boundAt)return false;
  if(r.binding>old.binding&&r.boundAt<=old.boundAt)return false;
  if(r.revision===old.revision&&r.confirmedAt!==old.confirmedAt)return false;
  if(r.revision>old.revision&&old.confirmedAt&&r.confirmedAt<=old.confirmedAt)return false;
  return r.binding!==old.binding||r.revision!==old.revision||fingerprint(r)===old.hash;
}
// Transfer positions by provider ID only when every account change is a direct
// active comparison link. Never change which account actually represented a player.
export function projectRoles(a,b,links){
  if(!a||!sameFive(a)||!sameFive(b)||pairs(a.players)===pairs(b.players))return b;
  const mapped=b.roles.map(account=>{
    const player=b.players.find(p=>p.accountId===account);
    const target=a.players.find(p=>p.providerPlayerId===player.providerPlayerId);
    if(!target||account!==target.accountId&&(!links.has([account,target.accountId].sort().join('/'))||
      a.players.some(p=>p.accountId===account)))return null;
    return target.accountId;
  });
  return mapped.includes(null)?b:{...b,players:a.players,roles:mapped};
}
export function decide(local,peer,base,links=new Set(),choice){
  if(!local)return base?'review':'import';
  if(local.id!==peer.id)return 'review';
  if(base&&(!advanced(local,base.local)||!advanced(peer,base.peer)))return 'review';
  if(fingerprint(local)===fingerprint(peer))return 'same';
  const projected=projectRoles(local,peer,links);
  if(projected!==peer){
    if(projected.roles.join()===local.roles.join())return 'linked';
    if(!base?.linked||base.local.binding!==local.binding||base.peer.binding!==peer.binding)return 'review';
    if(fingerprint(peer)===base.peer.hash)return 'waiting';
    return fingerprint(local)===base.local.hash&&local.revision===base.local.revision?'import':'review';
  }
  if(local.players.some(p=>peer.players.some(q=>(q.providerPlayerId===p.providerPlayerId)!==(q.accountId===p.accountId))))return 'review';
  if(choice&&choice.local===fingerprint(local)&&choice.peer===fingerprint(peer)&&
    choice.localTime===local.confirmedAt&&choice.peerTime===peer.confirmedAt&&pairs(local.players)===pairs(peer.players)){
    if(choice.prefer==='peer')return 'import';
    if(choice.prefer==='local')return 'waiting';
  }
  if(!base){
    if(pairs(local.players)!==pairs(peer.players))return 'review';
    if(!local.revision&&sameFive(peer))return 'import';
    if(!peer.revision&&sameFive(local))return 'waiting';
    return 'review';
  }
  if(base.local.hash!==base.peer.hash)return 'review';
  if(fingerprint(peer)===base.peer.hash)return 'waiting';
  if(fingerprint(local)!==base.local.hash||local.binding!==base.local.binding||local.revision!==base.local.revision)return 'review';
  // A set of roles for another five must never replace a different local template implicitly.
  if(!sameFive(peer)&&peer.roles?.join()!==local.roles?.join())return 'review';
  return 'import';
}
