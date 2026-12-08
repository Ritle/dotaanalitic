import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {reviewPlayoffs} from '../../tools/research/playoff-stage-disclosure.mjs';
import {sha} from '../../tools/research/research-inputs.mjs';

test('a playoff-only review searches all league series but counts only playoff BO3s',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'playoff-scope-'));
  const time=s=>new Date(s*1000).toISOString();
  const maps=[],series=[],fixtures=[];
  function addSeries(id,start,format,pair,include){
    const games=[],ids=[];
    for(let i=0;i<Math.ceil(format/2);i++){
      const s=start+i*100,mapId=String(Number(id)*10+i);
      maps.push({series_id:id,match_id:mapId,series_type:(format-1)/2,start_time:s,duration:50,
        radiant_team_id:String(pair[0]),dire_team_id:String(pair[1])});
      games.push({position:i+1,beginAt:time(s),endAt:time(s+50),nativeId:null});
      ids.push(mapId);
    }
    series.push({seriesId:id,maps:ids});
    if(include)fixtures.push({meetingId:id,stage:20,format,status:'finished',forfeit:false,opponents:pair,
      beginAt:games[0].beginAt,endAt:games.at(-1).endAt,games});
  }
  addSeries('1',100,3,[10,20],true);
  addSeries('2',400,5,[10,30],true);
  addSeries('3',1000,3,[40,50],false);
  const rows=fixtures.map(f=>({...f,opponents:f.opponents.map(String),begin:f.beginAt,end:f.endAt,
    previous:f.meetingId==='2'?[{id:'1',type:'winner'}]:[]}));
  const ids={pandaScoreMeetingIds:['1'],openDotaSeriesIds:['1'],mapIds:series[0].maps};
  const data={archive:{leagueId:'7',edition:'8',listed:2,fixtures,maps,series,nodeCount:0},
    stage:{source:{endpoint:'/tournaments/20/brackets?sort=-id&page=1&per_page=100'},rows},
    ledger:{ids,hits:{pandaScoreMeetingIds:[],openDotaSeriesIds:[],mapIds:[]},revisions:[]},
    panel:{rows:[{meetingId:'1',year:2021,leagueId:'7',possible:true}]}};
  const inputs={};
  try{
    for(const [key,value] of Object.entries(data)){
      const bytes=JSON.stringify(value),name=key+'.json';
      await writeFile(join(dir,name),bytes);
      inputs[key]=[name,sha(bytes)];
    }
    const policy={inputs,leagueId:'7',editionId:'8',stageId:20,format:'test',priorReviews:[],wholeLeague:false};
    const output=join(dir,'report.json');
    await reviewPlayoffs(policy,[dir,output]);
    const report=JSON.parse(await readFile(output,'utf8'));
    assert.equal(report.coverage.total.denominator,1);
    assert.deepEqual(report.coverage.total.removedIds,['1']);
    await assert.rejects(reviewPlayoffs({...policy,wholeLeague:true},[dir,join(dir,'all.json')]),assert.AssertionError);
  }finally{await rm(dir,{recursive:true,force:true});}
});
