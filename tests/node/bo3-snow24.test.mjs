import assert from 'node:assert/strict';
import test from 'node:test';
import {matchSlot} from '../../tools/research/reconcile-snow24.mjs';

const game={position:1,status:'finished',forfeit:false,beginAt:'2024-07-28T07:00:00Z',endAt:'2024-07-28T08:00:00Z',nativeId:null};
const start=Date.parse(game.beginAt),end=Date.parse(game.endAt);
const map={id:'101',teamPair:'10,20',start:start+60000,end:end-60000};
test('preserves multiple native maps for one game until an explicit ID resolves it',()=>{
  const rows=[map,{...map,id:'102'}];
  assert.deepEqual(matchSlot(game,'10,20',rows),['101','102']);
  assert.deepEqual(matchSlot({...game,nativeId:'102'},'10,20',rows),['102']);
});
test('does not borrow a parallel fixture or a map on the time boundary',()=>{
  assert.deepEqual(matchSlot(game,'10,20',[{...map,teamPair:'20,30'},{...map,start:end,end:end+60000}]),[]);
});
