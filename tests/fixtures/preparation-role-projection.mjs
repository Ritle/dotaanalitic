import {createHash} from 'node:crypto';
import {planRoles} from '../../tools/preparation/vps/history-fill/roles.mjs';

export function sample({newer=0,at=Date.now()-4000,series='42',maps=['9001','9002','9003'],daysAgo=1}={}){
  const cutoffAt=new Date(at).toISOString(),start=Math.floor(at/1000)-daysAgo*86400;
  const accounts=['2000','2001','2002','2003','2004'];
  const groups=[{series,league:'99',maps,r4:true,aligned:true,reasons:[],decision:'review_only'}];
  const games=maps.map((id,i)=>[id,'99',series,start-i*3600,1,...(i===1?['51','50']:['50','51']),1,'professional','Fixture']);
  const rows=games.flatMap(([match_id,leagueid,series_id,start_time,,,,,tier],i)=>accounts.map((account_id,k)=>({
    match_id,leagueid,series_id,start_time,tier,account_id,player_slot:(i===1?128:0)+k,
    lane:[1,2,3,3,1][k],farm_order:[1,null,1,2,2][k],recent:true,series_maps:3
  })));
  const index=accounts.map(account=>({account,cutoff_at:new Date(at-1500).toISOString(),
    fetched_at:new Date(at-1000).toISOString(),source_sha:'b'.repeat(64),
    candidates:[...rows.filter(r=>r.account_id===account).map(({account_id,match_id,leagueid,tier,start_time,player_slot})=>
      ({account_id,match_id,leagueid,tier,start_time,player_slot})),
      ...Array.from({length:newer},(_,n)=>({account_id:account,match_id:String(9500+n),leagueid:'77',
        tier:'premium',start_time:start+100+n,player_slot:0}))]}));
  const request={teamId:'50',providerTeamId:'700',accounts,index,groups,games,cutoffAt};
  function receipt(){
    const rawBody=JSON.stringify({err:null,rowCount:rows.length,rows:rows.toReversed()});
    return {rawBody,source:{provider:'opendota',endpoint:planRoles(request).endpoint,
      payloadSha256:createHash('sha256').update(rawBody).digest('hex'),fetchedAt:new Date(at+1000).toISOString()}};
  }
  return {request,rows,receipt};
}
