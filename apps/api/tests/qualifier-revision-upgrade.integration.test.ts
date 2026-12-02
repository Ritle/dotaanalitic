import {readFile} from 'node:fs/promises';
import {sql} from '@dota/db';
import {expect,it} from 'vitest';
import {testDatabase} from '../../../tests/helpers/postgres.js';

it('expands only enabled reviewed stages and preserves the existing queue and owner decisions',async()=>{
  const database=await testDatabase();
  try{
    await database.db.transaction().execute(async tx=>{
      await sql`CREATE SCHEMA qualifier_upgrade`.execute(tx);
      await sql`SET LOCAL search_path=qualifier_upgrade`.execute(tx);
      await sql`CREATE TABLE app_users(id uuid PRIMARY KEY)`.execute(tx);
      const apply=async(name:string)=>{
        const source=await readFile(new URL('../../../packages/db/migrations/'+name,import.meta.url),'utf8');
        await sql.raw(source.replace(/^BEGIN;/,'').replace(/COMMIT;\s*$/,'')).execute(tx);
      };
      await apply('089_closed_qualifier_collection.sql');
      await apply('090_closed_qualifier_reviewed_maps.sql');
      const owner='00000000-0000-4000-8000-000000000001';
      await sql`INSERT INTO app_users VALUES(${owner})`.execute(tx);
      await sql`INSERT INTO closed_qualifier_stages(tournament_id,selection_id,league_id,label,bracket_url,starts_at,ends_at,confirmed_by,enabled)
        SELECT tournament_id,tournament_id,league_id,label,'https://example.test/bracket',starts_at,ends_at,${owner},tournament_id<>22177
        FROM closed_qualifier_selections WHERE tournament_id IN (22193,22179,22177)`.execute(tx);
      await sql`INSERT INTO closed_qualifier_candidates(stage_id,match_id,discovery_sha,discovered_at)
        SELECT s.id,m.match_id,r.valve_sha,r.valve_fetched_at FROM closed_qualifier_stages s
        JOIN closed_qualifier_selections r ON r.tournament_id=s.selection_id
        JOIN closed_qualifier_selection_maps m ON m.tournament_id=r.tournament_id`.execute(tx);
      await sql`UPDATE closed_qualifier_candidates SET status='verified',verified_at=now(),evidence='{"synthetic":true}'::jsonb
        WHERE match_id=9045856713`.execute(tx);
      await sql`UPDATE closed_qualifier_candidates SET status='dismissed',next_check='infinity'
        WHERE match_id=9044310790`.execute(tx);
      await sql`CREATE TEMP TABLE old_candidates AS SELECT * FROM closed_qualifier_candidates`.execute(tx);
      const stages=()=>sql`SELECT to_jsonb(s) AS row FROM closed_qualifier_stages s ORDER BY id`.execute(tx);
      const before=await stages();

      await apply('091_expand_dl30_qualifier_selections.sql');
      expect((await stages()).rows).toEqual(before.rows);
      expect((await sql`SELECT * FROM old_candidates EXCEPT SELECT * FROM closed_qualifier_candidates`.execute(tx)).rows).toEqual([]);
      const added=await sql<{id:string;n:number}>`SELECT s.tournament_id AS id,count(*)::int AS n FROM closed_qualifier_candidates c
        JOIN closed_qualifier_stages s ON s.id=c.stage_id JOIN closed_qualifier_selections r ON r.tournament_id=s.selection_id
        JOIN closed_qualifier_selection_maps m ON m.tournament_id=r.tournament_id AND m.match_id=c.match_id
        WHERE c.status='pending' AND c.evidence IS NULL AND c.discovery_sha=r.valve_sha AND c.discovered_at=r.valve_fetched_at
          AND m.membership_sha=r.source_sha GROUP BY s.tournament_id ORDER BY id`.execute(tx);
      expect(added.rows).toEqual([{id:'22179',n:2},{id:'22193',n:15}]);
      expect((await sql`SELECT count(*)::int AS n FROM closed_qualifier_candidates`.execute(tx)).rows[0]).toEqual({n:74});
    });
  }finally{await database.close();}
},90000);
