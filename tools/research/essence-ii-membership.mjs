// Capture edition identity and membership without emitting placements, scores or winner fields.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const panda = 'https://api.pandascore.co';
async function read(url, project) {
  const headers = {};
  if (url.origin === panda) {
    assert(process.env.PANDASCORE_API_TOKEN,'PandaScore token required');
    headers.Authorization = 'Bearer ' + process.env.PANDASCORE_API_TOKEN;
  }
  const response = await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(30000)});
  assert.equal(response.status,200,'HTTP '+response.status+' '+url.hostname);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert(bytes.length < 12000000);
  const data = JSON.parse(bytes);
  if (url.origin===panda) {
    assert(Array.isArray(data) && data.length<100 && response.headers.has('x-total'));
    assert.equal(data.length,Number(response.headers.get('x-total')));
  }
  return { url:url.href,fetchedAt:new Date().toISOString(),payloadSha256:sha(bytes),data:project(data) };
}
function endpoint(path,query) {
  const url = new URL(path,panda);
  url.search = new URLSearchParams({...query,per_page:'100',page:'1'});
  return url;
}
const configs={
  '18375':['ewc-2025','2025-07-06T00:00:00Z,2025-07-10T00:00:00Z',/esports.world.cup/i],
  '18324':['ti-2025','2025-09-01T00:00:00Z,2025-09-05T00:00:00Z',/the-international/i],
  '18920':['wallachia-s6','2025-11-13T00:00:00Z,2025-11-16T00:00:00Z',/wallachia/i],
  '20009':['essence-ii','2026-07-20T00:00:00Z,2026-08-06T00:00:00Z',/1win.*essence/i],
  '17419':['slam-iv','2025-10-12T00:00:00Z,2025-10-15T00:00:00Z',/blast.*slam/i],
  '17420':['slam-v','2025-11-23T00:00:00Z,2025-11-26T00:00:00Z',/blast.*slam/i]
};
const league=process.argv[2]??'20009';
assert(Object.hasOwn(configs,league) && process.argv.length<=3);
const [file,period,name]=configs[league];
const catalog = await read(endpoint('/dota2/series',{'range[begin_at]':period}),
  data => data.filter(s=>name.test([s.slug,s.league?.name,s.full_name].join(' ')))
    .map(s=>({id:String(s.id),slug:s.slug,from:s.begin_at,until:s.end_at})));
assert.equal(catalog.data.length,1,'edition must be unique');
const edition = catalog.data[0];
const fixtures = await read(endpoint('/dota2/matches/past',{'filter[serie_id]':edition.id}),data=>data.map(m=>{
  assert.equal(String(m.serie_id),edition.id);
  return {id:String(m.id),stageId:String(m.tournament_id),stage:m.tournament.name,tier:m.tournament.tier,
    bestOf:m.number_of_games,start:m.begin_at,status:m.status,forfeit:m.forfeit??null,
    clubs:m.opponents.map(p=>p.opponent.name),firstStart:m.games.find(g=>g.position===1)?.begin_at??null};
}));
const valveUrl = new URL('https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id='+league+'&delay_seconds=0');
const valve = await read(valveUrl,body=>{
  assert.equal(String(body.info.league_id),league);
  const nodes=[];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if ('node_type' in node && 'node_id' in node) {
      if (node.node_type===2 && node.has_started && node.is_completed)
        nodes.push({id:String(node.node_id),series:String(node.series_id),maps:(node.matches??[]).map(m=>String(m.match_id))});
      return;
    }
    for (const child of Object.values(node)) visit(child);
  }
  visit(body.node_groups);
  return {name:body.info.name,nodes,series:body.series_infos.filter(s=>s.series_type===1)
    .map(s=>({id:String(s.series_id),maps:s.match_ids.map(String)}))};
});
const explorer = new URL('https://api.opendota.com/api/explorer');
explorer.searchParams.set('sql',`SELECT m.series_id::text, m.match_id::text, m.series_type, m.start_time,
 m.radiant_team_id::text, m.dire_team_id::text, coalesce(nullif(m.radiant_team_name,''),r.name) AS radiant,
 coalesce(nullif(m.dire_team_name,''),d.name) AS dire FROM matches m
 LEFT JOIN teams r ON r.team_id=m.radiant_team_id LEFT JOIN teams d ON d.team_id=m.dire_team_id
 WHERE m.leagueid=${league} ORDER BY m.start_time,m.match_id LIMIT 501`);
const maps = await read(explorer,body=>{
  assert.equal(body.err,null); assert(body.rows.length>0 && body.rows.length<501);
  for(const r of body.rows)assert.deepEqual(Object.keys(r).sort(),['dire','dire_team_id','match_id','radiant','radiant_team_id','series_id','series_type','start_time']);
  return body.rows;
});
await writeFile('docs/evidence/s3-09-'+file+'-membership.json.gz',gzipSync(JSON.stringify({catalog,fixtures,valve,maps})),{flag:'wx'});
console.log(edition.id,'fixture count',fixtures.data.length,'Valve nodes',valve.data.nodes.length,'OpenDota maps',maps.data.length);
