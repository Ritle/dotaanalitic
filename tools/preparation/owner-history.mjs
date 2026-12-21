// The same projection runs on PC1 and on its operating copy. It excludes logins and tournament overrides.
const source = `
  SELECT owner_user_id AS owner_id,'binding' AS kind,id AS source_id,team_id AS source_team_id,
    provider_team_id,revision,request_id,request,binding AS body,recorded_at AS confirmed_at
  FROM public.expected_roster_catalogue_bindings WHERE binding#>>'{source,tournamentId}' IS NULL
  UNION ALL
  SELECT owner_user_id,'roles',id,team_id,NULL,revision,request_id,request,lineup,confirmed_at
  FROM public.owner_lineup_templates WHERE request->'scope' IS NULL`;

const columns = 'owner_id,kind,source_id,source_team_id,provider_team_id,revision,request_id,request,body,confirmed_at';
const history = 'preparation_authority.pc1_owner_history';

// Keep the full database timestamp precision, independent of the SQL session time zone.
function fingerprint(rows) {
  return `SELECT encode(sha256(convert_to(jsonb_agg(
    (to_jsonb(item)-'confirmed_at') || jsonb_build_object('epoch',extract(epoch FROM confirmed_at))
    ORDER BY kind COLLATE "C",source_id)::text,'UTF8')),'hex') AS digest
    FROM (${rows}) item`;
}

export const ownerSourceDigest = fingerprint(source);
export const ownerArchiveDigest = fingerprint(`SELECT ${columns} FROM ${history}`);

/** Run inside a transaction on the operating copy after a fresh PC1 inventory comparison. */
export function importOwnerHistorySql(expectedDigest) {
  if (typeof expectedDigest !== 'string' || !/^[0-9a-f]{64}$/.test(expectedDigest)) {
    throw new Error('invalid_owner_history_digest');
  }
  return `
    LOCK TABLE public.app_users,public.expected_roster_catalogue_bindings,public.owner_lineup_templates
      IN SHARE MODE;
    LOCK TABLE ${history} IN SHARE ROW EXCLUSIVE MODE;
    DO $transfer$
    BEGIN
      IF (${ownerSourceDigest}) IS DISTINCT FROM '${expectedDigest}'
        OR (SELECT count(*) FROM public.app_users WHERE is_active AND account_role='owner') <> 1
        OR EXISTS (SELECT 1 FROM (${source}) s WHERE owner_id NOT IN
          (SELECT id FROM public.app_users WHERE is_active AND account_role='owner'))
      THEN RAISE EXCEPTION 'owner_history_source_changed'; END IF;

      INSERT INTO ${history} (${columns}) ${source}
        ON CONFLICT (owner_id,kind,source_id) DO NOTHING;
      IF (${ownerArchiveDigest}) IS DISTINCT FROM '${expectedDigest}' THEN
        RAISE EXCEPTION 'owner_history_archive_diverged';
      END IF;
    END $transfer$;`;
}
