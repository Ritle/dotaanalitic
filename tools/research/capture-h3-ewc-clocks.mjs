import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const directory = process.argv[2];
const otherPilots = process.argv[3] === '--pilot-history';
const historyMap = process.argv[3] === '--history-map' ? process.argv[4] : undefined;
if (historyMap) assert(/^[1-9][0-9]{0,18}$/.test(historyMap));
assert(process.argv.length === (historyMap ? 5 : otherPilots ? 4 : 3));
const token = process.env.STRATZ_API_TOKEN?.trim().replace(/^Bearer\s+/i,'');
assert(directory && token && !/[\r\n]/.test(token));
await mkdir(directory,{recursive:true});
const pdf = 'https://cdn.esportsworldcup.com/resources/uploads/Dota_2_at_2026_Esports_World_Cup_Rulebook_dec2d6e169.pdf';
const rules = 'https://resources.esportsworldcup.com/en/competitive-ops/rulebooks/dota2';
async function capture(name, url, options = {}) {
  const path = join(directory,name+'.json');
  const query = options.body ? JSON.parse(options.body).query : undefined;
  try {
    const previous = JSON.parse(await readFile(path,'utf8'));
    assert(previous.url === url && previous.query === query);
    if (previous.body !== undefined) assert.equal(createHash('sha256').update(previous.body).digest('hex'), previous.sha256);
    return previous;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const receipt = {url, fetchedAt:new Date().toISOString()};
  if (options.body) receipt.query = query;
  try {
    const response = await fetch(url, {...options, redirect:'error', signal:AbortSignal.timeout(18000)});
    receipt.status = response.status;
    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter !== null) receipt.retryAfter = retryAfter;
    }
    const body = Buffer.from(await response.arrayBuffer());
    assert(body.length <= 1024*1024, 'Oversize metadata receipt');
    receipt.sha256 = createHash('sha256').update(body).digest('hex');
    receipt.body = body.toString('utf8');
  } catch (error) {
    receipt.error = error.cause?.code ?? error.name;
  }
  await writeFile(path, JSON.stringify(receipt)+'\n', {flag:'wx'});
  console.log(name,receipt.status ?? receipt.error);
  return receipt;
}
// Target identities and drafts for the other pilots already have frozen STRATZ receipts.
const maps = otherPilots ? [['8739472184',true],['8813536582',true],['9009267070',true],['9005874165',true],['8809303579',true]] :
  [['8886728756',true],['8885871759',true],['8886788497',false],['8886893266',false],['8885473599',true]];
for (const [id, history] of (historyMap ? [[historyMap,true]] : maps)) {
  const fields = 'id seriesId leagueId startDateTime durationSeconds parsedDateTime statsDateTime gameVersionId';
  const query = `query EwcClock { match(id:${id}) { ${fields} ${history ? 'players { playerSlot heroId kills }' : ''} } }`;
  const r = await capture('stratz-'+id, 'https://api.stratz.com/graphql', {method:'POST', headers:{
    Authorization:'Bearer '+token, 'Content-Type':'application/json', 'User-Agent':'STRATZ_API'
  }, body:JSON.stringify({query})});
  assert(r.status === 200 && !JSON.parse(r.body).errors?.length, 'STRATZ map unavailable: '+id);
  await new Promise(resolve => setTimeout(resolve,1200));
}
if (otherPilots || historyMap) process.exit(0);
for (const [name, target] of [['rulebook',pdf], ['rule-page',rules],
  ['od-8886728756','https://api.opendota.com/api/matches/8886728756'],
  ['od-8885871759','https://api.opendota.com/api/matches/8885871759'],
  ['od-8885473599','https://api.opendota.com/api/matches/8885473599']]) {
  const url = new URL('https://web.archive.org/cdx/search/cdx');
  url.search = new URLSearchParams({url:target,matchType:'exact',to:'20260708134903',
    output:'json',fl:'timestamp,original,statuscode,digest',filter:'statuscode:200',limit:'100'});
  const receipt = await capture(name,url.href);
  if (!receipt.status || [403,429].includes(receipt.status) || receipt.status >= 500) break;
}
