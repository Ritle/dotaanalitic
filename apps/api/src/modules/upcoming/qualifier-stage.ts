import type {FastifyInstance} from 'fastify';
import {sql,type Db} from '@dota/db';
import {CatalogIdSchema} from '@dota/contracts';
import {QualifierBindingSchema,QualifierStageStatusSchema,ReviewedQualifierOptionsSchema} from './qualifier-contract.js';
import {z} from 'zod';
import {QualifierSuggestions} from './qualifier-suggestions.js';
import {QualifierBracketChecks,type QualifierGridClient} from './qualifier-bracket-check.js';

export function registerQualifierStages(app:FastifyInstance,db:Db,token?:string,fetcher?:(url:URL,init:RequestInit)=>Promise<Response>,grids?:QualifierGridClient){
  const path='/api/v1/upcoming/tournaments/:id/closed-qualifier';
  const suggestions=new QualifierSuggestions(db,token,fetcher);
  const checks=new QualifierBracketChecks(db,suggestions,token,fetcher,grids);
  app.get('/api/v1/upcoming/closed-qualifier-selections',async()=>ReviewedQualifierOptionsSchema.parse(
    (await sql`SELECT tournament_id AS id,label FROM closed_qualifier_selections ORDER BY starts_at,tournament_id`.execute(db)).rows));
  app.post<{Params:{id:string}}>(path+'/check-brackets',async(req,reply)=>{
    const id=CatalogIdSchema.safeParse(req.params.id);
    if(!id.success)return reply.code(400).send({error:{message:'Некорректный ID турнира.'}});
    return checks.read(id.data,req.ownerSession!.owner.id);
  });
  app.post<{Params:{id:string}}>(path+'/suggest',async(req,reply)=>{
    const id=CatalogIdSchema.safeParse(req.params.id);
    if(!id.success)return reply.code(400).send({error:{message:'Некорректный ID турнира.'}});
    return suggestions.read(id.data);
  });
  async function status(id:string){
    const {rows:[selection]}=await sql<{label:string;leagueId:string;fromAt:Date;untilAt:Date;revision:string;mapCount:number}>`
      SELECT r.label,r.league_id AS "leagueId",r.starts_at AS "fromAt",r.ends_at AS "untilAt",r.source_sha AS revision,
        count(m.match_id)::int AS "mapCount"
      FROM closed_qualifier_selections r JOIN closed_qualifier_selection_maps m USING(tournament_id)
      WHERE r.tournament_id=${id} GROUP BY r.tournament_id`.execute(db);
    const offer=selection?{...selection,fromAt:selection.fromAt.toISOString(),untilAt:selection.untilAt.toISOString()}:null;
    const {rows:[stage]}=await sql<{id:string;leagueId:string;label:string;bracketUrl:string;fromAt:Date;untilAt:Date;
      lastScan:Date|null;status:string;verified:number;pending:number}>`SELECT s.id,league_id AS "leagueId",label,bracket_url AS "bracketUrl",
      starts_at AS "fromAt",ends_at AS "untilAt",last_scan AS "lastScan",scan_status AS status,
      count(c.match_id) FILTER(WHERE c.status='verified')::int AS verified,
      count(c.match_id) FILTER(WHERE c.status='pending')::int AS pending
      FROM closed_qualifier_stages s LEFT JOIN closed_qualifier_candidates c ON c.stage_id=s.id
      WHERE s.tournament_id=${id} AND s.enabled GROUP BY s.id`.execute(db);
    if(!stage)return {stage:null,selection:offer};
    const issues=(await sql<{matchId:string;reason:string}>`SELECT match_id AS "matchId",status AS reason FROM closed_qualifier_candidates
      WHERE stage_id=${stage.id} AND status NOT IN ('pending','verified','outside_window') ORDER BY match_id`.execute(db)).rows;
    return QualifierStageStatusSchema.parse({selection:offer,stage:{...stage,fromAt:stage.fromAt.toISOString(),untilAt:stage.untilAt.toISOString(),
      lastScan:stage.lastScan?.toISOString()??null,issues}});
  }
  app.get<{Params:{id:string}}>(path,async(req,reply)=>{
    if(!CatalogIdSchema.safeParse(req.params.id).success)return reply.code(400).send({error:{message:'Некорректный ID турнира.'}});
    return status(req.params.id);
  });
  app.post<{Params:{id:string}}>(path+'/reviewed',async(req,reply)=>{
    const id=CatalogIdSchema.safeParse(req.params.id);
    const body=z.object({revision:z.string().regex(/^[a-f0-9]{64}$/)}).strict().safeParse(req.body);
    if(!id.success||!body.success)return reply.code(400).send({error:{message:'Проверьте этап и версию списка карт.'}});
    const saved=await db.transaction().execute(async tx=>{
      await sql`SELECT pg_advisory_xact_lock(hashtext('closed_qualifier_binding'))`.execute(tx);
      const {rows:[selection]}=await sql<{id:string}>`SELECT tournament_id AS id FROM closed_qualifier_selections
        WHERE tournament_id=${id.data} AND source_sha=${body.data.revision}
        AND EXISTS(SELECT 1 FROM closed_qualifier_selection_maps WHERE tournament_id=${id.data})`.execute(tx);
      if(!selection)return false;
      const {rows:[existing]}=await sql<{selection:string|null}>`SELECT selection_id AS selection FROM closed_qualifier_stages
        WHERE enabled AND tournament_id=${id.data} FOR UPDATE`.execute(tx);
      if(existing)return existing.selection===id.data;
      const {rows:[stage]}=await sql<{id:string}>`INSERT INTO closed_qualifier_stages
        (tournament_id,selection_id,league_id,label,bracket_url,starts_at,ends_at,confirmed_by,next_scan,scan_status)
        SELECT tournament_id,tournament_id,league_id,label,'https://www.opendota.com/leagues/' || league_id,
          starts_at,ends_at,${req.ownerSession!.owner.id},'infinity','reviewed_list'
        FROM closed_qualifier_selections WHERE tournament_id=${id.data} RETURNING id`.execute(tx);
      await sql`INSERT INTO closed_qualifier_candidates(stage_id,match_id,discovery_sha,discovered_at)
        SELECT ${stage!.id},m.match_id,r.valve_sha,r.valve_fetched_at FROM closed_qualifier_selection_maps m
        JOIN closed_qualifier_selections r USING(tournament_id) WHERE tournament_id=${id.data}`.execute(tx);
      return true;
    });
    if(!saved)return reply.code(409).send({error:{message:'Список карт недоступен или изменился. Обновите страницу этапа.'}});
    return status(id.data);
  });
  app.post<{Params:{id:string}}>(path,async(req,reply)=>{
    const id=CatalogIdSchema.safeParse(req.params.id),binding=QualifierBindingSchema.safeParse(req.body);
    if(!id.success||!binding.success)return reply.code(400).send({error:{message:'Проверьте лигу, ссылку и период закрытого этапа до 90 дней.'}});
    const b=binding.data;
    const saved=await db.transaction().execute(async tx=>{
      await sql`SELECT pg_advisory_xact_lock(hashtext('closed_qualifier_binding'))`.execute(tx);
      const reserved=await sql`SELECT 1 FROM closed_qualifier_selections WHERE tournament_id=${id.data} OR
        (league_id=${b.leagueId} AND starts_at<${b.untilAt} AND ends_at>${b.fromAt}) LIMIT 1`.execute(tx);
      if(reserved.rows.length)return 'reviewed';
      const existing=await sql<{same:boolean}>`SELECT tournament_id=${id.data} AND league_id=${b.leagueId} AND starts_at=${b.fromAt}
        AND ends_at=${b.untilAt} AND bracket_url=${b.bracketUrl} AND label=${b.label} AS same FROM closed_qualifier_stages
        WHERE enabled AND (tournament_id=${id.data} OR (league_id=${b.leagueId} AND starts_at<${b.untilAt} AND ends_at>${b.fromAt}))`.execute(tx);
      if(existing.rows.length)return existing.rows.every(row=>row.same);
      await sql`INSERT INTO closed_qualifier_stages(tournament_id,league_id,label,bracket_url,starts_at,ends_at,confirmed_by)
        VALUES(${id.data},${b.leagueId},${b.label},${b.bracketUrl},${b.fromAt},${b.untilAt},${req.ownerSession!.owner.id})`.execute(tx);
      return true;
    });
    if(saved==='reviewed')return reply.code(409).send({error:{message:'В общей лиге пересекаются регионы. Подключите проверенные карты на странице нужного отбора.'}});
    if(!saved)return reply.code(409).send({error:{message:'У турнира уже есть настройка или период этой лиги пересекается с другим этапом.'}});
    return status(id.data);
  });
  app.post<{Params:{id:string}}>(path+'/review',async(req,reply)=>{
    const body=z.object({stageId:z.uuid(),matchId:CatalogIdSchema,action:z.enum(['retry','dismiss'])}).strict().safeParse(req.body);
    if(!body.success||!CatalogIdSchema.safeParse(req.params.id).success)return reply.code(400).send({error:{message:'Проверьте этап и карту.'}});
    const {stageId,matchId,action}=body.data;
    await sql`UPDATE closed_qualifier_candidates c SET status=${action==='retry'?'pending':'dismissed'},next_check=now()
      FROM closed_qualifier_stages s WHERE c.stage_id=s.id AND s.id=${stageId} AND s.enabled AND s.tournament_id=${req.params.id}
      AND c.match_id=${matchId} AND c.status IN ('source_conflict','missing_source','dismissed')`.execute(db);
    return status(req.params.id);
  });
  app.post<{Params:{id:string}}>(path+'/disable',async(req,reply)=>{
    const body=z.object({stageId:z.uuid()}).strict().safeParse(req.body);
    if(!body.success||!CatalogIdSchema.safeParse(req.params.id).success)return reply.code(400).send({error:{message:'Неизвестный этап.'}});
    await sql`UPDATE closed_qualifier_stages SET enabled=false WHERE id=${body.data.stageId} AND tournament_id=${req.params.id}`.execute(db);
    return status(req.params.id);
  });
}
