import {test,expect} from 'vitest';
import {RecentLeagueListSchema,TournamentReviewListSchema} from '@dota/contracts';
import {accountAppearances} from '../src/modules/upcoming/account-appearances.js';
import {accountEvidence} from '../src/modules/upcoming/account-evidence.js';
import {AccountEvidenceRequest} from '../src/modules/upcoming/account-evidence-contract.js';

const at='2026-12-22T11:00:00.000Z';
const side=(side:string,name:string,offset:number)=>({side,name,externalTeamId:String(offset),
 players:Array.from({length:5},(_,i)=>({accountId:String(offset+i),name:null,persona:null,heroId:null}))});
const game=(mapId:string)=>({mapId,status:'ready',startedAt:'2026-12-21T11:00:00.000Z',
 source:{provider:'opendota',fetchedAt:at,payloadSha256:'a'.repeat(64)},
 sides:[side('radiant','Mock Team Academy',100),side('dire','Mock-Team',200)]});
const list=(...maps:unknown[])=>TournamentReviewListSchema.parse({maps,tournamentId:'1',leagueId:'2',leagueName:'Mock',checkedAt:at});
const slot={map:'9001',account:'201',slot:129};

const archived={...slot,teamId:'200',name:'Mock Team',leagueId:'2',started:new Date('2026-12-21T11:00:00Z'),fetched:new Date(at)};
function recent(id:string,teamId='200',startedAt='2026-12-21T11:00:00.000Z'){
 const map=game(id);
 map.sides[1]!.externalTeamId=teamId;
 return RecentLeagueListSchema.parse({leagueId:'2',leagueName:'League',startsAt:'2026-10-10T00:00:00.000Z',
  endsAt:'2026-12-31T00:00:00.000Z',checkedAt:at,grid:{fetchedAt:at,payloadSha256:'c'.repeat(64)},
  maps:[{...map,startedAt,source:{...map.source,provider:'valve',scope:'league_roster_only',leagueId:'2',seriesId:'41'},
   sides:map.sides.map((s,i)=>({...s,players:s.players.map((p,j)=>({...p,heroId:String(1+i*5+j)}))}))}]});
}

test('stage appearances use the latest actual appearance, never the latest map or retrieval time',()=>{
 const newer=game('9003');newer.startedAt='2026-12-22T09:00:00.000Z';
 newer.sides[1]!.players[1]!.accountId='7000';
 const groups=accountAppearances(['201','100'],'Mock Team',at,list(newer,game('9001'),game('9002')),[],[archived]);
 expect(groups.get('201')).toEqual([{teamId:'200',leagueId:'2',provider:'opendota',source:'stage',
  maps:2,mapId:'9002',startedAt:'2026-12-21T11:00:00.000Z',fetchedAt:at}]);
 expect(groups.has('100')).toBe(false);
});

test('supplemental lists keep organizations separate, exclude outdated maps and deduplicate archive repeats',()=>{
 const groups=accountAppearances(['201'],'Mock Team',at,null,
  [recent('9001'),recent('9001'),recent('9002','700'),recent('9003','200','2026-11-01T10:00:00.000Z')],[archived]);
 expect(groups.get('201')).toHaveLength(2);
 expect(groups.get('201')).toEqual(expect.arrayContaining([
  expect.objectContaining({source:'recent',provider:'valve',maps:1,teamId:'700'}),
  expect.objectContaining({source:'archive',provider:'opendota',maps:1,teamId:'200'})
 ]));
});

test('rejects future receipts, conflicting map sides and similar but distinct organizations',()=>{
 const groups=accountAppearances(['201'],'Mock Team',at,null,[recent('9001','900')],[
  archived,{...archived,map:'9002',name:'Mock Team.QuestionMark'},
  {...archived,map:'9003',fetched:new Date('2026-12-22T11:00:01Z')},
  {...archived,map:'9004',started:new Date(at)}
 ]);
 expect(groups.size).toBe(0);
 expect(accountAppearances(['201'],'Mock Team.QuestionMark',at,list(game('9010')),[],[archived]).size).toBe(0);
 expect(accountAppearances(['201'],null,at,null,[],[archived]).size).toBe(0);
});

