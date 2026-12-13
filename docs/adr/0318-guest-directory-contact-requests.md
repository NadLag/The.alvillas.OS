# 0318 Guest directory contact requests

An organization can activate a versioned `privacy.guest_contact` rule after legal review. The approved scope names the directory, each explicitly permitted field, the retention period, the request lifetime, any guest holds and the approval reference. Missing, invalid and inactive rules allow no operations. No organization receives a default rule.

A staff member verifies the subject and enters the opaque request UUID from the private case record. A separate person with current MFA and organization authority reviews the field list and supplies their own evidence identifier. The service binds the tenant, reservation, guest revision, relevant stays, policy and permitted fields to the review. A new policy or contact edit invalidates pending work. A request that expires requires a new review.

The directory row and linked stays are locked while the operation runs. Open reservations, linked custody, identity or document history, merged records and explicit holds prevent clearing. The effective retention interval starts at the most recent guest or stay update. An approved removal nulls only the selected contact columns on the active guest row. Booking snapshots, archival records, financial data, documents, backups and the guest identifier are preserved. Each separate source needs its own approved retention disposition.

The append-only audit writer records case identifiers, the policy version, actors, decisions and field names without contact values. A download rechecks both parties and writes its issuance in the same serialized transaction. Only the original requester can receive it. If the network drops after issuance, staff must verify the history and start a new request. No downloadable copy is kept on the server.

Legal retention periods, live approval and the scope of any additional data-subject response remain owner decisions.
