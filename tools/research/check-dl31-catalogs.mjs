import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase, PandaScoreQuotaRepository} from '../../packages/db/dist/index.js';
import {DurablePandaScoreBudget, OpenDotaClient, PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/opendota/client.js';
import {bindingV2Sha as sha, parseBindingEvidenceJson} from './conditional-tournament-binding-v2.mjs';
import {readScheduleBody} from './collect-series-upcoming-stages.mjs';
import {endpoints} from './review-dl30-swiss-stage.mjs';
import {prepareDl31Schedule, reviewDl31Schedule} from './review-dl31-schedule.mjs';

export const catalogUrls = {
  valve:endpoints.valve,opendota:endpoints.opendota,
  editions:'https://api.pandascore.co/leagues/4125/series?filter%5Bseason%5D=31&per_page=100&page=1',
};
const nativeName = /^dreamleague\s+season\s+31$/i;
function identifier(value) {
  assert(typeof value === 'string' || Number.isSafeInteger(value), 'invalid_catalog_id');
  assert(/^[1-9]\d{0,18}$/.test(String(value)) && BigInt(value) <= 9223372036854775807n, 'invalid_catalog_id');
  return String(value);
}

export function candidates(key, data, page) {
  const rows = key === 'valve' ? data.infos : data;
  assert(Array.isArray(rows), 'invalid_catalog');
  if (key === 'editions') {
    assert(page.number === '1' && page.size === '100' && page.total === String(rows.length) &&
      rows.length <= 100 && !page.hasNext, 'incomplete_page');
    const ids = rows.map(row => identifier(row.id));
    assert(new Set(ids).size === rows.length, 'duplicate_edition_id');
    assert(rows.every(row => String(row.league_id) === '4125' && String(row.season) === '31' &&
      typeof row.slug === 'string'), 'unexpected_season_page');
    return rows.filter(row => String(row.league_id) === '4125' && String(row.league?.id) === '4125' &&
      row.videogame?.slug === 'dota-2' && String(row.season) === '31' && row.year === 2027 &&
      /^dreamleague-(?:main-event-)?(?:season-)?31-2027$/.test(row.slug) &&
      !/qualif|division|playoff|tie[ -]?break/i.test([row.name,row.full_name].join(' '))).map(row => identifier(row.id));
  }
  assert(key === 'valve' || key === 'opendota');
  assert(rows.length > 0 && rows.every(row => typeof row?.name === 'string'), 'invalid_league_catalog');
  const field = key === 'valve' ? 'league_id' : 'leagueid';
  const matches = rows.filter(row => typeof row.name === 'string' && nativeName.test(row.name.trim()) &&
    (key === 'valve' || ['professional','premium'].includes(row.tier)));
  return matches.map(row => {
    const id = identifier(row[field]);
    assert(rows.filter(entry => String(entry[field]) === id).length === 1, 'duplicate_league_id');
    return id;
  });
}

export function catalogStatus(sources) {
  if (Object.values(sources).some(source => source.error)) return 'Проверка источников неполна';
  const {valve, opendota, editions} = sources;
  const nativeConflict = valve.ids.length === 1 && opendota.ids.length === 1 && valve.ids[0] !== opendota.ids[0];
  if (nativeConflict || Object.values(sources).some(source => source.ids.length > 1)) {
    return 'Требуется сверка неоднозначных идентификаторов';
  }
  if (!valve.ids.length || !opendota.ids.length || !editions.ids.length) return 'Ожидаем идентификаторы основного турнира';
  return 'Найдены кандидаты. Требуется сверить этапы, полные серии и время первого старта';
}

async function fetchCatalog(key, db, url = catalogUrls[key], pandaToken = process.env.PANDASCORE_API_TOKEN) {
  if (key !== 'valve') assert(db, 'provider_quota_database_required');
  if (key === 'opendota') {
    const limits = {rpm:Number(process.env.OPENDOTA_RPM_BUDGET ?? 45), daily:Number(process.env.OPENDOTA_DAILY_BUDGET ?? 2000),
      monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET ?? 45000)};
    const client = new OpenDotaClient({attempts:1,maxRequests:1,timeoutMs:25000,apiKey:process.env.OPENDOTA_API_KEY},
      {budget:new PostgresProviderBudget(db,limits)});
    const result = await client.getLeagues();
    assert.equal(sha(result.rawBody),result.source.payloadSha256);
    return {bytes:Buffer.from(result.rawBody),fetchedAt:result.source.fetchedAt};
  }
  const headers = {};
  let budget;
  if (key === 'editions') {
    const token = pandaToken?.trim();
    assert(token, 'pandascore_token_required');
    budget = new DurablePandaScoreBudget(new PandaScoreQuotaRepository(db));
    await budget.beforeRequest();
    headers.Authorization = 'Bearer ' + token;
  }
  const response = await fetch(url, {headers,redirect:'error',signal:AbortSignal.timeout(25000)});
  const h = response.headers;
  const remaining = h.get('x-rate-limit-remaining');
  await budget?.observe(response.status,retryAfterMilliseconds(h.get('retry-after'),Date.now()),
    remaining !== null && /^\d+$/.test(remaining) ? Number(remaining) : null);
  assert(response.status === 200,'http_' + response.status);
  const bytes = await readScheduleBody(response,{label:'DL31 catalog',limit:16*1024*1024});
  const page = budget && {number:h.get('x-page'),size:h.get('x-per-page'),total:h.get('x-total'),
    hasNext:/rel\s*=\s*"?next\b/i.test(h.get('link') ?? '')};
  return {bytes,fetchedAt:new Date().toISOString(),page};
}

function failureCode(error) {
  const code = error.code === 'ERR_ASSERTION' ? error.message : error.cause?.code ?? error.code;
  return typeof code === 'string' && /^[a-z0-9_]{1,80}$/i.test(code) ? code : 'source_check_failed';
}

export function hasCatalogCandidates(sources) {
  return Object.values(sources).every(source => !source.error && source.ids.length === 1) &&
    sources.valve.ids[0] === sources.opendota.ids[0];
}

export async function readDl31SchedulePolicy() {
  const [proposalBytes,policyBytes] = await Promise.all([
    readFile(new URL('./player-hero-dl31-main-event-proposal.json',import.meta.url)),
    readFile(new URL('./player-hero-conditional-future-policy.json',import.meta.url)),
  ]);
  const proposal = parseBindingEvidenceJson(proposalBytes.toString('utf8'));
  const policySha256 = sha(policyBytes);
  assert.equal(policySha256,proposal.parent.sha256,'policy_digest_mismatch');
  return {proposal,policy:parseBindingEvidenceJson(policyBytes.toString('utf8')),
    proposalSha256:sha(proposalBytes),policySha256};
}

async function checkSchedule(directory, db, sources, reviewPath, organizerPath) {
  if (!hasCatalogCandidates(sources)) return {status:'catalog_candidates_required'};

  const [{proposal,policy,proposalSha256,policySha256},reviewBytes,organizerBytes,editionsText] = await Promise.all([
    readDl31SchedulePolicy(),
    readFile(reviewPath),readFile(organizerPath),readFile(join(directory,'editions'),'utf8'),
  ]);
  const edition = parseBindingEvidenceJson(editionsText).find(row => String(row.id) === sources.editions.ids[0]);
  const review = prepareDl31Schedule(proposal.scope,parseBindingEvidenceJson(reviewBytes.toString('utf8')),
    edition,sha(organizerBytes));
  assert(Date.now() < Date.parse(review.firstScheduledAt),'first_scheduled_start_reached');
  await writeFile(join(directory,'organizer'),organizerBytes,{flag:'wx'});
  await writeFile(join(directory,'organizer-review.json'),reviewBytes,{flag:'wx'});
  const schedulePages = [];
  try {
    const result = await reviewDl31Schedule(review,proposal.window,policy,
      async (url,n) => {
        const {bytes,fetchedAt,page} = await fetchCatalog('editions',db,url);
        const file = 'schedule-' + n;
        await writeFile(join(directory,file),bytes,{flag:'wx'});
        schedulePages.push({url:url.href,file,fetchedAt,sha256:sha(bytes),page});
        return {body:parseBindingEvidenceJson(bytes.toString('utf8')),page,fetchedAt};
      });
    return {...result,proposalSha256,policySha256,organizerSha256:review.sourceSha256,
      reviewSha256:sha(reviewBytes),schedulePages};
  } catch (error) {
    return {status:'schedule_unverified',error:failureCode(error),schedulePages};
  }
}

export async function collectDl31Catalogue({baseDirectory='.tools',reviewPath,organizerPath,quotaDb,pandaToken}={}) {
  await mkdir(baseDirectory,{recursive:true});
  const directory = await mkdtemp(join(baseDirectory,'dl31-catalog-'));
  const sources = {};
  const db = quotaDb ?? (process.env.DATABASE_URL ? createDatabase(process.env.DATABASE_URL) : null);
  let schedule;
  try {
    for (const [key,url] of Object.entries(catalogUrls)) {
      const source = sources[key] = {url};
      try {
        const {bytes,fetchedAt,page} = await fetchCatalog(key,db,url,pandaToken);
        await writeFile(join(directory,key),bytes,{flag:'wx'});
        Object.assign(source,{fetchedAt,sha256:sha(bytes),page});
        source.ids = candidates(key,parseBindingEvidenceJson(bytes.toString('utf8')),page);
      } catch (error) {
        source.error = failureCode(error);
      }
    }
    if (reviewPath) {
      try { schedule = await checkSchedule(directory,db,sources,reviewPath,organizerPath); }
      catch (error) { schedule = {status:'schedule_unverified',error:failureCode(error)}; }
    }
  } finally { if (!quotaDb) await db?.destroy(); }
  const report = {format:'dl31-catalog-precheck-v1',status:catalogStatus(sources),checkedAt:new Date().toISOString(),
    directory,sources,schedule,registrationPerformed:false};
  const reportText = JSON.stringify(report,null,2)+'\n';
  await writeFile(join(directory,'report.json'),reportText,{flag:'wx'});
  return {report,sha256:sha(reportText)};
}

async function check() {
  const [flag,reviewPath,organizerPath,...extra] = process.argv.slice(2);
  assert(flag === undefined || flag === '--schedule' && reviewPath && organizerPath && !extra.length,
    'usage: check-dl31-catalogs.mjs [--schedule ORGANIZER_REVIEW.json ORGANIZER_SOURCE_FILE]');
  const {report,sha256}=await collectDl31Catalogue({reviewPath,organizerPath});
  const {sources,schedule,directory}=report;
  if (Object.values(sources).some(source=>source.error) ||
      ['schedule_unverified','schedule_fixtures_disagree'].includes(schedule?.status)) process.exitCode=1;
  console.log(report.status, '·', new Date(report.checkedAt).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'}), 'МСК');
  for (const [key,label] of [['valve','Valve'],['opendota','OpenDota'],['editions','PandaScore']]) {
    const source = sources[key];
    const detail = source.error ? 'проверка не завершена (' + source.error + ')' :
      source.ids.length ? 'ID ' + source.ids.join(', ') : 'совпадений нет';
    console.log(label + ' — ' + detail);
  }
  if (schedule?.plannedSeries) {
    console.log(scheduleMessage(schedule.status));
    console.log('Серий ' + schedule.plannedSeries + ', карт ' + schedule.plannedMaps.min + '–' + schedule.plannedMaps.max + '.');
    console.log('Первый старт по сверенным данным',new Date(schedule.firstScheduledAt).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'}),'МСК');
    if (!schedule.sampleSizePossible) console.log('По сетке нельзя набрать минимальный объём для оценки H2.');
    if (schedule.fixtureComparison) {
      const {slots,unreferencedProviderSeries} = schedule.fixtureComparison;
      console.log('Сопоставлено слотов ' + slots.filter(slot => slot.status === 'matched').length + ' из ' +
        slots.length + '. Серий PandaScore без слота ' + unreferencedProviderSeries.length + '.');
      for (const slot of slots.filter(row => row.status !== 'matched')) console.log(slot.slot,'·',slotMessage(slot.status));
    }
  } else if (schedule?.error) console.log('Сверка расписания не завершена (' + schedule.error + ')');
  else if (schedule?.status === 'catalog_candidates_required') console.log('Для сверки сетки нужны ID основного турнира');
  console.log('Отчёт', join(directory,'report.json'), '· SHA-256', sha256);
}

export function scheduleMessage(status) {
  return {
    schedule_counts_match:'Число серий и форматы совпали. Для регистрации нужна сверка отдельных слотов.',
    schedule_fixtures_match:'Все слоты сопоставлены с расписанием PandaScore.',
    schedule_fixtures_pending:'Часть участников ещё не определена. Сопоставление этих слотов предварительное.',
    schedule_fixtures_disagree:'Число серий и форматы совпали, но отдельные слоты требуют сверки.',
  }[status];
}

function slotMessage(status) {
  return {
    missing_provider_series:'В расписании PandaScore нет подходящей серии.',
    organizer_teams_pending:'Организатор ещё не указал обе команды.',
    provider_teams_pending:'PandaScore ещё не указал обе команды.',
    ambiguous_provider_series:'В PandaScore есть несколько подходящих серий.',
    shared_provider_series:'Одна серия PandaScore подходит к нескольким слотам.',
  }[status] ?? status;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await check();
