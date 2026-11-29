import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {createDatabase} from '../../packages/db/dist/index.js';
import {PostgresProviderBudget} from '../../packages/ingestion/dist/index.js';
import {pinned,sha} from './bo3-premier-details.mjs';
import {sourceQuery,verifyPage} from './bo3-fresh-paired-source.mjs';
import {requestExplorer} from './bo3-fresh-history-source.mjs';
import {classify,feederOutcome} from './bo5-finalist-routes.mjs';
import {compareFinal,summarize} from './bo5-upper-bracket-comparison.mjs';

const root='.tools/bo5-inventory-20261128';
const pins={
  elo:['.tools/s3-09-bo5-history-replay.json','bf1d9645f3c8d2686bb84a6820e99a174ed73321bfcf3d491af7d699f8eeb90a'],
  archive:[root+'/s3-09-bo5-archive-20261128.json','109ca8e5bd4b9eb47cbe814603f2b24ea7f370ff80a6e8eb2659ba7aa51a3887'],
  routes:['.tools/s3-09-bo5-finalist-routes.json','57b8e3945159a8d21dd842b3f303cf81f39693b31ca1b7e4d25ed6f65f46d92c'],
  blast:['.tools/s3-09-bo5-blast6-final.json','571c4e754cd1297a8e5dae9bb4bb71a2d55107903be6e01f221c97258b38b4b0']
};
// Published round labels matched to Valve's edition, dated series, participants and score length.
const labels={
  '955586':{upper:['955150','9338413',3],lower:['955343','9216247',2],
    url:'https://liquipedia.net/dota2/European_Pro_League/24'},
  '1056186':{upper:['1055827','8254145',2],lower:['1056165','9828897',2],
    url:'https://dltv.org/events/esl-one-birmingham-2026/esl-one-birmingham-2026-southeast-asia-closed-qualifier'},
  '1093773':{upper:['1093307','5017210',2],lower:['1093705','726228',3],
    url:'https://liquipedia.net/dota2/ESL/Challenger_China/3'},
  '1106316':{upper:['1105979','10081680',3],lower:['1106290','9828897',2],
    url:'https://liquipedia.net/dota2/Esports_World_Cup/2026/Southeast_Asia'}
};
const rawFiles={'13256':true,'14268':true,'15728':true,'17381':true,'19575':true};
const same=(a,b)=>assert.deepEqual(a.toSorted(),b.toSorted());

export function confirmTimes(routes,clocks,cutoff) {
  assert.equal(routes.length,2);
  const checked=routes.map(route=>{
    const rows=clocks.filter(m=>(route.fragments??[route.series]).includes(m.series));
    same(rows.map(m=>m.id),route.maps);
    const ordered=rows.toSorted((a,b)=>a.start_time-b.start_time);
    assert.deepEqual(ordered.map(m=>m.id),route.maps);
    assert.equal(ordered[0].start_time,route.start);
    let end=0;
    for(const row of ordered) {
      assert(row.league===route.league && Number.isSafeInteger(row.start_time) && row.start_time>=end);
      assert(Number.isSafeInteger(row.duration) && row.duration>0);
      end=row.start_time+row.duration;
    }
    assert(end<cutoff,'round must finish strictly before final');
    return {...route,end};
  });
  assert(checked[0].end<checked[1].start,'upper final must precede the lower final');
  return checked;
}

