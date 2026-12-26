-- Metadata-only SELECT. Run inside REPEATABLE READ READ ONLY in dota_registry.
-- No target outcomes, features, scores or account lineups are projected.
WITH audit AS MATERIALIZED (
 SELECT sha256,stored_at,convert_from(body,'UTF8')::jsonb AS doc
 FROM research_artifacts WHERE sha256='b172b821cbc366ff028b383fbb1edd29e17fdb882e61758b7285fc9aff640102'
), registration AS MATERIALIZED (
 SELECT convert_from(body,'UTF8')::jsonb AS doc FROM research_artifacts
 WHERE sha256='212cb38ad0daa4b09534c07de90855e8888f4ccf6dc45c0ba4e8b30aad707e27'
), inventory AS MATERIALIZED (
 SELECT convert_from(body,'UTF8')::jsonb AS doc FROM research_artifacts
 WHERE sha256='669d2f7b43bdfa24ef62ff6631ca34a964b38b624167a0b3e1f4bb6cbe26c7de'
), bootstrap AS MATERIALIZED (
 SELECT convert_from(body,'UTF8')::jsonb AS doc FROM research_artifacts
 WHERE sha256='9da734ca0e94f9479e0d19d63bae35790658a5dcdd7b20a6f9f6934ddfb502f3'
), h2 AS MATERIALIZED (
 SELECT convert_from(body,'UTF8')::jsonb AS doc FROM research_artifacts
 WHERE sha256='bfb0d70269f2e63f23b7bad3db775502ef49cff718bafbb4bb5802ea58c766cc'
), primary_rows AS MATERIALIZED (
 SELECT r->>'editionId' AS league_id,r->>'seriesId' AS series_id,
 r->>'meetingId' AS meeting_id,r->'mapIds' AS map_ids
 FROM inventory i CROSS JOIN registration p CROSS JOIN LATERAL jsonb_array_elements(i.doc->'rows') r
 WHERE p.doc#>'{policy,primaryEditions}' ? (r->>'editionId')
), exposure AS MATERIALIZED (
 SELECT s.sha256,s.snapshot_text::jsonb->'inventory' AS ids FROM research_exposure_snapshots s
), windows AS MATERIALIZED (
 SELECT w.value FROM audit a CROSS JOIN LATERAL jsonb_each(a.doc->'windows') w
), window_maps AS (
 SELECT DISTINCT jsonb_array_elements_text(value->'targetMapsOnlyProtectedByCombinedExposure') AS id FROM windows
), window_series AS (
 SELECT DISTINCT jsonb_array_elements_text(value->'targetNativeSeriesOnlyProtectedByCombinedExposure') AS id FROM windows
), refs AS (
 SELECT 'identifierSnapshot' AS name,doc->>'identifierSnapshotSha256' AS id FROM audit
 UNION ALL SELECT r.key,r.value#>>'{}' FROM audit CROSS JOIN LATERAL jsonb_each(doc->'sourceSha256') r
)
SELECT jsonb_build_object(
 'format','pc1-peer-protection-review-v1','checkedAt',clock_timestamp(),
 'auditSha256',a.sha256,'auditStoredAt',a.stored_at,
 'auditScope',a.doc->'scope','auditLocalCheckedAt',a.doc#>'{pc2LocalCoverage,checkedAt}',
 'auditGlobalCompleteness',a.doc->'globalProtectionCompletenessEstablished',
 'auditLocalCounts',jsonb_build_object('dl31Receipts',a.doc#>'{pc2LocalCoverage,dl31Receipts}',
  'swissReceipts',a.doc#>'{pc2LocalCoverage,swissReceipts}',
  'h3RelatedMeetingBindings',a.doc#>'{pc2LocalCoverage,h3RelatedMeetingBindings}',
  'fullDl30',a.doc#>'{pc2LocalCoverage,otherRegistrationCounts,full_dl30}',
  'otherH2',a.doc#>'{pc2LocalCoverage,otherRegistrationCounts,other_h2}'),
 'sourceReferences',(SELECT jsonb_agg(jsonb_build_object('name',name,'sha256',id,
  'directArtifactPresent',EXISTS(SELECT 1 FROM research_artifacts r WHERE r.sha256=refs.id),
  'exposureSnapshotPresent',EXISTS(SELECT 1 FROM exposure e WHERE e.sha256=refs.id)) ORDER BY name) FROM refs),
 'currentExposureRevisions',(SELECT count(*) FROM exposure),
 'currentExposureRevisionListSha256',(SELECT encode(sha256(convert_to(string_agg(sha256,'' ORDER BY sha256 COLLATE "C"),'UTF8')),'hex') FROM exposure),
 'windowCoverage',jsonb_build_object('maps',(SELECT count(*) FROM window_maps),
  'series',(SELECT count(*) FROM window_series),
  'missingMaps',(SELECT count(*) FROM window_maps w WHERE NOT EXISTS(SELECT 1 FROM exposure e WHERE e.ids->'mapIds' ? w.id)),
  'missingSeries',(SELECT count(*) FROM window_series w WHERE NOT EXISTS(SELECT 1 FROM exposure e WHERE e.ids->'openDotaSeriesIds' ? w.id))),
 'oldAuditBo3Counts',a.doc#>'{protectionSources,BO3HistoricalV2Registration}',
 'fullPrimaryInventory',jsonb_build_object('rows',(SELECT count(*) FROM primary_rows),
  'maps',(SELECT count(DISTINCT id) FROM primary_rows CROSS JOIN LATERAL jsonb_array_elements_text(map_ids) m(id)),
  'series',(SELECT count(DISTINCT series_id) FROM primary_rows WHERE series_id ~ '^[1-9][0-9]*$'),
  'meetings',(SELECT count(DISTINCT meeting_id) FROM primary_rows),
  'unboundNativeRows',(SELECT count(*) FROM primary_rows WHERE series_id IS NULL OR series_id='0'),
  'coveredByDraftGuards',(SELECT count(*) FROM primary_rows r WHERE b.doc#>'{policyCandidate,protectedLeagues}' ? r.league_id
    OR b.doc#>'{policyCandidate,protectedSeries}' ? r.series_id)),
 'h2',jsonb_build_object('meetingCount',jsonb_array_length(h.doc->'slots'),
  'boundMeetingCount',(SELECT count(*) FROM jsonb_array_elements_text(h.doc->'slots') s(id)
    WHERE EXISTS(SELECT 1 FROM jsonb_array_elements(b.doc->'bindings') x WHERE x->>'meetingId'=s.id))),
 'coverageComplete',false,'admissionAllowed',false,'registryWrites',0,'gameProviderRequests',0
) AS report
FROM audit a CROSS JOIN registration p CROSS JOIN inventory i CROSS JOIN bootstrap b CROSS JOIN h2 h
WHERE current_database()='dota_registry'
 AND a.doc->>'format'='h3-pc2-protection-audit-v1'
 AND p.doc->>'format'='bo3-historical-v2-registration'
 AND p.doc->>'inventorySha256'='669d2f7b43bdfa24ef62ff6631ca34a964b38b624167a0b3e1f4bb6cbe26c7de'
 AND i.doc->>'format'='historical-bo3-v2-blind-inventory'
 AND b.doc->>'format'='history-protection-bootstrap-v1'
 AND h.doc->>'format'='h2-shared-series-reservation-v1';
