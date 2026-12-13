# 0319 Direct platform payment receipts

The owner view needs to distinguish an ALVILLAS transfer from an independently confirmed platform split. A payout cadence supplies an expectation. The clearing entry alone cannot tell us which recipient received the money.

For an eligible payout, a separate reviewer downloads the current private receipt and compares its recipient, reservation, reference, amount and currency with the original payment. The reviewer must be independent of both the payment operators and the uploader. The service requires the original snapshot, the provider-specific clearing account, an exact two-sided sealed journal, the download audit and current attachment, reconciliation and reservation permissions. A receipt file is specific to one payment.

Serialize the decision with the payout, attachment chain and file digest. Append the decision to the existing protected attachment history. A withdrawal keeps both decisions. A corrected file requires its own download and review. A reversed payment offsets the original amount in the same category. The review cannot create a second transfer, change a balance, rewrite an agreement or lock a payment against a later correction.

The owner ledger, report and portal display the same breakdown. Pending platform amounts stay separate from verified payments and money collected. Owners see the movement and amount without staff identities, private receipt identifiers, bank instructions or document contents.
