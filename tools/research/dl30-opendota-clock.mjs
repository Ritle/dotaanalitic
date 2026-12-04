import {projectDetail} from './dl30-parallel-timing-core.mjs';
import {OpenDotaError} from '../../packages/ingestion/dist/opendota/client.js';
import stage from '../../docs/evidence/dl30-stage-team-ids.json' with {type:'json'};

// The same receipt provides the start time and actual first-map participants.
export async function readOpenDotaClock(client,node){
  const first=node.matches[0];
  let response;
  try{
    response=await client.getMatch(first.id);
  }catch(error){
    if(error instanceof OpenDotaError)return {error:error.code};
    throw error;
  }
  const {data,source}=response;
  const target={mapId:first.id,teams:node.teams,winner:first.winner,duration:first.duration};
  const detail=projectDetail('openDota',data,target,stage.league,source.fetchedAt);
  if(!detail.complete)return {error:'map_evidence_incomplete_or_conflicting'};
  return {provider:'opendota',league:stage.league,id:first.id,teams:[detail.radiantTeamId,detail.direTeamId],
    winner:first.winner,start:detail.startedAt,duration:data.duration,fetchedAt:source.fetchedAt,
    sha256:source.payloadSha256,lineup:detail.lineup};
}
