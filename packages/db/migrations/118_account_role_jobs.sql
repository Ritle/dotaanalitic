-- Derived current preparation only. Owner selections and historical roles are untouched.
CREATE TABLE preparation_authority.account_role_jobs (
 accounts jsonb PRIMARY KEY CHECK(jsonb_typeof(accounts)='array' AND jsonb_array_length(accounts)=5),
 report_text text CHECK(report_text IS NULL OR octet_length(report_text)<=262144),
 report_sha256 text,
 checked_at timestamptz, expires_at timestamptz,
 next_at timestamptz NOT NULL DEFAULT '-infinity',
 lease_token uuid, lease_until timestamptz NOT NULL DEFAULT '-infinity',
 CHECK((report_text IS NULL)=(checked_at IS NULL)),
 CHECK((report_text IS NULL)=(expires_at IS NULL)),
 CHECK((report_text IS NULL)=(report_sha256 IS NULL)),
 CHECK(report_sha256=encode(sha256(convert_to(report_text,'UTF8')),'hex')),
 CHECK(expires_at>checked_at AND expires_at<=checked_at+interval '1 hour')
);
REVOKE ALL ON preparation_authority.account_role_jobs FROM PUBLIC;
