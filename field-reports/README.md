# Field report wire contract

The v1 batch is defined by [the schema](schemas/batch.json) and the shared [runtime contract](src/contract.ts). The runtime also checks the previous seven closed UTC days, one row per fingerprint, timestamp equality with the envelope's UTC midnight, and a line matching the row kind.

The host supplies the post-consent UUID v4, the closed day, daily counts and packaged release and host context. The [builder](../src/blocks/report/export.ts) saturates positive integer counts at 65,535 and rounds both capture times to midnight. It omits malformed rows and records a fixed local status per omission. Empty batches and excess or duplicate rows fail. Each line is generated from the public template. Operation and code are both `unknown` until approved public values are defined.

The Forge host derives each shared fingerprint with a device-side HMAC key
specific to the consent epoch and the batch day's 30-day window. Fingerprints
can group reports within that scope. The receiver's distinct-install promotion
rule needs a separate design for grouping reports across devices.

Canonical JSON uses the envelope and row field order in the schema and sorts rows by ascending fingerprint. Encode compactly as UTF-8. The digest is the lowercase hexadecimal SHA-256 of those bytes. The decoder canonicalizes accepted JSON before computing the digest, so input whitespace and key order have no effect.

The byte limits are 48 KiB for the incoming body and canonical batch, 768 bytes per canonical row, and 300 code points and 1,200 UTF-8 bytes per line. A future transport must enforce the request limit before buffering a stream.

## Daily op usage counts

The batch may carry one optional `usage` object, `{day, opCounts}`, whose day equals the batch day. Op keys are operation names in `<noun>.<verb>` form within 43 characters, or exactly `other` for non-built-in operations; at most 64 keys are accepted and each count is an integer from 0 to 100000. Counts are canonicalized by sorting op keys as strings. Since valid keys are `other` or contain a dot, none use JavaScript's integer-index ordering, so serialization keeps the ascending string order and input key order does not change the digest. The Worker stores one `usage_daily` row per install tag, day and op, and replaying a batch leaves those rows unchanged.
