# Paired recovery for PostgreSQL and private files

Run this on an isolated, supervised machine with a protected scratch volume. The owner's laptop must be able to shut down. The control covers a logical database export and private files at one quiescent cutoff. It supplements managed WAL recovery. Do not enable production timers before the storage policy, independent recovery copy, capacity, identity, write barrier and operator are approved.

## Prepare the runner

1. Install the locked application dependencies, compatible [PostgreSQL clients](https://www.postgresql.org/docs/18/app-pgdump.html) and verified rclone. Use a dedicated OS identity with an encrypted, private temporary directory and no shared shell history. Set `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, `PGPASSFILE`, `PGSSLMODE=verify-full` and the trusted root certificate. Use the direct database endpoint and a dedicated read-only full-backup role. Fail if RLS would omit rows. Escrow the approved role definitions and versioned application keys independently. A logical dump excludes cluster roles.
2. Set `ALVILLAS_BACKUP_SOURCE` to an independently confirmed lowercase SHA-256 of the exact UTF-8 string formed by joining direct hostname, port and database name with slashes. Use distinct credentials and independently verified source identities in each environment.
3. Supply `RCLONE_CONFIG` as an absolute protected path. Use the three logical names and bucket variables in [object recovery](object-storage-recovery.md). Configure `alvillas-primary` read-only. Configure `alvillas-backup` as [crypt](https://rclone.org/crypt/) over a dedicated private recovery bucket, with standard name encryption, encrypted directories and separately escrowed high-entropy password and salt. Its logical bucket variable is the inner namespace. Test recovery with a distinct read-only credential. Use a third isolated, empty private destination for `alvillas-restore`. Never place primary and all recovery copies under a single administrator. A key stored only on the backup machine is a recovery failure.
4. Set `ALVILLAS_BACKUP_MAX_BYTES` below the remaining account allowance after subtracting primary, QA, drill, operations and concurrent writer reservations. Reserve an entire next capture as well. The script estimates crypt overhead and refuses a capture that cannot fit. It cannot cap provider fees. Independently monitor aggregate account storage, class A/B requests, transfer, compute, change history, failed jobs and remaining PITR window. Stop the rollout if those metrics or hard limits are unavailable.
5. Put `ALVILLAS_BACKUP_STATE` on a durable private filesystem outside the checkout. Use an absolute file path with one writer. Set `ALVILLAS_BACKUP_MAX_AGE_SECONDS` to a positive warning threshold of at most 900. Monitoring starts from the older database timestamp. Keep clocks synchronized.

## Schedule and verify

Use the approved remote scheduler's single-flight mode and an independent missed-heartbeat alert. Run from the exact qualified checkout. Stop file and related business writes, including workers, and wait for in-flight transactions and uploads before each paired capture. A live-write copy cannot prove a common cutoff. Do not interrupt business operations to run frequent full captures. For continuous operation use managed PITR plus protected, immutable copies of each committed object version before release and reconcile both at a common cutoff. That online path still requires hosted acceptance.

| Action | Command | Required result |
| --- | --- | --- |
| Capture within an authorized quiet window | `npm run --silent ops:paired-recovery -- capture` | A unique UUID, encrypted dump downloaded and hashed, byte-checked objects and final encrypted pair receipt. The last verified UUID is replaced atomically only on success. |
| Check from the monitor using read-only access to state and backup | `npm run --silent ops:paired-recovery -- monitor` | Verify the selected receipt, both byte and object totals, age and storage. A missing state, incomplete pair, stale point or capacity breach must page the operator. |
| Verify retained pairs under independent custody | `npm run --silent ops:paired-recovery -- retention` | Validate every pinned receipt and its file counts and sizes. Exit 1 requires expiry review. Exit 2 means a missing or invalid policy, receipt or archive. |
| Quarterly isolated restore and after key or schema changes | `npm run --silent ops:paired-recovery -- restore <uuid>` | Use only a disposable loopback PostgreSQL cluster, PGHOST 127.0.0.1, PGDATABASE postgres and explicit PGPORT. Precreate required roles securely. A fresh database name is generated. No clean, overwrite or privilege stripping. |

Exit 1 signals missed freshness or capacity. Exit 2 means incomplete verification. Alert on either, absence of a scheduled result, or a time gap that could exceed 900 seconds. Capture interval plus worst verified capture time plus detection and retry must stay within the objective. A ten-minute interval leaves five minutes for all other work. Monitoring must run more frequently. A healthy historical restore does not establish a fresh recovery point. Preserve incomplete output separately and investigate before retrying with a new UUID. Never make failed receipts current.

Apply approved [bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/) and [lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/) to the dedicated physical bucket. Encrypted paths differ from logical paths. Use bucket-wide rules only on a dedicated retention class. Include expiry lag in the storage forecast. Exclude legal holds, protected financial records and the last verified independent copy. Keep immutable held copies in an independent longer-lived destination before expiry. No script automatically deletes historical business data.

## Monitor retained copies

Escrow the `snapshot` and `receiptSha256` emitted by each verified capture with a separate custodian. Set `ALVILLAS_BACKUP_RETENTION_FILE` to the absolute path of their protected UTF-8 JSON policy without a byte order mark. Use one policy per source and primary bucket. The object has four keys.

| Key | Required value |
| --- | --- |
| `version` | Integer 1 |
| `source` | The independently verified database SHA-256 used by the monitor |
| `primaryBucket` | The original primary bucket name |
| `copies` | A nonempty array of unique records with `snapshot`, `receiptSha256` and `retainUntil`. Use UTC ISO timestamps ending in Z or the literal `hold`. |

Use the approved retention decision for each entry. An elapsed date requires review and the copy remains part of verification. Resolve a missing or changed copy before revising any policy. Never rebuild the protected list from a possibly compromised bucket. Keep the catalog under separate access controls and history. Matching receipt hashes, sizes and counts do not replace a byte-level restore.

Schedule the monitor on the independent host with a read-only identity. An example crontab for a dedicated installation follows. The account needs an absolute `PATH`, approved process environment and protected logs. Wire nonzero exits and absent heartbeats to an independent alert receiver. Schedule captures only on a source with a verified write barrier for the entire capture. The capture line is for a quiescent backup source. Do not install it on a writable business database.

```cron
* * * * * cd /opt/alvillas && flock -n /run/alvillas/monitor.lock npm run --silent ops:paired-recovery -- monitor
17 2 * * * cd /opt/alvillas && flock -n /run/alvillas/retention.lock npm run --silent ops:paired-recovery -- retention
*/10 * * * * cd /opt/alvillas && flock -n /run/alvillas/capture.lock npm run --silent ops:paired-recovery -- capture
```

Use the first two entries on the monitor and the third only on the authorized capture runner. The monitor must have read-only access to the last verified pointer. Ensure a single writer across all hosts. Confirm the runner's clock, storage and operation budgets, capture time, legal holds and encrypted restore before arming any timer.

## Accept a drill

Record incident time, both source timestamps, restored release, keys, first successful authorized session, monitor results and verifier. Compare the original and recovered migration checksums, transaction, posting and audit fingerprints, tenant denials, financial totals by currency, stock, signed archives and restricted files. Test decryption through an authorized synthetic session and a denied session. Keep outbound delivery and financial effects off. Stop on any discrepancy. Measure RTO through authenticated service verification. A successful pg_restore is only part of this interval. Follow the [restore procedure](restore.md) for managed PITR and the independent sign-off before any traffic change.
