import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {resolve, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from '../../packages/contracts/node_modules/zod/index.js';
import {sha} from './exposure-ledger-core.mjs';
import {reviewJointWindow} from './check-h2-joint-window.mjs';

const hosts = {'fissure-2027-january':['fissure.pro','www.fissure.pro'],
  'dreamleague-31':['pro.eslgaming.com','www.esl-one.com']};
const id = z.string().regex(/^[1-9]\d*$/);
const clock = z.iso.datetime({offset:true});
const row = z.object({stageId:id,scheduledAt:clock,bestOf:z.literal([1,2,3,5]),
  teamIds:z.array(id).max(2).refine(ids => new Set(ids).size === ids.length)});
const reviewSchema = z.object({key:z.enum(Object.keys(hosts)),url:z.url(),sourceSha256:z.string().regex(/^[a-f0-9]{64}$/),
  observedAt:clock,publication:z.enum(['dates_only','partial','complete_main_event']),editionId:id.nullable(),
  tier1Reviewed:z.boolean(),stages:z.array(z.object({id,role:z.enum(['main_group_stage','main_swiss','main_playoffs','main_other'])}).strict()).optional(),
  fixtures:z.array(row.extend({slot:z.string().trim().min(1)}).strict())}).strict();

function slotKey(fixture) {
  return JSON.stringify([fixture.stageId,new Date(fixture.scheduledAt).toISOString(),fixture.bestOf]);
}

function groups(rows) {
  return Map.groupBy(rows,slotKey);
}

// A team listed on both sides of the comparison can occupy either position.
// Each provider fixture may satisfy only one organizer fixture.
function possiblePairings(official,listed) {
  const claimed = new Map();
  function assign(index,visited) {
    const teams = official[index].teamIds;
    for (const [j,other] of listed.entries()) {
      if (visited.has(j) || new Set([...teams,...other.teamIds]).size > 2) continue;
      visited.add(j);
      if (!claimed.has(j) || assign(claimed.get(j),visited)) {
        claimed.set(j,index);
        return true;
      }
    }
    return false;
  }
  return official.every((_,i)=>assign(i,new Set()));
}

function inspectOrganizerDocument(key,document,now) {
  const result = {key,status:'awaiting_organizer_document',firstScheduledAt:null};
  if (!document) return {result};
  const review = reviewSchema.parse(document.review);
  const url = new URL(review.url);
  assert(review.key === key && url.protocol === 'https:' && hosts[key].includes(url.hostname) &&
    !url.port && !url.username && !url.password,'unexpected_organizer_source');
  assert(document.bytes?.length && sha(document.bytes) === review.sourceSha256,'organizer_source_changed');
  assert(Date.parse(review.observedAt) <= now,'future_organizer_review');
  Object.assign(result,{url:review.url,sourceSha256:review.sourceSha256,reviewSha256:sha(JSON.stringify(review)),
    observedAt:review.observedAt,tier1Reviewed:review.tier1Reviewed});
  if (review.publication !== 'complete_main_event') return {result:{...result,status:review.publication}};
  assert(review.editionId && review.fixtures.length && new Set(review.fixtures.map(f=>f.slot)).size === review.fixtures.length,
    'invalid_complete_schedule');
  const declared = new Set(review.stages?.map(stage=>stage.id));
  const used = new Set(review.fixtures.map(slot=>slot.stageId));
  if (!declared.size || declared.size !== review.stages.length || used.size !== declared.size ||
    [...declared].some(id=>!used.has(id)) || (key === 'dreamleague-31' &&
    !['main_group_stage','main_playoffs'].every(role=>review.stages.some(stage=>stage.role === role)))) {
    return {result:{...result,status:'incomplete_main_stages'}};
  }
  const first = Math.min(...review.fixtures.map(f=>Date.parse(f.scheduledAt)));
  return {result,review,first,declared};
}

export function readOrganizerStarts(documents,now) {
  return Object.keys(hosts).map(key=>{
    const {result,first,review} = inspectOrganizerDocument(key,documents[key],now);
    return {key,first,fixtures:review?.fixtures,sourceSha256:result.sourceSha256,reviewSha256:result.reviewSha256};
  });
}

function compareEdition(key,document,provider,observed,now,dl31Edition) {
  const {result:details,review,first,declared} = inspectOrganizerDocument(key,document,now);
  const result = {...details,providerStatus:provider.status};
  if (!review) return result;
  if (first <= now) return {...result,status:'earliest_series_reached'};
  if (!observed) return {...result,status:'awaiting_provider_schedule'};
  const stages = new Set(provider.stages.map(stage=>stage.id));
  assert(stages.size && provider.stages.every(s=>s.editionId === review.editionId) &&
    (key !== 'dreamleague-31' || (dl31Edition === review.editionId && provider.stages.every(s=>s.leagueId === '4125'))),
    'edition_disagrees');
  if (stages.size !== declared.size || [...stages].some(id=>!declared.has(id))) {
    return {...result,status:'stage_lists_disagree',differences:[{reason:'stage_lists_disagree',
      organizerOnly:[...declared].filter(id=>!stages.has(id)),providerOnly:[...stages].filter(id=>!declared.has(id))}]};
  }
  const slots = provider.slots.map(slot => {
    assert(slot.editionId === review.editionId && stages.has(slot.stageId),'foreign_provider_slot');
    return row.parse(slot);
  });
  const official = groups(review.fixtures), listed = groups(slots);
  const differences = [];
  let teamsPending = false;
  for (const group of new Set([...official.keys(),...listed.keys()])) {
    const a = official.get(group) ?? [], b = listed.get(group) ?? [];
    if (a.length !== b.length) {
      differences.push({slot:JSON.parse(group),organizerCount:a.length,providerCount:b.length});
      continue;
    }
    // At simultaneous starts compare the complete set of pairings, independent of display order.
    if (!possiblePairings(a,b)) differences.push({slot:JSON.parse(group),reason:'teams_disagree'});
    else if (a.concat(b).some(f=>f.teamIds.length < 2)) teamsPending = true;
  }
  const status = differences.length ? 'schedule_disagrees' : teamsPending ? 'times_match_teams_pending' : 'schedule_matches';
  return {...result,status,differences,series:review.fixtures.length,firstScheduledAt:differences.length ? null : new Date(first).toISOString()};
}

export function compareOrganizerSchedules(watch,documents,now=Date.now()) {
  const capture = Date.parse(watch.checkedAt);
  assert(capture <= now,'future_provider_capture');
  const preflight = reviewJointWindow(watch,capture);
  const fresh = now-capture <= 86400000;
  const editions = preflight.editions.map(({key,observed}) => compareEdition(key,documents[key],
    watch.reviews.find(event=>event.key === key),fresh && observed,now,watch.dl31EditionCrosschecked));
  const first = editions.every(event=>event.firstScheduledAt) ? editions.map(event=>event.firstScheduledAt).sort()[0] : null;
  return {format:'h2-joint-organizer-comparison-v1',checkedAt:new Date(now).toISOString(),editions,
    providerCheckedAt:watch.checkedAt,providerFresh:fresh,selectionSha256:preflight.selectionSha256,
    earliestCorroboratedStart:first,registrationPerformed:false};
}

export async function readOrganizerDocuments(directory) {
  const documents = {};
  for (const key of Object.keys(hosts)) {
    let reviewBytes;
    try { reviewBytes = await readFile(join(directory,key+'.review.json')); }
    catch (error) {if (error.code === 'ENOENT') continue; throw error;}
    documents[key] = {review:JSON.parse(reviewBytes),reviewFileSha256:sha(reviewBytes),
      bytes:await readFile(join(directory,key+'.source'))};
  }
  return documents;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [watchPath,directory,output,...extra] = process.argv.slice(2);
  assert(watchPath && directory && /^\.tools\/[a-zA-Z0-9_-]+\.json$/.test(output??'') && !extra.length,
    'usage: compare-h2-organizer-schedules WATCH REVIEW_DIRECTORY .tools/NEW_REPORT.json');
  const [watchBytes,documents] = await Promise.all([readFile(watchPath),readOrganizerDocuments(directory)]);
  const report = {...compareOrganizerSchedules(JSON.parse(watchBytes),documents),watchSha256:sha(watchBytes)};
  await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify({output,editions:report.editions.map(e=>[e.key,e.status]),earliest:report.earliestCorroboratedStart}));
}
