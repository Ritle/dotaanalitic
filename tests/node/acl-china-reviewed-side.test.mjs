import assert from 'node:assert/strict';
import test from 'node:test';
import {verifySideSources} from '../../tools/research/acl-china/reviewed-side.mjs';

// Synthetic source excerpts for the archived map; no account represents a real player.
const excerpt='"gameNumber":2,"sourceMatchId":8794593044,"status":"FINISHED_UNPARSED","radiantTeamId":146,"radiantTeamName":"Yakult Brothers","direTeamId":88,"direTeamName":"Cloud Dawning","radiantWin":true,"durationSeconds":2500';
const demo=()=>({matchId:'8794593044',leagueId:'19575',radiantTeamId:9351740,direTeamId:null,winnerGameTeam:2,
  players:Array.from({length:10},(_,i)=>({gameTeam:i<5?2:3,steam32:String(i+1)}))});

test('requires both the published second-map sides and ten distinct identified players',()=>{
  const replay=demo();
  assert.deepEqual(verifySideSources(excerpt,replay),replay.players);
  assert.throws(()=>verifySideSources(excerpt.replace('Cloud Dawning','Yakult Brothers'),replay));
  assert.throws(()=>verifySideSources(excerpt,{...replay,winnerGameTeam:3}));
  replay.players[8].steam32=replay.players[0].steam32;
  assert.throws(()=>verifySideSources(excerpt,replay));
});
