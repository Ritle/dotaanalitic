import assert from 'node:assert/strict';
import test from 'node:test';
import {candidates, catalogStatus, scheduleMessage} from '../../tools/research/check-dl31-catalogs.mjs';

const main = {name:'DreamLeague Season 31',league_id:123};
const edition = {id:456,league_id:4125,league:{id:4125},videogame:{slug:'dota-2'},
  season:'31',year:2027,slug:'dreamleague-31-2027',name:null};
const page = {number:'1',size:'100',total:'1',hasNext:false};

test('a qualifier, last season and conflicting native identifiers cannot confirm a main event', () => {
  const infos = [main,{...main,name:'DreamLeague Season 31 Qualifiers',league_id:124},
    {...main,name:'DreamLeague Season 30',league_id:125}];
  assert.deepEqual(candidates('valve',{infos}),['123']);
  assert.throws(() => candidates('valve',{infos:[]}),/invalid_league_catalog/);
  assert.throws(() => candidates('opendota',[{}]),/invalid_league_catalog/);
  assert.throws(() => candidates('valve',{infos:[...infos,{...main,name:'Another event'}]}),/duplicate_league_id/);
  assert.throws(() => candidates('valve',{infos:[{...main,league_id:2**58}]}),/invalid_catalog_id/);
});

test('edition discovery requires a complete page and the correct season, edition and game', () => {
  assert.deepEqual(candidates('editions',[edition],page),['456']);
  assert.throws(() => candidates('editions',[{...edition,season:'30'}],page),/unexpected_season_page/);
  for (const change of [{year:2026},{slug:'dreamleague-31-2027-qualifier'},{name:'Open Qualifier'},
    {videogame:{slug:'cs-go'}}]) assert.deepEqual(candidates('editions',[{...edition,...change}],page),[]);
  assert.throws(() => candidates('editions',[edition],{...page,hasNext:true}),/incomplete_page/);
});

test('missing, conflicting, failed and complete catalogs have distinct statuses', () => {
  const sources = {valve:{ids:['123']},opendota:{ids:['123']},editions:{ids:['456']}};
  assert.match(catalogStatus(sources),/Найдены кандидаты/);
  assert.match(catalogStatus({...sources,opendota:{ids:['321']}}),/неоднозначных/);
  assert.match(catalogStatus({...sources,opendota:{ids:['321']},editions:{ids:[]}}),/неоднозначных/);
  assert.match(catalogStatus({...sources,editions:{ids:[]}}),/Ожидаем/);
  assert.match(catalogStatus({...sources,editions:{error:'http_429'}}),/неполна/);
});
test('reports pending teams and conflicting slots separately from an exact schedule match', () => {
  assert.match(scheduleMessage('schedule_fixtures_match'), /Все слоты сопоставлены/);
  assert.match(scheduleMessage('schedule_fixtures_pending'), /предварительное/);
  assert.match(scheduleMessage('schedule_fixtures_disagree'), /слоты требуют сверки/);
  assert.match(scheduleMessage('schedule_counts_match'), /нужна сверка отдельных слотов/);
});
