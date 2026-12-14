# ADR 0327 — Property directory reads and occupied nights

## Decision

The create and edit forms request owner IDs and display names through the same tenant, permission, scope and ordering checks as the owner directory. They do not need representatives, payout methods or property counts. Build each distinct location and status label once within the current page render. The virtualized table constructs the localized link when it displays a row. Search, saved views, sorting and export still use the authorized, localized values.

For each overlapping reservation the first occupied date is the later start. The exclusive end is the earlier departure or period boundary. The existing date constraint and overlap predicate guarantee a nonempty intersection. Add those lengths separately from the union of the same intervals so a duplicated stay still contributes conflicts. Keep blocked dates and the existing authorization and property filters.

## Evidence

A 500-property render reduced the row JSON from 96,891 to 64,391 bytes. Measurements cover the row data alone. No grant, property data or translation crosses requests.

The PostgreSQL comparison covered 900,037 stays and 500 properties in recent, middle and early months, under both custom and generic plans. All rows matched. A checkout-first index helped recent months but slowed the early month, so we kept the existing index. On PostgreSQL 17 the revised recent-month custom query took 52.85 ms after 60.32 ms for its predecessor. The authenticated load gate measures the entire workflow independently.
