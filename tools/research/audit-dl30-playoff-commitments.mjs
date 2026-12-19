import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {createDatabase} from '../../packages/db/dist/index.js';
import {reviewClosedPlayoff} from './dl30-playoff-result-reader.mjs';
import policy from './dl30-playoff-bo3-policy.json' with {type:'json'};
import {verifiedLinks} from './canonical-opening-history.mjs';
import {beforeScheduledStart,reconcilePlayoffSlot,study} from './reconcile-dl30-playoff-bo3.mjs';
import {buildSharedH2Membership,readSharedH2Reservation,saveSharedH2Membership} from './dl30-h2-shared-membership.mjs';
import {readExclusionIntake} from './receive-dl30-h2-exclusions.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
export async function auditPlayoffCommitments(args){
  assert(args.length===0 || (args.length===1 && args[0]==='--results'),'usage: audit-dl30-playoff-commitments.mjs [--results]');
  assert(process.env.RESEARCH_DATABASE_URL,'research registry required');
  const db=new pg.Client({connectionString:process.env.RESEARCH_DATABASE_URL,connectionTimeoutMillis:5000,
    statement_timeout:20000,options:'-c default_transaction_read_only=on'});
  const evidence=await readFile('../dl30-round2-input-coverage/.tools/bo3-identity-1452.json');
  assert.equal(hash(evidence),policy.identitySha);
  const {owners}=verifiedLinks(JSON.parse(evidence));
  const prefix=Buffer.from('{"format":"shared-research-report-v1","name":"pc2-dl30-playoff-bo3-');
  await db.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const {rows}=await db.query(`SELECT sha256,body,
      to_char(stored_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS witness
      FROM public.research_artifacts WHERE octet_length(body)<4096 AND substring(body from 1 for $1)=$2`,[prefix.length,prefix]);
    const catalogue=new Map();
    for(const row of rows){
      assert.equal(hash(row.body),row.sha256);
      const pointer=JSON.parse(row.body);
      assert(!catalogue.has(pointer.name),'duplicate named commitment');
      assert(/^[a-f0-9]{64}$/.test(pointer.sha256));
      const {rows:[data]}=await db.query('SELECT body FROM public.research_artifacts WHERE sha256=$1',[pointer.sha256]);
      assert(data && hash(data.body)===pointer.sha256);
      catalogue.set(pointer.name,{storedAt:row.witness,sha256:pointer.sha256,data:JSON.parse(data.body)});
    }
    const registration=catalogue.get('pc2-dl30-playoff-bo3-registration.json');
    assert.equal(registration?.sha256,study);
    assert.deepEqual(registration.data.policy,policy);
    const initial=await readFile(new URL('../../docs/evidence/dl30-playoff-bo3-upcoming-20261208.json',import.meta.url));
    assert.equal(hash(initial),registration.data.initialScheduleSha256,'initial schedule differs from registration');
    const results=[],inputs=[];
    for(const slot of policy.slots){
      const receipt=catalogue.get('pc2-dl30-playoff-bo3-'+slot+'.json');
      let snapshot=null;
      if(receipt){
        assert(/^[a-f0-9]{64}$/.test(receipt.data.privateSha256));
        snapshot=await readFile('.tools/dl30-playoff-bo3/'+receipt.data.privateSha256+'.json');
      }
      const result=reconcilePlayoffSlot({slot,receipt,snapshot,owners,match:null});
      if(receipt){
        assert(receipt.storedAt>=registration.storedAt && beforeScheduledStart(slot,receipt),'commitment outside registered schedule');
      }
      results.push({slot,verifiedCommitment:result.status==='pending',storedAt:receipt?.storedAt??null,
        ...(result.status==='clock_conflict'?{reason:result.reason}:{})});
      if(args.length)inputs.push({slot,receipt,snapshot,owners});
    }
    const h2=args.length ? await readSharedH2Reservation(db) : null;
    await db.query('COMMIT');
    if(args.length){
      assert(process.env.DATABASE_URL,'application database required');
      const application=createDatabase(process.env.DATABASE_URL);
      try{
        const review=await reviewClosedPlayoff(application,inputs,new Set(h2?.data.slots));
        if(h2 && review.status==='reviewed'){
          const current=await readExclusionIntake(db);
          assert(current.inventory,'awaiting_r4');
          const membership=buildSharedH2Membership(h2,review.results,current.inventory);
          review.h2Enrollment=await saveSharedH2Membership('.tools/dl30-playoff-bo3/h2-membership',membership);
        }
        return {study,verifiedCommitments:results.filter(r=>r.verifiedCommitment).length,...review};
      }
      finally{await application.destroy();}
    }
    return {study,slots:results.length,verifiedCommitments:results.filter(r=>r.verifiedCommitment).length,results};
  }finally{await db.end();}
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  auditPlayoffCommitments(process.argv.slice(2)).then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e.message);process.exitCode=1;});
}
