import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewClocks} from '../../tools/research/review-stage-map-clocks.mjs';

function fixture() {
  const startedAt = '2026-09-01T10:00:00Z';
  const stage = {stage:{id:'10'},leagueId:'77',meetings:[],series:[],maps:[]};
  const fixtures = [], clocks = [];
  for (const [round,opponent] of ['2','3'].entries()) {
    const mid = 100+round;
    const teams = ['1',opponent], native = ['11',String(12+round)];
    const maps = [String(200+round*2),String(201+round*2)];
    stage.meetings.push({id:String(mid),startedAt,teams,gameCount:2});
    stage.series.push({id:String(mid+1000),startedAt,teams:native,maps});
    const games = maps.map((id,i) => {
      const protocol = {id,radiant:native[i],dire:native[1-i]};
      stage.maps.push(protocol);
      clocks.push({...protocol,seconds:1500+round+i,league:'77',radiantWin:true});
      return {id:Number(id)+800,match_id:mid,position:i+1,length:1500+round+i,
        status:'finished',forfeit:false,winner:{id:Number(teams[i]),type:'Team'}};
    });
    fixtures.push({id:mid,tournament_id:10,status:'finished',forfeit:false,begin_at:startedAt,
      opponents:teams.map(id => ({type:'Team',opponent:{id:Number(id)}})),games});
  }
  return [stage,fixtures,clocks,{leagueId:'77',teams:{}}];
}

test('ordered clocks and winners survive a side swap and require two opponents', () => {
  const args = fixture();
  args[1][0].games.reverse();
  const result = reviewClocks(...args);
  assert.equal(result.matches.length,2);
  assert.deepEqual(result.repeated.map(t => [t.panda,t.native]),[['1','11']]);
});

test('duplicate durations across series, one second off, or a missing protocol cannot supply a link', () => {
  const ambiguous = fixture();
  ambiguous[2].slice(2).forEach(m => m.seconds--);
  assert.equal(reviewClocks(...ambiguous).unresolved[0].reason,'ambiguous_clocks');
  ambiguous[2].pop();
  assert.equal(reviewClocks(...ambiguous).unresolved[0].reason,'ambiguous_clocks');
  for (const change of [args => args[2].pop(), args => args[1][1].games[0].length++]) {
    const args = fixture();
    change(args);
    assert.equal(reviewClocks(...args).repeated.length,0);
  }
});

test('contradictory winners and previously published team bindings stop the review', () => {
  const wrong = fixture();
  wrong[2][1].radiantWin = false;
  assert.throws(() => reviewClocks(...wrong),/Winner orientation/);
  const published = fixture();
  published[3].teams['9'] = {externalTeamId:'11'};
  assert.throws(() => reviewClocks(...published),/reverse ID conflict/);
});
