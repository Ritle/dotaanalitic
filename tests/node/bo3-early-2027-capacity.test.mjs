import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {capacity,playoffBo3BeforeBo5Final,projectBlastSlots,windowCapacity} from '../../tools/research/bo3-early-2027-capacity.mjs';

const json=path=>JSON.parse(readFileSync(new URL(path,import.meta.url)));
const source=json('../../docs/evidence/s3-09-bo3-early-2027-format-sources.json');
const policy=json('../../tools/research/series-validation-policy.json');
const e=policy.evaluation;
const slot=s=>'<span class="text-neutral font-style-body-b3">'+s+'</span>';
const fixture=['A','B','C','D'].flatMap(x=>Array(5).fill('Group '+x+' \u00b7 <span>round</span>'))
  .concat(['Seeding Match 1','Seeding Match 2','Match 1','Match 2',
    'UB Quarter Final 1','UB Quarter Final 2','UB Semi Final 1','UB Semi Final 2',
    'LB Quarter Final 1','LB Quarter Final 2','UB Final','LB Semi Final','LB Final','Grand Final']);

test('projects all 34 public bracket slots without relying on placeholder start times',()=>{
  assert.deepEqual(projectBlastSlots(fixture.map(slot).join('')),source.blastSlamX.publishedSlotCounts);
  assert.throws(()=>projectBlastSlots(fixture.slice(1).map(slot).join('')),/incomplete/);
  assert.throws(()=>projectBlastSlots([...fixture,'Grand Final'].map(slot).join('')),/duplicate/);
});

test('excludes the BO5 final and counts lower-bracket starters once',()=>{
  assert.equal(playoffBo3BeforeBo5Final(6,0),9);
  assert.equal(playoffBo3BeforeBo5Final(8,4),17);
  assert.equal(playoffBo3BeforeBo5Final(8,0),13);
});

test('requires both sufficient volume and more than one edition, and raises the denominator floor above 125',()=>{
  assert.equal(windowCapacity(100,1,e).possibleOnVolume,false);
  assert.equal(windowCapacity(99,2,e).possibleOnVolume,false);
  assert.equal(windowCapacity(125,2,e).requiredCoveragePct,80);
  assert.equal(windowCapacity(148,3,e).minimumRequired,119);
});

test('separates official counts from secondary formats and unknown FISSURE slots',()=>{
  const report=capacity(source,policy);
  assert.equal(report.countByEvent.blastSlamX.organizerDescribedBo3Slots,29);
  assert.equal(report.countByEvent.blastSlamX.scenarioTotal,33);
  assert.equal(report.countByEvent.fissure.officialFormatCount,null);
  assert.equal(report.countByEvent.dreamLeague31.organizerVerifiedBo3Count,null);
  assert.equal(report.countByEvent.dreamLeague31.scenarioTotal,73);
  assert.equal(report.windows.februaryUsingExplicitBlast.maxMissing,2);
  assert.equal(report.windows.februaryUsingSecondaryBlast.addToPlanAtCoverageFloor,19);
  assert.equal(report.windows.marchStressIfDl31GroupsAreNotBo3.possibleOnVolume,false);
  assert.equal(report.fullyReconciledNewFixtureIds,0);
  assert.equal(report.registrationPerformed,false);
});

test('refuses overlap between official and secondary series or new unreviewed sources',()=>{
  const extra=structuredClone(source);
  extra.blastSlamX.secondaryBo3Stages.push('groupA');
  assert.throws(()=>capacity(extra,policy),/double-counts/);
  assert.throws(()=>capacity({...source,eventAndFixtureIdsReconciledWithR2:true},policy),/false/);
});