test('counts Steam32 on the matching side only, excludes all reviewed maps and deduplicates history',()=>{
 const report=accountEvidence(['201','100','303'],' MOCK_team ',list(game('9001'),game('9002')),
  [slot,{...slot,map:'9003'},{...slot,map:'9003'},{map:'9002',account:'100',slot:0}],'included',at);
 expect(report.league).toMatchObject({maps:2,teamMaps:2,status:'available'});
 expect(report.items).toEqual([
  {accountId:'201',teamMaps:2,otherLabel:0,proMaps:1},
  {accountId:'100',teamMaps:0,otherLabel:2,proMaps:0,otherTeams:[
   {teamId:'100',leagueId:'2',name:'Mock Team Academy',maps:2,mapId:'9002',side:'radiant',startedAt:'2026-12-21T11:00:00.000Z',provider:'opendota'}]},
  {accountId:'303',teamMaps:0,otherLabel:0,proMaps:0}]);
});
test('links the latest actual appearance for each team ID and tag, independently of order and side',()=>{
 const latest=game('9003'),older=game('9008'),renamed=game('9004'),other=game('9005'),absent=game('9007');
 latest.sides[0]!.side='dire';latest.sides[1]!.side='radiant';latest.sides.reverse();
 older.startedAt='2026-12-19T13:00:00.000Z';
 renamed.sides[0]!.name='Old Name';
 other.sides[0]!.externalTeamId='101';
 absent.sides[0]!.players[0]!.accountId='998';
 const report=accountEvidence(['100'],'Another',list(latest,older,renamed,other,absent),[],'included',at);
 expect(report.items[0]?.otherLabel).toBe(4);
 expect(report.items[0]?.otherTeams).toHaveLength(3);
 expect(report.items[0]?.otherTeams).toEqual(expect.arrayContaining([
  expect.objectContaining({teamId:'100',name:'Mock Team Academy',maps:2,mapId:'9003',side:'dire'}),
  expect.objectContaining({teamId:'100',name:'Old Name',maps:1,mapId:'9004'}),
  expect.objectContaining({teamId:'101',name:'Mock Team Academy',maps:1,mapId:'9005'})
 ]));
});
test('a missing league or team is not zero matches for the player',()=>{
 for(const [source,status] of [[undefined,'unavailable'],[null,'no_maps'],[list(game('9010')),'no_team']] as const){
  const report=accountEvidence(['201'],'Another team',source,[slot],'not_configured',at);
  expect(report.league.status).toBe(status);
  expect(report.items[0]).toMatchObject({teamMaps:null,proMaps:1});
 }
});
test('duplicate labels and incomplete sides never create a false attribution',()=>{
 const duplicate=game('9002');duplicate.sides[0]!.name='Mock Team';
 const partial={...game('9003'),sides:[side('radiant','Opponent',100),{side:'dire',name:'Mock Team',externalTeamId:'200'}]};
 for(const [source,status] of [[list(duplicate),'ambiguous'],[list(partial),'partial']] as const){
  const result=accountEvidence(['201'],'Mock Team',source,[],'unavailable',at);
  expect(result.league.status).toBe(status);
  expect(result.items[0]?.teamMaps).toBeNull();
 }
});
test('changing team IDs only preserves the count for the same complete five',()=>{
 const first=game('9001'),next=game('9002');
 next.sides[1]!.externalTeamId='900';
 next.sides[1]!.players.reverse();
 const report=()=>accountEvidence(['201'],'Mock Team',list(first,next),[],'included',at);
 expect(report().league).toMatchObject({status:'available',teamMaps:2});
 expect(report().items[0]?.teamMaps).toBe(2);
 next.sides[1]!.players[0]!.accountId='998';
 expect(report().league.status).toBe('ambiguous');
 expect(report().items[0]?.teamMaps).toBeNull();
});
test('slot disagreement suppresses pro count for affected accounts only',()=>{
 for(const other of [{...slot,account:'203'},{...slot,slot:130}]){
  const {items}=accountEvidence(['201','203','204'],'Mock Team',null,[slot,other],'included',at);
  expect(items[0]?.proMaps).toBeNull();
  expect(items[1]?.proMaps).toBe(other.account==='203'?null:0);
  expect(items[2]?.proMaps).toBe(0);
 }
});
test('owner queries require unique, bounded Steam32s and an exact roster revision',()=>{
 const body={rosterSha256:'0'.repeat(64),accounts:['201']};
 expect(AccountEvidenceRequest.safeParse(body).success).toBe(true);
 for(const accounts of [[],['0'],['4294967295'],['201','201'],Array.from({length:151},(_,i)=>String(i+1))])
  expect(AccountEvidenceRequest.safeParse({...body,accounts}).success).toBe(false);
 expect(AccountEvidenceRequest.safeParse({...body,teamName:'Another'}).success).toBe(false);
});
