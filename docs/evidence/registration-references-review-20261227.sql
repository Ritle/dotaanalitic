-- Metadata-only SELECT. Use REPEATABLE READ READ ONLY in dota_registry.
WITH sources AS MATERIALIZED (
 SELECT sha256,encode(sha256(body),'hex') AS actual_sha256,stored_at,
 octet_length(body) AS bytes,convert_from(body,'UTF8')::jsonb AS doc
 FROM research_artifacts WHERE sha256 IN (
 '0278b03a31fe1b61ac4c64ad370f9a72a719b4d9417fd10867d61666927e7e05',
 'f996a6948b26c475873202376196c095b870d191943c82f685d75e154bb20e32')
), refs AS MATERIALIZED (
 SELECT s.sha256 AS owner,'sources.'||e.key AS name,e.value AS sha256
 FROM sources s CROSS JOIN LATERAL jsonb_each_text(coalesce(doc->'sources','{}')) e
 UNION ALL
 SELECT s.sha256,'registryRevisions.'||r.n::text,r.id
 FROM sources s CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(doc->'registryRevisions','[]')) WITH ORDINALITY r(id,n)
 UNION ALL
 SELECT s.sha256,v.name,v.id FROM sources s CROSS JOIN LATERAL (VALUES
 ('report',doc#>>'{report,sha256}'),('exposureParent',doc#>>'{exposure,parentSha256}'),
 ('policy',doc#>>'{registrationDraft,policySha256}'),('candidateArtifact',doc#>>'{registrationDraft,candidate,artifactSha256}'),
 ('syntheticExecution',doc#>>'{currentHarness,replayedSyntheticExecutionSha256}')) v(name,id)
 WHERE v.id IS NOT NULL
), referenced AS MATERIALIZED (
 SELECT r.*,a.sha256 IS NOT NULL AS artifact_present,
 CASE WHEN a.sha256 IS NOT NULL THEN encode(sha256(a.body),'hex') END AS actual_sha256,
 octet_length(a.body) AS bytes,
 EXISTS(SELECT 1 FROM research_exposure_snapshots e WHERE e.sha256=r.sha256) AS exposure_present
 FROM refs r LEFT JOIN research_artifacts a ON a.sha256=r.sha256
)
SELECT jsonb_build_object('format','registration-references-metadata-review-v1','checkedAt',clock_timestamp(),
 'sources',(SELECT jsonb_agg(jsonb_build_object('sha256',sha256,'actualSha256',actual_sha256,
 'bytes',bytes,'storedAt',stored_at,'format',doc->>'format',
 'recordedAt',coalesce(doc->'observedAt',doc->'createdAt'),
 'completeGlobalInventory',doc->'completeGlobalInventory','targetMembershipCompared',doc->'targetMembershipCompared',
 'historicalTotals',doc->'totals','historicalMetadataOnlyRemaining',doc->'metadataOnlyRemaining',
 'historicalUnresolvedMapCount',jsonb_array_length(doc->'unresolvedMapIds'),
 'historicalProjections',(SELECT jsonb_object_agg(k,jsonb_build_object('counts',v->'counts',
  'missingCounts',(SELECT jsonb_object_agg(x,jsonb_array_length(y)) FROM jsonb_each(v->'missing') e(x,y))))
  FROM jsonb_each(coalesce(doc->'projections','{}')) p(k,v)),
 'registrationPerformed',doc->'registrationPerformed','activationAllowed',doc->'activationAllowed',
 'collectionAllowed',doc->'collectionAllowed','realEvaluationAllowed',doc->'realEvaluationAllowed','deployable',doc->'deployable',
 'draftFormat',doc#>'{registrationDraft,format}','draftStatus',doc#>'{registrationDraft,status}',
 'registeredAt',doc#>'{registrationDraft,registeredAt}','sourceReadinessSha256',doc#>'{registrationDraft,sourceReadinessSha256}',
 'executableManifestSha256',doc#>'{registrationDraft,executableManifestSha256}',
 'globalInventoryComplete',doc#>'{exposure,globalInventoryComplete}',
 'harnessScope',doc#>'{currentHarness,scope}',
 'harnessCodeEntryCount',(SELECT count(*) FROM jsonb_object_keys(coalesce(doc#>'{currentHarness,code}','{}'))),
 'environmentDigestRecorded',doc#>>'{currentHarness,environmentSha256}' IS NOT NULL
 ) ORDER BY sha256) FROM sources),
 'references',(SELECT jsonb_agg(jsonb_build_object('ownerSha256',owner,'name',name,'sha256',sha256,
  'artifactPresent',artifact_present,'actualSha256',actual_sha256,'bytes',bytes,
  'exposureSnapshotPresent',exposure_present) ORDER BY owner,name) FROM referenced),
 'coverageComplete',false,'admissionAllowed',false,'registryWrites',0,'gameProviderRequests',0
) AS report WHERE current_database()='dota_registry';
