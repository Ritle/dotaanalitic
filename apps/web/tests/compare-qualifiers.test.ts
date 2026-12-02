import {renderToString} from 'vue/server-renderer';
import {h} from 'vue';
import {expect,it} from 'vitest';
import CompareQualifierMaps from '../src/components/CompareQualifierMaps.vue';

it('shows outcomes and groups the observed roster overlap, including unavailable evidence',async()=>{
  const map={stage:'Synthetic qualifier',stageUrl:'https://example.test/bracket',source:'OpenDota + STRATZ' as const,
    revision:'0'.repeat(64),startedAt:'2026-01-01T01:00:00.000Z',fetchedAt:'2026-01-02T00:00:00.000Z'};
  const maps=[{...map,matchId:'1',won:true,matchingPlayers:4},{...map,matchId:'2',won:false,matchingPlayers:4},
    {...map,matchId:'3',won:false,matchingPlayers:null}];
  const html=await renderToString(h(CompareQualifierMaps,{maps}));
  expect(html).toContain('Карт 3 · побед 1 · поражений 2');
  expect(html).toContain('Совпало игроков 4/5 · карт 2');
  expect(html).toContain('Совпадение состава неизвестно · карт 1');
  expect(html).toContain('https://www.opendota.com/matches/2');
});
