import {expect,it} from 'vitest';
import {PandaScoreClient} from '@dota/ingestion';
import {isClosedQualifier,leagueCandidates} from '../src/modules/upcoming/qualifier-suggestions.js';

const stage={id:'777',videogame:{slug:'dota-2' as const},league:{name:'Example Slam'},serie:{season:'9',full_name:'China Closed Qualifier season 9 2026'},
  name:'Playoffs',begin_at:null,end_at:null};
const catalog=['Example Slam IX China Qualifier','Example Slam IX China Qualifier','Example Slam IX','Example Slam X China Qualifier',
  'Example Slam IX Europe Qualifier','Example Slam IX China Open Qualifier','Example Slam IX Qualifiers']
  .map((name,i)=>({name,leagueid:String(100+i)}));

it('keeps duplicate names and regional/shared candidates distinct and rejects other editions and stages',()=>{
  expect(leagueCandidates(stage,catalog).map(c=>c.id).sort()).toEqual(['100','101','106']);
  for(const full_name of ['Season 9 2026','China Open Qualifier season 9 2026']){
    const other={...stage,serie:{season:'9',full_name}};
    expect(isClosedQualifier(other)).toBe(false);expect(leagueCandidates(other,catalog)).toEqual([]);
  }
  expect(leagueCandidates({...stage,serie:{...stage.serie,season:null}},catalog)).toEqual([]);
});
it('validates provider stage identity, game and timezone and preserves unknown dates',async()=>{
  const read=(data:unknown)=>new PandaScoreClient({apiToken:'synthetic'},{fetch:async()=>Response.json(data)}).getTournamentStage('777');
  expect((await read({...stage,begin_at:'2026-10-13T07:00:05+03:00'})).data).toMatchObject({begin_at:'2026-10-13T04:00:05.000Z',end_at:null});
  await expect(read({...stage,id:778})).rejects.toMatchObject({code:'source_id_mismatch'});
  await expect(read({...stage,videogame:{slug:'other'}})).rejects.toMatchObject({code:'source_schema_invalid'});
});
