-- Personal records stay in their existing household RLS boundary.
BEGIN;
ALTER TABLE public.personal_audit_event
  ADD COLUMN recording_order numeric(20,0),
  ADD COLUMN recording_transaction text,
  ADD COLUMN statement_at timestamptz(6),
  ADD COLUMN created_at timestamptz(6),
  ALTER COLUMN occurred_at SET DEFAULT clock_timestamp();
CREATE INDEX personal_audit_event_recording_idx
  ON public.personal_audit_event(organization_id, household_id, recording_order);

CREATE OR REPLACE FUNCTION public.stamp_audit_recording() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID NOT IN ('public.audit_log'::regclass, 'public.personal_audit_event'::regclass)
     OR TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'unexpected audit recording target';
  END IF;
  NEW.recording_transaction := pg_current_xact_id()::text;
  NEW.statement_at := statement_timestamp();
  NEW.recording_order := nextval('public.audit_recording_order_seq'::regclass);
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER personal_audit_event_recording BEFORE INSERT ON public.personal_audit_event
FOR EACH ROW EXECUTE FUNCTION public.stamp_audit_recording();
COMMIT;
