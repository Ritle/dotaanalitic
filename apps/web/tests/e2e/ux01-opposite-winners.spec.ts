import { expect, test } from '@playwright/test';
import { journalViewFixture } from '../../../../tests/helpers/journal-view';
import { assessPandaResult } from '../../../api/dist/modules/scenarios/journal-result-contract.js';
import { linkSeriesResult } from '../../../../tools/research/dl30-feed-results.mjs';
import { applyValveEvidence, selectValveEvidence } from '../../../../tools/research/dl30-valve-results.mjs';
import { summarizeBO3 } from '../../../../tools/research/dl30-results-summary.mjs';

test('a map-one loss and series win produce different journal verdicts', async ({page}) => {
  const account = journalViewFixture();
  const day = '2026-12-02T';
  const instant = (hours: string) => day + hours + 'Z';
  const start = instant('10:00:00.000');
  const end = instant('12:40:00');
  const fetchedAt = instant('13:00:00');
  const issuedAt = instant('09:00:00');
  const teamA = '1647', teamB = '1654';
  const labelA = 'Synthetic Alpha', labelB = 'Synthetic Beta';
  const score = {meetingId:'1', teamA, teamB, status:'scored', researchTeamAWinProbability:.7};
  const match = {
    id:1, name:'Synthetic BO3', status:'finished', videogame:{slug:'dota-2'},
    number_of_games:3, match_type:'best_of', tournament_id:22545, serie_id:11243,
    begin_at:start, end_at:end, forfeit:false, draw:false, game_advantage:null,
    winner_id:Number(teamA), winner_type:'Team',
    opponents:[{type:'Team',opponent:{id:Number(teamA),name:labelA}},
               {type:'Team',opponent:{id:Number(teamB),name:labelB}}],
    results:[{team_id:Number(teamA),score:2},{team_id:Number(teamB),score:1}],
    games:[teamB,teamA,teamA].map((winner, i) => ({
      id:11+i, match_id:1, position:i+1, length:2400, status:'finished', finished:true, forfeit:false,
      begin_at:instant(`${10+i}:00:00.000`), end_at:instant(`${10+i}:40:00.000`),
      winner:{id:Number(winner),type:'Team'},
    })),
  };
  const mapVerdict = assessPandaResult(match,
    {providerMatchId:'1',teamA,teamB,probability:.7,issuedAt,createdAt:issuedAt,cutoffAt:issuedAt},
    {fetchedAt,payloadSha256:'c'.repeat(64)});
  expect(mapVerdict).toMatchObject({actualWinner:'B',correct:false,providerGameId:'11'});

  const target = {score,witness:issuedAt,deadline:start};
  const valveTeams = ['2163','2586976'];
  const node = {
    seriesId:'9',complete:true,teams:valveTeams,start,
    matches:['2586976','2163','2163'].map((winner,i) => ({id:String(51+i),winner,duration:2400})),
    details:[{id:'51',teams:valveTeams,start,duration:2400,fetchedAt}],
  };
  const proof = selectValveEvidence({graph:{fetchedAt},nodes:[node]},[match],score);
  const decided = applyValveEvidence(linkSeriesResult(target,match,fetchedAt),target,match,proof);
  expect(decided).toMatchObject({valveState:'corroborated',winnerTeamId:teamA,correct:true,scoreA:2,scoreB:1});
  const candidateId = 'synthetic-ux01';
  const specSha256 = 'a'.repeat(64);
  const summary = summarizeBO3([{
    ...decided,candidateId,specSha256,sourceFetchedAt:fetchedAt,recordedAt:fetchedAt,
    scoreStatus:score.status,meetingId:score.meetingId,teamA,teamB,
    names:{[teamA]:labelA,[teamB]:labelB},teamAProbability:.7,lineups:{status:'matched'},
  }],candidateId,specSha256);
  expect(summary.total).toMatchObject({evaluated:1,correct:1});

  await page.route('**/health',r => r.fulfill({json:{status:'ok'}}));
  await page.route('**/api/v1/**',r => {
    const path = new URL(r.request().url()).pathname;
    if(path.endsWith('/auth/me')) return r.fulfill({json:{owner:{id:account.requestId,login:'synthetic-ux01'},
      expiresAt:'2099-01-01T00:00:00.000Z',csrfToken:'synthetic'}});
    if(path.endsWith('/auth/access')) return r.fulfill({json:{role:'owner',canManageLineups:true}});
    if(path.endsWith('/research-bo3')) return r.fulfill({json:{status:'available',summary}});
    if(path.endsWith('/current')) return r.fulfill({json:{readAt:fetchedAt,items:[],nextCursor:null}});
    if(path.endsWith('/series')) return r.fulfill({json:{items:[],nextCursor:null}});
    return r.fulfill({json:{items:[],nextBeforeRevision:null}});
  });
  await page.goto('/forecast-journal');
  const row = page.getByRole('region',{name:'Результаты исследования BO3'}).getByRole('row').filter({hasText:labelA});
  await expect(row.getByRole('cell',{name:'Верно',exact:true})).toBeVisible();
  await expect(row).toContainText('2:1');
  await expect(row).toContainText('Победитель '+labelA);
});
