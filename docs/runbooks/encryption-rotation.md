# Encryption key rotation

F-SEC-06 applies separately to `ENCRYPTION_KEYS` and `PERSONAL_ENCRYPTION_KEYS`. Each ring contains ordered version and key pairs. The first pair is used for new ciphertext or evidence signatures and retained versions remain available for historical reads. Keep the rings in the environment's secret store and keep the retained versions with controlled recovery material.

1. Identify the ring, current version, affected environments and backups. Create a fresh cryptographically random 32-byte key with a new version identifier in the secret store.
2. In isolated staging, put the new pair first and retain the prior pairs in their existing order. Deploy the same configuration to API and worker runtimes.
3. Verify a previously sealed artifact can be read or verified, a new artifact uses the new version, and the restore operator can recover both versions. For Personal OS, download both documents using a currently authorized household session.
4. Promote after owner approval using the verified release process. If the new version must stop being used for writes, put the previous pair first and keep the newer pair available for artifacts written since the cutover.
5. Retire a version only after the relevant retention and backup windows have closed and recovery evidence confirms the version is unused. Keep immutable financial and audit history intact.

## Legacy session-secret migration

`AUTH_SECRET` can supply the business ring's legacy identity and binary encryption when no explicit business ring exists. The Personal document archive uses its own ring. Inventory each environment separately and keep all key material in the secret store and its recovery copy.

1. Inspect the envelope version on an isolated copy of a known legacy artifact. Capture the exact 32-byte AES key the original runtime used. The original runtime uses a 32-byte Base64 decoding when available and otherwise uses the SHA-256 digest of the original material.
2. Import those bytes as canonical Base64 under the exact retained envelope version. Confirm there is no conflicting entry under that version. Install the new version first in the business ring with the retained version still present.
3. Keep the existing `AUTH_SECRET` through the first verification. Open one legacy and one newly encrypted artifact as their authorized actor. Exercise a representative signed artifact across the same versions and verify the restored archive. Record deployment provenance and version identifiers in the recovery evidence.
4. Rotate `AUTH_SECRET` during the approved reauthentication window. Have the original authorized actor sign in again. Verify both ciphertext versions still open and the original audit and archive histories remain intact.
5. If the write cutover has to be reversed, restore the prior key order while keeping every version used since the cutover available. Reverify artifacts written on both sides of the cutover before reopening writes.

An exposed key follows the incident process and the owner-approved data-retention decision. Inngest and signature provider credential rotation use their own provider-specific procedures.