async function run(mode,path,out) {
  const [elo,archive,previous,blast]=await Promise.all(Object.values(pins).map(p=>pinned(...p)));
  const corpus=await pinned(...previous.inputs.corpus);
  const byId=new Map(elo.rows.map(r=>[r.id,r]));
  const old=previous.rows.filter(r=>r.kind==='double_elimination' && r.bothVerified).map(route=>{
    const row=byId.get(route.series);
    assert(row.old);
    return compareFinal(route,{...row,researchSeriesProbability:row.probability},
      corpus.plans.flatMap(p=>p.groups).find(g=>g.providerSeriesId===row.id),
      corpus.audit.rows.find(a=>a.providerSeriesId===row.id));
  });
  assert.equal(old.length,12);
  const recovered=[],sources={};
  for(const row of elo.rows.filter(r=>!r.old)) {
    if(row.id==='1064947') {
      assert.equal(row.start,blast.start);
      assert(blast.rest.length===2 && blast.rest.every(r=>Date.parse(r.endedAt)<Date.parse(row.start)));
      recovered.push({series:row.id,edition:row.edition,kind:'separate_semifinals',routes:blast.rest,elo:row.probability});
      continue;
    }
    const file=root+'/league-'+row.league+'.json';
    const rec=await pinned(file,archive.inputs[file]);
    const raw=rec.source.path??(rawFiles[row.league]?'.tools/bo5-bracket33-'+row.league+'.json':'.tools/h3-gqueue-brackets/'+row.league+'.json');
    sources[row.league]=[raw,rec.rawSha256];
    const valve=await pinned(raw,rec.rawSha256);
    assert.equal(String(valve.info.league_id),row.league);
    const native=id=>valve.series_infos.find(s=>String(s.series_id)===id);
    const final=native(row.id), cutoff=Date.parse(row.start)/1000;
    same(final.match_ids.map(String),row.mapIds);
    same([String(final.team_id_1),String(final.team_id_2)],[row.teamAId,row.teamBId]);
    assert.equal(final.series_type,2);
    const graph=classify(valve,row.id);
    const label=labels[row.id];
    let pair;
    if(label) {
      assert.equal(graph.kind,'unknown');
      pair=[label.upper,label.lower];
    } else {
      assert.equal(graph.kind,'double_elimination');
      pair=graph.feeders.map(([node,route],i)=>{
        assert.equal(route,['upper','lower'][i]);
        const id=String(node.series_id);
        if(id==='1048747') {
          assert(row.id==='1048811' && route==='lower' && node.team_2_wins===0 && node.team_1_wins===2);
          assert.equal(String(node.team_id_1),'7119388');
          assert.deepEqual(node.matches.map(m=>[String(m.match_id),String(m.winning_team_id)]),[['8614983405','7119388']]);
          return [id,'7119388'];
        }
        return [id,feederOutcome(node,native(id)).winner];
      });
    }
    const routes=pair.map(([id,winner,expectedMaps])=>{
      const info=native(id),teams=[info.team_id_1,info.team_id_2].map(String);
      if(expectedMaps!==undefined) assert.equal(info.match_ids.length,expectedMaps);
      assert(info.series_type===1 && teams.includes(winner) && id!==row.id);
      const result={series:id,league:row.league,winner,teams,start:info.start_time,maps:info.match_ids.map(String)};
      if(id==='1048747') {
        const first=native('1048711');
        same(teams,[first.team_id_1,first.team_id_2].map(String));
        assert.deepEqual(first.match_ids.map(String),['8614840952']);
        assert.deepEqual(result.maps,['8614983405']);
        return {...result,fragments:['1048711',id],start:first.start_time,maps:['8614840952',...result.maps],
          corroboration:'https://dltv.org/matches/423923/team-spirit-vs-parivision-dreamleague-season-27'};
      }
      return result;
    });
    same(routes.map(r=>r.winner),[row.teamAId,row.teamBId]);
    assert(routes[1].teams.includes(routes[0].teams.find(t=>t!==routes[0].winner)));
    recovered.push({series:row.id,edition:row.edition,kind:label?'published_round_labels':'valve_edges',
      url:label?.url??rec.source.url,cutoff,routes,elo:row.probability});
  }
  assert.equal(recovered.length,10);
  const brackets=recovered.filter(r=>r.kind!=='separate_semifinals');
  const ids=brackets.flatMap(r=>r.routes.flatMap(p=>p.maps)).sort();
  const query=sourceQuery('membership',ids);
  if(mode==='capture') {
    try {
      verifyPage(JSON.parse(await readFile(path)),query);
      return;
    } catch(error) { if(error.code!=='ENOENT') throw error; }
    const db=createDatabase(process.env.DATABASE_URL);
    try {
      const budget=new PostgresProviderBudget(db,{rpm:Number(process.env.OPENDOTA_RPM_BUDGET??45),
        daily:Number(process.env.OPENDOTA_DAILY_BUDGET??2000),monthly:Number(process.env.OPENDOTA_MONTHLY_BUDGET??45000)});
      const receipt=await requestExplorer(query,budget);
      verifyPage(receipt,query);
      await writeFile(path,JSON.stringify(receipt)+'\n',{flag:'wx'});
    } finally {await db.destroy();}
    return;
  }
  assert.equal(mode,'review');
  const bytes=await readFile(path),clocks=verifyPage(JSON.parse(bytes),query);
  const rows=[...old];
  for(const r of brackets) {
    r.routes=confirmTimes(r.routes,clocks,r.cutoff);
    if(r.elo===null) continue;
    const row=byId.get(r.series), upper=r.routes[0].winner;
    const favorite=r.elo===0.5?null:r.elo>0.5?row.teamAId:row.teamBId;
    rows.push({series:r.series,edition:r.edition,league:row.league,upper,favorite,winner:row.teamAWon?row.teamAId:row.teamBId,
      probabilityUpper:upper===row.teamAId?r.elo:1-r.elo,agreement:favorite===null?'tie':favorite===upper?'agree':'disagree'});
  }
  assert.equal(new Set(rows.map(r=>r.series)).size,rows.length);
  const reviewed=new Set(brackets.filter(r=>r.kind==='published_round_labels').map(r=>r.series));
  const report={format:'bo5-expanded-bracket-comparison-v1',registration:'d48062b',independent:false,deployable:false,
    inputs:{...pins,corpus:previous.inputs.corpus,clocks:[path,sha(bytes)]},sources,recovered,rows,
    previous:summarize(old),valveOnly:summarize(rows.filter(r=>!reviewed.has(r.series))),all:summarize(rows),
    disagreements:summarize(rows.filter(r=>r.agreement==='disagree'))};
  const output=JSON.stringify(report,null,2)+'\n';
  await writeFile(out,output,{flag:'wx'});console.log(sha(output),report.valveOnly,report.all,report.disagreements);
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await run(...process.argv.slice(2));
