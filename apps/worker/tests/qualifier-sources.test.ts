import {it,expect} from 'vitest';
import {verifyQualifierMap} from '../src/qualifier-sources.js';
const start=1700000000;
const players=Array.from({length:10},(_,i)=>({steamAccountId:i+1,playerSlot:i<5?i:123+i,isRadiant:i<5}));
const native={id:1234,leagueId:10,radiantTeamId:20,direTeamId:21,startDateTime:start,durationSeconds:1200,
  endDateTime:start+1200,didRadiantWin:false,players};
const open={match_id:'1234',leagueid:'10',radiant_team_id:'20',dire_team_id:'21',start_time:start,duration:1200,radiant_win:false,
  players:players.map(p=>({player_slot:p.playerSlot,account_id:String(p.steamAccountId)}))};
const run=(input:unknown)=>verifyQualifierMap(open,input,'10','1234',new Date(start*1000),new Date((start+3600)*1000),new Date((start+1300)*1000).toISOString());
it('keeps a confirmed map outcome when only one historical five is incomplete',()=>{
  const map=run({...native,players:players.slice(1).reverse()});
  expect(map.radiant.accounts).toBeNull();expect(map.dire.accounts).toEqual(['6','7','8','9','10']);expect(map.radiantWon).toBe(false);
});
it('holds mismatched outcomes, ambiguous slots and mismatched accounts even on an incomplete side',()=>{
  for(const input of [{...native,didRadiantWin:true},{...native,players:[players[0],players[0]]},
    {...native,players:[{...players[1],steamAccountId:999}]},{...native,players:[{...players[9],isRadiant:true}]}])
    expect(()=>run(input)).toThrow('source_conflict');
});
