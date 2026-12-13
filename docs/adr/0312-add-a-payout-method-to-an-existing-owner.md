# 0312 Add a payout method to an existing owner

An owner can complete onboarding before supplying payout instructions. Recreating the owner would split their ledger and agreement history. The owner detail page now allows an authorized operator to register a new method against the original owner after verifying the details with them.

The method applies across that owner’s properties. Registration requires unconditional owner view and edit rights and financial transaction view and create rights at the owner or organization level. Stored grants and the original request permissions are checked before the owner lock, after waiting for the lock and before commit. A property grant cannot authorize this action even when a property and owner share an identifier.

The command ID identifies the appended method. Repeating the same request from the same actor returns the original result. A changed request, repeated label or attempt to set a default is rejected. The existing encryption and masking functions protect the instructions. The audit payload includes only the owner and method identifiers and the default flag. Earlier methods, approvals, pending payouts, agreements and journals stay intact. Selecting the new method for a future payout follows the existing approval and payment rules.
