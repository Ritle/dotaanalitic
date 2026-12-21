CREATE OR REPLACE VIEW public.preparation_role_receipts AS
 SELECT id,canonical_match_id,fetched_at,payload_sha256,
  jsonb_build_object('match_id',source_payload->'match_id','start_time',source_payload->'start_time',
   'duration',source_payload->'duration','radiant_win',source_payload->'radiant_win',
   'players',(SELECT jsonb_agg(jsonb_build_object('account_id',p->'account_id','player_slot',p->'player_slot',
     'lane_role',p->'lane_role','gold_per_min',p->'gold_per_min'))
     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(source_payload->'players')='array'
        THEN source_payload->'players' END) AS p)) AS lanes
 FROM public.provider_ingest_receipts
 WHERE provider='opendota' AND status='accepted' AND provider_match_id=canonical_match_id::text;
REVOKE ALL ON public.preparation_role_receipts FROM PUBLIC;
