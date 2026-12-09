import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {groupBo3History} from './bo3-account-groups.mjs';
import {verifiedLinks} from './canonical-opening-history.mjs';
import {screenGroupParticipation} from './audit-bo3-1418-confirmed-accounts.mjs';
import {pinned,readSnapshot,sha} from './research-inputs.mjs';

const root=new URL('../../',import.meta.url), dir=new URL('.tools/epl-monitor-preparation/',root);
const historySha='90dc15da34a95ed57618ceedc598d942243a94f7f02f3f96df7e3da73eff2046';
const auditSha='36231c66f270e295cb102f5a6d121dc9fc76e2fdab662530ae71d6b61278daf1';
const auditProjectionSha='db5b5d6c09b4a9a65c62a18ee78939de460ac2a0c0c7249a811e5b42b8e0f8fb';
const historyLength=1418;
const model='player-history-weighted-elo-bo3-v1';
const pair=['917164766','876690044'];
const snapshots=['dota_analytics_current','pc2_epl_playin_bo3'];
const pin=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const id=value=>typeof value==='string'&&/^[1-9]\d{0,18}$/.test(value);
function millis(input){
  assert(typeof input==='string'&&Number.isFinite(Date.parse(input))&&new Date(input).toISOString()===input,'invalid UTC clock');
  return Date.parse(input);
}

export function buildAuditedAccountManifest(historyBytes,audit,{expectedHistorySha,expectedAuditSha,expectedPairs,expectedMaps}) {
  assert(pin(expectedHistorySha)&&pin(expectedAuditSha),'invalid evidence digest');
  assert.equal(sha(historyBytes),expectedHistorySha,'history digest mismatch');
  const history=JSON.parse(gunzipSync(historyBytes,{maxOutputLength:16*1024*1024}));
  assert.equal(history.usage,'future-window-preparation','history usage mismatch');
  assert.equal(history.format,'epl-bo3-history-candidate-v2','unexpected history format');
  assert.equal(history.maps?.length,expectedMaps,'history map count mismatch');
  assert.equal(new Set(history.maps.map(m=>m.matchId)).size,expectedMaps,'duplicate history map');
  assert.equal(audit.format,'bo3-confirmed-account-history-readonly-audit-v1','unexpected audit format');
  assert.equal(audit.status,'audit_only_not_registered','reader audit required');
  assert.equal(audit.historySha,expectedHistorySha,'audit belongs to another history');
  assert.equal(audit.historyMaps,expectedMaps,'audit map count mismatch');
  assert.equal(audit.historyCutoff,history.evidenceCutoff,'audit cutoff mismatch');
  assert.equal(audit.r2HistorySha,history.r2.sha256,'R2 digest mismatch');
  assert.equal(audit.jointlyValid,true,'group audit did not pass');
  assert(audit.groupManifestCreated===false&&audit.forecastsCreated===false,'unexpected audit writes');
  assert.deepEqual(audit.databaseReads.map(r=>r.database),snapshots,'missing audit database');
  const cutoff=millis(history.evidenceCutoff);
  const earliest=millis(history.r2.frozenAt);
  const reads=audit.databaseReads.map(r=>{
    assert(r.readOnly&&millis(r.observedAt)>=cutoff,'read-only audit clock mismatch');
    return [r.database,millis(r.observedAt)];
  });
  const evidenceCutoff=new Date(Math.max(...reads.map(([,at])=>at))).toISOString();
  assert.deepEqual(audit.results.map(r=>[r.primaryAccount,r.additionalAccount]),expectedPairs,'unexpected owner decisions');
  const owners=verifiedLinks({evidence:history.identities.filter(row=>millis(row.fetchedAt)<cutoff)}).owners;
  const coverage=[];
  const links=audit.results.map(r=>{
    const accounts=[r.primaryAccount,r.additionalAccount];
    assert(accounts.every(id)&&accounts[0]!==accounts[1],'invalid Steam32 pair');
    assert(r.status==='compatible_for_future_manifest'&&r.reasons.length===0&&r.sameMapAccounts&&r.sameMapClocks,
      'account group requires review');
    assert.equal(r.beforeR2Freeze,false,'group not identified as post-R2');
    assert.deepEqual(r.decisions.map(d=>d.database),snapshots,'missing mirror decision');
    for (const [i,{row}] of r.decisions.entries()) {
      assert(row&&row.strictlyBeforeSnapshot&&row.liveIdentitiesVerified&&row.hasSourceReference&&row.beforeHistoryCutoff,
        'owner decision lacks verified evidence');
      assert.deepEqual([row.primaryAccount,row.additionalAccount],accounts,'owner decision pair mismatch');
      assert(id(row.decisionId),'invalid owner decision ID');
      const confirmed=millis(row.confirmedAt);
      assert(earliest<confirmed&&confirmed<cutoff&&confirmed<reads[i][1],'owner decision outside historical bounds');
    }
    const primaryId=owners.get(accounts[0]),additionalId=owners.get(accounts[1]);
    assert(id(primaryId)&&id(additionalId)&&primaryId!==additionalId,'missing verified frozen owners');
    assert(primaryId===r.primaryHistoryId&&additionalId===r.additionalHistoryId,'frozen owner audit mismatch');
    const slots=history.maps.flatMap(m=>[...m.teamA,...m.teamB].filter(p=>accounts.includes(p.accountId)).
      map(p=>({matchId:m.matchId,accountId:p.accountId,startedAtUs:m.startedAtUs,completedAtUs:m.completedAtUs})));
    const checks=screenGroupParticipation(slots,accounts);
    assert.deepEqual(checks,r.frozen,'frozen participation audit mismatch');
    assert(checks.withinMapDuplicates.length===0&&checks.simultaneousMaps.length===0&&checks.unknownClockMaps.length===0,
      'grouped map clocks conflict');
    assert(accounts.every(account=>checks.mapsByAccount[account]>0),'missing frozen group history');
    for(const database of snapshots) assert.deepEqual(r.local[database],checks,'database participation audit mismatch');
    const decision=r.decisions[1].row;
    coverage.push({primaryAccount:accounts[0],additionalAccount:accounts[1],mapsByAccount:checks.mapsByAccount,
      uniqueMaps:checks.uniqueMaps,mapAccountsSha256:checks.mapAccountsSha256,mapClocksSha256:checks.mapClocksSha256});
    return {primaryAccount:accounts[0],additionalAccount:accounts[1],primaryId,additionalId,
      decisionId:decision.decisionId,confirmedAt:decision.confirmedAt};
  });
  groupBo3History(history.maps,String(BigInt(millis(evidenceCutoff))*1000n),links);
  return {format:'bo3-confirmed-account-groups-v1',usage:history.usage,status:'audited_draft_not_registered',
    operator:'PC 2',model,historySha256:expectedHistorySha,historyMaps:expectedMaps,historyCutoff:history.evidenceCutoff,
    evidenceCutoff,auditSha256:expectedAuditSha,auditProjectionSha256:audit.projectionSha256,
    database:snapshots[1],r2HistorySha256:history.r2.sha256,registeredAt:null,slots:[],deployable:false,coverage,links};
}

