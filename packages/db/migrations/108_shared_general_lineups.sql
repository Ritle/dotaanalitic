-- Single-owner database. Version numbers are shared by both operator PCs.
CREATE TABLE preparation_authority.general_lineups (
  provider_team_id bigint NOT NULL CHECK (provider_team_id > 0),
  revision integer NOT NULL CHECK (revision > 0),
  request_id uuid UNIQUE,
  writer text NOT NULL,
  action text NOT NULL CHECK (action IN ('import','accounts','roles')),
  accounts jsonb NOT NULL CHECK (jsonb_array_length(accounts)=5),
  lineup jsonb CHECK (jsonb_array_length(lineup)=5),
  bound_at timestamptz NOT NULL,
  roles_confirmed_at timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(provider_team_id,revision),
  CHECK ((request_id IS NULL) = (action='import')),
  CHECK ((lineup IS NULL) = (roles_confirmed_at IS NULL))
);
REVOKE ALL ON preparation_authority.general_lineups FROM PUBLIC;
CREATE TRIGGER general_lineups_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
  ON preparation_authority.general_lineups FOR EACH STATEMENT
  EXECUTE FUNCTION public.guard_ingest_evidence_immutable();

INSERT INTO preparation_authority.general_lineups
  (provider_team_id,revision,writer,action,accounts,lineup,bound_at,roles_confirmed_at)
SELECT provider_team_id,1,'pc1','import',accounts,lineup,bound_at,roles_confirmed_at
FROM preparation_authority.pc1_general_templates;

CREATE VIEW preparation_authority.current_general_lineups AS
SELECT DISTINCT ON (provider_team_id) provider_team_id,revision,accounts,lineup,bound_at,roles_confirmed_at
FROM preparation_authority.general_lineups ORDER BY provider_team_id,revision DESC;
REVOKE ALL ON preparation_authority.current_general_lineups FROM PUBLIC;

-- The client cannot choose the writer, timestamps or a replacement revision.
CREATE FUNCTION preparation_authority.save_general_lineup(
  team bigint, expected integer, token uuid, operation text, players jsonb
) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  prior preparation_authority.general_lineups%ROWTYPE;
  pairs jsonb;
  roles jsonb;
  stamp timestamptz;
BEGIN
  IF team IS NULL OR team<=0 OR expected IS NULL OR expected<0 OR token IS NULL
    OR operation IS NULL OR operation NOT IN ('accounts','roles')
    OR jsonb_typeof(players) IS DISTINCT FROM 'array' OR jsonb_array_length(players)<>5 THEN
    RAISE EXCEPTION 'invalid_general_lineup';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(players) p
    WHERE jsonb_typeof(p->'providerPlayerId') IS DISTINCT FROM 'string'
      OR jsonb_typeof(p->'accountId') IS DISTINCT FROM 'string'
      OR p->>'providerPlayerId' !~ '^[1-9][0-9]{0,18}$' OR (p->>'providerPlayerId')::numeric>9223372036854775807
      OR p->>'accountId' !~ '^[1-9][0-9]{0,9}$' OR (p->>'accountId')::numeric>4294967295
      OR (operation='accounts' AND p-'providerPlayerId'-'accountId'<>'{}'::jsonb)
      OR (operation='roles' AND (p-'providerPlayerId'-'accountId'-'role'<>'{}'::jsonb
        OR jsonb_typeof(p->'role') IS DISTINCT FROM 'number' OR p->>'role' !~ '^[1-5]$'))
  ) OR (SELECT count(DISTINCT p->>'accountId')<>5 OR count(DISTINCT p->>'providerPlayerId')<>5
        OR (operation='roles' AND count(DISTINCT p->>'role')<>5) FROM jsonb_array_elements(players) p)
  THEN RAISE EXCEPTION 'invalid_general_lineup'; END IF;

  SELECT jsonb_agg(p-'role' ORDER BY p->>'providerPlayerId'),
         CASE WHEN operation='roles' THEN jsonb_agg(p ORDER BY p->>'role') END
    INTO pairs,roles FROM jsonb_array_elements(players) p;
  PERFORM pg_advisory_xact_lock(hashtextextended('general-request:'||token,0));
  PERFORM pg_advisory_xact_lock(hashtextextended('general-team:'||team,0));
  SELECT * INTO prior FROM preparation_authority.general_lineups WHERE request_id=token;
  IF FOUND THEN
    IF prior.provider_team_id<>team OR prior.writer<>session_user OR prior.action<>operation
      OR prior.revision<>expected+1 OR prior.accounts<>pairs OR (operation='roles' AND prior.lineup<>roles)
    THEN RAISE EXCEPTION 'general_lineup_conflict'; END IF;
    RETURN prior.revision;
  END IF;
  SELECT * INTO prior FROM preparation_authority.general_lineups
    WHERE provider_team_id=team ORDER BY revision DESC LIMIT 1;
  IF coalesce(prior.revision,0)<>expected OR (operation='roles' AND expected>0 AND prior.accounts IS DISTINCT FROM pairs)
    THEN RAISE EXCEPTION 'general_lineup_conflict'; END IF;
  stamp:=clock_timestamp();
  INSERT INTO preparation_authority.general_lineups
    (provider_team_id,revision,request_id,writer,action,accounts,lineup,bound_at,roles_confirmed_at)
  VALUES (team,expected+1,token,session_user,operation,pairs,
    CASE WHEN operation='roles' THEN roles WHEN prior.accounts=pairs THEN prior.lineup END,
    CASE WHEN operation='roles' AND expected>0 THEN prior.bound_at ELSE stamp END,
    CASE WHEN operation='roles' THEN stamp WHEN prior.accounts=pairs THEN prior.roles_confirmed_at END);
  RETURN expected+1;
END $$;
REVOKE ALL ON FUNCTION preparation_authority.save_general_lineup(bigint,integer,uuid,text,jsonb) FROM PUBLIC;
