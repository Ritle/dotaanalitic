import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDatabase,IdentityProvisioner,observeLocalAccountEvidence,sql} from '../../../packages/db/dist/index.js';
import {historyAccountReviews,prepareCurrentProfile} from '../../../packages/ingestion/dist/index.js';
import {sha} from '../research-inputs.mjs';
import {recoverBatch,scan} from './recover-slots-8482.mjs';

const digest=x=>sha(JSON.stringify(x));
const selectionSha='c0ea29e04877e6d837f3bd89f21f4f22bc08a9717cfaf23b56ef88fad81250a9';
const followupSha='344a91343655a3ef5afe52fe78fc6b2045289e58288dbf852c417089982698b5';
const selections=[
  {key:'original',file:'accounts',sha:selectionSha},
  {key:'followup',file:'followup',sha:followupSha},
  {key:'qualifiers',file:'qualifiers',sha:'fc28180ba2c503c1a1dc88ba1f7d527df038983540aa46287c08337731be7ac3',complete:true},
  {key:'asia',file:'asia',sha:'4abe332f17d2628ddf10dd80affa9127f90b67136931735903b3ef08d5e35ee4',complete:true},
  {key:'cdub',file:'cdub',sha:'8ea3ddf17fcd7ae18482569e9af556ecdb324110c27263e667bc72c1a5654fb6',complete:true},
  {key:'bros',file:'bros',sha:'5e0e979014c7033ebcabe21f8d46de77f683fbf387cdce410d237e5b96967bd2',complete:true,verifyMap:true}
];

// A numeric profile identifies only its own account. Never join two accounts by display name.
export function verifyStratzProfile(entry,role,reviewedAt) {
  const accountId=entry.account;
  assert.equal(digest(role),entry.stratzObservationSha);
  assert.equal(role.sourceKey,'stratz:player:'+accountId);
  assert.equal(role.provider,'stratz');
  assert(Array.isArray(role.players) && role.players.length<=1 && role.fetchedAt<=reviewedAt);
  const [player]=role.players;
  if(role.players.length) {
    assert.equal(player.accountId,accountId);
    assert.equal(player.providerPlayerId,accountId);
  }
  const name=player?.name??null;
  assert.equal(name,entry.stratz);
  return name;
}

export function profileReview(entry,observation,role,reviewedAt) {
  const accountId=entry.account;
  assert.equal(sha(observation.rawBody),entry.openDotaSha);
  assert.equal(observation.source.payloadSha256,entry.openDotaSha);
  const name=verifyStratzProfile(entry,role,reviewedAt);
  const profile=JSON.parse(observation.rawBody).profile;
  assert.equal(profile.name?.trim()||profile.personaname?.trim(),entry.openDota);
  const capture={schemaVersion:1,mode:'current_profile_capture',accountId,observation,
    ...(name?{stratzProfile:role}:{})};
  return prepareCurrentProfile(capture,digest(capture),{accountIds:[accountId],reviewedAt}).review;
}

export async function selection(scope=false) {
  const key=scope===true?'followup':scope===false?'original':scope;
  for(const [index,item] of selections.entries()) {
    const path=new URL(`../../../docs/evidence/s3-09-priority-${item.file}-8482.json`,import.meta.url);
    const doc=JSON.parse(await readFile(path));
    assert.equal(digest(doc),item.sha);
    if(index)assert.equal(doc.parentSha,selections[index-1].sha);
    if(item.key===key)return doc;
  }
  throw new Error('unknown review scope');
}

export async function prepareReviews(dir,scope=false) {
  const doc=await selection(scope);
  const {source,reviewedAt}=doc;
  const read=async name=>JSON.parse(await readFile(join(dir,name+'.json')));
  const registry=await read('lookup13-pro');
  const {reviews}=historyAccountReviews(registry,source.map(s=>s.account),reviewedAt);
  const prepared=[];
  for(const entry of source) {
    const id=entry.account;
    const directory=reviews.find(r=>r.accounts[0].accountId===id);
    if(directory && entry.stratzObservationSha) {
      verifyStratzProfile(entry,await read('stratz13-'+id),reviewedAt);
    }
    const review=directory??profileReview(entry,await read('lookup13-'+id),await read('stratz13-'+id),reviewedAt);
    assert.equal(review.accounts[0].alias,entry.stratz??entry.openDota);
    assert.equal(review.source.payloadSha256,entry.openDotaSha);
    if(entry.decision==='separate_account')prepared.push(review);
  }
  return {source,prepared,reviewSha:digest(doc)};
}

