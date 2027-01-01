-- Nullable expansion leaves pre-migration evidence untouched. No inferred order.
BEGIN;
ALTER TABLE public.audit_log
  ADD COLUMN recording_order numeric(20,0),
  ADD COLUMN recording_transaction text,
  ADD COLUMN statement_at timestamptz(6),
  ADD COLUMN origin_outbox_id uuid,
  ALTER COLUMN created_at SET DEFAULT clock_timestamp(),
  ALTER COLUMN occurred_at SET DEFAULT clock_timestamp(),
  ADD CONSTRAINT audit_log_outbox_origin_fk FOREIGN KEY (organization_id,origin_outbox_id)
    REFERENCES public.outbox_event(organization_id,id) ON DELETE RESTRICT ON UPDATE NO ACTION;

-- Cache one ticket per request to nextval. Rollbacks can leave gaps. This
-- witnesses the order of recording, never commit order or business causality.
CREATE SEQUENCE public.audit_recording_order_seq AS bigint CACHE 1 NO CYCLE;
REVOKE ALL ON SEQUENCE public.audit_recording_order_seq FROM PUBLIC;
CREATE FUNCTION public.stamp_audit_recording() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID <> 'public.audit_log'::regclass OR TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'unexpected audit recording target';
  END IF;
  NEW.recording_transaction := pg_current_xact_id()::text;
  NEW.statement_at := statement_timestamp();
  NEW.recording_order := nextval('public.audit_recording_order_seq'::regclass);
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.stamp_audit_recording() FROM PUBLIC;
CREATE TRIGGER audit_log_recording BEFORE INSERT ON public.audit_log
FOR EACH ROW EXECUTE FUNCTION public.stamp_audit_recording();
CREATE INDEX audit_log_recording_idx ON public.audit_log(organization_id, recording_order);
CREATE INDEX audit_log_origin_idx ON public.audit_log(organization_id, origin_outbox_id);
COMMIT;
