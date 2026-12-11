\set ON_ERROR_STOP on
DO $guard$
BEGIN
  IF current_database() <> 'alvillas_load_hosted_qa_dec11' OR inet_server_addr() <> '127.0.0.1'::inet THEN
    RAISE EXCEPTION 'The load seed requires its owned loopback database';
  END IF;
END
$guard$;

BEGIN;
SELECT set_config('app.current_organization_id', '018f0a0b-0000-7000-9000-000000000001', true) AS scope \gset
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM organization WHERE id = '018f0a0b-0000-7000-9000-000000000001' AND name = 'ALVILLAS Demo')
     OR NOT EXISTS (SELECT 1 FROM property WHERE id = '018f0a0b-0000-7000-9000-000000000102'
       AND organization_id = '018f0a0b-0000-7000-9000-000000000001' AND name = 'Villa Demo Palmeraie') THEN
    RAISE EXCEPTION 'The original synthetic demo seed must identify the load fixture';
  END IF;
END
$guard$;

INSERT INTO property (organization_id, name, address_line_1, city, region, country_code, property_type,
  bedrooms, bathrooms, max_guests, amenities, photo_urls, timezone, status, updated_at)
SELECT p.organization_id, 'Fictional load villa ' || n, 'Fictional QA property address', p.city, p.region,
  p.country_code, p.property_type, p.bedrooms, p.bathrooms, p.max_guests, p.amenities, '[]'::jsonb,
  p.timezone, 'ACTIVE', clock_timestamp()
FROM property p CROSS JOIN generate_series(2, 500) n
WHERE p.id = '018f0a0b-0000-7000-9000-000000000102' AND p.organization_id = '018f0a0b-0000-7000-9000-000000000001'
  AND NOT EXISTS (SELECT 1 FROM property existing WHERE existing.organization_id=p.organization_id
    AND existing.name='Fictional load villa ' || n);

INSERT INTO property_owner (organization_id, property_id, owner_id, share_bps, is_primary, updated_at)
SELECT p.organization_id, p.id, '018f0a0b-0000-7000-9000-000000000101', 10000, true, clock_timestamp()
FROM property p WHERE p.organization_id = '018f0a0b-0000-7000-9000-000000000001' AND p.name LIKE 'Fictional load villa %'
ON CONFLICT (organization_id, property_id, owner_id) DO NOTHING;

INSERT INTO ledger_account (organization_id, code, name, account_type, normal_side)
VALUES ('018f0a0b-0000-7000-9000-000000000001', 'BANK_LOAD_QA', 'Fictional load bank', 'ASSET_LOCATION', 'DEBIT'),
       ('018f0a0b-0000-7000-9000-000000000001', 'ALVILLAS_COMMISSION_REVENUE', 'Fictional booking commission', 'ALVILLAS_OWN', 'CREDIT')
ON CONFLICT (organization_id, code) DO NOTHING;
COMMIT;

CREATE PROCEDURE pg_temp.load_history(first_month integer, last_month integer)
LANGUAGE plpgsql AS $load$
DECLARE
  tenant constant uuid := '018f0a0b-0000-7000-9000-000000000001';
  owner constant uuid := '018f0a0b-0000-7000-9000-000000000101';
  month_start date;
  days_in_month integer;
  reference_prefix text;
  property_count integer;
  existing integer;
  row_count integer;
  bank uuid;
  payable uuid;
  commission uuid;
