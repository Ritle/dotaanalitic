-- Run inside REPEATABLE READ READ ONLY in dota_registry.
-- Fixed source documents; no match outcomes, features or protocol bodies returned.
WITH pins(sha256,format) AS (VALUES
 ('08bbc900f16bb2aee7da1d6a9ca74a5ee2281eedcd02cf3dd7fdaae3b63791bb','pc1-descriptive-locator-reservation-v1'),
 ('594465c6b09b3ae5ed2a01e5b7bba04d0146f076ef03e1542f03294df81c84c4','pc1-work-reservation-v1'),
 ('856153b415748b09d32c21bb15714b21badcbca187f31d62d5fdc0ada1c7530a','pc1-work-reservation-v1'),
 ('9ea42d2efcf74437d01b74ae01544611830123aaf0eb5a0f429196a30d19008c','pc1-descriptive-gap-reservation-v1')
), sources AS MATERIALIZED (
 SELECT p.sha256,p.format AS expected_format,a.stored_at,
 octet_length(a.body) AS bytes,encode(sha256(a.body),'hex') AS actual_sha256,
 convert_from(a.body,'UTF8')::jsonb AS doc
 FROM pins p JOIN research_artifacts a ON a.sha256=p.sha256
)
SELECT sha256,actual_sha256,bytes,stored_at,expected_format,
 doc->>'format' AS format,doc->>'base' AS base,
 coalesce(doc->>'taskId',doc->>'task') AS task,
 doc->'scope' AS scope,doc->>'status' AS recorded_status,
 doc->'researchChanges' AS research_changes,
 doc->'researchChanged' AS research_changed,
 doc->'workingHistoryChanged' AS working_history_changed,
 doc->'alreadyExposed' AS recorded_already_exposed,
 doc->'targetCount' AS target_count,
 (SELECT jsonb_object_agg(k,jsonb_typeof(v)) FROM jsonb_each(doc) e(k,v)) AS field_types,
 clock_timestamp() AS checked_at
FROM sources WHERE current_database()='dota_registry' ORDER BY sha256;
