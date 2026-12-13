# 0313. Compare approved owner payouts with their own payments

F-FIN-32 and F-FIN-33 require owner commitments in the same Variance Center as settlements and inventory. Paying an owner also changes a funding account. The same account may serve many owners.

## Decision

Use the approved, scheduled payout as the expected amount. Start aging on its scheduled date, or at the earlier failure or cancellation if one occurred. Exclude future scheduled instructions until due. Read actual amounts from the sealed payment and the exact linked opposite. Check both ownership and funding lines, their dimensions, account identities, currency and amount against the payout before displaying a comparison.

A due or failed payment with no receipt stays open. A payment with the exact amount matches. A cancellation, including a returned payment, shows a changed source with the net amount. A variance resolution records only the review. It cannot pay an owner, reconcile the bank or change an agreement.

The original financial scope and independent funding and wallet access must still hold at disclosure. History and decisions require their own permissions. The database checks the source under a lock when appending decisions. A decision made before payment cannot resolve the changed case.

## Consequences

The queue uses the existing tenant, filter and actor bound cursor. It never reads beneficiary instructions. Existing journals, payout states and approval records remain intact. The new migration extends the source function and event guard without changing historical rows.