async function makeExpected(){
  const audit=await pinned(fileURLToPath(new URL('bo3-1418-confirmed-account-audit-'+auditSha+'.json',dir)),auditSha);
  assert.equal(audit.projectionSha256,auditProjectionSha);
  const historyBytes=await readFile(new URL('epl-bo3-history-candidate-'+historySha+'.json.gz',dir));
  const manifest=buildAuditedAccountManifest(historyBytes,audit,{expectedHistorySha:historySha,
    expectedAuditSha:auditSha,expectedPairs:[pair],expectedMaps:historyLength});
  return {manifest,audit};
}

async function confirmDecisionsStillActive(audit){
  const base=new URL(process.env.DATABASE_URL);
  assert(['127.0.0.1','localhost','[::1]'].includes(base.hostname)&&!base.searchParams.has('host')&&!base.searchParams.has('options'));
  assert.equal(base.pathname,'/'+snapshots[0],'unexpected PC2 database');
  return Promise.all(snapshots.map((database,i)=>{
    const url=new URL(base);url.pathname='/'+database;
    return readSnapshot(url.href,async tx=>{
      const {rows:[meta]}=await tx.query("SELECT current_database() AS database, current_setting('transaction_read_only') AS ro, now() AS at");
      assert.equal(meta.database,database);
      assert.equal(meta.ro,'on');
      assert(millis(meta.at.toISOString())>=millis(audit.databaseReads[i].observedAt),'database clock before audited decision');
      const {rows}=await tx.query(`SELECT l.id::text AS "decisionId", l.confirmed_at AS "confirmedAt",
        p.opendota_account_id::text AS "primaryAccount", a.opendota_account_id::text AS "additionalAccount",
        p.id::text AS "primaryDbId", a.id::text AS "additionalDbId", l.source_url LIKE 'https://%' AS "hasSourceReference"
        FROM public.player_comparison_accounts l JOIN public.players p ON p.id=l.primary_id
        JOIN public.players a ON a.id=l.additional_id JOIN public.app_users u ON u.id=l.owner_id
        WHERE u.is_active AND u.account_role='owner'
          AND l.confirmed_at<now() AND (l.revoked_at IS NULL OR l.revoked_at>now())
        ORDER BY p.opendota_account_id,a.opendota_account_id,l.id`);
      const clean=rows.map(({confirmedAt,...row})=>({...row,confirmedAt:confirmedAt.toISOString()}));
      const expected=audit.results.map(r=>{
        const {strictlyBeforeSnapshot,beforeHistoryCutoff,liveIdentitiesVerified,...row}=r.decisions[i].row;
        return row;
      });
      assert.deepEqual(clean,expected,'an owner decision changed after the audit');
      return {database,readOnly:true,activeDecisions:clean.length};
    });
  }));
}

const encode=value=>JSON.stringify(value,null,2)+'\n';
async function verify(expected,digest){
  assert(pin(digest),'external manifest SHA-256 required');
  const path=new URL('bo3-account-groups-'+digest+'.json',dir);
  const bytes=await readFile(path);
  assert.equal(sha(bytes),digest,'manifest digest mismatch');
  assert.equal(bytes.toString('utf8'),encode(expected),'manifest differs from audited draft');
  return {path:fileURLToPath(path),sha256:digest,historySha256:expected.historySha256,historyMaps:expected.historyMaps,
    evidenceCutoff:expected.evidenceCutoff,status:expected.status,groups:expected.links.length,coverage:expected.coverage,
    registered:expected.registeredAt!==null,slots:expected.slots.length};
}
async function main(){
  const [action,digest,...extra]=process.argv.slice(2);
  assert(!extra.length&&((action==='prepare'&&!digest)||(action==='verify'&&pin(digest))),
    'usage: prepare-bo3-1418-account-manifest.mjs prepare | verify SHA256');
  const {manifest,audit}=await makeExpected();
  if(action==='verify'){console.log(JSON.stringify(await verify(manifest,digest)));return;}
  const databaseReads=await confirmDecisionsStillActive(audit);
  const text=encode(manifest),checksum=sha(text);
  const path=new URL('bo3-account-groups-'+checksum+'.json',dir);
  try{await writeFile(path,text,{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}
  console.log(JSON.stringify({...await verify(manifest,checksum),databaseReads}));
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main();
