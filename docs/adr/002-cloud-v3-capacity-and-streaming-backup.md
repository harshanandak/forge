# ADR-002: Cloud v3 capacity target and streaming backup

**Status:** Proposed, 2026-12-26 (forge-2702)

## Context

Local Forge state (`work`, `check`, `memory`) is ~17.4 MiB; a 3x target is 52-64 MiB.
Cloud v3 supports 512 snapshot buckets at 128 KiB fill (64 MiB cap) and a 256 MiB
portable cap. `FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX` stays `32` (4 MiB) because growth
is one-way. Buffering full JSON exports exceeds the 128 MB Durable Object memory limit.

## Decision

Stream exports as NDJSON (`application/x-ndjson`, `forge-cloud-export-stream/1`):
`manifest`, one `page` per pull, and `done`.
Up-front failures return HTTP errors before
bytes; mid-stream failures omit `done`. Legacy JSON `POST /export` stays unchanged
without `Accept: application/x-ndjson` or `?format=stream`.

## Consistency and cancellation

The server verifies the export once before sending headers. It releases the
project queue before sending the manifest so a slow reader cannot block writes.
Each pull checks the sealed root, restore state and commit tail. A concurrent
write invalidates the export even if the checkpoint has not changed.

The client must match the final pin and page count to the manifest and reject
an incomplete response. Restart from a fresh manifest after an interruption.
There is no page endpoint because verifying the export for every page would
repeat the full scan.

The server waits for HTTP drain before pulling another page. Disconnecting
cancels the reader. Shutdown drains active requests before closing project
databases.

## Rollout gate

Keep `FORGE_CLOUD_V3_CHECKPOINT_BUCKETS_MAX=32` until streaming wire, backup CLI,
Worker route, and a repeated >4 MiB canary soak pass.
