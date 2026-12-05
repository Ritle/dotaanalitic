import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import audit from '../../docs/evidence/2026-tournament-history-coverage-audit.json' with {type:'json'};

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const json=async path=>JSON.parse(await readFile(path,'utf8'));
const [output]=process.argv.slice(2);
assert(output,'expected new report path');
const metadata=await readFile(audit.sources.metadata.file);
assert.equal(hash(metadata),audit.sources.metadata.sha256);
const rows=JSON.parse(metadata).rows.filter(row=>String(row.leagueid)==='19656');
const byId=new Map(rows.map(row=>[row.match_id,row]));
assert.equal(byId.size,87);
assert.equal(rows.length,byId.size);
const bytes=await readFile('.tools/1win-19656-valve-dec05.json');
const valve=JSON.parse(bytes);
assert.equal(String(valve.info.league_id),'19656');
assert.equal(valve.info.name,'1win Essence I');
const ids=new Set(),extra=[];
const series=[];
for(const item of valve.series_infos){
  const seriesId=String(item.series_id);
  for(const id of item.match_ids){
    assert(!ids.has(id),'duplicate Valve match ID');
    ids.add(id);
    if(byId.has(id)){
      assert.equal(byId.get(id).series_id,seriesId);
    }else{
      const detail=await json('.tools/1win-extra-'+id+'.json');
      assert.deepEqual([detail.id,detail.league,detail.series],[id,'19656',seriesId]);
      assert.deepEqual([...detail.teams].sort(),[item.team_id_1,item.team_id_2].map(String).sort());
      assert(detail.duration>0 && detail.slots===10);
      extra.push(detail);
    }
  }
  series.push({seriesId,mapIds:item.match_ids});
}
assert([...byId.keys()].every(id=>ids.has(id)));
assert.equal(new Set(series.map(s=>s.seriesId)).size,series.length);
const state=await json('.tools/1win-19656-history-state.json');
const report={leagueId:'19656',name:valve.info.name,checkedAt:state.checkedAt,
  valveUrl:'https://www.dota2.com/webapi/IDOTA2League/GetLeagueData/v001?league_id=19656&delay_seconds=0',
  valveSha256:hash(bytes),metadata:audit.sources.metadata,archived:byId.size,confirmedMapIds:ids.size,
  localMatchRows:state.local,previouslyExposedIds:state.exposure,extra,series};
await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
