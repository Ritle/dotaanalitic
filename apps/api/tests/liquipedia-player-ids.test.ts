import {expect,test} from 'vitest';
import {RosterCatalogueCandidateSchema} from '@dota/contracts';
import {playerIdDirectory,playerIdSource} from '../src/modules/upcoming/liquipedia-player-ids';
import {mergePlayerSuggestions} from '../src/modules/upcoming/roster-name-candidates';

const now='2026-12-10T00:00:00.000Z';
const file={source:playerIdSource,license:'CC-BY-SA-3.0',checkedAt:now,players:[
 {name:'Alpha',accountId:'201'},{name:' ALPHA ',accountId:'201'},{name:'Alpha',accountId:'203'},
 {name:'Alpha_',accountId:'205'},{name:'Old',accountId:'201'}
]};
test('directory only proposes exact professional spellings and retains ambiguous Steam32s',()=>{
 const directory=playerIdDirectory(file,now);
 expect(directory.size).toBe(3);
 const cards=directory.find(' Ａｌｐｈａ ');
 expect(cards.map(p=>p.id)).toEqual(['201','203']);
 expect(directory.find('Alpha_').map(p=>p.id)).toEqual(['205']);
 expect(directory.suggestions('Alpha').map(p=>p.id)).toEqual(['201','203','205']);
 expect(directory.suggestions('Alpha').at(-1)?.reason).toContain('Похожий ник');
 expect(directory.suggestions('Old_')).toEqual([]);
 expect(directory.find('Old').map(p=>p.id)).toEqual(['201']);
 for(const q of ['','201','Alp','team.alpha','Alpha-'])expect(directory.find(q)).toEqual([]);
 for(const card of cards){
  expect(RosterCatalogueCandidateSchema.parse(card)).toMatchObject({
   discovery:true,teamId:null,liquipedia:{checkedAt:now,sha256:directory.sha256}
  });
  expect(card.localPlayerId).toBeUndefined();
  expect(card.profileSha256).toBeUndefined();
 }
});
test('preserves verified local evidence and keeps another ID for the same nickname visible',()=>{
 const directory=playerIdDirectory(file,now);
 const existing={id:'201',localPlayerId:'21',name:'Steam nickname',aliases:['Alpha'],teamId:null,teamName:null,proMaps:10};
 const merged=mergePlayerSuggestions([existing],'Alpha',true,directory.find('Alpha'));
 expect(merged.map(p=>p.id)).toEqual(['201','203']);
 expect(merged[0]).toMatchObject({...existing,liquipedia:{sha256:directory.sha256}});
 expect(merged[0]?.discovery).toBeUndefined();
 expect(merged[1]?.discovery).toBe(true);
 expect(existing).not.toHaveProperty('liquipedia');
 const other={...existing,id:'301',name:'Team.Alpha',aliases:[]};
 expect(mergePlayerSuggestions([other],'Alpha',true,directory.suggestions('Alpha')).map(c=>c.id))
  .toEqual(['201','203','301','205']);
});
test('rejects invalid source, date, license, aliases and account IDs as a whole',()=>{
 for(const patch of [{source:'https://invalid/'},{license:'unknown'},{checkedAt:'2026-12-11T00:00:00.000Z'},{players:[]}])
  expect(()=>playerIdDirectory({...file,...patch},now)).toThrow();
 for(const patch of [{accountId:1},{accountId:'0'},{accountId:'4294967295'},{accountId:'76561197960265728'},
  {accountId:'001'},{name:' '},{name:'a\nb'},{name:'\u200b'},{localPlayerId:'9'}])
  expect(()=>playerIdDirectory({...file,players:[...file.players,{...file.players[0],...patch}]},now)).toThrow();
});
