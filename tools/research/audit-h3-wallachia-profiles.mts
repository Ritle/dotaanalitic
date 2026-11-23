import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {buildDraftHeroCatalogue, createDraftHeroProfileBuilder} from './draft-hero-profiles.mts';

const base = '.tools/h3-sept-pilot-';
const evidence = 'docs/evidence/';
const inputs: Record<string, string> = {};
function bytes(path: string, expected: string) {
  const body = readFileSync(path);
  inputs[path] = createHash('sha256').update(body).digest('hex');
  assert.equal(inputs[path], expected, path);
  return body;
}
const json = (path: string, sha: string) => JSON.parse(bytes(path, sha).toString('utf8'));
const corpus = json(evidence + 's3-04-h3-development-coverage.json','3e99815196c5af863180ec0a76cb29295793716ae63fcbdd8aedc5e4aae0a6a5');
const frozen = (path: string) => json(path, corpus.inputs[path]);
function index<T extends {matchId: string}>(rows: T[]) {
  const result = new Map(rows.map(row => [row.matchId,row]));
  assert.equal(result.size,rows.length);
  return result;
}
type Target = {matchId:string; startedAt:string; pairedEligible:boolean; nominalWindow:string; seriesKey:string};
type MapInfo = {matchId:string; leagueId:string; providerPatchId:number; canonicalPatchId:string|null; sourceFetchedAt:string};
type Draft = {matchId:string; players:{hero_id:number; player_slot:number}[]};
const inventory = index<MapInfo>(frozen('.tools/s304-final.json').maps);
const picks = index<Draft>(frozen('.tools/s304-dataset-capture-final.json').heroes);
const targets: Target[] = frozen('.tools/s304-hero-dataset-r1/dataset.json').rows;
const ledger = index<{matchId:string; leagueId:string; eventKey:string; providerSeriesId:string}>(
  json(evidence+'s3-01-v1-historical-discovery.json','c410f59bc54d413e474cff8b0af267a94ab1c1452d5ce092ede5fcd84cec9628').ledger);
const commits: {sha:string; commit:{committer:{date:string}}}[] =
  json(base+'refs.json','28ce0fd8083e37b72a007c669d2ed487f261648466e84173bbf31e71d1059f80');
const feed = json(base+'valve.json','82500517a50bef152dcc01bc42b6d517f19b6bf8f7e0d6c562a1a82ad8342939');
assert.equal(feed.success,true);
const publications: {patch_number:string; patch_timestamp:number}[] = feed.patches;
assert(publications.every((p,i) => !i || p.patch_timestamp > publications[i-1]!.patch_timestamp));

const sources = [
  {revision:'37eff36be952e536d0c370712fa6be8ccc287ccd',sha256:'7aad66fa9196ce684edd0c43cf0f62413eb00f84a4eb15febc5c97a110ed7a88',observedAt:'2026-11-23T17:33:54.385Z'},
  {revision:'bf193a550f778dec35debf4d71d05a86bebcc418',sha256:'520a3ae33260593f54d5d749a92022d7d5af0ed60d8bebec8e81ff7eb12104ad',observedAt:'2026-11-23T17:33:54.314Z'},
].map(source => {
  const revisionPublishedAt = commits.find(row => row.sha === source.revision)!.commit.committer.date;
  const url = 'https://raw.githubusercontent.com/odota/dotaconstants/'+source.revision+'/build/heroes.json';
  const catalogue = buildDraftHeroCatalogue(json(base+source.revision+'.json',source.sha256),
    {...source, provider:'opendota-dotaconstants', url, revisionPublishedAt});
  return {catalogue, describe:createDraftHeroProfileBuilder(catalogue)};
});
const current = createDraftHeroProfileBuilder(frozen(evidence+'s3-04-hero-profile-catalogue-20261123.json'));
const clientPath = 'dota/scripts/npc/heroes/npc_dota_hero_ember_spirit.txt';
const clientRevision = '4f14a90a85b46cdfb37b9bbea6ff10b71725aa2e';
const [client] = json(base+'d2vpkr-ref.json','c194b5b16493fada7263c744e9896342aff882ce025562eb59a5c0555c9427fa');
assert.equal(client.sha,clientRevision);
const sample = bytes(base+'client-ember.txt','00c8e8281c82609ad774b05197c1ff354f11df953de1bc197dacd5fa91eea650').toString();
function field(name: string) {
  const matches = [...sample.matchAll(new RegExp('"'+name+'"\\s+"(\\d+)"','g'))];
  assert.equal(matches.length,1,name);
  return Number(matches[0]![1]);
}
const clientHero = {url:'https://raw.githubusercontent.com/dotabuff/d2vpkr/'+clientRevision+'/'+clientPath,
  revisionTime:client.commit.committer.date, version:client.commit.message.trim(), id:field('HeroID'),
  move_speed:field('MovementSpeed'), attack_range:field('AttackRange')};
const fields = ['meanAttackRange','meanMoveSpeed','control','initiation','burst','durability','escape','push'] as const;
const changed = Object.fromEntries(fields.map(field => [field,0])) as Record<typeof fields[number],number>;
const pilot = targets.filter(row => row.nominalWindow === 'development_test' && row.pairedEligible &&
  inventory.get(row.matchId)?.leagueId === '1973' && inventory.get(row.matchId)?.providerPatchId === 60);
