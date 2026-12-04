import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import pg from 'pg';

export const sha = value => createHash('sha256').update(value).digest('hex');
export async function pinned(path,digest){
  const bytes=await readFile(path); assert.equal(sha(bytes),digest,path); return JSON.parse(bytes);
}

export async function readSnapshot(connectionString,read,timeouts={}){
  assert(connectionString,'DATABASE_URL required');
  const client=new pg.Client({...timeouts,connectionString,options:'-c default_transaction_read_only=on'});
  await client.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await read(client);
  }finally{try{await client.query('ROLLBACK');}finally{await client.end();}}
}
