-- Private research registry only. The worker can ask about candidate IDs, not read raw snapshots.
BEGIN;
CREATE OR REPLACE FUNCTION public.h3_discovery_guard(candidates jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    installed boolean := to_regclass('public.research_cohort_claims') IS NOT NULL;
    blocked_maps text[] := '{}';
    blocked_series text[] := '{}';
    result jsonb;
BEGIN
    IF installed <> (to_regclass('public.research_cohort_receipts') IS NOT NULL) THEN
        RAISE EXCEPTION 'Incomplete cohort registry';
    END IF;
    IF installed THEN
        SELECT coalesce(array_agg(external_id::text) FILTER (WHERE namespace = 'map'), '{}'),
               coalesce(array_agg(external_id::text) FILTER (WHERE namespace = 'opendota_series'), '{}')
        INTO blocked_maps, blocked_series
        FROM public.research_cohort_claims;
        -- No cross-provider identity may be inferred from team names or dates.
        IF EXISTS (SELECT FROM public.research_cohort_receipts r WHERE NOT EXISTS (
            SELECT FROM public.research_cohort_claims c WHERE c.cohort_key = r.cohort_key
            AND c.namespace IN ('map','opendota_series')
        )) THEN
            RAISE EXCEPTION 'Unresolved cohort membership';
        END IF;
    END IF;
    WITH snapshots AS MATERIALIZED (
        SELECT sha256, snapshot_text::jsonb -> 'inventory' AS inv FROM public.research_exposure_snapshots
    ), exposed_maps AS (
        SELECT DISTINCT jsonb_array_elements_text(inv -> 'mapIds') AS id FROM snapshots
    ), exposed_series AS (
        SELECT DISTINCT jsonb_array_elements_text(inv -> 'openDotaSeriesIds') AS id FROM snapshots
    ), members AS (
        SELECT key AS sid, jsonb_array_elements_text(value) AS mid FROM jsonb_each(candidates)
    ), eligible AS (
        SELECT m.sid FROM members m
        JOIN exposed_series s ON s.id = m.sid
        LEFT JOIN exposed_maps a ON a.id = m.mid
        WHERE m.sid <> ALL(blocked_series)
        GROUP BY m.sid HAVING bool_and(a.id IS NOT NULL AND m.mid <> ALL(blocked_maps))
    )
    SELECT jsonb_build_object(
        'revisions', count(*), 'claimsInstalled', installed,
        'inventorySha256', encode(sha256(convert_to(string_agg(sha256, '' ORDER BY sha256), 'UTF8')), 'hex'),
        'eligible', coalesce((SELECT jsonb_agg(sid ORDER BY sid) FROM eligible), '[]'::jsonb)
    ) INTO result FROM snapshots;
    RETURN result;
END
$$;
REVOKE ALL ON FUNCTION public.h3_discovery_guard(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.h3_discovery_guard(jsonb) TO "dota-h3-collection";

CREATE OR REPLACE FUNCTION public.publish_h3_discovery(payload bytea)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    doc jsonb;
    checksum text;
    entry bytea;
BEGIN
    IF payload IS NULL OR octet_length(payload) NOT BETWEEN 1 AND 524288 THEN
        RAISE EXCEPTION 'Invalid H3 discovery size';
    END IF;
    doc := convert_from(payload, 'UTF8')::jsonb;
    IF doc->>'format' IS DISTINCT FROM 'h3-discovery-queue-v1'
       OR doc->'admittedMaps' IS DISTINCT FROM '0'::jsonb
       OR doc->'trainingPerformed' IS DISTINCT FROM 'false'::jsonb
       OR jsonb_typeof(doc->'series') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Unexpected discovery report';
    END IF;
    checksum := encode(sha256(payload), 'hex');
    entry := convert_to(format('{"format":"shared-research-report-v1","name":"h3-discovery-queue.json","reportFormat":"h3-discovery-queue-v1","sha256":"%s"}',
                               checksum), 'UTF8');
    INSERT INTO public.research_artifacts(sha256, body)
    VALUES (checksum, payload), (encode(sha256(entry), 'hex'), entry)
    ON CONFLICT (sha256) DO NOTHING;
    RETURN checksum;
END
$$;
REVOKE ALL ON FUNCTION public.publish_h3_discovery(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.publish_h3_discovery(bytea) TO "dota-h3-collection";
COMMIT;