// Coverage is zero if a necessary input is missing for every target. If either
// blocker clears in a new corpus, use the history builder to measure eligibility.
let targetsWithStrictInputs = 0;
let targetsWithCanonicalPatch = 0;
const maps = pilot.map(row => {
  const map = inventory.get(row.matchId)!, binding = ledger.get(row.matchId);
  assert(binding?.leagueId === '20279' && binding.eventKey === 'pgl-wallachia-season-9-2026-main');
  assert.equal(row.seriesKey,JSON.stringify(['opendota',binding.providerSeriesId]));
  const cutoff = Date.parse(row.startedAt);
  assert(Date.parse(clientHero.revisionTime) < cutoff);
  // Select a revision by the provider's commit clock for descriptive reconstruction only.
  const revision = commits.find(item => Date.parse(item.commit.committer.date) < cutoff)?.sha;
  const source = sources.find(item => item.catalogue.source.revision === revision);
  assert(source && map.canonicalPatchId === null && Date.parse(map.sourceFetchedAt) >= cutoff);
  const nextNote = publications.findIndex(note => note.patch_timestamp*1000 > cutoff);
  assert(nextNote > 0 && publications[nextNote-1]!.patch_number === '7.41f' && publications[nextNote]!.patch_number === '7.42');
  const sorted = picks.get(row.matchId)!.players.slice().sort((a,b) => a.player_slot-b.player_slot);
  assert.deepEqual(sorted.map(p => p.player_slot),[0,1,2,3,4,128,129,130,131,132]);
  const ids = sorted.map(p => p.hero_id);
  const draft = {teamA:ids.slice(0,5), teamB:ids.slice(5), cutoffAtUs:String(BigInt(cutoff)*1000n), canonicalPatchId:map.canonicalPatchId};
  const old = source.describe(draft), latest = current(draft);
  if (old.features !== null && map.canonicalPatchId !== null) targetsWithStrictInputs++;
  if (map.canonicalPatchId !== null) targetsWithCanonicalPatch++;
  assert.equal(old.features,null);
  assert.deepEqual(old.reasons,['CATALOGUE_NOT_AVAILABLE_BEFORE_CUTOFF','CATALOGUE_PATCH_UNVERIFIED']);
  assert(old.teamA.cataloguedHeroes === 5 && old.teamB.cataloguedHeroes === 5);
  for (const field of fields) {
    if (old.teamA[field] !== latest.teamA[field] || old.teamB[field] !== latest.teamB[field]) changed[field]++;
  }
  return {matchId:row.matchId, seriesId:binding.providerSeriesId, startedAt:row.startedAt, revision,
    radiant:fields.map(key => old.teamA[key]), dire:fields.map(key => old.teamB[key])};
});
assert.equal(maps.length,corpus.developmentSourcePilot.maps);
const wholeSeries = new Set(maps.map(row => row.seriesId));
const mapIds = new Set(maps.map(row => row.matchId));
type SeriesMember = {matchId:string; seriesProvider:string|null; sourceSeriesId:string|null};
const members: SeriesMember[] = frozen('.tools/s304-r2-metadata-r1.json');
for (const member of members) {
  if (member.seriesProvider === 'opendota' && member.sourceSeriesId && !mapIds.has(member.matchId)) wholeSeries.delete(member.sourceSeriesId);
}
const report = {format:'h3-wallachia-9-archive-pilot-v1', inputs, profileFields:fields,
  sources:sources.map(({catalogue}) => {
    const hero = catalogue.heroes.find(row => row.id === clientHero.id)!;
    const selected = maps.filter(row => row.revision === catalogue.source.revision);
    return {...catalogue.source, heroes:catalogue.heroes.length, sampleMoveSpeed:hero.move_speed,
      sampleAttackRange:hero.attack_range, maps:selected.length,
      mapsWithSampleHero:selected.filter(m => picks.get(m.matchId)!.players.some(p => p.hero_id === hero.id)).length};
  }),
  clientHero, valvePublications:['7.41f','7.42'].map(label => publications.find(note => note.patch_number === label)),
  coverage:{maps:maps.length, representedSeries:new Set(maps.map(m => m.seriesId)).size, wholeKnownSeries:wholeSeries.size,
    descriptiveProfiles:maps.length, strictH3:targetsWithStrictInputs,
    retrospectiveH3WithCanonicalPatch:targetsWithCanonicalPatch,
    historyMapsWithKnownFactTime:corpus.historyCandidatesWithKnownFactTime},
  mapsWhereEitherSideDiffersFromNovember:changed, independentTest:false, trainingPerformed:false, deployable:false, maps};
const path = evidence+'s3-04-h3-wallachia-archive-pilot.json';
if (process.argv[2] === '--verify') {
  assert.deepEqual(report,JSON.parse(readFileSync(path,'utf8')));
  console.log('Wallachia archive pilot verified');
} else if (process.argv[2] === '--write') {
  // Keep one map per line in the committed evidence.
  const {maps,...header} = report;
  writeFileSync(path,JSON.stringify(header,null,2).slice(0,-2)+',\n  "maps": [\n'+
    maps.map(row => '    '+JSON.stringify(row)).join(',\n')+'\n  ]\n}\n',{flag:'wx'});
} else throw Error('Use --verify or --write');
