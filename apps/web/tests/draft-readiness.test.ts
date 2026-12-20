import {describe,expect,it} from 'vitest';
import {draftPreparationSteps,type DraftPreparation} from '../src/draft-readiness';
const full=()=>({assignments:Array.from({length:10},(_,i)=>({teamSlot:i<5?'A' as const:'B' as const,rolePos:i%5+1,heroId:i+1})),bans:[]});
const input=():DraftPreparation=>({teamsSelected:true,playerCount:10,mapReady:true,mapMode:true,title:'Synthetic card',
 draft:full(),dirty:false,saved:true,assessment:null,reasons:[],readingEvidence:false,evidenceReadFailed:false});
describe('Draft Lab preparation steps',()=>{
 it('distinguishes partial picks, changed inputs and saved evidence without presenting release readiness',()=>{
  const i=input();i.draft.assignments=i.draft.assignments.slice(0,7);i.dirty=true;i.reasons=['INSUFFICIENT_PLAYER_HISTORY'];
  const steps=draftPreparationSteps(i);
  expect(steps.map(s=>s.key)).toEqual(['heroes','save']);
  expect(steps[0]).toMatchObject({kind:'input',text:'Назначьте ещё 3 героев, по одному каждому игроку.',action:'heroes'});
  expect(draftPreparationSteps(input()).map(s=>s.key)).toEqual(['assessment']);
 });
 it('does not send the user to a hidden editor while lineups or the appointment are incomplete',()=>{
  const i=input();i.teamsSelected=false;i.playerCount=0;i.mapReady=false;i.draft.assignments=[];
  const steps=draftPreparationSteps(i);
  expect(steps.map(s=>s.key)).toContain('appointment');
  expect(steps.find(s=>s.key==='heroes')?.action).toBeUndefined();
  expect(steps.some(s=>s.key==='save')).toBe(false);
  expect(steps.find(s=>s.key==='players')?.action).toBe('lineups');
 });
 it('separates a source prohibition from nullable metadata without blocking warning-only saves',()=>{
  const i=input();
  // Only the fields used by the pure presentation function. Not production source data.
  i.assessment={status:'unknown',mapTime:null,patch:{value:null},leagueId:null} as DraftPreparation['assessment'];
  expect(draftPreparationSteps(i)).toEqual([expect.objectContaining({key:'eligibility',kind:'source',text:expect.stringContaining('Сохранение с предупреждением разрешено')})]);
  i.assessment={...i.assessment,status:'blocked'} as DraftPreparation['assessment'];
  expect(draftPreparationSteps(i)).toEqual([expect.objectContaining({key:'restriction',kind:'input',action:'heroes'})]);
 });
 it('deduplicates history/window problems and never interprets an unavailable history as zero experience',()=>{
  const i=input();i.reasons=['DRAFT_CAPTURE_HISTORY_LIMIT','LOCAL_HISTORY_UNAVAILABLE','PLAYER_PRO_HISTORY_MISSING',
   'HISTORY_WINDOW_START_TRUNCATED','HISTORY_WINDOW_END_TRUNCATED'];
  const steps=draftPreparationSteps(i);
  expect(steps.filter(s=>s.key==='history-limit')).toHaveLength(1);
  expect(steps.filter(s=>s.key==='window')).toHaveLength(1);
  expect(steps.some(s=>s.key==='history')).toBe(false);
 });
 it('retains the independent history check when the raw capture was unavailable',()=>{
  const i=input();i.reasons=['DRAFT_CAPTURE_HISTORY_LIMIT','PLAYER_PRO_HISTORY_MISSING','INSUFFICIENT_PLAYER_HISTORY'];
  expect(draftPreparationSteps(i).filter(s=>s.key==='history')).toHaveLength(1);
  i.reasons=['LOCAL_HISTORY_UNAVAILABLE','LOCAL_PRO_HISTORY_MISSING'];
  expect(draftPreparationSteps(i).filter(s=>s.key==='history')).toHaveLength(1);
 });
 it('does not present a missing snapshot or pending result as completed preparation',()=>{
  const i=input();i.captureMissing=true;i.shadowPending=true;
  expect(draftPreparationSteps(i)).toEqual(expect.arrayContaining([
   expect.objectContaining({key:'capture-missing',action:'save'}),
   expect.objectContaining({key:'research-pending',action:'research'}),
  ]));
  i.dirty=true;
  expect(draftPreparationSteps(i).some(s=>['capture-missing','research-pending'].includes(s.key))).toBe(false);
 });
 it('a missing candidate is a server problem and is not repaired by editing the draft',()=>{
  const i=input();i.reasons=['SHADOW_CANDIDATE_UNAVAILABLE','SHADOW_CANDIDATE_UNAVAILABLE','INSUFFICIENT_PLAYER_HISTORY'];
  expect(draftPreparationSteps(i).filter(s=>s.key==='candidate')).toEqual([
   expect.objectContaining({kind:'service',text:expect.stringContaining('Для новой попытки проверьте файл на сервере')}),
  ]);
  expect(draftPreparationSteps(i).find(s=>s.key==='candidate')?.action).toBeUndefined();
  expect(draftPreparationSteps(i).find(s=>s.key==='history')?.kind).toBe('source');
 });
 it('handles unknown reasons and read failures safely and hides historical causes during a refresh',()=>{
  const i=input();i.reasons=['unknown-private-code','another-private-code'];i.evidenceReadFailed=true;
  const steps=draftPreparationSteps(i);
  expect(steps.filter(s=>s.key==='other')).toHaveLength(1);
  expect(steps.some(s=>s.key==='read-failed')).toBe(true);
  expect(JSON.stringify(steps)).not.toContain('private-code');
  i.readingEvidence=true;
  expect(draftPreparationSteps(i).some(s=>['other','read-failed'].includes(s.key))).toBe(false);
 });
 it('detects pick/ban duplication and does not treat an occupied role twice as a full draft',()=>{
  const i=input();i.draft.assignments[9]={...i.draft.assignments[0]!};
  expect(draftPreparationSteps(i).find(s=>s.key==='duplicates')?.action).toBe('heroes');
  expect(draftPreparationSteps(i).some(s=>s.key==='assessment')).toBe(false);
 });
});
