import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import inventory from '../../docs/evidence/1win-essence-i-map-inventory.json' with {type:'json'};
import audit from '../../docs/evidence/2026-tournament-history-coverage-audit.json' with {type:'json'};
import report from '../../docs/evidence/1win-essence-i-players.json' with {type:'json'};

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function verifiedFile(path,sha){
  const bytes=await readFile(path);
  assert.equal(hash(bytes),sha);
  return JSON.parse(bytes.toString().trimStart());
}
const valve=await verifiedFile('.tools/1win-19656-valve-dec05.json',inventory.valveSha256);
const calendar=await verifiedFile(audit.sources.calendar.file,audit.sources.calendar.sha256);
const catalogue=calendar.stages.filter(s=>s.league==='1win Essence' && s.edition==='Season 1 2026');
const labels={'Group A':'Группа A','Group B':'Группа B','Decider Stage':'Решающая стадия','Playoffs':'Плей-офф'};
assert.equal(catalogue.length,4);
const stages=new Map(catalogue.map(s=>[s.id,{tournamentId:s.id,externalLeagueId:report.league,
  stage:'1win Essence I · '+labels[s.name],reviewedAt:report.checkedAt,
  revision:hash(JSON.stringify([report,valve.info.league_id,audit.sources.calendar.sha256,inventory.valveSha256])),maps:[]}]));
const reviewed=new Map(report.maps.map(m=>[m.id,m]));
const seen=new Set();
for(const group of valve.node_groups.flatMap(g=>g.node_groups)){
  for(const node of group.nodes){
    for(const entry of node.matches){
      const id=entry.match_id,proof=reviewed.get(id);
      assert(proof && !seen.has(id) && proof.seriesId===String(node.series_id));
      seen.add(id);
      if(proof.issue)continue;
      const cached=JSON.parse(await readFile('.tools/1win-essence-i-player-protocols/'+id+'-od.json','utf8'));
      assert.equal(cached.sha,proof.odSha);
      assert.equal(cached.data.match_id,id);
      assert.equal(cached.data.duration,entry.duration);
      const start=cached.data.start_time*1000;
      const candidates=catalogue.filter(s=>Date.parse(s.beginAt)<=start && start<Date.parse(s.endAt) &&
        (!group.name||s.name===group.name));
      assert.equal(candidates.length,1,'ambiguous calendar stage '+id);
      const accounts=proof.slots.map(p=>p.account);
      assert.equal(new Set(accounts).size,10);
      stages.get(candidates[0].id).maps.push({matchId:id,startedAt:new Date(start).toISOString(),
        endedAt:new Date(start+entry.duration*1000).toISOString(),accounts});
    }
  }
}
assert.equal(seen.size,inventory.confirmedMapIds);
const result=[...stages.values()];
assert.equal(result.flatMap(s=>s.maps).length,87);
await writeFile(process.argv[2],JSON.stringify(result,null,2)+'\n',{flag:'wx'});
console.log(result.map(s=>[s.stage,s.maps.length]));
