import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {pinned,sha} from './bo3-premier-details.mjs';
import {captureEvidence,gridCandidate,mergeClockRows,projectGrid,review,validateSources} from './bo5-final-clock.mjs';
export {projectGrid,review};

const archive=['.tools/s3-09-bo5-prestart-sources.json','9d5708ada9c8f804ab0c14bab1b6fe9a0e7d301cadda282be21345aa15f78ff3'];
const parent=['.tools/s309-bo5-bound-map-clocks-r1.json','18ef6d95775c985ca873807567662b12aa4eb334483dc148ba756375c948068c'];
async function capture(){
  const {blastGrid:scope}=await pinned(...archive);
  return {format:'bo5-blast-ix-first-map-input-v1',archiveSha:archive[1],...await captureEvidence(scope)};
}

export function extendCatalogue(catalogue,scope,result,digest){
  assert(catalogue.rows.some(r=>r.matchId===scope.fixture.matchId && r.firstMap===null),'expected an unbound final');
  const rows=mergeClockRows(catalogue,scope,result);
  return {...catalogue,inputs:{...catalogue.inputs,blastIx:{parentSha:parent[1],evidenceSha:digest}},rows};
}

async function main(){
  const [mode,out,input,digest,...rest]=process.argv.slice(2);
  assert(out && !rest.length);
  let data;
  if(mode==='capture'){assert(!input && !digest);data=await capture();}
  else{
    assert(input && /^[a-f0-9]{64}$/.test(digest) && ['review','catalogue','prior-grid'].includes(mode));
    if(mode==='prior-grid'){
      const {blastGrid:scope}=await pinned(...archive);
      assert.equal(digest,scope.bracketSha);
      const grid=projectGrid(await pinned(input,digest));
      const candidate=gridCandidate(scope,grid);
      data={format:'bo5-blast-ix-prior-grid-v1',archiveSha:archive[1],inputSha:digest,
        fetchedAt:scope.bracketFetched,matchId:scope.fixture.matchId,node:grid.node?.id??null,
        started:grid.node?.started??null,listedMaps:grid.node?.maps??[],status:candidate?'candidate':'unavailable',
        reason:candidate?null:'native_final_missing_or_inconsistent'};
    }else{
      const [{blastGrid:scope},evidence]=await Promise.all([pinned(...archive),pinned(input,digest)]);
      assert(evidence.format==='bo5-blast-ix-first-map-input-v1' && evidence.archiveSha===archive[1]);
      validateSources(scope,evidence);
      const result=review(scope,evidence);
      data=mode==='review'?{format:'bo5-blast-ix-first-map-review-v1',inputSha:digest,archiveSha:archive[1],...result}:
        extendCatalogue(await pinned(...parent),scope,result,digest);
    }
  }
  const bytes=JSON.stringify(data,null,2)+'\n';
  await writeFile(out,bytes,{flag:'wx'});console.log(sha(bytes));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)await main();
