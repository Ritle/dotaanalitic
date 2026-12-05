import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {forecastMetrics} from '../../packages/analytics/dist/forecast-metrics.js';
import {pinned} from './research-inputs.mjs';
import {practiceAtStart} from './bo3-patch-practice.mjs';
import {wallachiaMaps} from './bo3-patch-practice-wallachia.mjs';

const [root,mode] = process.argv.slice(2);
assert(['write','verify'].includes(mode));
const news = await pinned(join(root,'steam-wallachia5-patch-news.json'),
  '4d7be1efa65f878cd3452b70d3b1b637fa21fd67e7cc2d3ec35e5ce95364c92c');
const post = news.appnews.newsitems.find(n => n.gid === '1802893906902262');
assert.equal(post.title, '7.39c Gameplay Patch');
assert.equal(post.appid, 570);
const panel = await pinned('docs/evidence/s3-09-bo3-patch-practice.json',
  'bff8faf08b5d8223227e982a8d83436bddd112f6076a1c7241768b8f79a78e94');
const maps = await wallachiaMaps(root);
assert(maps.every(m => m.end < post.date || m.start > post.date));
const cohorts = [
  {period:'before_announcement', history:maps.filter(m => m.end < post.date)},
  {period:'after_announcement', history:maps.filter(m => m.start > post.date)},
];
const rows = panel.rows.filter(row => row.league === '18358').map(row => {
  const first = maps.find(m => m.id === row.firstMap);
  const cohort = cohorts.find(c => c.history.some(m => m.id === first.id));
  assert(maps.filter(m => m.series === row.series).every(m => cohort.history.includes(m)));
  const teams = [row.teamA,row.teamB].map(team => team.map(p => p.accountId));
  const [teamA,teamB] = practiceAtStart(first,cohort.history,teams);
  return {series:row.series, firstMap:first.id, cutoffUtc:row.cutoffUtc, period:cohort.period, teamA, teamB,
    minimum:Math.min(...[...teamA,...teamB].map(p => p.maps)), probability:row.probability, teamAWon:row.teamAWon};
});
const summary = cohorts.map(({period,history}) => {
  const series = rows.filter(r => r.period === period);
  const summarize = observations => {
    const {n,correct,ties,brier,logLoss} = forecastMetrics(observations);
    return {n,correct,ties,brier,logLoss};
  };
  return {period, maps:history.length, total:summarize(series), zero:summarize(series.filter(r => r.minimum === 0)),
    oneToFour:summarize(series.filter(r => r.minimum >= 1 && r.minimum < 5)), fivePlus:summarize(series.filter(r => r.minimum >= 5))};
});
const result = {scope:'within_tournament_publication_time_sensitivity', edition:'18358', exactMapSubversionVerified:false,
  steamAnnouncement:post.gid, publishedUtc:new Date(post.date*1000).toISOString(),
  historyRule:'observed earlier completed maps in the same publication period', summary, rows};
const bytes = JSON.stringify(result,null,2)+'\n';
const file = 'docs/evidence/s3-09-bo3-wallachia-publication-practice.json';
if (mode === 'verify') assert.equal(await readFile(file,'utf8'), bytes);
else await writeFile(file,bytes,{flag:'wx'});
console.log(JSON.stringify(summary));
