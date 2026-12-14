# 0326. Preserve the confirmed owner's share when allocating service cash

F-FIN-29 and F-OWN-04 use the owner recorded at reservation confirmation when the selected service policy specifies `RESERVATION_SNAPSHOT`. The reservation keeps the commission agreement ID, accrual event, commission basis, rate and configuration status alongside each owner's identity and share. Service allocation stores only the original owner ID, name and basis points.

The service reader projects the three ownership fields at the receipt boundary. Its stored allocation schema stays strict. The PostgreSQL admission guard projects the same fields from the original receipt in array order and compares the complete projected array to the proposed allocation. It rejects duplicate owners, invalid shares, incomplete ownership, foreign owners and substituted values. A later name change leaves the original name in force. The policy for owners selected at admission continues to use the property records.

The forward migration replaces the existing trigger function in place. Existing confirmations, receipts, admissions, journals and postings remain unchanged. An application rollback can leave the guard in place. The earlier reader will still reject commission-bearing receipts before admission, so retain those receipts and resume them after deploying a compatible reader.

The PostgreSQL regression creates a confirmed booking, records field cash, completes the transfer, changes the current name and checks admission against the original name. It also attempts to substitute the newer name at the database boundary and compares the original confirmation and receipt after the rejected write.
