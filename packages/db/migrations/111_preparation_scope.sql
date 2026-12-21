-- Extra schedule pages are discovery evidence only, never V1 page-one snapshots.
CREATE TABLE preparation_authority.discovery (
 singleton boolean PRIMARY KEY CHECK(singleton),
 page integer NOT NULL DEFAULT 2 CHECK(page BETWEEN 2 AND 50),
 next_at timestamptz NOT NULL DEFAULT '-infinity',
 lease uuid, failure text,
 last_page integer, last_size integer, last_at timestamptz,
 capped boolean NOT NULL DEFAULT false
);
INSERT INTO preparation_authority.discovery(singleton) VALUES(true);
CREATE TABLE preparation_authority.extra_pages (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 schedule_id bigint NOT NULL, page integer NOT NULL CHECK(page BETWEEN 2 AND 50),
 fetched_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 body text NOT NULL CHECK(octet_length(body) BETWEEN 2 AND 2097152),
 digest text NOT NULL CHECK(digest=encode(sha256(convert_to(body,'UTF8')),'hex')),
 CHECK(fetched_at<=recorded_at AND fetched_at>recorded_at-interval '5 minutes'),
 UNIQUE(page,fetched_at)
);
CREATE TRIGGER extra_pages_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
 ON preparation_authority.extra_pages FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();

-- Optional PandaScore stage subscriptions. Ending a subscription does not hide scheduled games.
CREATE TABLE preparation_authority.stage_pins (
 stage bigint NOT NULL CHECK(stage>0), revision integer NOT NULL CHECK(revision>0),
 until_at timestamptz, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 writer text NOT NULL DEFAULT current_user,
 CHECK(until_at IS NULL OR (until_at>recorded_at AND until_at<=recorded_at+interval '720 hours')),
 PRIMARY KEY(stage,revision)
);
CREATE TRIGGER stage_pins_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
 ON preparation_authority.stage_pins FOR EACH STATEMENT EXECUTE FUNCTION public.guard_ingest_evidence_immutable();
CREATE VIEW preparation_authority.latest_pins AS
 SELECT DISTINCT ON(stage) stage,revision,until_at FROM preparation_authority.stage_pins ORDER BY stage,revision DESC;
CREATE FUNCTION preparation_authority.validate_pin() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 PERFORM pg_advisory_xact_lock(304091,320);
 IF NEW.revision<>coalesce((SELECT revision FROM preparation_authority.latest_pins WHERE stage=NEW.stage),0)+1
 THEN RAISE EXCEPTION 'pin_revision_changed'; END IF;
 IF NEW.until_at IS NOT NULL AND
   (SELECT count(*) FROM preparation_authority.latest_pins WHERE until_at>now() AND stage<>NEW.stage)>=20
 THEN RAISE EXCEPTION 'pin_limit'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER stage_pin_check BEFORE INSERT ON preparation_authority.stage_pins
 FOR EACH ROW EXECUTE FUNCTION preparation_authority.validate_pin();

ALTER TABLE preparation_authority.worker_stages ADD COLUMN extra_id bigint REFERENCES preparation_authority.extra_pages(id);
ALTER TABLE preparation_authority.worker_rosters
 ADD COLUMN extra_id bigint REFERENCES preparation_authority.extra_pages(id),
 ADD COLUMN pin_revision integer,
 ADD FOREIGN KEY (stage,pin_revision) REFERENCES preparation_authority.stage_pins(stage,revision),
 ADD CHECK(extra_id IS NULL OR pin_revision IS NULL);

CREATE VIEW preparation_authority.stage_scope AS
 SELECT s.stage,s.schedule_id,s.attempted_at,s.next_at,s.failure,s.extra_id,p.revision AS pin_revision,
   s.watch_until AS scheduled_until,greatest(s.watch_until,p.until_at) AS watch_until
 FROM preparation_authority.worker_stages s LEFT JOIN preparation_authority.latest_pins p
 ON p.stage=s.stage AND p.until_at>now();
REVOKE ALL ON preparation_authority.discovery,preparation_authority.extra_pages,preparation_authority.stage_pins,
 preparation_authority.latest_pins,preparation_authority.stage_scope FROM PUBLIC;
