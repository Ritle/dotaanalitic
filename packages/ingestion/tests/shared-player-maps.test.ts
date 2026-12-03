import {createHash} from 'node:crypto';
import {expect,it,vi} from 'vitest';
import {capturePlayerHistory,type PlayerHistoryProvider} from '../src/player-history.js';
import {prepareSharedPlayerMap,replaySharedPlayerMap,type SharedPlayerMap} from '../src/shared-player-maps.js';
import {OPENDOTA_ADAPTER_VERSION} from '../src/opendota/client.js';

const original='2026-01-02T00:00:00.000Z',cutoff='2026-01-03T00:00:00.000Z';
const row={match_id:'101',account_id:'1',player_slot:0,leagueid:'9',tier:'professional',
 start_time:1767139200,duration:1000,radiant_win:true};
const detail={match_id:'101',leagueid:'9',start_time:row.start_time,duration:1000,radiant_win:true,lobby_type:1,
 players:[0,1,2,3,4,128,129,130,131,132].map((player_slot,i)=>({player_slot,account_id:i+1,hero_id:i+1}))};
function observation<T>(endpoint:string,data:T,fetchedAt=cutoff){
 const rawBody=JSON.stringify(data);
 return {data,rawBody,source:{provider:'opendota' as const,endpoint,adapterVersion:OPENDOTA_ADAPTER_VERSION,
  fetchedAt,knownAt:null,attempts:1,rateLimitRemaining:{minute:null,day:null,month:null},
  payloadSha256:createHash('sha256').update(rawBody).digest('hex')}};
}
const live=()=>vi.fn(async()=>observation('/matches/101',detail));
function provider(getMatchSource:ReturnType<typeof live>):PlayerHistoryProvider{
 return {getMatchSource,getHeroes:async()=>observation('/heroes',[]),
  getLeagues:async()=>observation('/leagues',[{leagueid:'9',tier:'professional'}]),
  discover:async()=>observation('/explorer',{err:null,rows:[row]})};
}
function saved(){
 return prepareSharedPlayerMap('101',observation('/matches/101',{...detail,chat:['private']},original))!;
}
it('retains the provider clock and digest, while importing a separately hashed projection',async()=>{
 const map=saved(),read=live(),find=vi.fn(async()=>new Map([['101',map]]));
 const result=await capturePlayerHistory(provider(read),['1'],cutoff,undefined,{find,publish:vi.fn(),close:vi.fn()});
 expect(find).toHaveBeenCalledWith(['101']);expect(read).not.toHaveBeenCalled();
 expect(result.maps[0]?.eligible).toBe(true);
 const replay=result.maps[0]!.observation;
 expect(replay.source).toMatchObject({attempts:0,knownAt:null,fetchedAt:original});
 expect(replay.source.payloadSha256).not.toBe(map.originalSha256);expect(replay.rawBody).not.toContain('private');
 expect(result.registryAudit.hits).toEqual([{matchId:'101',originalSha256:map.originalSha256}]);
});
it('refetches a map contradicted by discovery, and falls back once when the registry is offline',async()=>{
 for(const offline of [false,true]){
  const map:SharedPlayerMap=saved();map.projection.radiant_win=false;
  const find=vi.fn(async()=>{if(offline)throw Error('offline');return new Map([['101',map]]);}),read=live();
  const result=await capturePlayerHistory(provider(read),['1'],cutoff,undefined,{find,publish:vi.fn(),close:vi.fn()});
  expect(result.maps[0]?.eligible).toBe(true);expect(read).toHaveBeenCalledTimes(1);expect(find).toHaveBeenCalledTimes(1);
  expect(result.registryAudit).toMatchObject({readFailed:offline,hits:[],refreshed:offline?[]:['101']});
 }
});
it('rejects a wrong ID, incomplete map, pre-completion observation or extra draft fields',()=>{
 const map=saved();
 expect(()=>replaySharedPlayerMap(map,'102')).toThrow();
 expect(()=>replaySharedPlayerMap({...map,fetchedAt:'2025-01-01T00:00:00.000Z'},'101')).toThrow();
 expect(prepareSharedPlayerMap('101',observation('/matches/101',{...detail,players:detail.players.slice(1)}))).toBeNull();
 expect(prepareSharedPlayerMap('101',observation('/matches/101',{...detail,picks_bans:[{free_text:'hidden'}]}))).toBeNull();
});
