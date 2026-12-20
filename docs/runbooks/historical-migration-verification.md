# Verify the two historical Prisma checksums

Use this read-only procedure for the Preview history at 39e1a427. Retain the original records, including rolled-back attempts. Never reset a database, mark an applied migration resolved, edit checksums or modify applied files.

1. Verify the Preview database identity and tenant. Start a read-only repeatable-read transaction. Select migration_name, checksum, applied_steps_count, finished_at and rolled_back_at from _prisma_migrations for the three names below. Require exactly one successful application each. Capture SHA-256 fingerprints of the original audit, outbox, journal and posting rows in ID order at a fixed cutoff. Roll back the read transaction.
2. Export a clean copy of the migration directory and schema. Use binary output from Git. Hash the actual bytes before any line-ending conversion.
3. In a second isolated copy reconstruct the two applied sources as described below. Require exact SHA-256 matches. Apply each full migration tree only to its own new empty local PostgreSQL 18.7 database using Prisma migrate deploy. Check the two historical hashes again in the reconstructed database.
4. Compare schema-only pg_dump output with identical tool versions, no owner or ACL output and the same local restrict key. Compare Preview catalog definitions with local results for affected columns, checks, foreign key, indexes, trigger and functions. Include the later replacement of app_protect_push_history in 20261016230000_notification_delivery_diagnostics. Compare function bodies after normalizing line endings. Repeat the row fingerprints at the same cutoff. Stop on any unexplained difference. A new discrepancy requires investigation and, if necessary, a reviewed forward repair.

## Source identities

| Migration | Applied SHA-256 | Current Git source with LF |
| --- | --- | --- |
| 20261011123000_core_owners_properties | 33cb01560e44770fd688d4607e4234788457d338d29f7179e79ca6f9052a7d33 | cfeff0dc5581b89b089d6f3ac7dfd1cde8c8e582b94a6ed5335cffe4b42428ea |
| 20261016200000_notification_digests | 2ff3a7cb2da82c6c0eba974242242a5f5e23c075745ecdffeab0734340a09d3c | 10ef9cac6b62c9e84caf3b2166cd9d23ad3a14973fa41efd4ec761a15693eb6f |
| 20261119160000_reconcile_legacy_core_schema | ad39fb12107575b278ae916db15cc7f16f9bd7e743d26b32724d6d6a8f27683d | ad39fb12107575b278ae916db15cc7f16f9bd7e743d26b32724d6d6a8f27683d |

For Owners use the LF blob at 2ce742397deac262e301e641eb1681045066cf08. Commit 28275c51 replaced the partial email index with a unique constraint and removed the defaults on amenities and photo_urls. The existing forward repair in be58f1b3 already converges both paths.

For digests use the blob at 433decfaad5b1d2b1342530ea322a9001f5f9c45. Convert its 65 LF endings to CRLF except the newline immediately after line 34, `ALTER TABLE notification_delivery DROP CONSTRAINT notification_delivery_status_check;`. Keeping that one LF gives exactly 4,164 bytes and the applied checksum. The SQL is identical. The Windows checkout with all CRLF gave 2b7ced7831ec2347241e3d5558656af5819fd85fc9d4c0f2c995e941155a4332 for digests and 67fd3f74817d914a1f15212a436ac66c75ad9288eaf5a65893eef316f747a478 for Owners.

Both 353-migration replays produced the same schema dump (SHA-256 2c4b637d76c892cc0a80fb888c584eafd86d650168a126650b84d617f6992416 using restrict key alvillasdec20 on Windows). All 25 affected Preview catalog definitions matched. Original row fingerprints matched for 4,513 audit entries, 994 outbox entries, 64 transactions and 134 postings at the December 19 cutoff. Keep the historical checksum differences visible. No write to Preview is necessary.