export function checkScope(source,plans,rows) {
  const selected=source.filter(s=>s.decision==='separate_account');
  const accounts=selected.map(s=>s.account);
  assert(accounts.length && new Set(accounts).size===accounts.length);
  assert.deepEqual(plans.map(p=>p.rows[0].accountId),accounts);
  const done=plans.every(p=>p.status==='already_applied');
  assert(done || plans.every(p=>p.status==='ready' && p.rows[0].action==='create'),'existing claim or partial batch');
  assert.equal(rows.length,selected.reduce((sum,s)=>sum+s.maps,0));
  for(const [i,s] of selected.entries()) {
    const matches=rows.filter(r=>r.account===s.account);
    assert(matches.length===s.maps && new Set(matches.map(r=>r.map)).size===s.maps);
    assert(matches.every(r=>r.ready && (done?r.player===plans[i].rows[0].playerId:r.player===null)),'ineligible or occupied slot');
    if(!done)assert.equal(matches.filter(r=>r.single).length,s.singleGaps);
  }
  return done;
}

// Guard the reviewed maps even when aggregate counts have not changed.
export function checkPositions(source,rows) {
  const expected=source.filter(s=>s.decision==='separate_account')
    .flatMap(s=>s.positions.map(p=>({account:s.account,...p})));
  const actual=rows.map(({account,map,slot,team,hero})=>({account,map,slot,team,hero}));
  const compare=(a,b)=>a.map.localeCompare(b.map)||a.slot-b.slot;
  assert.deepEqual(actual.sort(compare),expected.sort(compare),'reviewed positions changed');
}

// A tournament directory can show a different team. Check each original map instead.
export function checkMapReceipts(rows,receipts) {
  const byMap=Map.groupBy(receipts,r=>r.map);
  for(const {map,slot,account,team,hero} of rows) {
    const records=byMap.get(map);
    assert(records?.length && hero && (slot>=0 && slot<=4 || slot>=128 && slot<=132),'missing map evidence');
    for(const r of records) {
      const side=slot<5?'radiant':'dire';
      assert(r.accepted && r.sourceMap===map && r[side]===team,'map or team mismatch');
      const players=r.players.filter(p=>p.slot===String(slot) || p.account===account);
      assert.deepEqual(players,[{slot:String(slot),account,hero}],'map player or hero mismatch');
    }
  }
}

// This batch is intended to close every gap on each of its maps, including shared maps.
export function checkCompleteMaps(rows,counts,done) {
  const byMap=Map.groupBy(rows,row=>row.map);
  assert.equal(counts.length,byMap.size);
  for(const {map,slots,known} of counts) {
    const targets=byMap.get(map);
    assert(targets && slots===10 && known===(done?10:10-targets.length),'unexpected remaining players');
    byMap.delete(map);
  }
}

