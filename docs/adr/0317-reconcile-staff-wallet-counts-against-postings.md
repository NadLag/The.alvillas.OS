# 0317 Reconcile wallet counts against sealed postings

## Decision

F-FIN-12 uses the linked Team wallet, the posting ledger and the existing reconciliation engine. A physical count is an observation in one currency at the time of review. A count never changes money ownership or creates a posting.

An operator with financial view, wallet view and wallet reconciliation rights opens the linked account, chooses the currency, counts the cash and records the reason. Differences require a follow-up action. The screen calculates the signed difference again from current movements before accepting the reviewed count. A new posting, an opposite or a later count invalidates an earlier review even if the amount is identical.

The original comparison, posting fingerprint, count and command identity belong to a single immutable ledger-account audit event. The existing tenant and resource index bounds each account lookup. History uses a cursor and a set of journal IDs for correction state. An account read does not expose count details. Audit history requires independent unconditional financial and wallet access including reconciliation and separate export permissions.

## Omitted location transfers

A separate reviewer can use a documented missing advance or return to explain the full difference. The reviewer must be distinct from both the counter and the wallet holder. The reviewer needs approval authority on the wallet, plus the normal payment and creation permissions for both locations. The reviewer selects a source or destination, supplies the receipt reference and reason, checks the direction and confirms. An unexplained shortage remains open. Expenses, compensation and changes in ownership continue through their own workflows.

The correction takes the same holder and ordered account locks as the transfer service. The transfer, native audit, journal seal, balance verification and adjustment event share one tenant transaction. Identical retries return the original receipt after checking current authority. A second command cannot reuse that count. An exact reversal remains visible in the original comparison and a new count is required before a further correction. The Field wallet shows only the resulting authorized ledger movements.
