import {auditMapOrder} from './dl30-map-order-audit.mjs';
import stage from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};

export const receiptOrderPolicy='opendota-map-intervals-v1';

function usable(receipt,map,node,league=stage.league){
  if(!receipt || receipt.provider!=='opendota' || receipt.league!==league ||
    receipt.id!==map.id || receipt.winner!==map.winner || receipt.duration!==map.duration ||
    !Array.isArray(receipt.teams) || receipt.teams.length!==2 || !node.teams.every(t=>receipt.teams.includes(t)) ||
    !/^[a-f0-9]{64}$/.test(receipt.sha256))return false;
  const end=Date.parse(receipt.start)+map.duration*1000;
  return end<=Date.parse(receipt.fetchedAt) && (map.id!==node.matches[0].id || receipt.start===node.start);
}

export async function collectOrderReceipts(node,previous,first,fetchClock){
  const receipts=[];
  for(const map of node.matches){
    const saved=[...(previous??[]),first].find(r=>usable(r,map,node));
    const receipt=saved??await fetchClock(node,map);
    if(!usable(receipt,map,node))break;
    receipts.push(receipt);
  }
  return {policy:receiptOrderPolicy,receipts};
}

export function verifyOrderReceipts(node,games,proof,scope=stage){
  if(proof.policy!==receiptOrderPolicy)throw new Error('Unsupported map order policy');
  if(!Array.isArray(proof.receipts) || proof.receipts.length!==node.matches.length)return 'protocol_missing';
  const maps=[];
  for(const [index,map] of node.matches.entries()){
    const r=proof.receipts[index];
    if(!usable(r,map,node,scope.league))return 'protocol_conflict';
    maps.push({...map,end:new Date(Date.parse(r.start)+r.duration*1000).toISOString(),observedAt:r.fetchedAt});
  }
  return auditMapOrder(games.map(g=>({...g,winnerId:scope.teams[String(g.winner.id)]})),maps);
}
