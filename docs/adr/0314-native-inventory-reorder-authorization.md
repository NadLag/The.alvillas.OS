# 0314. Recheck reorder permissions independently of stock calculations

A pending F-INV-05 suggestion could exceed the transaction deadline. The worker recalculated inventory and reloaded the effective rule at authorization boundaries even when only the authorization result was used. The original PostgreSQL execution used 182 statements.

## Decision

Use the original configuration, movement or count as the source at each authorization boundary. Join the current catalog identity and property scope to this record. Recheck the original actor and current grants together for movements, catalog access, the property, configuration and protected financial conditions. Recheck permission to create a suggestion after insertion and through the final audit. If that permission changes, the effect and its audit roll back together.

Take the existing configuration and movement locks in their original order. Read the live item, location, stock, timezone and effective minimum under those locks before evaluating a recommendation. Continue to skip superseded or replenished signals. A receipt identifies one run and one durable recommendation.

Aggregate permission keys once for each distinct role held by the requested accounts in the same statement as the enrollment and grant checks. Keep assignments, conditions, validity and tenant boundaries separate. No grant is cached between statements.

## Verification

The PostgreSQL regression caps a single property reorder at 70 statements including transaction boundaries. It uses the same transaction timeout. Concurrency, replay, a late revocation and the original configuration and movement sources are covered separately.
