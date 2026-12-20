import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createDatabase} from '../../../packages/db/dist/index.js';
import {digest,importSnapshot} from './store.mjs';
const [file,expected,...extra]=process.argv.slice(2);
assert(file&&/^[a-f0-9]{64}$/.test(expected??'')&&!extra.length,'Expected file and SHA-256');
const bytes=await readFile(file);assert.equal(digest(bytes),expected,'snapshot_bytes_changed');
const db=createDatabase(process.env.DESCRIPTIVE_TARGET_URL);
try{console.log(JSON.stringify(await importSnapshot(db,JSON.parse(bytes))));}finally{await db.destroy();}
