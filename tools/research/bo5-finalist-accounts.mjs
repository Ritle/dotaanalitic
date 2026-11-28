import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gzipSync, gunzipSync} from 'node:zlib';
import {IdentityProvisioner, RosterCatalogueRepository, sql} from '../../packages/db/dist/index.js';
import {createProviderRuntime, historyAccountReviews, prepareCurrentProfile} from '../../packages/ingestion/dist/index.js';
import {review as reviewHistory, summarizeHistory} from './bo5-finalist-history.mjs';

const parentHash = 'f3da872fca095629e4ec3e1b4a2bdbf686c58cee43f28e38cfc65ba6d6212ab0';
const sha = value => createHash('sha256').update(value).digest('hex');
const read = path => JSON.parse(readFileSync(path));

function proofForProfile(account, observation, reviewedAt) {
  assert.equal(observation.source.endpoint,'/players/'+account);
  assert.equal(sha(observation.rawBody),observation.source.payloadSha256);
  const profile = JSON.parse(observation.rawBody).profile;
  if (!profile || !profile.steamid || !(profile.name?.trim() || profile.personaname?.trim())) return null;
  if (String(profile.account_id)!==account || String(profile.steamid)!==String(BigInt(account)+76561197960265728n)) return null;
  return prepareCurrentProfile({schemaVersion:1,mode:'current_profile_capture',accountId:account,
    observation:{...observation,source:{...observation.source,provider:'opendota',knownAt:null}}},
    sha(JSON.stringify(observation)),{accountIds:[account],reviewedAt}).review;
}

export function numericReviews(accounts, sources) {
  const {registry,profiles,reviewedAt} = sources;
  const {reviews} = historyAccountReviews(registry,accounts,reviewedAt);
  const verified = new Map(reviews.map(batch => [batch.accounts[0].accountId,batch]));
  const present = new Set(JSON.parse(registry.rawBody).map(row => String(row.account_id)));
  const missing = accounts.filter(account => !present.has(account));
  assert.deepEqual(Object.keys(profiles).sort(),missing.sort());
  for (const account of missing) {
    const batch = proofForProfile(account,profiles[account],reviewedAt);
    if (batch) verified.set(account,batch);
  }
  return verified;
}

// Keys beginning with "steam:" exist only inside this replay. They represent
// distinct, numerically reviewed accounts for which preview would create a player.
export function scopedBindings(original, decisions) {
  assert.equal(new Set(decisions.map(d=>d.account)).size,decisions.length);
  const bindings = {...original};
  const reused = decisions.flatMap(d => d.plan?.playerId ? [d.plan.playerId] : []);
  const occupied = new Set(Object.values(original));
  const rows = decisions.map(({account,batch,plan}) => {
    assert(!Object.hasOwn(original,account));
    if (!batch) { assert.equal(plan,null); return {account,status:'no_numeric_proof'}; }
    assert.equal(plan.accountId,account);
    const common = {account,source:batch.source.url,alias:batch.accounts[0].alias,knownAt:batch.source.knownAt};
    if (plan.reasons.length) return {...common,status:'blocked',reasons:plan.reasons};
    if (plan.playerId && (occupied.has(plan.playerId) || reused.filter(id=>id===plan.playerId).length>1))
      return {...common,status:'blocked',reasons:['MULTIPLE_ACCOUNTS']};
    bindings[account] = plan.playerId ?? 'steam:'+account;
    return {...common,status:'numeric_proof',action:plan.playerId ? 'reuse' : 'create'};
  });
  return {rows,bindings};
}

