# ADR 0336 | F-DOC-06, F-DOC-07 and F-GST-07 | Preserve completion identity during archival

A completed envelope can retain the same names and state while its recipient IDs or signing instants change. Compare the authenticated completion observation with the signed download, completion certificate and final provider read. Compare the retained capture again before private object publication. Preserve completed history. A changed observation blocks new publication and uses the existing audited reconciliation path. Array order and later read receipts are immaterial. Signature field IDs, geometry and recipient assignments belong to the original completion.

Documenso CE 2.23.1 serialized a native page height of 841.890015 as 841.89001 during signing. Accept matching binary32 coordinates within 0.00001 PDF units. Check the page origin, rotation, user unit and dimensions along with the text and the exact original digest. Changes outside this narrow representation difference block publication.

Arabic document language and signing interface language are independent. Require an explicit decision reference and a supported interface in the effective signature policy for Arabic originals. Display the choice on preparation and distribution, bind it in the policy snapshot and recover it from that snapshot during archival. Preserve the original document locale. Existing English and French contracts retain their interface and identity.

The separate offline verifier uses pyHanko with approved external pins and current revocation evidence. It checks the cryptographic seal of the downloaded signed file and the digest of the distinct completion PDF. It has no signing key, network fetch, database access or authorization to change workflow state. It cannot decide a legal signing level or identify the human signer by itself. Keep that decision and the authenticated Documenso observation separate. Failure requires review of the originals. Never regenerate the evidence to resolve a mismatch.

Rollback preserves encrypted captures, signed versions, audit and outbox rows. Keep affected releases on hold until their original observations and artifacts can be verified.
