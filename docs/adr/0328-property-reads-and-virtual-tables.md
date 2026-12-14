# ADR 0328 — Property reads and virtual table rendering

## Decision

Select the authorized directory fields and the linked city name in one ordered PostgreSQL query. Match both the organization and the city. Preserve the stored city as the fallback and sort key, the existing 1,000-row bound and the original region and city IDs. The application continues to check the permission and scope of each property. Only the existing display fields go to the browser.

An unfiltered virtual table knows its count from its input. Build the TanStack row model when the viewport can draw rows or filtering needs an exact count. CSV export always reads every matching row in the active sort order, including rows outside the viewport. The input and saved views stay local to their existing scopes.

## Evidence

The [500-property run](https://github.com/NadLag/The.alvillas.OS/actions/runs/49211080426) completed 6,965 requests with zero HTTP failures but dropped 690 iterations. On a separate synthetic PostgreSQL 18.7 database, 100 paired comparisons after warmup returned identical directory values. The median fell from 5.82 to 3.57 ms and p95 from 7.59 to 5.14 ms. Returning an aggregated JSON document took longer than returning typed rows.

In 100 production React server renders at each of 0, 1, 500 and 1,000 rows, the original and revised markup had identical hashes. At 500 rows p95 fell from 2.60 to 0.74 ms. These component measurements do not establish capacity. The authenticated profile still requires the full five-year volume, unchanged request rates, zero errors, zero drops and the original latency budgets.
