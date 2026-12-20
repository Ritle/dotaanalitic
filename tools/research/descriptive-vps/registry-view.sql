-- Run as registry administrator. Views expose only map pointers and exclusions.
-- Payload is fetched separately AFTER the consumer verifies prior exposure.
CREATE SCHEMA descriptive_feed;
REVOKE ALL ON SCHEMA descriptive_feed FROM PUBLIC;
CREATE VIEW descriptive_feed.directory WITH (security_barrier=true) AS
 SELECT sha256,body FROM public.research_artifacts
 WHERE octet_length(body)=123 AND substring(body FROM 1 FOR 14)=convert_to('player-map-v1/','UTF8');
CREATE VIEW descriptive_feed.exposures WITH (security_barrier=true) AS
 SELECT sha256,recorded_at,snapshot_text FROM public.research_exposure_snapshots;
CREATE VIEW descriptive_feed.payloads WITH (security_barrier=true) AS
 SELECT a.sha256,a.body FROM public.research_artifacts a
 WHERE octet_length(a.body)<=262144 AND EXISTS(
 SELECT 1 FROM descriptive_feed.directory p
 WHERE substring(p.body FROM 60 FOR 64)=convert_to(a.sha256,'UTF8'));
