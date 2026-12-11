import { spawnSync } from "node:child_process";
import { z } from "zod";

const input = z.object({
  organizationId: z.uuid(), profile: z.enum(["10", "100", "500"]),
  throughOn: z.iso.date(), revision: z.string().regex(/^[0-9a-f]{40}$/u), databaseUrl: z.url()
}).parse({
  organizationId: process.env.ALVILLAS_LOAD_ORGANIZATION_ID, profile: process.env.ALVILLAS_LOAD_PROFILE,
  throughOn: process.env.ALVILLAS_LOAD_THROUGH_ON, revision: process.env.ALVILLAS_LOAD_EXPECTED_SHA,
  databaseUrl: process.env.ALVILLAS_LOAD_DB_URL
});
const database = new URL(input.databaseUrl);
if (database.protocol !== "postgresql:" || database.hostname !== "127.0.0.1" || !database.port
  || !/^\/alvillas_load_[a-z0-9_]+$/u.test(database.pathname)) {
  throw new Error("Load verification requires a dedicated loopback fixture database named alvillas_load_*");
}

const through = new Date(input.throughOn + "T00:00:00Z");
const end = new Date(through);
end.setUTCDate(end.getUTCDate() + 1);
const start = new Date(end);
start.setUTCFullYear(start.getUTCFullYear() - 5);
const reportFrom = input.throughOn.slice(0, 7) + "-01";
const expectedProperties = Number(input.profile);
const expectedReservations = expectedProperties * 30 * 60;
const fromOn = start.toISOString().slice(0, 10);
const verified = spawnSync("psql", ["-XqAtw", "--set", "ON_ERROR_STOP=1", "--set", `tenant=${input.organizationId}`,
  "--set", `first_on=${fromOn}`, "--set", `end_on=${end.toISOString().slice(0, 10)}`], {
  encoding: "utf8", timeout: 300_000, windowsHide: true,
  env: { ...process.env, PGHOST: database.hostname, PGHOSTADDR: database.hostname,
    PGPORT: database.port, PGDATABASE: database.pathname.slice(1),
    PGUSER: decodeURIComponent(database.username), PGPASSWORD: decodeURIComponent(database.password),
    PGCONNECT_TIMEOUT: "5", PGOPTIONS: "-c timezone=UTC -c statement_timeout=285s" },
  input: String.raw`BEGIN READ ONLY;
    SELECT set_config('app.current_organization_id', :'tenant', true) AS scoped_tenant \gset
    WITH reservation_counts AS (
      SELECT count(*) AS total, count(DISTINCT date_trunc('month', check_in::timestamp)) AS months
      FROM reservation WHERE organization_id=:'tenant'::uuid AND archived_at IS NULL
        AND check_in >= :'first_on'::date AND check_in < :'end_on'::date
    ), posting_counts AS (
      SELECT count(*) AS total, count(DISTINCT date_trunc('month', journal.occurred_at)) AS months
      FROM posting JOIN financial_transaction AS journal
        ON journal.organization_id=posting.organization_id AND journal.id=posting.transaction_id
      WHERE posting.organization_id=:'tenant'::uuid AND journal.sealed
        AND journal.occurred_at >= :'first_on'::date AND journal.occurred_at < :'end_on'::date
    )
    SELECT jsonb_build_object(
      'properties', (SELECT count(*) FROM property WHERE organization_id=:'tenant'::uuid AND archived_at IS NULL),
      'reservations', reservation_counts.total, 'reservationMonths', reservation_counts.months,
      'postings', posting_counts.total, 'postingMonths', posting_counts.months)
    FROM reservation_counts CROSS JOIN posting_counts;
    COMMIT;`
});
if (verified.status !== 0) throw new Error("The isolated PostgreSQL load dataset could not be verified");
const count = z.number().int().nonnegative();
const actual = z.object({ properties: count, reservations: count, reservationMonths: count,
  postings: count, postingMonths: count }).parse(JSON.parse(verified.stdout));
if (actual.properties !== expectedProperties || actual.reservations < expectedReservations || actual.postings < expectedReservations * 50
  || actual.reservationMonths < 60 || actual.postingMonths < 60) {
  throw new Error(`Load fixture volume or history is below the approved profile: ${JSON.stringify(actual)}`);
}
console.log(JSON.stringify({
  ...actual, profile: input.profile, revision: input.revision, organizationId: input.organizationId,
  fromOn, throughOn: input.throughOn, reportFrom
}));
