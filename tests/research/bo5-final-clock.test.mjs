import assert from 'node:assert/strict';
import {test} from 'node:test';
import {selectScope,applyClock,validateSources,review} from '../../tools/research/bo5-final-clock.mjs';

const scope={fixture:{editionId:'10',matchId:'11',stageId:'12',teamIds:[],scheduledAt:'2026-01-01T16:00:00Z'},
  editionName:'Synthetic Cup',league:'13',node:14,feeders:[{route:'upper',node:15},{route:'lower',node:16}],
  gridSha:'a'.repeat(64),gridFetchedAt:'2026-01-01T17:00:00Z',scheduleSha:'b'.repeat(64)};
const index={format:'bo5-final-clock-scopes-v1',scopes:[scope]};
const result={status:'verified',matchId:'11',stage:'12',teams:['21','22'],nativeLeague:'13',nativeSeries:'23',
  firstMap:'24',firstMapAt:'2026-01-01T16:00:03.000Z'};
const parent={format:'bo5-bound-map-clocks-v1',inputs:{},rows:[]};
const proof={parentSha:'c'.repeat(64),evidenceSha:'d'.repeat(64),scopeSha:'e'.repeat(64)};
test('a scheduled final can be replayed with just the fixture receipt until its first game finishes',()=>{
  const evidence={sources:{panda:{url:'https://api.pandascore.co/matches/11',rawSha:proof.evidenceSha,
    fetchedAt:'2026-01-01T16:00:00Z'}},grid:null,maps:[],
    panda:{match:'11',stage:'12',edition:'10',format:5,title:'Grand Final',status:'not_started',
      teams:['21','22'],forfeit:false,games:[]}};
  validateSources(scope,evidence);
  assert.deepEqual(review(scope,evidence),{status:'unavailable',reason:'fixture_not_started',
    firstMap:null,firstMapAt:null});
  evidence.panda.status='running';
  evidence.panda.games=[{position:1,status:'finished',forfeit:false}];
  assert.throws(()=>validateSources(scope,evidence),/missing source/);
});
test('selects the registered final of the selected edition and refuses ambiguous and foreign targets',()=>{
  assert.equal(selectScope(index,'10','11').league,'13');
  for(const args of [[index,'99','11'],[index,'10','99'],[{...index,scopes:[scope,scope]},'10','11']])
    assert.throws(()=>selectScope(...args));
  assert.throws(()=>selectScope({...index,scopes:[scope,{...scope,fixture:{...scope.fixture,matchId:'33'}}]},'10','11'));
  assert.throws(()=>selectScope({...index,scopes:[scope,{...scope,fixture:{...scope.fixture,editionId:'34',matchId:'33'}}]},'10','11'));
});
test('appends a new final, fills a pending one, and replay of an exact binding is idempotent',()=>{
  const added=applyClock(parent,scope,result,proof);
  assert.equal(added.rows[0].nativeSeries,'23');assert.equal(parent.rows.length,0);
  assert.equal(applyClock(added,scope,{...result,teams:['22','21']},proof),added);
  const pending={...parent,rows:[{...added.rows[0],firstMap:null,firstMapAt:null,nativeSeries:null,teams:['22']}]};
  assert.deepEqual(applyClock(pending,scope,result,proof).rows,added.rows);
});
test('conflicts or missing evidence never change an existing catalogue',()=>{
  const added=applyClock(parent,scope,result,proof);
  for(const patch of [{status:'unavailable'},{firstMap:'25'},{firstMapAt:'2026-01-01T16:00:04.000Z'},{teams:['21','88']},{nativeLeague:'88'}])
    assert.throws(()=>applyClock(added,scope,{...result,...patch},proof));
  assert.throws(()=>applyClock({...parent,rows:[{...added.rows[0],matchId:'88'}]},scope,result,proof));
  assert.equal(added.rows[0].firstMap,'24');
});
