import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {decodeSources,signature} from '../../tools/research/bo3-vps/accounts-service/service.mjs';
import {serverReport} from '../../tools/research/bo3-vps/accounts.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const cutoff='2026-12-19T13:00:00.001Z';
function receipt(kind) {
  const catalogue=kind==='catalogue';
  const name=catalogue?'dota-team-player-catalogue-test.json':'shared-confirmed-lineups-v1-pc2.json';
  const format=catalogue?'shared-team-player-catalogue-v1':'shared-confirmed-lineups-v1';
  const body=Buffer.from(JSON.stringify(catalogue?{format,players:[],teams:[]}:{format,origin:'pc2',lineups:[],unavailable:[]}));
  const index=Buffer.from(JSON.stringify({format:'shared-research-report-v1',name,reportFormat:format,sha256:sha(body)}));
  return {kind,index,indexSha:sha(index),body,publishedAt:'2026-12-19T13:00:00.000123Z'};
}
test('both registry receipts must be intact and strictly earlier than the cycle',()=>{
  const cat=receipt('catalogue'),peer=receipt('peer');
  const output=decodeSources([peer,cat],cutoff);
  assert.equal(output.catalogue.sha256,sha(cat.body));
  assert.equal(output.publication.sha256,sha(peer.body));
  for(const rows of [[cat],[peer], [cat,peer,peer], [{...cat,publishedAt:cutoff},peer],
      [cat,{...peer,publishedAt:cutoff}], [{...cat,indexSha:'0'.repeat(64)},peer],
      [cat,{...peer,body:Buffer.from('{}')}],[{...cat,body:Buffer.from('{}')},peer]])
    assert.throws(()=>decodeSources(rows,cutoff));
});

test('same data can reuse a report across pages only with identical release, lookups and decisions',()=>{
  const data={page:'40',cutoff,team:'10',stage:'1',review:[{id:'25',name:'AAA',anchor:null,blocked:false}]};
  const rev=sha('service'),catalogue=sha('catalogue'),peer=sha('peer');
  const key=signature([data],rev,[catalogue,peer]);
  assert.equal(signature([{...data,page:'41',cutoff:'2026-12-19T13:04:00Z'}],rev,[catalogue,peer]),key);
  for(const change of [{stage:'2'},{team:'11'},{review:[{...data.review[0],blocked:true}]}])
    assert.notEqual(signature([{...data,...change}],rev,[catalogue,peer]),key);
  assert.notEqual(signature([data],sha('other'),[catalogue,peer]),key);
  assert.notEqual(signature([data],rev,[sha('changed'),peer]),key);
  assert.notEqual(signature([data],rev,[catalogue,sha('changed')]),key);
});

test('operator sees the current check and original report, never a stale or altered record',async()=>{
  const read=rows=>serverReport({query:async()=>({rows})});
  const body=JSON.stringify({page:'5',cutoff,teams:[]});
  const entry={body,origin:'5',page:'7',fetched_at:new Date('2026-12-19T13:05:00Z'),digest:sha(body),input_sha:sha('inputs')};
  const {result}=await read([entry]);
  assert.equal(result.computedOn,'5');
  assert.equal(result.page,'7');
  assert.equal(result.cutoff,entry.fetched_at.toISOString());
  await assert.rejects(read([]),/pending/);
  for(const change of [{origin:'6'},{body:body+' '},{fetched_at:new Date('2026-01-01')}])
    await assert.rejects(read([{...entry,...change}]));
});
