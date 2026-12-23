import {createHash} from 'node:crypto';
import {TournamentReviewListSchema} from '@dota/contracts';
import {discoveryQuery} from '@dota/ingestion';

export type TournamentMapReceipt={body:string;digest:string;league_id:string;checked:Date};
export function parseReviewList(r:TournamentMapReceipt,tournamentId:string){
 if(createHash('sha256').update(r.body).digest('hex')!==r.digest)throw Error('invalid_cache');
 // OpenDota stores a shared league body. Valve lists are bound to an explicit stage.
 const body=JSON.parse(r.body);
 const list=TournamentReviewListSchema.parse({tournamentId,...body});
 if(list.tournamentId!==tournamentId||('grid' in list&&body.tournamentId!==tournamentId)||
    list.leagueId!==r.league_id||list.checkedAt!==r.checked.toISOString())throw Error('invalid_binding');
 return list;
}
export const teamLabel=(name:string|null)=>discoveryQuery(name??'').replace(/[ _-]+/g,' ');
export const steamNameKey=(text:string)=>text.normalize('NFKC').trim().toLowerCase();
