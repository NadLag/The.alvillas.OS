# 0324 Scope occupancy calculations to the requested properties and dates

## Decision

Materialize the authorized report's property selection and civil date bounds in the current SQL statement. For each selected property, aggregate stays and blocks separately with lateral subqueries. Use the existing organization, property, arrival and departure indexes. A property with no eligible rows still contributes its full available period.

The displayed end date is inclusive. Convert it once to the exclusive upper bound and intersect each matching stay and block with that period. Keep the original sum of occupied nights separate from the union of occupied dates so duplicate bookings and blocked nights remain visible as conflicts. Preserve owner and booking source filters, explicit organization predicates and row security.

## Reason

Joining the portfolio to five years of history before filtering caused PostgreSQL to scan reservations outside the period. Applying text date parameters directly improved some custom plans and regressed a generic plan on PostgreSQL 17. Passing the two typed bounds on each property to both indexed aggregates kept custom and generic plans bounded on PostgreSQL 17 and 18. One SQL statement reads a consistent snapshot for all properties.

## Verification

The property finance integration test exercises 500 properties, two tenants, owner and source selection, arrivals and departures on both boundaries, cancellations, archives, overlapping stays, blocks and empty properties. Paired local plans used 900,037 fictional reservations, including long stays and foreign rows. All 500 output rows matched for both dates and plan modes. The isolated authenticated workload remains a separate release gate.
