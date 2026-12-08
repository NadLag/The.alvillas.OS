# ADR 0306. Owner cash source evidence

The owner funds workspace uses sealed postings to determine original owner attribution, the amount payable and the recorded movement location. Each qualifying booking can show its original reservation reference. A paid service can show the localized title from the service order bound to the collected cash through the original task. The workspace presents these details only for the authorized owner and property, with the guest identity, collector identity and ledger account identifiers withheld.

The remaining physical field cash is derived from fully attributable collections and original custody handovers through the selected period end. An unavailable amount is shown when the original records cannot support an exact owner-specific balance. Corrections retain the original journal and its recorded opposite.

PostgreSQL computes movement totals across the entire selected period and returns only the requested history page. It resolves booking, service and custody details for that page. The period totals remain available when a page contains no movements.
