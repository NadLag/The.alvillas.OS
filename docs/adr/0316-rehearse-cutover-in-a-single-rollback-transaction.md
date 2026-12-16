# 0316 Rehearse the cutover in one transaction

## Decision

A rehearsal must exercise the same services that create villas, record ownership, version supplier prices, adjust stock and post journals. The operator uses a restored, isolated local database. The rehearsal never applies a production import. The owner and accountant must agree on the opening statement, cutover instant and supporting records before any live migration.

The operator supplies `manifest.json` and five UTF-8 files in a private folder outside the repository. Run `node --import tsx scripts/rehearse-cutover.ts --headers` to print the expected columns. Use a header alone for an empty table. CSV accepts commas, semicolons or tabs, with one header row. Each file can contain up to 5,000 records. The serialized request must fit in 8 MiB.

- Use the same organization UUID in every row and a unique source reference within each file. Preserve the original crosswalk separately.
- In `properties.csv`, map existing city and primary owner UUIDs. Supply explicit counts, time zone, country code and true or false flags. Villas start in draft.
- In `ownership.csv`, link every share to a property source reference. Shares are integer basis points. They must total 10,000 with one primary owner matching the villa. The rehearsal creates no management agreement or commission rate.
- In `prices.csv`, supply the existing supplier UUID, reviewed price list version, effective date, currency, item code, label, unit and decimal price. Supply the full list for each supplier.
- In `stock.csv`, map item and location UUIDs with separate usable and damaged counts. Use one row per empty position.
- In `openings.csv`, use a ledger account UUID, DEBIT or CREDIT, currency and positive decimal amount. BANK and COUNTERPART use empty party and property cells. COUNTERPART requires an equity account. WALLET requires the existing holder's person UUID and no property. OWNER requires an owner UUID on that property's ownership schedule and the property source reference. Supply each actual claim separately. Never derive balances from ownership percentages.

Prepare the manifest independently from the exports. Use strings for decimal amounts and inventory totals. The following example shows one villa and two opening lines with all other sources empty.

```json
{
  "organizationId": "b91d88ef-a65c-42d2-b418-bc8f2472f786",
  "batch": "REHEARSAL-01",
  "asOf": "2026-01-01T00:00:00.000Z",
  "reason": "Compare the approved opening statement with the restored ledger",
  "properties": 1,
  "ownership": 1,
  "prices": 0,
  "stockRows": 0,
  "usable": "0",
  "damaged": "0",
  "openingRows": 2,
  "controls": [{"currency":"MAD","debit":"1000.07","credit":"1000.07"}]
}
```

## Operation

1. Run `node --import tsx scripts/rehearse-cutover.ts <folder>` to validate the packet offline. Record the digest with the source control sheet. Errors identify a file and logical row where available without printing source values.
2. Start the local application against the isolated restore with external delivery disabled. Run the same command with `http://127.0.0.1:3000` as the second argument. Complete the normal sign-in and MFA in the temporary browser. Keep credentials out of the files and command line.
3. Compare the digest and require both `rehearsed` and `rolledBack` to be true. Review any discrepancy against the original sources and repeat with a newly reviewed packet.

The local route rejects deployed hosts and nonlocal database URLs. The server checks the operator's held and current authority. The transaction uses the tenant boundary and verifies posting controls by currency, owner shares, resulting stock and supplier versions. It forces deferred constraints before intentionally rolling back every row, including audit and outbox rows. Failure or timeout yields no successful receipt. The digest binds the packet to the rehearsal and does not establish approval of the source figures.

## Check reservation exports separately before the pilot

Run `node --import tsx scripts/check-pilot-reservations.ts --headers` for the normalized template. Keep originals unchanged and prepare one private UTF-8 file per property and channel, such as `V405-AIRBNB.csv`. Use an uppercase property reference, a stable external ID, ISO dates, and explicit statuses such as `confirmed`, `pending`, `cancelled`, `blocked` and `blocked cancelled`. Confirmed reservations require explicit adult and child counts, currency and gross amount. Keep deposits, fees and payouts separate. Resolve ambiguous source labels with the operator. Preserve amendments in the originals and supply a single reviewed version of each stay.

Have a second person reconcile the normalized files against independent source controls. Record the SHA-256 of each exact file, the five mutually exclusive counts and full confirmed quotes by currency with two decimals. Count only confirmed nights inside the calendar month, including stays crossing either boundary. Checkout day is excluded. Gross totals cover whole confirmed bookings in the file regardless of stay dates. Keep the confirmed channel and property list with the signed controls. A missing channel cannot be detected from an incomplete manifest.

In the same private directory create `reservations.json` with one entry per file. Replace the illustrative values below with the reviewed controls.

```json
{
  "month": "2028-02",
  "files": [{
    "property": "V405", "source": "AIRBNB", "sha256": "<64 lowercase hex characters>",
    "confirmed": 1, "drafts": 0, "cancelled": 0, "blocks": 0, "cancelledBlocks": 0,
    "confirmedNights": 2, "confirmedGross": { "MAD": "123.45" }
  }]
}
```

Run `node --import tsx scripts/check-pilot-reservations.ts <folder>`. File and record numbers start at one and exclude the header. Resolve any calendar overlap across sources for the same villa. Retain the private digest and compare the batch hashes in manifest order to the application's normalized import hashes during an authorized rehearsal. The command performs no writes or dispatch. The five-file rollback rehearsal, calendar reconciliation against existing records, financial review and authorization for any import remain separate.
