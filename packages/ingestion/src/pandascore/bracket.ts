import {z} from 'zod';
import {PandaIdSchema} from './schemas.js';

const timestamp=z.iso.datetime({offset:true});
export const BracketPage=z.array(z.object({id:PandaIdSchema}).passthrough()).max(100);
const team=z.object({type:z.literal('Team'),opponent:z.object({id:PandaIdSchema})});
const edge=z.object({type:z.enum(['winner','loser']),match_id:PandaIdSchema});
const match=z.object({
  id:PandaIdSchema,tournament_id:PandaIdSchema,status:z.string(),opponents:z.array(team).max(2),
  previous_matches:z.array(edge).max(2)
});
const final=match.extend({match_type:z.literal('best_of'),number_of_games:z.literal(5),scheduled_at:timestamp,
  games:z.array(z.object({position:z.number().int().positive(),status:z.string(),begin_at:timestamp.nullable()})).min(1),
  end_at:timestamp.nullable(),forfeit:z.boolean().optional(),winner_id:PandaIdSchema.nullish()});
const feeder=match.extend({status:z.literal('finished'),end_at:timestamp,winner_type:z.literal('Team'),winner_id:PandaIdSchema});
export interface FinalWatch {matchId:string;tournamentId:string;scheduledAt:Date;announcedIds:string[]}
type Resolution={status:'waiting'|'started'|'conflict'}|{status:'ready';upperMatch:string;lowerMatch:string;upperTeam:string;lowerTeam:string;
  evidence:{target:z.output<typeof final>;upper:z.output<typeof feeder>;lower:z.output<typeof feeder>}};

/** The upper-final loser must feed the lower final. Array order and team names are irrelevant. */
export function resolveBo5Final(watch:FinalWatch,page:z.output<typeof BracketPage>,fetchedAt:string):Resolution {
  const rows=new Map(page.map(row=>[row.id,row]));
  if(rows.size!==page.length)return {status:'conflict'};
  const parsed=final.safeParse(rows.get(watch.matchId));
  if(!parsed.success)return {status:'waiting'};
  const target=parsed.data;
  if(target.tournament_id!==watch.tournamentId)return {status:'conflict'};
  if(['running','finished'].includes(target.status)||target.end_at||target.winner_id||target.forfeit||
    target.games.some(g=>g.begin_at!==null||['running','finished'].includes(g.status)))return {status:'started'};
  if(target.status!=='not_started'||target.games.some(g=>g.status!=='not_started'))return {status:'waiting'};
  if(target.games.filter(g=>g.position===1).length!==1)return {status:'waiting'};
  const fetched=Date.parse(fetchedAt);
  if(Date.parse(target.scheduled_at)!==watch.scheduledAt.getTime())return {status:'conflict'};
  if(!Number.isFinite(fetched)||fetched>=watch.scheduledAt.getTime())return {status:'waiting'};
  const edges=target.previous_matches;
  if(edges.length!==2||edges.some(e=>e.type!=='winner'))return {status:'waiting'};
  const [first,second]=edges;
  if(first!.match_id===second!.match_id||edges.some(e=>e.match_id===target.id))return {status:'conflict'};
  const a=feeder.safeParse(rows.get(first!.match_id)),b=feeder.safeParse(rows.get(second!.match_id));
  if(!a.success||!b.success)return {status:'waiting'};
  const feeds=(from:string,to:z.output<typeof feeder>)=>to.previous_matches.some(e=>e.type==='loser'&&e.match_id===from);
  const ab=feeds(a.data.id,b.data),ba=feeds(b.data.id,a.data);
  if(ab===ba)return {status:'conflict'};
  const [upper,lower]=ab?[a.data,b.data]:[b.data,a.data];
  for(const row of [upper,lower]){
    const ids=row.opponents.map(o=>o.opponent.id);
    if(row.tournament_id!==target.tournament_id||new Set(ids).size!==2||!ids.includes(row.winner_id)||
      Date.parse(row.end_at)>fetched)return {status:'conflict'};
  }
  const upperLoser=upper.opponents.find(o=>o.opponent.id!==upper.winner_id)!.opponent.id;
  if(Date.parse(upper.end_at)>Date.parse(lower.end_at)||!lower.opponents.some(o=>o.opponent.id===upperLoser))return {status:'conflict'};
  const winners=new Set([upper.winner_id,lower.winner_id]);
  const named=target.opponents.map(o=>o.opponent.id);
  if(winners.size!==2||[...watch.announcedIds,...named].some(id=>!winners.has(id))||
    new Set(named).size!==named.length)return {status:'conflict'};
  if(named.length!==2)return {status:'waiting'};
  return {status:'ready',upperMatch:upper.id,lowerMatch:lower.id,upperTeam:upper.winner_id,lowerTeam:lower.winner_id,
    evidence:{target,upper,lower}};
}
