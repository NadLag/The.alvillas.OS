# Object Storage Recovery

Use the protected operations runner and an approved [rclone distribution](https://rclone.org/downloads/). Specify privately configured S3 remotes in `RCLONE_CONFIG`. Set each remote to the Cloudflare provider and an [approved R2 S3 endpoint](https://developers.cloudflare.com/r2/get-started/s3/).

| Remote | Environment variable for the bucket | Access |
| --- | --- | --- |
| `alvillas-primary` | `ALVILLAS_STORAGE_PRIMARY_BUCKET` | List and read the application bucket |
| `alvillas-backup` | `ALVILLAS_STORAGE_BACKUP_BUCKET` | List, read and write the protected backup bucket for capture. Restore uses a read-only credential. |
| `alvillas-restore` | `ALVILLAS_STORAGE_RESTORE_BUCKET` | List, read and write a new, isolated restore bucket |

Keep all three buckets private and separate. Use a dedicated restore runner with one writer per drill. Keep configuration, credentials, encryption keys, and object contents in approved private storage.

## Verify retention before capture

Apply the owner-approved [R2 bucket lock](https://developers.cloudflare.com/r2/buckets/bucket-locks/) to the physical recovery objects. With a direct S3 remote rooted at the storage account, verify that the physical keys actually start with `snapshots/` before relying on that prefix. With the [paired recovery](paired-recovery.md) crypt remote, directory names are encrypted. A literal `snapshots/` rule misses the ciphertext. Use a bucket-wide lock on a dedicated physical bucket for that retention class. Keep held copies separately protected and preserve existing locks.

Before relying on a capture, have the independent custodian compare the active provider rule and retention dates against the physical keys for the files and verification receipt. Include the database dump and pair receipt for paired recovery. Verify that application and capture identities cannot change the lock. Keep the rule evidence outside the writer's account. A successful byte comparison or rclone `--immutable` alone cannot establish provider retention. Stop qualification if any object lacks coverage. Never test deletion against a retained backup.

## Capture

1. For a consistent recovery point, stop application and worker writes to the object bucket during capture and record the paired PostgreSQL backup or PITR timestamp. Schedule captures in the approved window for the agreed recovery objective.
2. Run `npm run ops:object-storage -- backup`. The command copies into a fresh snapshot prefix and compares downloaded bytes from both buckets. It publishes a verification receipt only after the object counts and byte counts also match.
3. Record the emitted snapshot UUID, timestamps, and counts with the paired database capture. Route failed captures through the existing incident process. Use a fresh snapshot on retry and leave retained prefixes under the approved policy.

## Restore drill

1. Use an empty private restore bucket with separate credentials and restore the paired database capture into an isolated environment.
2. Run `npm run ops:object-storage -- restore <snapshot-id>`. The command requires a verified snapshot receipt, an empty restore bucket, and an exact byte comparison after copy.
3. Bind the isolated application to the recovered bucket and corresponding versioned keys. Verify role-scoped access to a signed document, a restricted attachment, and a guest-encrypted object, including denial without authorization. Record the recovery duration and compare the captured database and object timestamps to the approved RPO/RTO.
4. Pause for owner approval before changing production bindings or restoring production traffic. Run separately from the QA Goods Receiving bucket and credentials.
