import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {demoInput,specSha256} from './direct-elo-bo3-assessment.mjs';
import {SERIES_RELEASE_SCOPE} from './series-release-scope.mjs';

const {z}=createRequire(new URL('../../packages/contracts/package.json',import.meta.url))('zod');
export const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export const encode=value=>Buffer.from(JSON.stringify(value,null,2)+'\n');
export const manifestSha256='890f528f3bd903c381037087cff65cb2c01dc64bca18b0bf477cacb7b45684f5';
export const hashSchema=z.string().regex(/^[0-9a-f]{64}$/);
const id=z.string().regex(/^[1-9]\d{0,18}$/);
const key={seriesId:id,editionId:id,teamAId:id,teamBId:id};
const document=(format,row)=>z.object({format:z.literal(format),syntheticOnly:z.literal(true),rows:z.array(row)}).strict();
const inventory=document('synthetic-bo3-denominator-v1',z.object({...key,bestOf:z.literal(3),tier:z.literal(1),
  startedAt:z.iso.datetime({precision:3}),completedAt:z.iso.datetime({precision:3}),mapIds:z.array(id).min(2).max(3)}).strict());
const features=document('synthetic-bo3-features-v1',z.discriminatedUnion('status',[
  z.object({...key,status:z.literal('ready'),difference:z.number()}).strict(),
  z.object({...key,status:z.literal('unavailable'),reason:z.string().trim().min(1)}).strict()
]));
const outcomes=document('synthetic-bo3-outcomes-v1',z.object({...key,
  maps:z.array(z.object({mapId:id,winnerTeamId:id}).strict()).min(2).max(3)}).strict());

// This generator stands in for a source custodian; the registration command only sees the receipt.
export function makeFixture() {
  const source=demoInput().rows;
  const lists={inventory:[],features:[],outcomes:[]};
  for(const [index,row] of [...source,{...source[0],seriesId:'401'}].entries()) {
    const identity={seriesId:row.seriesId,editionId:row.editionId,teamAId:'101',teamBId:'102'};
    const winner=row.teamAWon?identity.teamAId:identity.teamBId;
    const loser=row.teamAWon?identity.teamBId:identity.teamAId;
    const maps=(index%2?[winner,loser,winner]:[winner,winner]).map((winnerTeamId,i)=>({
      mapId:String(BigInt(row.seriesId)*10n+BigInt(i+1)),winnerTeamId}));
    lists.inventory.push({...identity,bestOf:3,tier:1,startedAt:row.startedAt,completedAt:row.completedAt,mapIds:maps.map(m=>m.mapId)});
    lists.features.push(index===source.length?{...identity,status:'unavailable',reason:'INSUFFICIENT_PLAYER_HISTORY'}:
      {...identity,status:'ready',difference:row.difference});
    lists.outcomes.push({...identity,maps});
  }
  return Object.fromEntries(Object.entries(lists).map(([name,rows])=>[name,encode({
    format:'synthetic-bo3-'+(name==='inventory'?'denominator':name)+'-v1',syntheticOnly:true,rows})]));
}

function indexRows(schema,bytes) {
  const {rows}=schema.parse(JSON.parse(bytes));
  const index=new Map(rows.map(row=>[row.seriesId,row]));
  assert.equal(index.size,rows.length,'duplicate series');
  return index;
}
function boundRow(index,match) {
  const row=index.get(match.seriesId);
  assert(row && row.editionId===match.editionId && row.teamAId===match.teamAId && row.teamBId===match.teamBId,
    'series, edition or team orientation mismatch');
  return row;
}
function registrationRows(inventoryBytes,featureBytes,excludedEditions) {
  const matches=indexRows(inventory,inventoryBytes),ratings=indexRows(features,featureBytes),mapIds=new Set();
  assert(matches.size>0 && matches.size===ratings.size,'feature denominator mismatch');
  for(const match of matches.values()) {
    boundRow(ratings,match);
    assert(!excludedEditions.includes(match.editionId) && BigInt(match.teamAId)<BigInt(match.teamBId),'ineligible edition or teams');
    assert(match.startedAt<match.completedAt && match.completedAt<SERIES_RELEASE_SCOPE.completedBefore,'series timing');
    for(const mapId of match.mapIds) {
      assert(!mapIds.has(mapId),'duplicate map');
      mapIds.add(mapId);
    }
  }
  return {matches,ratings};
}

export function preparePlan(inventoryBytes,featureBytes,outcomeSha256,adapterSha256,spec) {
  registrationRows(inventoryBytes,featureBytes,spec.scope.excludedDevelopmentEditionIds);
  return {format:'registered-bo3-fixture-plan-v1',syntheticOnly:true,deployable:false,
    specSha256,manifestSha256,adapterSha256:hashSchema.parse(adapterSha256),
    inventorySha256:sha(inventoryBytes),featuresSha256:sha(featureBytes),outcomeSha256:hashSchema.parse(outcomeSha256)};
}

export function bindAssessment(plan,inventoryBytes,featureBytes,labelBytes,spec) {
  assert.equal(sha(labelBytes),plan.outcomeSha256,'outcome receipt mismatch');
  assert.equal(sha(inventoryBytes),plan.inventorySha256,'changed denominator');
  assert.equal(sha(featureBytes),plan.featuresSha256,'changed features');
  const {matches,ratings}=registrationRows(inventoryBytes,featureBytes,spec.scope.excludedDevelopmentEditionIds);
  const labels=indexRows(outcomes,labelBytes);
  assert.equal(labels.size,matches.size,'outcome denominator mismatch');
  const rows=[];
  for(const match of matches.values()) {
    const {seriesId,editionId,startedAt,completedAt}=match;
    const feature=ratings.get(seriesId),label=boundRow(labels,match);
    assert.deepEqual(label.maps.map(m=>m.mapId),match.mapIds,'map list mismatch');
    let a=0,b=0;
    for(const map of label.maps) {
      assert(a<2 && b<2,'map after terminal score');
      if(map.winnerTeamId===match.teamAId) a++;
      else {assert.equal(map.winnerTeamId,match.teamBId,'winner outside registered teams'); b++;}
    }
    assert(a===2 || b===2,'incomplete BO3');
    rows.push(feature.status==='unavailable'?{seriesId,editionId,status:'unavailable',reason:feature.reason}:
      {seriesId,editionId,status:'ready',startedAt,completedAt,difference:feature.difference,teamAWon:a===2});
  }
  return {format:'synthetic-direct-elo-bo3-input-v1',syntheticOnly:true,bestOf:3,tier:1,inventoryComplete:true,rows};
}