export async function collect(db,client,accounts,revision,dir,evidenceParent=parentHash) {
  const catalogue = new RosterCatalogueRepository(db), provisioner = new IdentityProvisioner(db);
  async function observation(key,filename,fetch) {
    const path = join(dir,filename+'.json');
    if (existsSync(path)) return read(path);
    const cached = await catalogue.cached(key);
    const {rawBody,source} = cached?.fresh ? cached.observation : await fetch();
    const result = {rawBody,source:{endpoint:source.endpoint,fetchedAt:source.fetchedAt,payloadSha256:source.payloadSha256}};
    assert.equal(sha(rawBody),source.payloadSha256);
    writeFileSync(path,JSON.stringify(result),{flag:'wx'});
    return result;
  }
  const registry = await observation('registry','registry',()=>client.getProPlayers());
  const present = new Set(JSON.parse(registry.rawBody).map(row=>String(row.account_id)));
  const profiles = {};
  for (const account of accounts.filter(a=>!present.has(a)))
    profiles[account] = await observation('player:'+account,account,()=>client.getPlayer(account));
  const sources = {registry,profiles,reviewedAt:new Date().toISOString()};
  const plans = {};
  for (const [account,batch] of numericReviews(accounts,sources)) {
    const preview = await provisioner.preview(batch);
    assert.equal(preview.identityRevision,revision,'identity registry changed since baseline');
    const [row] = preview.rows;
    const reasons = [...row.reasons];
    if (row.playerId) {
      const other = await sql`SELECT 1 FROM player_account_evidence WHERE player_id=${row.playerId} AND link_status='verified'
          AND external_account_id<>${account}
        UNION ALL SELECT 1 FROM player_external_accounts WHERE player_id=${row.playerId} AND provider IN ('opendota','stratz')
          AND link_status='verified' AND external_account_id<>${account} LIMIT 1`.execute(db);
      if (other.rows.length) reasons.push('MULTIPLE_ACCOUNTS');
    }
    plans[account] = {accountId:row.accountId,playerId:row.playerId,reasons,fingerprint:preview.fingerprint};
  }
  const end = await sql`SELECT revision FROM identity_registry_state WHERE singleton`.execute(db);
  assert.equal(end.rows[0].revision,revision);
  return {format:'bo5-finalist-account-sources-v1',parentHash:evidenceParent,revision,sources,plans};
}

function gaps(finals) {
  return [...new Set(finals.flatMap(f=>f.players.filter(p=>!p.playerId).map(p=>p.account)))].sort();
}

function report(input,before,bundle) {
  assert.equal(bundle.parentHash,parentHash);
  assert.equal(bundle.revision,input.identities.revision);
  const accounts = gaps(before.finals), reviews = numericReviews(accounts,bundle.sources);
  assert.deepEqual(Object.keys(bundle.plans).sort(),[...reviews.keys()].sort());
  const {rows,bindings} = scopedBindings(input.identities.bindings,accounts.map(account=>({
    account,batch:reviews.get(account),plan:bundle.plans[account] ?? null
  })));
  const finals = input.targets.map((target,i)=>{
    const prior = before.finals[i];
    const after = summarizeHistory(target,input.pages[i].rows,bindings,input.excluded);
    assert.equal(after.minimumMaps,prior.minimumMaps);
    return {id:target.id,name:target.name,verifiedBefore:prior.verifiedTargets,verifiedAfter:after.verifiedTargets,
      minimumBefore:prior.minimumVerifiedMaps,minimumAfter:after.minimumVerifiedMaps,readyBefore:prior.historyReady,readyAfter:after.historyReady};
  });
  return {format:'bo5-finalist-account-review-v1',parentHash,revision:bundle.revision,reviewedAt:bundle.sources.reviewedAt,
    accounts:rows,finals,independentSeriesAdmitted:0};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,parent,dirOrBundle,hash] = process.argv.slice(2);
  const bytes = readFileSync(parent);
  assert.equal(sha(bytes),parentHash);
  const input = JSON.parse(bytes), before = reviewHistory(input);
  assert.equal(gaps(before.finals).length,13);
  if (mode==='capture') {
    mkdirSync(dirOrBundle,{recursive:true});
    const packedPath = join(dirOrBundle,'sources.json.gz');
    const resultPath = join(dirOrBundle,'s3-09-bo5-finalist-accounts.json');
    if (!existsSync(packedPath)) {
      const runtime = createProviderRuntime(process.env,30);
      try {
        const bundle = await collect(runtime.db,runtime.client,gaps(before.finals),input.identities.revision,dirOrBundle);
        writeFileSync(packedPath,gzipSync(JSON.stringify(bundle)),{flag:'wx'});
      } finally {await runtime.close();}
    }
    const result = report(input,before,JSON.parse(gunzipSync(readFileSync(packedPath))));
    const body = JSON.stringify(result,null,2)+'\n';
    if (existsSync(resultPath)) assert.equal(readFileSync(resultPath,'utf8'),body);
    else writeFileSync(resultPath,body,{flag:'wx'});
  } else {
    assert.equal(mode,'review');
    const packed = readFileSync(dirOrBundle);
    assert.equal(sha(packed),hash);
    console.log(JSON.stringify(report(input,before,JSON.parse(gunzipSync(packed))),null,2));
  }
}
