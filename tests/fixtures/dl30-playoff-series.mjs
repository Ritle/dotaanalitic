import {createHash} from 'node:crypto';

const study='11f9c1efd6ce0b633d32fae1d855ef2a71b039c6a46ec7a1ae1da82a43e9097c';
export function example(day='2026-12-09') {
  // Synthetic times, maps and identities. Only the scope and team namespace match the protocol.
  const slot='1847936',teamIds=['134536','128329'];
  const players=Array.from({length:11},(_,i)=>({playerId:String(201+i),accountId:String(301+i)}));
  const owners=new Map(players.map(p=>[p.accountId,p.playerId]));
  owners.set('901',players[0].playerId);
  const five=[players.slice(0,5),players.slice(5,10)];
  const scheduledAt=day+'T11:00:00Z',observedAt=day+'T09:00:00Z', source='a'.repeat(64);
  const snapshot=Buffer.from(JSON.stringify({format:'private-dl30-playoff-bo3-v1',study,slot,
    current:{id:slot,format:3,teams:teamIds.map(id=>({id:Number(id)})),scheduledAt},features:five,source,
    cutoffAtUs:String(Date.parse(observedAt)*1000)}));
  const receipt={storedAt:day+'T09:00:01.000000Z',data:{format:'dl30-playoff-bo3-commitment-v1',study,
    slot,teamIds,scheduledAt,observedAt,providerSha256:source,privateSha256:createHash('sha256').update(snapshot).digest('hex')}};
  const games=[1,2,3].map((position,i)=>({id:41+i,position,match_id:Number(slot),status:'finished',finished:true,forfeit:false,
    winner:{id:Number(teamIds[i===0?1:0]),type:'Team'},begin_at:day+'T'+(10+i)+':00:00Z',end_at:day+'T'+(10+i)+':40:00Z'}));
  const match={id:Number(slot),league_id:4125,tournament_id:22557,serie_id:11243,videogame:{slug:'dota-2'},
    name:'Synthetic playoff',status:'finished',forfeit:false,number_of_games:3,match_type:'best_of',draw:false,game_advantage:null,
    begin_at:games[0].begin_at,end_at:games[2].end_at,winner_id:Number(teamIds[0]),winner_type:'Team',
    opponents:teamIds.toReversed().map(id=>({type:'Team',opponent:{id:Number(id),name:'synthetic'}})),
    results:[{team_id:Number(teamIds[0]),score:2},{team_id:Number(teamIds[1]),score:1}],games:games.toReversed()};
  const maps=games.map((g,i)=>({id:String(51+i),position:g.position,number_verified:true,first_id:'51',
    receipt_id:String(61+i),winner_a:i!==0,isPro:true,began:g.begin_at,ended:g.end_at,
    radiantTeamId:i%2?'8261500':'10182357',direTeamId:i%2?'10182357':'8261500',
    lineup:(i%2?five.toReversed():five).flatMap((side,s)=>side.map((p,j)=>[s*128+j,p.accountId])).reverse()}));
  return {slot,receipt,snapshot,owners,match,fetchedAt:day+'T13:00:00Z',
    canonical:{meetingId:slot,seriesId:'71',teamIds,maps}};
}
