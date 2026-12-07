import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {review as reviewCalendar} from './review-bo3-2021-calendar.mjs';
import {reviewFragments} from './review-epic-2020-fragments.mjs';

const pins={
  calendar:['.tools/pc2-capacity-2021.json','2b7ac346f16ae345a89c4cdeeb6ad16cdc2ca141f62522ffb3a08487e1c429a9'],
  panel:['.tools/s309-bo3-independent-capacity-20261207-r1.json','7b4c3f00763bef334f4808e13071f9d0007e63a650d25dad24a1059a7422a110'],
  valve:['.tools/singapore-fragment-valve-r1.json','462aa536e67afa420529c7180c5f1576c44ed32946ce6bf2e4ad4850bf46f2fe'],
  slots:['.tools/singapore-fragment-slots-r1.json','727177f79b0c6beee8ceb6e21310356e9aa89a84838b537eead57bdc80b81017']
};

const [output,...extra]=process.argv.slice(2);
assert(output && !extra.length,'expected a new output file');
const report=await reviewFragments({league:'12906',pins,reviewCalendar,played:17,stage:5631,
  pendingIds:['587880'],format:'singapore-2021-fragment-audit-v1'});
await writeFile(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log(report.summary);
