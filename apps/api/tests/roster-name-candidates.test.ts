import {expect,test} from 'vitest';
import {mergePlayerSuggestions,recentMapNameCandidates,rosterNameCandidates} from '../src/modules/upcoming/roster-name-candidates';
const candidates=(names:string[])=>names.map((name,i)=>({id:String(i+1),name,teamId:null,teamName:null}));
test('merge ranks full aliases before team tags and keeps distinct accounts without downgrading local evidence',()=>{
 const [a,b,c,d]=candidates(['Team.Oli','Alpha','Beta','Oli']);
 const local={...b!,localPlayerId:'27',aliases:['ＯＬＩ'],proMaps:4};
 const registry={...c!,aliases:['Oli']};
 const shared={...d!,discovery:true};
 const input=[a!,local,{...local,localPlayerId:undefined},registry,{...registry,discovery:true},shared];
 expect(mergePlayerSuggestions(input,'oli',true)).toEqual([local,registry,shared]);
 expect(mergePlayerSuggestions(input,'oli',false)).toEqual([local,registry,shared]);
 expect(mergePlayerSuggestions([a!,shared],'Team.Oli',true)).toEqual([a]);
});
test('a provider spelling does not hide a verified local card with the same numeric ID',()=>{
 const [first,second]=candidates(['sanctity','Sanctity-']);
 const local={...first!,localPlayerId:'27',proMaps:28};
 const directory={...first!,name:'Sanctity-',discovery:true};
 expect(mergePlayerSuggestions([local,directory],'Sanctity-',true)).toEqual([local]);
 expect(mergePlayerSuggestions([local,directory,second!],'Sanctity-',true)).toEqual([local,second]);
 expect(mergePlayerSuggestions([local,second!],'Sanctity-',true)).toEqual([second]);
});
test('rank first and cap distinct accounts only after merging matches',()=>{
 const items=candidates(Array(30).fill('Same'));
 const result=mergePlayerSuggestions([...items.map(()=>items[0]!),...items,{...items[0]!,id:'999',proMaps:1}],'Same',true);
 expect(result).toHaveLength(25);
 expect(result[0]?.id).toBe('999');
 expect(new Set(result.map(p=>p.id)).size).toBe(25);
});
test('recent professional map variants retain ties, map provenance and short-name boundaries',()=>{
 const rows=candidates(['医者example','Alpha_The_Fourth','examplech','500']).map(account=>({account,
  matchId:'900',startedAt:'2026-11-24T12:00:00.000Z',maps:2,teamName:'Team',nameAtMatch:null}));
 expect(recentMapNameCandidates(rows,'Example').map(c=>c.id)).toEqual(['1','3']);
 expect(recentMapNameCandidates(rows,'ATF')[0]).toMatchObject({id:'2',reason:expect.stringContaining('900')});
 expect(recentMapNameCandidates(rows,'50')).toEqual([]);
 expect(recentMapNameCandidates(rows,'')).toEqual([]);
});
test('short names require whole-token boundaries, including Unicode and numeric nicknames',()=>{
 expect(rosterNameCandidates(candidates(['Thiolicor','Oli','oli','OLIVER']),'Oli').map(p=>p.id)).toEqual(['2','3']);
 expect(rosterNameCandidates(candidates(['Thiolicor','SYN.Oli','Oli~','Oli2']),'Oli').map(p=>p.id)).toEqual(['2','3']);
 expect(rosterNameCandidates(candidates(['SYN.Я','Яблоко']),'Я').map(p=>p.id)).toEqual(['1']);
 expect(rosterNameCandidates(candidates(['123','Team.23','1234']),'23').map(p=>p.id)).toEqual(['2']);
 expect(rosterNameCandidates(candidates(['SYN.a+b','aab']),'a+b').map(p=>p.id)).toEqual(['1']);
 expect(rosterNameCandidates(candidates(['anything']),' ')).toEqual([]);
});
test('aliases and complete normalized nicknames are candidates, never substring history boosts',()=>{
 const rows=[{...candidates(['Different'])[0]!,aliases:['Oli']},...candidates(['Thiolicor']).map(p=>({...p,id:'2',proMaps:1000}))];
 expect(rosterNameCandidates(rows,'ＯＬＩ')).toEqual([rows[0]]);
 expect(rosterNameCandidates(candidates(['N[o]one','SomeoneNoone']),'Noone').map(p=>p.id)).toEqual(['1']);
});
