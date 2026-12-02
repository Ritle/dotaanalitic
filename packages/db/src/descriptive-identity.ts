import type {StoredAccountEvidence} from '@dota/contracts';
import {resolveIdentity} from './identity.js';

export function descriptiveIdentity(proofs:StoredAccountEvidence[],account:string, representatives?:ReadonlyMap<string,string>){
  const resolved=resolveIdentity(proofs,account,null);
  if (!resolved.playerId) return resolved;
  return {...resolved,playerId:representatives?.get(resolved.playerId)??resolved.playerId};
}
