import assert from 'node:assert/strict';
import test from 'node:test';
import {checkDatedPanda,scanOrganizer} from '../../tools/research/audit-dl31-organizer-catalog.mjs';

const article=(extra='')=>`<h2>DreamLeague Season 30</h2> Groups BO3
  <h2>ESL Pro Tour Season 26/27 DreamLeague Season 31</h2>
  Tournament Dates: Jan 20 &ndash; 31 One Groupstage into Double Elimination Playoffs ${extra}
  Qualifiers: Jan 2-8 all matches BO3
  <h2>ESL Pro Tour Season 26/27 ESL One Europe</h2> BO3 playoffs`;
const calendar=(extra='')=>`Season 31 Jan 20 &ndash; 31 16 Teams
  DreamLeague Season 31 uses a single groupstage format into a double elimination playoffs.
  ${extra} <script>BO3</script> Finished EUROPE BO3`;
const page=n=>({number:'1',size:'100',total:String(n),hasNext:false});

test('does not borrow BO3 format from nearby editions, qualifiers or script strings',()=>{
  assert.deepEqual(scanOrganizer(article(),calendar()),{
    dates:['2027-01-20','2027-01-31'],teams:16,structure:'one_group_stage_then_double_elimination',
    groupSeriesFormat:'not_stated',qualifierDatesExcluded:['2027-01-02','2027-01-08'],confirmedGroupBo3:null
  });
});

test('marks new group hints for review rather than silently registering slots',()=>{
  assert.equal(scanOrganizer(article('All group series BO3'),calendar()).groupSeriesFormat,'new_format_detail_requires_review');
  assert.equal(scanOrganizer(article(),calendar('Two groups of eight')).confirmedGroupBo3,null);
  assert.throws(()=>scanOrganizer(article(),calendar().replace('16 Teams','24 Teams')),/changed official edition/);
});

test('requires a complete PandaScore page and distinguishes season numbers',()=>{
  const rows=[{serie:{slug:'dreamleague-season-31-2027'}},{serie:{slug:'dreamleague-season-310-2027'}}];
  assert.deepEqual(checkDatedPanda(rows,page(2)),{readRows:2,season31StageMentions:1});
  assert.throws(()=>checkDatedPanda(rows,page(3)),/incomplete/);
  assert.throws(()=>checkDatedPanda(rows,{...page(2),hasNext:true}),/incomplete/);
});