export async function runReview(db,dir,approval=null,scope=false) {
  const {source,prepared,reviewSha}=await prepareReviews(dir,scope);
  const followup=reviewSha!==selectionSha;
  const {complete:requireComplete,verifyMap}=selections.find(item=>item.sha===reviewSha);
  const accounts=prepared.map(p=>p.accounts[0].accountId);
  const result=await db.transaction().setIsolationLevel('serializable').execute(async tx=>{
    if(approval===null)await sql`SET TRANSACTION READ ONLY`.execute(tx);
    else {
      await sql`SET LOCAL lock_timeout='3s'`.execute(tx);
      await sql`LOCK TABLE teams,players,player_external_accounts,player_account_evidence,player_alias_history,
        matches,match_players IN SHARE ROW EXCLUSIVE MODE`.execute(tx);
      await sql`LOCK TABLE provider_ingest_receipts,training_dataset_maps IN SHARE MODE`.execute(tx);
    }
    // Detect a pre-103 operator DB before making any identity or map changes.
    const schema=await sql`SELECT to_regprocedure('public.observe_local_account_evidence()') IS NOT NULL
      AND to_regclass('public.account_evidence_local_receipts') IS NOT NULL
      AND to_regprocedure('public.account_evidence_database_key()') IS NOT NULL AS ready`.execute(tx);
    assert(schema.rows[0].ready,'migration 103 required before identity review');
    const provision=new IdentityProvisioner(tx),plans=[];
    for(const review of prepared)plans.push(await provision.preview(review));
    const observed=await sql`SELECT mp.match_id AS map,mp.player_slot AS slot,mp.player_id AS player,
      mp.source_account_id::text AS account,m.data_revision AS revision,
      (m.is_pro IS TRUE AND m.detail_status='complete' AND m.ingest_state='accepted' AND NOT EXISTS
        (SELECT 1 FROM training_dataset_maps d WHERE d.match_id=m.id)) AS ready,
      (SELECT count(*)=10 AND count(DISTINCT p.player_id)=9 FROM match_players p WHERE p.match_id=m.id) AS single,
      (SELECT jsonb_agg(jsonb_build_array(r.id::text,r.payload_sha256) ORDER BY r.id)
        FROM provider_ingest_receipts r WHERE r.canonical_match_id=m.id AND r.provider='opendota') AS receipts,
      t.opendota_team_id::text AS team,h.localized_name AS hero
      FROM match_players mp JOIN matches m ON mp.match_id=m.id
      LEFT JOIN teams t ON t.id=mp.team_id LEFT JOIN heroes h ON h.id=mp.hero_id
      WHERE mp.source_account_id::text=ANY(${accounts}::text[]) ORDER BY mp.match_id,mp.player_slot`.execute(tx);
    const rows=followup?observed.rows:observed.rows.map(({team,hero,...row})=>row);
    const done=checkScope(source,plans,rows);
    if(followup)checkPositions(source,rows);
    if(verifyMap) {
      const ids=[...new Set(rows.map(r=>r.map))];
      const receipts=await sql`SELECT canonical_match_id AS map,status='accepted' AS accepted,
          source_payload->>'match_id' AS "sourceMap",source_payload->>'radiant_team_id' AS radiant,
          source_payload->>'dire_team_id' AS dire,
          (SELECT jsonb_agg(jsonb_build_object('slot',p->>'player_slot','account',p->>'account_id',
            'hero',h.localized_name)) FROM jsonb_array_elements(source_payload->'players') p
            LEFT JOIN heroes h ON h.id::text=p->>'hero_id') AS players
        FROM provider_ingest_receipts WHERE canonical_match_id=ANY(${ids}::bigint[]) AND provider='opendota'`.execute(tx);
      checkMapReceipts(rows,receipts.rows);
    }
    const checkMaps=async complete=>{
      if(!requireComplete)return;
      const ids=[...new Set(rows.map(r=>r.map))];
      const counts=await sql`SELECT match_id AS map,count(*)::int AS slots,count(DISTINCT player_id)::int AS known
        FROM match_players WHERE match_id=ANY(${ids}::bigint[]) GROUP BY match_id`.execute(tx);
      checkCompleteMaps(rows,counts.rows,complete);
    };
    await checkMaps(done);
    const fingerprint=digest({selectionSha:reviewSha,plans:plans.map(p=>p.fingerprint),rows});
    const summary={fingerprint,accounts:accounts.length,slots:rows.length,created:0,changed:0};
    if(done || approval===null)return {...summary,status:done?'already_applied':'ready'};
    assert.equal(fingerprint,approval,'stale review');
    for(const review of prepared) {
      // The registry revision advances after each insert in this transaction.
      const plan=await provision.preview(review);
      const applied=await provision.apply(review,plan.fingerprint);
      assert(applied.playersCreated===1 && applied.accountProofsAdded===1 && applied.aliasesAdded===1);
    }
    const batch=await scan(tx,accounts);
    assert(batch.planDigest && batch.blockedMaps.length===0 && batch.candidates.length===rows.length);
    const applied=await recoverBatch(tx,batch,batch.planDigest);
    assert.equal(applied.changed,rows.length);
    assert.equal(applied.revisedMaps,new Set(rows.map(r=>r.map)).size);
    await checkMaps(true);
    return {...summary,status:'applied',created:accounts.length,changed:applied.changed,
      revisedMaps:applied.revisedMaps,slotDigest:applied.before};
  });
  // The local observation trigger requires a separate transaction after commit.
  if(approval!==null) {
    await observeLocalAccountEvidence(db);
    const receipts=await sql`SELECT count(DISTINCT p.external_account_id)::int AS n
      FROM player_account_evidence p JOIN account_evidence_local_receipts r ON r.evidence_id=p.id
      WHERE r.database_key=account_evidence_database_key() AND p.external_account_id=ANY(${accounts}::text[])
        AND p.link_status='verified' AND r.observed_at>=p.fetched_at`.execute(db);
    assert.equal(receipts.rows[0].n,accounts.length,'missing post-commit receipts');
  }
  return {...result,checkedAt:new Date().toISOString()};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [mode,dir,approval]=process.argv.slice(2);
  const match=/^(?:([a-z]+)-)?(check|apply)$/.exec(mode);
  assert(match && (!match[1] || selections.some(item=>item.key===match[1])) &&
    ((match[2]==='check' && process.argv.length===4) ||
    (match[2]==='apply' && process.argv.length===5 && /^[a-f0-9]{64}$/.test(approval))));
  const url=new URL(process.env.DATABASE_URL);
  assert(url.hostname==='127.0.0.1' && url.port==='55440' && !url.search);
  const db=createDatabase(url.href);
  try {console.log(JSON.stringify(await runReview(db,dir,approval,match[1])));}
  finally {await db.destroy();}
}
