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
