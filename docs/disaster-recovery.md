# Disaster recovery: private Jalopy state

The public inventory feed, a source checkout, and a backup of an emergency database with zero subscriptions are not full-service backups.

## Required coverage and fencing

- Back up the complete configured VEHICLE_DB_PATH of the active authority, not a public projection. SQLite's consistent backup includes committed WAL changes and every table, including saved-search IDs, scheduled-job attempts, public and private delivery receipts (including unresolved/partial delivery) and any additional tables.
- Keep encrypted copies on an independent standby and in a separate private offsite repository. Neither GitHub nor the public application repository should hold plaintext SQLite, manifests, decrypted files, credentials, or decryption keys. Keep two separately protected copies of the 32-byte key; do not lose both copies.
- A full backup requires an explicit source label and independently checked authoritative saved-search count. An inventory-only backup cannot be used for full restore, even if its integrity check succeeds. Recheck count and retry if the active database changed during snapshot creation.
- This CLI backs up SQLite state only. Separately inventory and recover the protected service settings/token, Garage owner API/website authorization, and any externally stored Garage/photo records. Do not copy secrets into Git.
- A restored file is a staging candidate, not permission to run it. The existing daily run and scrape lock are local to one database/file. Fence *both* private writers (Discord actions and Garage/API writes), scrape/scheduler processes and private/public senders before changing active authority. An unreachable primary is not proof it cannot resume. Keep the fenced state until the old host is verified stopped, or use an explicitly reviewed external single-writer lease.
- On a stale backup never replay old alert days automatically. Keep saved IDs intact so partial/unresolved notification receipts remain meaningful. Preserve known public posts and later inventory observations from the standby separately; reconcile on staging copies, never hot-copy a DB or its WAL. Choose a future notification day after the handback and review unresolved receipts before retrying. Verify a single owner and actual delivery, not just "service running".

## CLI examples (Node 22.13+ or 24)

Use pre-created, owner-only directories on the authorized machines; do not put these files under the public project checkout.

    node scripts/backup-state.js init-key --key-file /private/keys/jalopy-backup.jalopy.key

Generate once, preserve the key independently, and distribute only through already authorized secure channels. POSIX key permissions must be 600; on Windows ensure the protected directory and key ACL allow only required owner/system identities. Never print the key.

    node scripts/backup-state.js snapshot --database /absolute/vehicles.db --output /private/snapshots --source primary --coverage full --expected-searches COUNT_FROM_AUTHORITY
    node scripts/backup-state.js verify --snapshot /private/snapshots/EXACT_DIRECTORY --require-full --expected-source primary --max-age-hours 2
    node scripts/backup-state.js seal --snapshot /private/snapshots/EXACT_DIRECTORY --key-file /private/keys/jalopy-backup.jalopy.key --output /private/ciphertext/DATE-primary-full.jalopy.aes --require-full
    node scripts/backup-state.js restore --ciphertext /private/downloaded/DATE-primary-full.jalopy.aes --key-file /private/keys/jalopy-backup.jalopy.key --output /private/restore-tests --expected-source primary --max-age-hours 24

The authenticated envelope uses AES-256-GCM with a random 96-bit nonce, versioned authenticated header, compressed manifest and SQLite bytes, and a 128-bit authentication tag. Decryption writes only into a newly created staging directory and authenticates before publishing. A checksum/schema/count comparison and SQLite quick check must pass; the output is not the production path. The CLI refuses existing ciphertext/key files, wrong keys, corruption and inventory-only restore by default. For explicit emergency inventory-only proof, use the coverage label and --allow-inventory-only only for the isolated restore test.

## Routine deployment

1. While the Pi is unavailable, keep current public-inventory continuity and its existing owner latch unchanged. Do not label the emergency copy as customer recovery data; don't activate private alerts without actual saved-state authority.
2. When the original authority is available, obtain a coherent full snapshot and independently verify its aggregate count and delivery state before transferring it over a private channel. Keep the old data untouched. Compare the newer standby inventory and existing public receipts with the original, as described above.
3. Configure a periodic pull of the full snapshot to the standby over the already authorized private connection, ideally every 15 minutes. Keep several recent independently restorable generations. Seal locally, verify a restore and upload ciphertext only to a separate private backup repo daily. Monitor snapshot age and restore failures; alert on missing/stale state instead of silently publishing an inventory-only snapshot as full. The transfer/schedule is deployment-specific and must be verified on both actual machines.
4. Test a recovery into a disposable database using the encrypted copy downloaded from the backup repository. Verify saved-search IDs, notification receipts, schema, integrity and hash, then stage the full service including protected configuration and actual endpoint routing. The test must not send Discord messages or modify customer state.
5. For planned failover, stop both private writers and senders on the old authority, take the final consistent snapshot, verify copy and restored candidate, reconcile receipts, then authorize exactly one active host. Verify create/edit/remove and status in disposable fixtures first. Never enable two separate SQLite copies as simultaneous writers.

An inventory-only restore is useful for checking the encryption pipeline. It does not recover missing customer state.