BEGIN
  IF current_database() <> 'alvillas_load_hosted_qa_dec11' OR first_month < 0 OR last_month > 59 OR last_month < first_month THEN
    RAISE EXCEPTION 'Unexpected isolated load scope';
  END IF;
  FOR month_index IN first_month..last_month LOOP
    PERFORM set_config('app.current_organization_id', tenant::text, true);
    SELECT count(*) INTO property_count FROM property WHERE organization_id = tenant AND archived_at IS NULL;
    IF property_count <> 500 THEN RAISE EXCEPTION 'Expected 500 fictional properties, got %', property_count; END IF;
    month_start := (date '2021-12-01' + make_interval(months => month_index))::date;
    days_in_month := extract(day FROM month_start + interval '1 month - 1 day')::integer;
    reference_prefix := 'LOAD-' || to_char(month_start, 'YYYYMM') || '-';
    SELECT count(*) INTO existing FROM reservation WHERE organization_id = tenant AND reference LIKE reference_prefix || '%';
    IF existing = 15000 THEN
      SELECT count(*) INTO row_count FROM financial_transaction WHERE organization_id = tenant AND sealed
        AND reference LIKE reference_prefix || '%';
      IF row_count <> 15000 THEN RAISE EXCEPTION 'Previously imported month has incomplete native ledger history'; END IF;
      CONTINUE;
    ELSIF existing <> 0 THEN
      RAISE EXCEPTION 'Previously imported month has incomplete native reservation history';
    END IF;

    SELECT id INTO STRICT bank FROM ledger_account WHERE organization_id = tenant AND code = 'BANK_LOAD_QA';
    SELECT id INTO STRICT payable FROM ledger_account WHERE organization_id = tenant AND code = 'OWNER_PAYABLE';
    SELECT id INTO STRICT commission FROM ledger_account WHERE organization_id = tenant AND code = 'ALVILLAS_COMMISSION_REVENUE';
    WITH properties AS (
      SELECT id, row_number() OVER (ORDER BY id) AS number
      FROM property WHERE organization_id = tenant AND archived_at IS NULL
    ), nightly AS (
      SELECT properties.id, reference_prefix || properties.number || '-' || n AS reference,
        month_start + least(n, days_in_month) - 1 AS arrival, n > days_in_month AS cancelled
      FROM properties CROSS JOIN generate_series(1, 30) n
    )
    INSERT INTO reservation (organization_id, property_id, reference, source, status, guest_name,
      check_in, check_out, nights, idempotency_key, updated_at)
    SELECT tenant, id, reference, 'DIRECT', CASE WHEN cancelled THEN 'CANCELLED' ELSE 'CLOSED' END,
      'Fictional load guest ' || reference, arrival, arrival + 1, 1, reference, clock_timestamp()
    FROM nightly;
    GET DIAGNOSTICS row_count = ROW_COUNT;
    IF row_count <> 15000 THEN RAISE EXCEPTION 'Expected 15000 isolated reservations'; END IF;

    INSERT INTO financial_transaction (organization_id, reference, occurred_at, description, idempotency_key)
    SELECT tenant, reference, (check_in + time '12:00') AT TIME ZONE 'Africa/Casablanca',
      'Isolated fictional performance fixture', reference
    FROM reservation WHERE organization_id = tenant AND reference LIKE reference_prefix || '%';
    GET DIAGNOSTICS row_count = ROW_COUNT;
    IF row_count <> 15000 THEN RAISE EXCEPTION 'Expected 15000 isolated ledger transactions'; END IF;

    INSERT INTO posting (organization_id, transaction_id, ledger_account_id, side, amount, currency, bucket, dimensions)
    SELECT tenant, journal.id, CASE WHEN position.side='DEBIT' THEN bank WHEN line <= 19 THEN payable ELSE commission END,
      position.side, (100 + line * 3)::numeric / 100, 'MAD', CASE WHEN line <= 19 THEN 'OWNER_REVENUE' ELSE 'COMMISSION' END,
      jsonb_build_object('property_id', booking.property_id, 'reservation_id', booking.id, 'owner_id', owner)
    FROM financial_transaction journal
    JOIN reservation booking ON booking.organization_id=journal.organization_id AND booking.reference=journal.reference
    CROSS JOIN generate_series(1, 25) line
    CROSS JOIN (VALUES ('DEBIT'), ('CREDIT')) position(side)
    WHERE journal.organization_id=tenant AND journal.reference LIKE reference_prefix || '%';
    GET DIAGNOSTICS row_count = ROW_COUNT;
    IF row_count <> 750000 THEN RAISE EXCEPTION 'Expected 750000 paired fictional posting lines'; END IF;

    COMMIT;
    RAISE NOTICE 'Loaded % with 15000 reservations and 750000 paired postings', month_start;
  END LOOP;
END
$load$;

CALL pg_temp.load_history(:first_month, :last_month);
