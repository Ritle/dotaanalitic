import assert from 'node:assert/strict';
import {test} from 'node:test';
import {auditCoverage,mergeArchives} from '../../tools/research/bo3-early-archive-coverage.mjs';

const start='100',end='200';
const keys=['1/2/3/4/5','6/7/8/9/10'];
const map={id:'1',league:'10',series:'opendota:2',start,end,keys,radiant:'8',dire:'9',radiantWon:true,sha256:'first'};

test('deduplicates identical facts across revisions and excludes conflicting map evidence',()=>{
  const result=mergeArchives([
    {source:'a',maps:[map,{...map,id:'2'}]},
    {source:'b',maps:[{...map,sha256:'second'},{...map,id:'2',radiantWon:false}]}
  ]);
  assert.equal(result.matches.length,1);
  assert.deepEqual(result.matches[0].sources,[{source:'a',sha256:'first'},{source:'b',sha256:'second'}]);
  assert.equal(result.conflicts[0].id,'2');
});

test('matches both sides independent of orientation and applies time, league, and series exclusions',()=>{
  const targets=[{id:'99',league:'20',cutoff:'300',keys:[...keys].reverse()}];
  const [r]=auditCoverage(targets,[
    map,{...map,id:'2',league:'20'},{...map,id:'3',end:'300'},
    {...map,id:'4',series:'opendota:99'},{...map,id:'5',keys:[keys[0],'6/7/8/9/11']},
    {...map,id:'6',league:null}
  ],['20']);
  assert.equal(r.earlierProMaps,2);
  assert.deepEqual(r.candidates.map(m=>m.id),['1']);
});
