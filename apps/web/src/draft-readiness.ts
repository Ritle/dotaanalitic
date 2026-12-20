import type {DraftAssessment,DraftInput} from '@dota/contracts';
export type DraftStepAction='settings'|'heroes'|'check'|'save'|'details'|'research'|'lineups'|'meeting';
export type DraftStep={key:string;kind:'input'|'source'|'service';text:string;action?:DraftStepAction};
export type DraftPreparation={
 teamsSelected:boolean;playerCount:number;mapReady:boolean;mapMode:boolean;
 title:string;draft:DraftInput;dirty:boolean;saved:boolean;
 assessment:DraftAssessment|null|undefined;
 reasons:readonly string[];readingEvidence:boolean;evidenceReadFailed:boolean;
 captureMissing?:boolean;shadowPending?:boolean;
};
export function draftPreparationSteps(input:DraftPreparation):DraftStep[]{
 const steps=new Map<string,DraftStep>();
 const add=(key:string,kind:DraftStep['kind'],text:string,action?:DraftStepAction)=>steps.set(key,{key,kind,text,...(action?{action}:{})});
 const formAction=input.mapMode?'lineups':'settings';
 if(!input.teamsSelected)add('teams','input','Выберите две разные команды.',formAction);
 if(input.playerCount!==10)add('players','input','Выберите по пять разных игроков у каждой команды.',formAction);
 if(!input.mapReady)add('appointment','input','Подтверждённые пятёрки ещё не загружены для этой карты. Вернитесь к встрече и подготовьте составы.','meeting');
 if(!input.title.trim())add('title','input','Укажите название карты в параметрах.','settings');
 const picks=input.draft.assignments,all=[...picks,...input.draft.bans];
 const duplicates=new Set(all.map(h=>h.heroId)).size!==all.length;
 const slots=new Set(picks.map(h=>h.teamSlot+h.rolePos));
 const full=picks.length===10&&slots.size===10&&!duplicates;
 if(duplicates||slots.size!==picks.length)add('duplicates','input','Герой или позиция назначены повторно. Исправьте пики и баны.','heroes');
 if(picks.length<10)add('heroes','input','Назначьте ещё '+(10-picks.length)+' героев, по одному каждому игроку.',
  input.teamsSelected&&input.playerCount===10&&input.mapReady?'heroes':undefined);
 if(input.assessment?.status==='blocked')add('restriction','input','Для пика или бана есть подтверждённый запрет. Замените героя и повторите проверку.','heroes');
 if(full&&!input.assessment)add('assessment','source','Доступность выбранных героев ещё не проверена.','check');
 if(input.assessment?.status==='unknown'){
  const missing=[input.assessment.mapTime===null?'начало карты':null,input.assessment.patch.value===null?'патч':null,
   input.assessment.leagueId===null?'лига':null].filter(Boolean);
  add('eligibility','source',missing.length?'Источниками не подтверждены '+missing.join(', ')+'. Сохранение с предупреждением разрешено.':
   'Для части героев доступность не подтверждена источниками. Сохранение с предупреждением разрешено.','check');
 }
 if((input.dirty||!input.saved)&&input.teamsSelected&&input.playerCount===10&&input.mapReady)
  add('save','input',input.saved?'Есть правки. Сохраните новую редакцию карты.':'Сохраните подготовленную карту.','save');
 // Saved observations belong only to the unchanged saved revision.
 if(input.dirty||!input.saved||input.readingEvidence)return [...steps.values()];
 if(input.captureMissing)add('capture-missing','source','Для этой редакции ещё нет сохранённого снимка. Сохраните новую редакцию полного драфта.','save');
 if(input.shadowPending)add('research-pending','service','Запись исследовательского расчёта ещё не завершена. Продолжите сохранение в подробностях.','research');
 const codes=new Set(input.reasons);
 const historyUnavailable=codes.has('DRAFT_CAPTURE_HISTORY_LIMIT')||codes.has('LOCAL_HISTORY_UNAVAILABLE')||codes.has('HISTORY_PROJECTION_UNAVAILABLE');
 for(const code of codes){
  if(code==='TEN_DISTINCT_HEROES_REQUIRED'){
   add('saved-heroes','input','В снимке не подтверждены десять разных героев. Проверьте пики и сохраните новую редакцию.','heroes');
  }else if(code==='TEN_VERIFIED_PLAYERS_AND_DISTINCT_HEROES_REQUIRED'){
   add('accounts','input','В снимке не подтверждены десять разных аккаунтов и героев. Проверьте пятёрки и сохраните новую редакцию.','lineups');
  }else if(['PLAYER_ACCOUNT_UNRESOLVED','TEN_DISTINCT_ACCOUNTS_REQUIRED','SELECTION_IDENTITY_NOT_AS_OBSERVED'].includes(code)){
   add('accounts','input','Проверьте Steam-аккаунты пятёрок и сохраните новую редакцию карты.','lineups');
  }else if(['PLAYER_PRO_HISTORY_MISSING','LOCAL_PRO_HISTORY_MISSING','INSUFFICIENT_PLAYER_HISTORY'].includes(code)){
   // Only the raw capture warning is inconclusive when that raw history is unavailable.
   // A separate history/shadow assessment remains meaningful.
   if(!historyUnavailable||code!=='PLAYER_PRO_HISTORY_MISSING')
    add('history','source','Для части игроков не хватает подтверждённой профессиональной истории. Обновите историю команд, затем сохраните новую редакцию.','lineups');
  }else if(['DRAFT_CAPTURE_HISTORY_LIMIT','LOCAL_HISTORY_UNAVAILABLE','HISTORY_PROJECTION_UNAVAILABLE'].includes(code)){
   add('history-limit','service','Снимок истории недоступен или превышает серверный лимит. Это не означает, что у игроков нет игр. Проверьте подробности снимка.','details');
  }else if(['DRAFT_TARGET_MISMATCH','DRAFT_MAP_REFERENCE_MISSING'].includes(code)){
   add('reference','input','Не подтверждена связь снимка со встречей и номером карты. Подготовьте карту из выбранной встречи.','meeting');
  }else if(code==='SHADOW_CANDIDATE_UNAVAILABLE'){
   add('candidate','service','При сохранении драфта серверу была недоступна проверенная копия исследовательской модели. Для новой попытки проверьте файл на сервере.');
  }else if(code==='PRE_CUTOFF_HISTORY_OBSERVATION_MISSING'){
   add('observation','source','Для сохранённой редакции нет проверки истории на её срез. Проверьте подробности снимка.','details');
  }else if(code==='HISTORY_WINDOW_START_TRUNCATED'||code==='HISTORY_WINDOW_END_TRUNCATED'){
   add('window','source','История практики на героях не покрывает все 90 дней до среза. Проверьте полноту истории команд.','lineups');
  }else if(code==='OUTCOME_SOURCE_UNAVAILABLE'||code==='TEAM_SIDES_UNKNOWN'){
   add('outcomes','source','Часть прошлых карт не прошла проверку исходов или сторон. Обновите историю команд и сохраните новую редакцию.','lineups');
  }else add('other','source','Часть сохранённых данных не прошла проверку. Откройте подробности снимка.','details');
 }
 if(input.evidenceReadFailed)add('read-failed','service','Не удалось прочитать одну из сохранённых проверок. Повторите чтение в подробностях.','details');
 return [...steps.values()];
}
