import {describe,expect,it} from 'vitest';
import {PandaScoreClient} from '@dota/ingestion';
import {compareQualifierGrid} from '../src/modules/upcoming/qualifier-bracket-check.js';

const begin='2026-10-17T07:18:00Z',start=Date.parse(begin)/1000;
const fixture={id:'8',tournament_id:'3',begin_at:begin,status:'finished',
  opponents:['Alpha','Beta'].map((name,i)=>({type:'Team' as const,opponent:{id:String(i+5),name}})),
  games:[1,2,3].map(position=>({position,id:String(position),status:'finished'}))};
const names=new Map([['10','beta'],['11','Alpha']]);
const rows=[{series_id:'4',start_time:start-40,team_id_1:'10',team_id_2:'11',match_ids:['44','45']},
  {series_id:'5',start_time:start+3600,team_id_2:'10',team_id_1:'11',match_ids:['48']}];
describe('qualifier meeting coverage',()=>{
  it('combines segments irrespective of side, ignores canceled rematches and rejects conflicting map IDs',()=>{
    expect(compareQualifierGrid('3',[fixture,{...fixture,id:'9',status:'canceled'}],rows,names)).toMatchObject({matched:1,maps:3,unresolved:0});
    expect(compareQualifierGrid('3',[fixture],[rows[0]!,{...rows[1]!,match_ids:['45']}],names).status).toBe('unavailable');
  });
  it('lists ambiguous fixtures and withholds unresolved pairs and partial map counts',()=>{
    expect(compareQualifierGrid('3',[fixture,{...fixture,id:'9'}],rows,names)).toMatchObject({
      matched:0,maps:0,unresolved:2,ambiguous:[{id:'8'},{id:'9'}],issues:[{reason:'multiple_meetings'},{reason:'multiple_meetings'}]});
    expect(compareQualifierGrid('3',[fixture],rows.slice(0,1),names)).toMatchObject({matched:0,unresolved:1,
      issues:[{reason:'map_count',seriesIds:['4'],meetingIds:['8'],mapCounts:{valve:2,pandaScore:3}}]});
    expect(compareQualifierGrid('3',[fixture],rows,new Map())).toMatchObject({matched:0,unresolved:2,unidentified:2,
      issues:[{reason:'missing_team'},{reason:'missing_team'}]});
    expect(compareQualifierGrid('3',[{...fixture,forfeit:true}],rows,names).matched).toBe(0);
    const aliasNames=new Map(names).set('12','Beta');
    expect(compareQualifierGrid('3',[fixture],[rows[0]!,{...rows[1]!,team_id_2:'12'}],aliasNames)).toMatchObject({
      matched:0,unresolved:2,ambiguous:[{id:'8'}],issues:[{reason:'duplicate_name'},{reason:'duplicate_name'}]});
  });
  it('withholds partial, duplicated and wrong-stage provider pages',async()=>{
    const read=(body:unknown,total:string,link='')=>new PandaScoreClient({apiToken:'synthetic'},{
      fetch:async()=>Response.json(body,{headers:{'x-total':total,link}})}).getQualifierMeetings('3');
    expect((await read([fixture],'1')).data).toHaveLength(1);
    await Promise.all([read([fixture],'2'),read([fixture],'1','<next>; rel="next"'),read([{...fixture,tournament_id:'4'}],'1'),read([fixture,fixture],'2')]
      .map(run=>expect(run).rejects.toMatchObject({code:'source_schema_invalid'})));
  });
  it('uses confirmed organization IDs despite renames, swapped sides or missing names',()=>{
    const alpha={panda:'5',native:'11',active:true},beta={panda:'6',native:'10',active:true};
    const check=(decisions:typeof alpha[],labels=names)=>compareQualifierGrid('3',[fixture],rows,labels,decisions);
    expect(check([alpha,beta],new Map())).toMatchObject({matched:1,bothConfirmed:1,oneConfirmed:0,unidentified:0});
    expect(check([alpha],new Map([['10','Beta'],['11','Old name']]))).toMatchObject({matched:1,oneConfirmed:1});
    expect(check([{...alpha,native:'12'}])).toMatchObject({matched:0,
      issues:[{reason:'different_confirmed_id',nativeTeams:[{id:'10',affected:false},{id:'11',affected:true,pandaTeamId:'5'}]},{reason:'different_confirmed_id'}]});
    expect(check([{...alpha,panda:'9'}])).toMatchObject({matched:0});
    expect(check([{...alpha,active:false}])).toMatchObject({matched:0,
      issues:[{reason:'revoked_link',meetingIds:['8'],nativeTeams:[{id:'10',affected:false},{id:'11',affected:true,pandaTeamId:'5'}]},{reason:'revoked_link'}]});
    expect(check([{...alpha,active:false},alpha])).toMatchObject({matched:1,oneConfirmed:1});
    expect(check([alpha,{...alpha,panda:'9'}])).toMatchObject({matched:0,unresolved:2,ambiguous:[{id:'8'}],
      issues:[{reason:'shared_organization_id'},{reason:'shared_organization_id'}]});
    expect(check([alpha,{...alpha,panda:'9'}]).issues.flatMap(issue=>issue.nativeTeams).every(team=>!team.pandaTeamId)).toBe(true);
    expect(check([beta,{panda:'5',native:'10',active:false}])).toMatchObject({matched:1,oneConfirmed:1});
  });
  it('omits the editor target when provider names point to different teams',()=>{
    const sameName={...fixture,id:'9',opponents:[{type:'Team' as const,opponent:{id:'7',name:'Alpha'}},fixture.opponents[1]!]};
    const decisions=[{panda:'5',native:'12',active:true},{panda:'7',native:'13',active:true}];
    const result=compareQualifierGrid('3',[fixture,sameName],rows,names,decisions);
    expect(result.issues).toMatchObject([{reason:'different_confirmed_id',meetingIds:['8','9']},{reason:'different_confirmed_id'}]);
    expect(result.issues.flatMap(issue=>issue.nativeTeams).every(team=>!team.pandaTeamId)).toBe(true);
  });
});
