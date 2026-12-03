import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase,PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {PandaScoreClient,DurablePandaScoreBudget} from '../../packages/ingestion/dist/index.js';
import {sha} from './exposure-ledger-core.mjs';

export function projectClock(match, fetchedAt) {
  const first = match.games.filter(game => game.position === 1);
  assert(match.tournament_id === 22545 && match.serie_id === 11243 && match.number_of_games === 3);
  const teams = match.opponents.map(team => String(team.opponent.id));
  assert(teams.length === 2 && new Set(teams).size === 2 && first.length <= 1);
  const game = first[0];
  if (game) assert.equal(game.match_id,match.id);
  const firstMapAt = !match.forfeit && game && !game.forfeit && ['running','finished'].includes(game.status)
    ? game.begin_at ?? null : null;
  if (firstMapAt !== null) assert(Date.parse(firstMapAt) <= Date.parse(fetchedAt),'invalid first-map clock');
  return {id:String(match.id),teams,scheduledAt:match.scheduled_at,status:match.status,
    gameId:game?String(game.id):null,gameStatus:game?.status??null,firstMapAt};
}

async function capture(output) {
  const db = createDatabase(process.env.DATABASE_URL);
  try {
    let receipt;
    const client = new PandaScoreClient({apiToken:process.env.PANDASCORE_API_TOKEN,maxRequests:1},{
      budget:new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db)),
      fetch:async (url,init) => {
        const response = await fetch(url,init);
        if (!response.ok) return response;
        const bytes = Buffer.from(await response.clone().arrayBuffer());
        assert(bytes.length < 4*1024*1024);
        const path = url.pathname+url.search;
        assert.equal(path,'/tournaments/22545/matches?sort=id&per_page=100&page=1');
        const fetchedAt = new Date().toISOString();
        const matches = JSON.parse(bytes.toString('utf8'));
        const rows = matches.filter(m => m.id >= 1847876 && m.id <= 1847887).map(m => projectClock(m,fetchedAt));
        assert.equal(rows.length,12);
        assert.equal(new Set(rows.map(r=>r.id)).size,12);
        receipt = {format:'dl30-round2-starts-v1',path,fetchedAt,sourceSha256:sha(bytes),rows};
        return response;
      }
    });
    await client.getQualifierMeetings('22545');
    assert(receipt);
    await writeFile(output,JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});
    console.log(receipt.fetchedAt,receipt.rows.filter(r=>r.firstMapAt).length,'first-map clocks');
  } finally {
    await db.destroy();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert(process.argv.length===3,'expected new clock receipt path');
  await capture(process.argv[2]);
}
