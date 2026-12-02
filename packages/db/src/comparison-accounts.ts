import {sql} from 'kysely';
import type {Db, Executor} from './index.js';
import {readAccountEvidence} from './identity-repository.js';
import {resolveIdentity} from './identity.js';

type Link = {id:string; primaryId:string; additionalId:string; accountId:string; name:string; sourceUrl:string; confirmedAt:Date};
export class ComparisonAccountError extends Error {}

// Find the whole group even when the roster selected an additional account.
export async function comparisonAccountLinks(db:Executor, ids:string[], at:string|null){
  if (!ids.length) return [];
  const active = at === null ? sql`revoked_at IS NULL` : sql`confirmed_at <= ${at} AND (revoked_at IS NULL OR revoked_at > ${at})`;
  return (await sql<Link>`WITH active AS (SELECT * FROM player_comparison_accounts WHERE ${active})
    SELECT a.id, a.primary_id AS "primaryId", a.additional_id AS "additionalId", p.opendota_account_id AS "accountId",
      p.nickname AS name, a.source_url AS "sourceUrl", a.confirmed_at AS "confirmedAt"
    FROM active a JOIN players p ON p.id=a.additional_id
    WHERE a.primary_id=ANY(${ids}::bigint[]) OR a.primary_id IN
      (SELECT primary_id FROM active WHERE additional_id=ANY(${ids}::bigint[]))
    ORDER BY a.primary_id,a.id`.execute(db)).rows;
}

export async function comparisonAccountCard(db:Executor, id:string){
  const links=await comparisonAccountLinks(db,[id],null);
  const primaryId=links[0]?.primaryId??id;
  const primary=(await sql<{id:string;accountId:string|null;name:string}>`
    SELECT id,NULLIF(opendota_account_id,0) AS "accountId",nickname AS name FROM players WHERE id=${primaryId}`.execute(db)).rows[0];
  if (!primary) return null;
  return {primary, links:links.map(link=>({...link,confirmedAt:link.confirmedAt.toISOString()}))};
}

export async function changeComparisonAccount(db:Db,id:string,owner:string,
  action:{accountId:string;sourceUrl:string}|{revokeId:string}){
  return db.transaction().execute(async tx=>{
    // Both endpoints participate in this lock, including concurrent edits on different cards.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended('player-comparison-account-groups',0))`.execute(tx);
    if ('revokeId' in action){
      const removed=await sql`UPDATE player_comparison_accounts SET revoked_at=clock_timestamp()
        WHERE id=${action.revokeId} AND primary_id=${id} AND revoked_at IS NULL RETURNING id`.execute(tx);
      if (!removed.rows.length) throw new ComparisonAccountError('Связь уже изменилась. Перечитайте карточку.');
    } else {
      const card=await comparisonAccountCard(tx,id);
      if (!card || card.primary.id!==id || !card.primary.accountId || card.primary.accountId===action.accountId)
        throw new ComparisonAccountError('Выберите основной профиль и другой Steam32.');
      const proofs=await readAccountEvidence(tx,[card.primary.accountId,action.accountId]);
      const additionalId=resolveIdentity(proofs,action.accountId,null).playerId;
      if (!additionalId || resolveIdentity(proofs,card.primary.accountId,null).playerId!==id)
        throw new ComparisonAccountError('Для каждого Steam32 нужна однозначная подтверждённая запись в каталоге.');
      const additional=(await sql`SELECT id FROM players WHERE id=${additionalId} AND opendota_account_id=${action.accountId}`.execute(tx)).rows[0];
      if (!additional || additionalId===id) throw new ComparisonAccountError('Проверьте дополнительную запись в каталоге.');
      if (card.links.some(link=>link.additionalId===additionalId)) return card;
      if ((await comparisonAccountLinks(tx,[additionalId],null)).length)
        throw new ComparisonAccountError('Этот профиль уже входит в другую группу аккаунтов.');
      const accounts=[card.primary.accountId,...card.links.map(l=>l.accountId)];
      const overlap=await sql`SELECT 1 FROM match_players a JOIN match_players b ON b.match_id=a.match_id
        JOIN matches m ON m.id=a.match_id WHERE m.is_pro IS TRUE AND a.source_account_id=${action.accountId}
        AND b.source_account_id=ANY(${accounts}::bigint[]) LIMIT 1`.execute(tx);
      if (overlap.rows.length) throw new ComparisonAccountError('Аккаунты участвовали в одной профессиональной карте. Проверьте принадлежность.');
      await sql`INSERT INTO player_comparison_accounts(primary_id,additional_id,owner_id,source_url)
        VALUES(${id},${additionalId},${owner},${action.sourceUrl})`.execute(tx);
    }
    return comparisonAccountCard(tx,id);
  });
}
