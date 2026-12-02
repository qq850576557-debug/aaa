-- Additive. Deliberately outside the automatic baseline migration set.
CREATE TABLE owner_portal.reminder_grant (
  claim text PRIMARY KEY CHECK (claim ~ '^[0-9a-f]{64}$'),
  member_id uuid NOT NULL REFERENCES owner_portal.member(id),
  app_id text NOT NULL,
  template_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('mock','trial','live')),
  identity_digest text NOT NULL,
  bound_at timestamptz NOT NULL,
  recipient jsonb,
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  used_at timestamptz,
  CHECK ((used_at IS NULL) = (recipient IS NOT NULL))
);
CREATE INDEX reminder_grant_available ON owner_portal.reminder_grant(member_id,app_id,template_id,mode,granted_at)
  WHERE used_at IS NULL;
CREATE TABLE owner_portal.reminder_attempt (
  id uuid PRIMARY KEY,
  claim text NOT NULL UNIQUE REFERENCES owner_portal.reminder_grant(claim),
  workspace_id text NOT NULL,
  project_id text NOT NULL,
  member_id uuid NOT NULL REFERENCES owner_portal.member(id),
  app_id text NOT NULL,
  template_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('mock','trial','live')),
  state text NOT NULL CHECK (state IN ('sending','sent','failed','unknown')),
  reason text NOT NULL DEFAULT '' CHECK (reason IN ('','wx_no_authorization','wx_rejected','token_unavailable','transport_unknown','restart_unknown','invalid_recipient')),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz
);
CREATE INDEX reminder_attempt_recovery ON owner_portal.reminder_attempt(app_id,template_id,mode)
  WHERE state='sending';
CREATE TABLE owner_portal.reminder_item (
  workspace_id text NOT NULL,
  project_id text NOT NULL,
  purchase_id text NOT NULL,
  member_id uuid NOT NULL REFERENCES owner_portal.member(id),
  app_id text NOT NULL,
  template_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('mock','trial','live')),
  attempt_id uuid REFERENCES owner_portal.reminder_attempt(id),
  reason text CHECK (reason IN ('not_authorized','unbound')),
  checked_on date NOT NULL,
  CHECK ((attempt_id IS NULL) = (reason IS NOT NULL)),
  PRIMARY KEY (workspace_id,project_id,purchase_id,member_id,app_id,template_id,mode)
);
CREATE TABLE owner_portal.reminder_run (
  app_id text NOT NULL, template_id text NOT NULL, mode text NOT NULL, day date NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (app_id,template_id,mode,day)
);

-- The mobile role sees its own count and idempotency receipt only.
CREATE FUNCTION owner_portal.reminder_consent(session_key text, app text, template text, channel text,
  claim_key text, verified_identity text, encrypted_recipient jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  m owner_portal.member%ROWTYPE;
BEGIN
  SELECT member.* INTO m FROM owner_portal.session s JOIN owner_portal.member member ON member.id=s.member_id
  WHERE s.digest=session_key AND s.expires_at>now() AND member.app_id=app
    AND member.identity_digest IS NOT NULL AND member.bound_at IS NOT NULL AND member.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM owner_portal.available_project p WHERE p.member_id=member.id);
  IF NOT FOUND THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM owner_portal.reminder_grant g WHERE g.claim=claim_key AND g.member_id=m.id
      AND g.app_id=app AND g.template_id=template AND g.mode=channel
      AND g.identity_digest=m.identity_digest AND g.bound_at=m.bound_at) THEN RETURN true; END IF;
  IF verified_identity IS DISTINCT FROM m.identity_digest OR encrypted_recipient IS NULL THEN RETURN false; END IF;
  INSERT INTO owner_portal.reminder_grant(claim,member_id,app_id,template_id,mode,identity_digest,bound_at,recipient)
    VALUES(claim_key,m.id,app,template,channel,m.identity_digest,m.bound_at,encrypted_recipient)
    ON CONFLICT (claim) DO NOTHING;
  RETURN FOUND;
END $$;
CREATE FUNCTION owner_portal.reminder_quota(session_key text, app text, template text, channel text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT count(g.claim)::integer FROM owner_portal.session s JOIN owner_portal.member m ON m.id=s.member_id
  LEFT JOIN owner_portal.reminder_grant g ON g.member_id=m.id AND g.app_id=app AND g.template_id=template
    AND g.mode=channel AND g.identity_digest=m.identity_digest AND g.bound_at=m.bound_at AND g.used_at IS NULL
  WHERE s.digest=session_key AND s.expires_at>now() AND m.app_id=app AND m.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM owner_portal.available_project p WHERE p.member_id=m.id)
  GROUP BY m.id
$$;
REVOKE ALL ON FUNCTION owner_portal.reminder_consent(text,text,text,text,text,text,jsonb),
  owner_portal.reminder_quota(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION owner_portal.reminder_consent(text,text,text,text,text,text,jsonb),
  owner_portal.reminder_quota(text,text,text,text) TO :"owner_role";
GRANT SELECT ON owner_portal.available_project TO :"staff_role";
GRANT SELECT ON owner_portal.reminder_grant TO :"staff_role";
GRANT UPDATE (recipient,used_at) ON owner_portal.reminder_grant TO :"staff_role";
GRANT SELECT,INSERT ON owner_portal.reminder_attempt,owner_portal.reminder_item,owner_portal.reminder_run TO :"staff_role";
GRANT UPDATE (state,reason,finished_at) ON owner_portal.reminder_attempt TO :"staff_role";
GRANT UPDATE (attempt_id,reason,checked_on) ON owner_portal.reminder_item TO :"staff_role";
GRANT SELECT ON owner_portal.reminder_grant,owner_portal.reminder_attempt,
  owner_portal.reminder_item,owner_portal.reminder_run TO :"backup_role";
