-- Install only in the private research registry.
BEGIN;
CREATE OR REPLACE FUNCTION public.publish_h3_campaign_report(payload bytea)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    document jsonb;
    report_hash text;
    entry bytea;
BEGIN
    IF payload IS NULL OR octet_length(payload) NOT BETWEEN 1 AND 524288 THEN
        RAISE EXCEPTION 'Invalid H3 campaign report size';
    END IF;
    document := convert_from(payload, 'UTF8')::jsonb;
    IF document ->> 'format' IS DISTINCT FROM 'h3-training-campaign-progress-v1'
       OR document ->> 'scope' IS DISTINCT FROM 'exposed_development_only'
       OR coalesce(document ->> 'campaign', '') !~ '^[a-z0-9][a-z0-9-]{0,62}$'
       OR document ->> 'name' IS DISTINCT FROM ('h3-coverage-' || (document ->> 'campaign') || '.json')
       OR coalesce(document ->> 'status', '') NOT IN ('running', 'exhausted', 'budgetReached')
       OR coalesce(document ->> 'policySha256', '') !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Unapproved H3 campaign report';
    END IF;
    report_hash := encode(sha256(payload), 'hex');
    entry := convert_to(format('{"format":"shared-research-report-v1","name":%s,"reportFormat":"h3-training-campaign-progress-v1","sha256":%s}',
                               to_json(document ->> 'name'), to_json(report_hash)), 'UTF8');
    INSERT INTO public.research_artifacts(sha256, body)
    VALUES (report_hash, payload), (encode(sha256(entry), 'hex'), entry)
    ON CONFLICT (sha256) DO NOTHING;
    RETURN report_hash;
END;
$$;
REVOKE ALL ON FUNCTION public.publish_h3_campaign_report(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.publish_h3_campaign_report(bytea) TO "dota-h3-collection";
COMMIT;
