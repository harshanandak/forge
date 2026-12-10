# Field reports service

Use `bun test field-reports/test` on the build box. The tests run the migration and the Worker's prepared statements in local SQLite with D1 batch rollback semantics.

The lead provisions a dedicated Worker and D1 database, configures an approved HTTPS origin and platform abuse protection, and applies the migrations before serving traffic. Use the example config as a starting point and keep actual deployment settings out of Git. Keep body and header tracing and invocation logging disabled. Review and disclose provider access-log retention before opening ingest.

Set the Worker secret `HMAC_KEYS` to a JSON object mapping effective UTC dates to independently generated random secrets. Each day uses the key with the latest effective date at or before it. Introduce future epochs and preserve the same key mapping for all seven closed ingest days and the current UTC day. Dropping an old key early breaks replay. The Worker uses the edge-provided `CF-Connecting-IP` header.

`POST /v1/batches` returns `{day,digest}` and the `x-forge-field-reports` protocol header. An identical replay returns the same receipt. A changed batch returns 409. Edge or D1 admission limits return 429.

Before changing production, capture the prior Worker version and config and export the D1 database. Roll back by disabling ingress, restoring the prior Worker and retaining the pre-migration backup. Open ingest only after the full service and retention job pass lead verification.

Admission writes the receipt key, updates both counters and inserts the validated reports in one D1 transaction. An accepted key always has report rows. Their presence lets a replay skip both writes and read the existing receipt.

## Ranking and promotion feed

The lead enables Cron Triggers with `"triggers": { "crons": ["0 1 * * *", "15 * * * *"] }` after validating the migrations. The 01:00 UTC job ranks eight closed days to give arrivals after the last eligible day's 01:00 pass another chance. Ranking uses daily distinct tags, then occurrence totals capped at 65,535, then fingerprints. Three tags qualify a fingerprint. Retained qualifying scores stay eligible for promotion. A durable ledger allows five new ready keys per execution day across retries.

The job deletes data whose UTC day is older than the 30-day batch and global counter, 2-day IP counter, or 90-day rank cutoff. Batch deletion cascades to its reports. The 01:00 UTC job drains expired rows in bounded chunks. Each invocation runs up to four chunks per table. The hourly :15 retention trigger continues any backlog. Promotion keys and their daily budget ledger persist. A ready key keeps the public aggregate from the day it qualified so it can still be fetched after its rank row expires.

Set the Worker secret `ADMIN_TOKEN` and the promotion runner's matching credential through the lead's secret store. Both admin routes require `Authorization: Bearer <credential>`. `GET /v1/admin/candidates` returns up to 100 ready entries in fingerprint order and a `next` cursor. Pass it as `?after=<encoded fingerprint>` until `next` is null. `POST /v1/admin/ack` takes only `{"fingerprint":"fp1:…"}`. Send it after verifying the local issue. An accepted or repeated acknowledgement returns 204.

## Usage counts

Apply migration `0003.sql` with the others before serving traffic that sends usage. `usage_daily` rows expire at the same 30-day cutoff as reports in the same chunked retention job. `usageRollup(db, now)` in `src/rank.ts` returns up to 100 per-day, per-op distinct-install counts and summed positive counts for retained closed days at or above the distinct-install floor, ranked by distinct installs then summed count; it never returns install tags or identifiers.

When restoring a prior Worker, disable both Cron Triggers along with ingress. Keep the pre-migration export for the lead's recovery.
