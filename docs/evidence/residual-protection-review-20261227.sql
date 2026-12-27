-- Metadata-only SELECT. Run inside REPEATABLE READ READ ONLY in dota_registry.
-- Does not project outcome, feature, model, schedule or protocol payloads.
WITH sources AS MATERIALIZED (
 SELECT sha256,encode(sha256(body),'hex') AS actual_sha256,octet_length(body) AS bytes,
 stored_at,convert_from(body,'UTF8')::jsonb AS doc FROM research_artifacts
 WHERE sha256 IN (
 '24c8cc205d84883cd364ceedf7c5b74dfb7d6a600f085fd8f20b331ad8c5c08c',
 '3a964f69f8719f506392b77a6374ebc5b0d01bec694901f8d84a2b0b3b70d3ab',
 '5999a06c3b52db343b6f168a33f217ad32086cdb402b172b8909d7a80496b992',
 '5db94b9392c194dc3201ab710372196bcb250dcde4127fe6dbef662805098091',
 '5f521c8fd4000822a84e214bbfdf4f27dbda2240df83572b85a2a3dac9874be0',
 'a1e89535009e23d9d316143ca8b52381ef842ae203cd618832ccd1f96c6de9b0',
 'ac7a9815448dd130b31ca37b9267b45495c3c20eaa39d104af69a509f6932616',
 'c2114fca06599dfe6644bcbee06dc20ca4e6cb295abd76fc3718c711bbec69db',
 'ce645751ee76b88bf87854362ab1a87d6d21ebf7dc3fedb3b263d7919c0e7003',
 'd2510f2825f2242b1965ba874db1eccca0d515c053067f9942f53765bf647fe4',
 'dd59b94b0e48d6280ddc0f4c4ef4fc8f3feac291da6a1c0daf80b576083cd9b2',
 'e17d300834e21cbd8f2d214dcf50f738b34e32650eb58316753b4aedf58f38a4',
 'e573e4c9bddff464756907f4fc2dc2bdd7b6012226496485c5396e6cab3d51d6')
), bootstrap AS MATERIALIZED (
 SELECT convert_from(body,'UTF8')::jsonb AS doc FROM research_artifacts
 WHERE sha256='9da734ca0e94f9479e0d19d63bae35790658a5dcdd7b20a6f9f6934ddfb502f3'
), exposure AS MATERIALIZED (
 SELECT sha256,snapshot_text::jsonb->'inventory' AS ids FROM research_exposure_snapshots
), mentioned_series AS (
 SELECT sha256 AS source_sha256,k AS series_id,v->>'independentDisposition' AS recorded_disposition,
 jsonb_array_length(v->'mapIds') AS recorded_map_count
 FROM sources CROSS JOIN LATERAL jsonb_each(coalesce(doc->'series','{}')) e(k,v)
 UNION ALL
 SELECT sha256,s.id,'held_ready_series',NULL
 FROM sources CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(doc->'heldReadySeries','[]')) s(id)
)
SELECT jsonb_build_object('format','residual-protection-metadata-review-v1','checkedAt',clock_timestamp(),
 'sources',(SELECT jsonb_agg(jsonb_build_object('sha256',sha256,'actualSha256',actual_sha256,
 'bytes',bytes,'storedAt',stored_at,'format',doc->>'format',
 'fieldTypes',(SELECT jsonb_object_agg(k,jsonb_typeof(v)) FROM jsonb_each(doc) e(k,v)),
 'recordedMetadata',(SELECT jsonb_object_agg(k,v) FROM jsonb_each(doc) e(k,v) WHERE k IN
 ('scope','observedAt','fetchedAt','checkedAt','startedAt','finishedAt','codeCommit','commit',
 'registered','registrationAllowed','completeGlobalInventory','targetMembershipCompared','deployable','businessWrites',
 'scoringPerformed','trainingPerformed','calibrationMapsAdded','targetOutcomesIncluded','readOnly','registrationPerformed',
 'globalInventoryComplete','listedArchivesAccountedFor','targetSeriesScored','realTargetsUsed',
 'workingDatabaseChanged','sharedRegistrySchemaChanged','http','registeredPlayerRows')),
 'stageStatus',doc#>'{stage,status}','stageBindingType',jsonb_typeof(doc#>'{stage,binding}'),
 'stageRegistrationPerformed',doc#>'{stage,registrationPerformed}',
 'stageCollectionAllowed',doc#>'{stage,collectionAllowed}','stageActivationAllowed',doc#>'{stage,activationAllowed}',
 'receiptStatus',doc#>'{receiptReview,status}','receiptRegistrationPerformed',doc#>'{receiptReview,registrationPerformed}',
 'exclusionRegistrationAllowed',doc#>'{exclusionReview,registrationAllowed}',
 'exclusionInventoryComplete',doc#>'{exclusionReview,completeGlobalInventory}',
 'exclusionTargetMembershipCompared',doc#>'{exclusionReview,targetMembershipCompared}',
 'realStageStatus',doc#>'{realStage,status}','realStageRegistrationPerformed',doc#>'{realStage,registrationPerformed}',
 'syntheticStageStatus',doc#>'{syntheticStage,status}','syntheticStageOnly',doc#>'{syntheticStage,syntheticOnly}',
 'syntheticStageRegistrationPerformed',doc#>'{syntheticStage,registrationPerformed}',
 'probeCompleteness',doc#>'{leagueProbe,completeness}',
 'inventoryReadAt',doc#>'{inventory,readAt}',
 'providerLeagueType',jsonb_typeof(doc->'league'),
 'providerErrorCount',jsonb_array_length(doc->'errors')
 ) ORDER BY sha256) FROM sources),
 'seriesMentions',(SELECT jsonb_agg(jsonb_build_object('sourceSha256',source_sha256,'seriesId',series_id,
 'recordedDisposition',recorded_disposition,'recordedMapCount',recorded_map_count,
 'presentInCurrentExposure',EXISTS(SELECT 1 FROM exposure e WHERE e.ids->'openDotaSeriesIds' ? series_id),
 'protectedSeriesInDraft',EXISTS(SELECT 1 FROM bootstrap b WHERE b.doc#>'{policyCandidate,protectedSeries}' ? series_id)
 ) ORDER BY source_sha256,series_id) FROM mentioned_series),
 'registryState',jsonb_build_object('exposureRevisions',(SELECT count(*) FROM exposure),
 'exposureRevisionListSha256',(SELECT encode(sha256(convert_to(string_agg(sha256,'' ORDER BY sha256 COLLATE "C"),'UTF8')),'hex') FROM exposure),
 'claimsInstalled',to_regclass('public.research_cohort_claims') IS NOT NULL,
 'receiptsInstalled',to_regclass('public.research_cohort_receipts') IS NOT NULL,
 'policyHeadInstalled',to_regclass('public.history_access_policy_head') IS NOT NULL,
 'admissionsInstalled',to_regclass('public.history_access_admissions') IS NOT NULL),
 'coverageComplete',false,'admissionAllowed',false,'registryWrites',0,'gameProviderRequests',0
) AS report WHERE current_database()='dota_registry';
