import {z} from 'zod';

const text=z.string().trim().min(1).max(128);
const count=z.number().int().nonnegative();
const id=z.string().regex(/^[1-9]\d{0,18}$/);
const pick=z.object({name:text.nullable(),hero:text,onHero:count,total:count}).strict()
  .refine(p=>p.onHero<=p.total);
const side=z.object({team:text,side:z.enum(['radiant','dire']),picks:z.array(pick).length(5),
  bans:z.array(text).max(14)}).strict();
const map=z.object({id,start:z.iso.datetime(),fetchedAt:z.iso.datetime(),h2InputsReady:z.boolean(),
  sides:z.tuple([side,side])}).strict().refine(m=>m.sides[0].side==='radiant' && m.sides[1].side==='dire' &&
    m.sides[0].team!==m.sides[1].team && m.start<m.fetchedAt &&
    new Set(m.sides.flatMap(s=>s.picks.map(p=>p.hero))).size===10);

export const Bo5ArchiveSchema=z.object({
  format:z.literal('draft-lab-bo5-archive-v1'),event:text,series:id,archiveSha:z.string().regex(/^[a-f0-9]{64}$/),
  historyMaps:count,historyThrough:z.iso.datetime(),independentTest:z.literal(false),scoringAllowed:z.literal(false),
  maps:z.array(map).min(3).max(5)
}).strict().refine(r=>{
  const teams=new Set(r.maps[0]?.sides.map(s=>s.team));
  return new Set(r.maps.map(m=>m.id)).size===r.maps.length &&
    r.maps.every((m,i)=>m.start>(r.maps[i-1]?.start??r.historyThrough) && m.sides.every(s=>teams.has(s.team)));
});
