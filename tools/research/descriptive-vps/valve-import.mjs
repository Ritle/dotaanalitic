import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createDatabase} from '../../../packages/db/dist/index.js';
import {digest} from './store.mjs';
import {importValveBatch} from './valve.mjs';
const [file,expected,...extra]=process.argv.slice(2);
assert(file&&/^[a-f0-9]{64}$/.test(expected??'')&&!extra.length,'Expected file and SHA-256');
const bytes=await readFile(file);assert.equal(digest(bytes),expected,'batch_bytes_changed');
const db=createDatabase(process.env.DESCRIPTIVE_TARGET_URL);
try{console.log(JSON.stringify(await importValveBatch(db,JSON.parse(bytes))));}finally{await db.destroy();}
