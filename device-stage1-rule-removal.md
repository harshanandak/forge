# Forge 3063 device rule removal

Throwaway evidence only. Do not merge this branch.

All 38 isolated source changes caused a named test to fail at implementation commit `a2d2031aa9171010fbf45f4a8e4ef0f2511cfaf4`. Each row records the first failure for the affected test filter. The command was `bun test test/blocks/device test/assembly/device-stage1.integration.test.ts -t <filter>` with a separate temporary directory for each home and configuration variable. Each run restored the original source before the next change. The final `git diff --exit-code` returned 0.

The first run missed private directory permissions because a symlink already caused rejection. An independent mode check on a valid directory caught the repeated mutation. The one-folder check retained the previous grant in the new record. The daemon check restored the overly broad argument scan. The hosted, serve and MCP caller rows test the local policy. Separate synthetic transport tests verify hosted and serve visibility.

| Rule changed              | Source and line                            | Failing test                                                                                     | Exit |
| ------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------ | ---- |
| Off by default            | `src/blocks/device/folder.ts:94`           | only the current private folder grant allows its device until expiry or removal                  | 1    |
| Foreground only           | `src/assembly/device.ts:111`               | agent callers and background humans cannot reach a prompt                                        | 1    |
| Agent caller              | `src/assembly/device.ts:111`               | agent callers and background humans cannot reach a prompt                                        | 1    |
| serve caller              | `src/blocks/device/policy.ts:21`           | shipped code still requires a live local grant                                                   | 1    |
| hosted caller             | `src/blocks/device/policy.ts:21`           | shipped code still requires a live local grant                                                   | 1    |
| mcp caller                | `src/blocks/device/policy.ts:21`           | shipped code still requires a live local grant                                                   | 1    |
| SSH                       | `src/blocks/device/folder.ts:18`           | login checks supplement Forge caller isolation and allow local desktop terminals                 | 1    |
| tmux                      | `src/blocks/device/folder.ts:30`           | login checks supplement Forge caller isolation and allow local desktop terminals                 | 1    |
| Local seat                | `src/adapters/fs/device-session.ts:68`     | proc stat and command lines require an active local seat and identifiable ancestry               | 1    |
| Active state              | `src/adapters/fs/device-session.ts:67`     | proc stat and command lines require an active local seat and identifiable ancestry               | 1    |
| Second session check      | `src/assembly/device.ts:188`               | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Approval required         | `src/assembly/device.ts:187`               | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Exact approval            | `src/assembly/approval.ts:51`              | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Single use                | `src/assembly/approval.ts:53`              | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Expiry at use             | `src/assembly/approval.ts:46`              | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| One folder                | `src/blocks/device/folder.ts:78`           | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Child links               | `src/adapters/fs/durable-io.ts:809`        | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Protected folders         | `src/adapters/fs/device-identity.ts:555`   | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Account HOME              | `src/assembly/device.ts:34`                | account lookup ignores changed HOME unless device storage is explicitly moved                    | 1    |
| 64 KiB                    | `src/adapters/fs/device-read-files.ts:12`  | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Secret contents           | `src/adapters/fs/device-read-files.ts:252` | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Display escaping          | `src/assembly/device.ts:230`               | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Attempt first             | `src/assembly/device.ts:117`               | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Matching result           | `src/assembly/device.ts:243`               | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Withheld content          | `src/assembly/device.ts:260`               | a shipped device command needs a local terminal, current grant and fresh proof for every attempt | 1    |
| Removed grant             | `src/blocks/device/folder.ts:85`           | only the current private folder grant allows its device until expiry or removal                  | 1    |
| Private directory         | `src/adapters/fs/device-identity.ts:225`   | private audit rejects open modes and links and preserves cloud and account rules                 | 1    |
| Parent permissions        | `src/adapters/fs/device-identity.ts:219`   | private audit rejects open modes and links and preserves cloud and account rules                 | 1    |
| Owner                     | `src/adapters/fs/device-identity.ts:182`   | private audit rejects open modes and links and preserves cloud and account rules                 | 1    |
| Counter                   | `src/assembly/device.ts:273`               | hidden explicit device calls count once while discovery stays silent                             | 1    |
| Linux only                | `src/assembly/device.ts:125`               | Mac and Windows explain Linux-only access before prompting                                       | 1    |
| MCP tool refusal          | `src/surface/mcp.ts:416`                   | hidden explicit device calls count once while discovery stays silent                             | 1    |
| MCP catalog refusal       | `src/surface/mcp.ts:337`                   | hidden explicit device calls count once while discovery stays silent                             | 1    |
| Hook and unknown dispatch | `src/surface/dispatch.ts:468`              | hidden explicit device calls count once while discovery stays silent                             | 1    |
| Daemon foreground         | `src/assembly/engine.ts:168`               | foreground flags and dotted operations decline before daemon assembly                            | 1    |
| ACTIVE flag               | `src/adapters/fs/device-session.ts:66`     | proc stat and command lines require an active local seat and identifiable ancestry               | 1    |
| Secret file names         | `src/blocks/device/paths.ts:6`             | direct child names reject hidden files, credentials and unsafe components                        | 1    |
| Folder boundary           | `src/blocks/device/paths.ts:49`            | only visible descendants of the exact home disjoint from protected roots qualify                 | 1    |
