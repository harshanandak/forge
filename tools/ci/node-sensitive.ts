// Reviewed source inventory: direct launches, shell/npm entry points and local helpers.
// Conservative guard-fixture entries retain coverage without interpreting embedded programs.
export const nodeSensitive: Readonly<Record<string, string>> = {
  "test/contract/generated.test.ts":
    "Imports the generator with its Node bundle target.",
  "test/tools/gen-block-docs.test.ts":
    "Imports the generator with its Node bundle target.",
  "test/tools/gen-write.test.ts":
    "Imports the generator with its Node bundle target.",
  "test/assembly/registration.integration.test.ts":
    "Runs Node with omitted blocks.",
  "test/assembly/tool-server.integration.test.ts": "Starts a Node MCP fixture.",
  "test/adapters/process/zombie.integration.test.ts":
    "Starts a Node parent that delays reaping its child.",
  "test/adapters/process/owner-exit.integration.test.ts":
    "Kills a Node owner and verifies tunnel and tool server cleanup.",
  "test/tools/internal-canary/report.test.ts":
    "Loads the canary acceptance script, which starts Node.",
  "test/tools/internal-canary/run.integration.test.ts":
    "Runs the canary acceptance script with Node.",
  "test/blocks/policy/team-verify.integration.test.ts":
    "Runs the built foreground policy verification commands under Node.",
  "test/assembly/artifact-store/block.integration.test.ts":
    "Launches selected Node for a CLI round trip below a link and to kill a put before it publishes.",
  "test/assembly/artifact-transfer/mesh.integration.test.ts":
    "Moves an artifact between two verified devices in a Node process.",
  "test/assembly/artifact-transfer/share-devices.integration.test.ts":
    "Runs the built CLI and MCP server on Node to share files between two devices.",
  "test/blocks/artifacts/artifacts.integration.test.ts":
    "Launches selected Node to kill or race a put in another process.",
  "test/assembly/status.integration.test.ts":
    "Checks local project status under Node.",
  "test/assembly/laws-check-contention.integration.test.ts":
    "Runs the CLI in a separate process while the device trust store is locked.",
  "test/assembly/up.integration.test.ts":
    "Runs the built setup CLI with Node for skills and block admission.",
  "test/assembly/mesh-join.integration.test.ts":
    "Runs the join protocol over loopback TLS in Node.",
  "test/assembly/mesh-session.integration.test.ts":
    "Checks TLS exporter proofs and stream cleanup in a Node process.",
  "test/assembly/mesh-identity.integration.test.ts":
    "Races two Node processes to create one device key.",
  "test/assembly/mesh-exchange.integration.test.ts":
    "Checks verified data exchange and stream cleanup in a Node process.",
  "test/assembly/mesh-key-commands.integration.test.ts":
    "Launches the built CLI on Node to name a device and listen until stopped.",
  "test/assembly/mesh-listen.integration.test.ts":
    "Runs the LAN listener command in a Node process.",
  "test/assembly/mesh-pair-lan.integration.test.ts":
    "Launches Node CLIs to pair temporary devices over a private network.",
  "test/assembly/mesh-pair.integration.test.ts":
    "Launches two Node CLIs to pair temporary devices.",
  "test/assembly/mesh-copy.integration.test.ts":
    "Loads mesh commands and real listeners.",
  "test/assembly/mesh-list.test.ts":
    "Loads the mesh commands that launch Node.",
  "test/assembly/mesh-overview.integration.test.ts":
    "Loads the mesh commands that launch Node.",
  "test/assembly/mesh-status-commands.integration.test.ts":
    "Launches the built CLI on Node to trust, listen and ask between two devices.",
  "test/assembly/mesh-node.integration.test.ts":
    "Checks configured device routes and the loopback listener in a Node process.",
  "test/structure/block-package.integration.test.ts":
    "Packs every optional block with Node and npm.",
  "test/tools/check-block-package.integration.test.ts":
    "Packs changed copies of the example block with Node and npm.",
  "test/assembly/sync-dep.integration.test.ts":
    "Runs the serve host and the CLI in separate Node processes.",
  "test/assembly/node-version.integration.test.ts":
    "Parses the built entry and runs it with an unsupported Node version.",
  "test/assembly/doctor.integration.test.ts":
    "Checks the Node CLI and its supervised MCP server.",
  "test/adapters/l5-state/store-lock-preservation.integration.test.ts":
    "Checks POSIX lock retention with competing writers on Bun and Node.",
  "test/assembly/private-store.integration.test.ts":
    "Launches Node to interrupt or pause a project store publisher.",
  "test/assembly/remote-connect-token.integration.test.ts":
    "Connects the built CLI to a loopback serve host in separate Node processes.",
  "test/assembly/standalone-admin.integration.test.ts":
    "Runs the standalone server and device administration CLI in separate Node processes.",
  "test/assembly/mirror-source.integration.test.ts":
    "Uses Node filesystem and resident memory measurements for synthetic stores.",
  "test/adapters/l5-state/store-copy.integration.test.ts":
    "Launches the running executable to copy synthetic stores outside the test process.",
  "test/assembly/agent-config/orientation.integration.test.ts":
    "Runs the packaged hook CLI and its issue commands with Node.",
  "test/assembly/agent-config/orientation-speed.integration.test.ts":
    "Runs the packaged hook CLI with Node for the serial warm decision timing.",
  "test/assembly/agent-config/session-start-daemon.integration.test.ts":
    "Runs the packaged session-start hook CLI with Node against a running or absent daemon.",
  "test/adapters/l5-state/authority-lock.integration.test.ts":
    "Launches selected Node to verify authority exclusion and zero-byte lock identity.",
  "test/blocks/l7-work/lane-release.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/blocks/l7-work/lane-release-recovery.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/assembly/id-prefix-on-demand.integration.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/blocks/l7-work/autopilot-renewal.integration.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/blocks/l7-work/close.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/blocks/l9-check/check.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/blocks/work/work-value-parity.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/surface/held-lease.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/structure/no-comments.integration.test.ts":
    "Checks committed Git diffs through the Node-compatible comment checker.",
  "test/adapters/process/git-location.integration.test.ts":
    "Launches selected Node to verify Git PATH rejection and process-local caching.",
  "test/adapters/process/handoff-output.integration.test.ts":
    "Launches selected Node to verify background processes do not hold the caller's output open.",
  "test/adapters/process/daemon-shim-output.integration.test.ts":
    "Launches selected Node through stock npm shims to verify a cold daemon does not hold the caller's output open.",
  "test/cloud/hosted-imports.integration.test.ts":
    "Loads each hosted entry point first in a fresh Node process.",
  "test/cloud/remote-edits.integration.test.ts":
    "Runs the Node CLI to verify dry-run refusal and sending only to the connected Home.",
  "test/cloud/workerd-exit.integration.test.ts":
    "Runs a real Node process with the exit recorder preloaded.",
  "test/cloud/v3-backup-tool.integration.test.ts":
    "Launches selected Node to verify the backup tool never prints its bearer token and keeps page requests byte-identical across processes.",
  "test/adapters/l5-state/durability-pragmas.integration.test.ts":
    "Launches selected Node for durability pragmas coverage.",
  "test/adapters/l5-state/filesystem-warning.integration.test.ts":
    "Launches selected Node for filesystem warning coverage.",
  "test/adapters/l5-state/restore-writer.integration.test.ts":
    "Launches selected Node for restore writer coverage.",
  "test/adapters/l5-state/store-generation.integration.test.ts":
    "Launches selected Node for concurrent store generation coverage.",
  "test/adapters/package-manager/package-manager.integration.test.ts":
    "Runs real npm scripts, which launch the selected Node.",
  "test/adapters/process/node-program.integration.test.ts":
    "Launches selected Node for node program coverage.",
  "test/adapters/process/supervisor-errno.integration.test.ts":
    "Launches selected Node for supervisor errno coverage.",
  "test/adapters/process/windows-environment.integration.test.ts":
    "Launches selected Node for Windows command environment coverage.",
  "test/adapters/process/windows-launch-dispose.integration.test.ts":
    "Launches selected Node for Windows launcher dispose coverage.",
  "test/adapters/process/windows-launch-robust.integration.test.ts":
    "Launches selected Node for Windows launcher edge-case coverage.",
  "test/adapters/process/windows-launch-stdio.integration.test.ts":
    "Launches selected Node for Windows launcher stdio and exit coverage.",
  "test/adapters/process/windows-spawn-speed.integration.test.ts":
    "Launches selected Node for Windows spawn speed coverage.",
  "test/adapters/process/windows-launch.integration.test.ts":
    "Launches selected Node for Windows launcher parity and containment coverage.",
  "test/assembly/agent-config/apply.integration.test.ts":
    "Launches selected Node for the built agent configuration apply command.",
  "test/assembly/agent-config/check.integration.test.ts":
    "Launches selected Node for the built agent configuration command.",
  "test/assembly/agent-config/rollback.integration.test.ts":
    "Launches selected Node for built agent configuration apply and direct rollback operation coverage.",
  "test/assembly/agent-config/migrate.integration.test.ts":
    "Launches selected Node for direct agent configuration migrate operation coverage.",
  "test/assembly/agent-config/init.integration.test.ts":
    "Launches selected Node for the built agent configuration init command.",
  "test/assembly/agent-config/home-owner.integration.test.ts":
    "Launches selected Node for the built agent configuration home-owner guard.",
  "test/assembly/agent-config/sync.integration.test.ts":
    "Launches selected Node for the built agent configuration apply command and real git for sync coverage.",
  "test/assembly/agent-config/routing-repair.integration.test.ts":
    "Launches selected Node, bash and PowerShell to check routing grant argv.",
  "test/assembly/attended-block.integration.test.ts":
    "Launches selected Node to type a terminal-only block command.",
  "test/assembly/board/board-claims.integration.test.ts":
    "Launches separate Node agents to race SQLite claims and verify lease fencing after process death.",
  "test/assembly/board/board-http.integration.test.ts":
    "Launches selected Node to verify Board HTTP ingress and pipelined cancellation.",
  "test/assembly/board/board-serve.integration.test.ts":
    "Launches selected Node to verify the built Board command and SDK.",
  "test/assembly/board/store-timing.integration.test.ts":
    "Launches selected Node with the Board timing preload to trace synthetic device transactions.",
  "test/assembly/board/token.integration.test.ts":
    "Launches selected Node for the built Board token CLI.",
  "test/assembly/check-outcomes.integration.test.ts":
    "Launches selected Node for check outcomes coverage.",
  "test/assembly/cloud-authority.integration.test.ts":
    "Launches real git for linked worktree coverage of a cloud-bound project.",
  "test/assembly/cloud-binding.integration.test.ts":
    "Builds an older linked checkout with a live lease using the Node lane fixture.",
  "test/assembly/cloud-dist/cli.integration.test.ts":
    "Launches selected Node for built cloud-bound issue show, list and ready coverage.",
  "test/assembly/cloud-dist/reply-refresher.integration.test.ts":
    "Launches selected Node to measure the built hidden reply refresher.",
  "test/assembly/cloud-login.integration.test.ts":
    "Launches selected Node for installed cloud login coverage.",
  "test/assembly/cloud-reply-cache-hit-modules.integration.test.ts":
    "Launches selected Node to prove a reply-cache hit skips the http and cloud lease modules.",
  "test/assembly/cloud-retry.integration.test.ts":
    "Launches selected Node for the loopback host and isolated CLI delivery fault scenarios.",
  "test/assembly/daemon.integration.test.ts":
    "Launches selected Node to prove daemon shutdown drops unfinished connections and the forge bin prints a daemon reply or falls back in-process.",
  "test/assembly/early-exit.integration.test.ts":
    "Launches selected Node because the built CLI must print one result when Node exits early.",
  "test/assembly/engine-background.integration.test.ts":
    "Launches selected Node because Node async hooks observe warm-engine background work.",
  "test/assembly/command-graph.integration.test.ts":
    "Launches selected Node for command graph module and catalog coverage.",
  "test/assembly/config-defaults/captured-schema.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/assembly/config-errors.integration.test.ts":
    "Launches selected Node for config errors coverage.",
  "test/assembly/config-fallback.integration.test.ts":
    "Launches selected Node for config fallback coverage.",
  "test/assembly/deleted-store.integration.test.ts":
    "Launches selected Node for deleted store coverage.",
  "test/assembly/device-creation.integration.test.ts":
    "Runs the private store fixture under Node to interrupt a publication.",
  "test/assembly/device-project-state.integration.test.ts":
    "Loads the work block that the shared bundling helper builds for Node.",
  "test/assembly/device-store-upgrade.integration.test.ts":
    "Runs the packaged CLI under Node to upgrade a device store.",
  "test/assembly/device-store.integration.test.ts":
    "Launches selected Node for device record permission and path checks.",
  "test/assembly/first-run/stateless.integration.test.ts":
    "Launches selected Node for stateless coverage.",
  "test/examples/external-hello.integration.test.ts":
    "Launches selected Node to take an external program block through the built CLI.",
  "test/examples/t3-wake.integration.test.ts":
    "Launches selected Node to exercise the T3 handover server with a fake CLI.",
  "test/examples/first-run-demo.integration.test.ts":
    "Launches selected Node to run the examples/first-run checkout demo with the built CLI.",
  "test/assembly/issue-orient-prefix.integration.test.ts":
    "Launches selected Node for built issue orient coverage across id prefixes.",
  "test/assembly/issue-orient.integration.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/assembly/l7-prereqs/leased.integration.test.ts":
    "Launches selected Node for leased coverage.",
  "test/assembly/local-snapshot-rev.integration.test.ts":
    "Launches selected Node to run the built CLI and check that stale decision snapshots are refused.",
  "test/assembly/memory-recovery.integration.test.ts":
    "Launches selected Node for memory recovery coverage.",
  "test/assembly/project-trust-store-upgrade.integration.test.ts":
    "Runs the packaged CLI under Node to upgrade the project and trust stores.",
  "test/assembly/store-exclude.integration.test.ts":
    "Runs the packaged CLI under Node to keep new and upgraded project stores out of Git.",
  "test/assembly/project-preflight.integration.test.ts":
    "Launches selected Node for project preflight CLI and stdio MCP coverage.",
  "test/assembly/memory-search-input.integration.test.ts":
    "Launches selected Node to compare memory search input from flags, stdin and inline JSON.",
  "test/assembly/mcp-compact.integration.test.ts":
    "Launches selected Node to run the built stdio MCP server with the compact tool list.",
  "test/assembly/mcp-setup-reuse.integration.test.ts":
    "Conservatively retains a Node command in the package-manager detection fixture.",
  "test/assembly/mcp-trust-lifetime.integration.test.ts":
    "Captures the work entry with the Node-targeted shared-check build helper.",
  "test/assembly/mcp-stdout.integration.test.ts":
    "Launches selected Node for mcp stdout coverage.",
  "test/assembly/product-profiles.integration.test.ts":
    "Conservatively retains a Node command in the delivery profile fixture.",
  "test/assembly/project-routing.integration.test.ts":
    "Launches the shipped Node entry from isolated projects and a linked checkout.",
  "test/assembly/project-init.integration.test.ts":
    "Launches selected Node for project init coverage.",
  "test/assembly/read-modules.integration.test.ts":
    "Launches selected Node for read modules coverage.",
  "test/assembly/remote-admin.integration.test.ts":
    "Runs the built remote admin commands against a loopback server.",
  "test/assembly/remote-hold.integration.test.ts":
    "Launches selected Node to run the built remote hold command outside a checkout.",
  "test/assembly/remote-ssh.integration.test.ts":
    "Launches selected Node for the built serve and remote commands over real OpenSSH.",
  "test/assembly/live-sync.integration.test.ts":
    "Exercises the selected Node CLI and its detached refresher over loopback.",
  "test/assembly/two-client-sync.integration.test.ts":
    "Launches selected Node for the loopback host and two isolated CLI clients.",
  "test/assembly/report-sender-launch.integration.test.ts":
    "Verifies sender runtime environment filtering and Windows job admission.",
  "test/assembly/shared-store/shared-store.integration.test.ts":
    "Launches selected Node for shared store coverage.",
  "test/assembly/state-root.integration.test.ts":
    "Launches selected Node for state root coverage.",
  "test/blocks/agent-config/mandate.integration.test.ts":
    "Launches selected Node for built agent configuration mandate apply and rollback coverage.",
  "test/blocks/agent/memory.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/blocks/agent/route-envelope.integration.test.ts":
    "Launches selected Node for route failure envelope coverage.",
  "test/blocks/agent/wait-guard.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/blocks/l7-work/autopilot-guard.integration.test.ts":
    "Launches selected Node for autopilot guard coverage.",
  "test/blocks/l7-work/autopilot-restart.integration.test.ts":
    "Launches selected Node for autopilot restart coverage.",
  "test/blocks/l7-work/claim-advisory.integration.test.ts":
    "Launches the built CLI to check claim replies against an injected advisory deadline.",
  "test/blocks/l7-work/child-stdout.integration.test.ts":
    "Launches selected Node for child stdout capture coverage.",
  "test/blocks/l7-work/file-overlap-claim.integration.test.ts":
    "Uses the built CLI and real Git for local claim and lane overlap coverage.",
  "test/blocks/l7-work/file-overlap-evidence.integration.test.ts":
    "Uses the built CLI and real Git for local claim and lane overlap coverage.",
  "test/blocks/l7-work/file-overlap-resolve.integration.test.ts":
    "Uses the built CLI and real Git for local claim and lane overlap coverage.",
  "test/blocks/l7-work/lane-attempt-close.integration.test.ts":
    "Launches selected Node for competing-attempt cleanup and cap coverage.",
  "test/blocks/l7-work/lane-attempt.integration.test.ts":
    "Launches selected Node for attempt lanes and registry recovery coverage.",
  "test/blocks/l7-work/lane-acceptance.integration.test.ts":
    "Launches selected Node for lane acceptance CLI boundary coverage.",
  "test/blocks/l7-work/lane-modules.integration.test.ts":
    "Uses Node filesystem fixtures for real Git submodule checkouts.",
  "test/blocks/l7-work/lane-close.integration.test.ts":
    "Launches selected Node for lane close process cleanup coverage.",
  "test/blocks/l7-work/lane-close-verified-cleanup.integration.test.ts":
    "Launches selected Node for verified lane close cleanup coverage.",
  "test/blocks/l7-work/lane-release-worktree.integration.test.ts":
    "Runs the built CLI and real Git worktrees under Node.",
  "test/blocks/l7-work/lane-start.integration.test.ts":
    "Launches selected Node for lane start and registry recovery coverage.",
  "test/blocks/l7-work/lane-private-ref.integration.test.ts":
    "Launches selected Node for lane private-ref fetch coverage.",
  "test/blocks/l7-work/map-cli.integration.test.ts":
    "Launches selected Node for map cli coverage.",
  "test/blocks/l7-work/merge-files.integration.test.ts":
    "Uses the built CLI and real Git to verify local merge file learning.",
  "test/blocks/l7-work/work-map-process.integration.test.ts":
    "Launches the built CLI with the selected Node to observe advisory processes.",
  "test/blocks/memory/convert-restore.integration.test.ts":
    "Runs the returned Node SQLite restore command through the platform shell.",
  "test/blocks/memory/move-scope.integration.test.ts":
    "Launches selected Node for move scope coverage.",
  "test/blocks/memory/moved.integration.test.ts":
    "Launches selected Node for moved coverage.",
  "test/blocks/memory/recipes.integration.test.ts":
    "Launches selected Node for recipes coverage.",
  "test/blocks/memory/write-readback.integration.test.ts":
    "Launches selected Node for write readback coverage.",
  "test/blocks/report/auto-capture.integration.test.ts":
    "Launches selected Node to hold a writer lock on the device records store.",
  "test/blocks/report/debug-bundle.integration.test.ts":
    "Checks the diagnostic bundle against the host Node version.",
  "test/blocks/report/fixture-cleanup.test.ts":
    "Checks cleanup of the shared Node executable used by packed report fixtures.",
  "test/blocks/report/handler.integration.test.ts":
    "Reopens real device state through the platform-specific SQLite and ACL providers.",
  "test/blocks/report/reservation.integration.test.ts":
    "Launches the built CLI on selected Node to verify the unavailable report command diagnostic.",
  "test/blocks/report/sharing-migration-host.integration.test.ts":
    "Launches selected Node to hold the device database writer lock for migration contention coverage.",
  "test/core/async-handlers/footprint.integration.test.ts":
    "Launches selected Node for footprint coverage.",
  "test/core/async-handlers/journey-exit.integration.test.ts":
    "Launches selected Node for journey exit coverage.",
  "test/core/async-handlers/windows-job.integration.test.ts":
    "Launches selected Node for windows job coverage.",
  "test/core/l2-runtime/external-runner.integration.test.ts":
    "Launches selected Node to run an external program block.",
  "test/core/l4-config/empty-invocation.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/core/l4-config/node-journey.integration.test.ts":
    "Launches selected Node for node journey coverage.",
  "test/core/l4-config/template-repair.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/core/l4-config/template-summary.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/fixture-children.integration.test.ts":
    "Launches selected Node and an inherited-pipe descendant for cleanup ordering.",
  "test/integration/agent/detection.integration.test.ts":
    "Launches selected Node for detection coverage.",
  "test/integration/agent/memory.integration.test.ts":
    "Launches selected Node for memory coverage.",
  "test/integration/fixtures/run.test.ts":
    "Runs fixture commands through the selected Node leader on Windows.",
  "test/integration/pr-state/pr-state.integration.test.ts":
    "Launches selected Node for pr state coverage.",
  "test/node-fixtures/async-handlers/cleanup.integration.test.ts":
    "Launches selected Node for cleanup coverage.",
  "test/parity/surface-parity.integration.test.ts":
    "Launches the Node CLI, stdio MCP server and daemon on selected Node.",
  "test/sandbox/manifest.integration.test.ts":
    "Launches selected Node for sandbox manifest and file safety checks.",
  "test/sandbox/preflight.integration.test.ts":
    "Launches selected Node for sandbox state and relocated roots.",
  "test/sandbox/homes.integration.test.ts":
    "Launches selected Node for passwd and trusted skeleton coverage.",
  "test/sandbox/git.integration.test.ts":
    "Launches selected Node for sandbox Git layout and config checks.",
  "test/sandbox/seal.integration.test.ts":
    "Launches selected Node for sandbox seal and Forge accounts guard coverage.",
  "test/sandbox/command.integration.test.ts":
    "Launches selected Node to check the sandbox subprocess wrapper.",
  "test/serve/background.integration.test.ts":
    "Launches the Node CLI to check detached home lifetime and shutdown.",
  "test/serve/backup.integration.test.ts":
    "Launches Node to verify Serve backup and restore behavior.",
  "test/serve/concurrent-open.integration.test.ts":
    "Launches selected Node to start built Serve commands at the same time.",
  "test/serve/device-approval-commands.integration.test.ts":
    "Launches the built CLI on Node to print device requests as text.",
  "test/serve/home-process.integration.test.ts":
    "Launches Node to verify detached Home process detection.",
  "test/serve/home-proof.integration.test.ts":
    "Launches the Node Serve CLI and interrupts a committed write before acknowledgement.",
  "test/serve/reader.integration.test.ts":
    "Launches Node to check SQLite reader versions containing an embedded NUL.",
  "test/serve/up.integration.test.ts":
    "Launches the built Node CLI to create and restart a home.",
  "test/spawn-budget.test.ts":
    "Conservatively retains Node command literals passed to a fake spawn.",
  "test/structure/ci-tiers.integration.test.ts":
    "Checks the workflow command that launches the Node parity script.",
  "test/structure/ci-selection.integration.test.ts":
    "Conservatively retains synthetic Node subprocess fixtures.",
  "test/structure/dependency-boundary.integration.test.ts":
    "Conservatively retains synthetic Node-launch guard fixtures.",
  "test/structure/node-sensitive.integration.test.ts":
    "Conservatively retains synthetic npm/npx-launch guard fixtures.",
  "test/structure/process-lane.integration.test.ts":
    "Conservatively retains synthetic Node-launch guard fixtures.",
  "test/structure/team-boundary.integration.test.ts":
    "Launches selected Node to resolve the native compiler for the team-removal smoke.",
  "test/surface/conversation-approval.integration.test.ts":
    "Launches selected Node for conversation approval coverage.",
  "test/surface/example-quoting.integration.test.ts":
    "Launches selected Node for example quoting coverage.",
  "test/surface/help-examples.integration.test.ts":
    "Launches selected Node for help examples coverage.",
  "test/surface/help.integration.test.ts":
    "Launches selected Node for help coverage.",
  "test/surface/human-only-renames.integration.test.ts":
    "Launches selected Node for human only renames coverage.",
  "test/surface/memory-times.integration.test.ts":
    "Launches selected Node for memory times coverage.",
  "test/surface/mcp-schema-sharing.test.ts":
    "Configures a check block whose sample command is Node.",
  "test/surface/move-approval.integration.test.ts":
    "Launches selected Node for move approval coverage.",
  "test/templates/delivery/command-guard.integration.test.ts":
    "Launches selected Node for command guard coverage.",
  "test/templates/delivery/delivery-template.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/templates/delivery/done-claim.integration.test.ts":
    "Launches selected Node for done claim coverage.",
  "test/templates/delivery/import-summary.integration.test.ts":
    "Launches selected Node for import summary coverage.",
  "test/templates/delivery/output-guard.integration.test.ts":
    "Launches selected Node for output guard coverage.",
  "test/templates/delivery/skills.integration.test.ts":
    "Launches selected Node for skills coverage.",
  "test/templates/delivery/thread-helpers.integration.test.ts":
    "Launches selected Node for thread helpers coverage.",
  "test/tools/bundle-cli.integration.test.ts":
    "Launches selected Node for the separate and bundled command line.",
  "test/tools/check-admit.integration.test.ts":
    "Launches selected Node for check admit coverage.",
  "test/tools/ci-windows-time/first-slice.integration.test.ts":
    "Runs first-slice fixture commands through the selected Node leader on Windows.",
  "test/tools/ci-windows-time/shards.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/tools/cleanup-attribution.integration.test.ts":
    "Names node.exe as a fixture process in the injected host evidence response.",
  "test/tools/cli-speed.integration.test.ts":
    "Launches selected Node to verify paired built-CLI memory measurements.",
  "test/tools/lane-run-claude.integration.test.ts":
    "Launches selected Node for lane-run claude harness coverage.",
  "test/tools/lane-run-run.integration.test.ts":
    "Launches selected Node for lane-run run lock and signal coverage.",
  "test/tools/lane-run-auto.integration.test.ts":
    "Launches selected Node for lane-run auto chain coverage.",
  "test/tools/lane-run-tier.integration.test.ts":
    "Launches selected Node for lane-run tier coverage.",
  "test/tools/lane-run-prompts.integration.test.ts":
    "Launches selected Node for lane-run prompt and history coverage.",
  "test/tools/lane-run-detach.integration.test.ts":
    "Launches selected Node for lane-run detach and list coverage.",
  "test/tools/lane-run-kill.integration.test.ts":
    "Shares the lane-run fixture, whose fake harness shims launch selected Node.",
  "test/tools/lane-evidence.integration.test.ts":
    "Reserves lane evidence through the built Forge CLI on selected Node.",
  "test/tools/lane.integration.test.ts":
    "Launches selected Node for lane coverage.",
  "test/tools/pack-smoke/bounded.integration.test.ts":
    "Launches selected Node for bounded coverage.",
  "test/tools/pack-smoke/environment.integration.test.ts":
    "Launches selected Node for environment coverage.",
  "test/tools/pack-smoke/offline.integration.test.ts":
    "Packs and installs a sample package with npm under Node.",
  "test/tools/pack-smoke/pinned-artifact.integration.test.ts":
    "Launches the real smoke runner to prove both digest refusals precede npm install.",
  "test/tools/pack-smoke/signals.integration.test.ts":
    "Launches selected Node for signals coverage.",
  "test/structure/release.test.ts":
    "Pins the exact Node release gate command so shell comments or swallowed failures are refused.",
  "test/tools/release/native-packages.test.ts":
    "Imports the native package checks from the tool that runs npm pack.",
  "test/tools/release/packed-manifest.test.ts":
    "Imports the packed manifest checks from the tool chain that runs npm pack.",
  "test/tools/release/packed-manifest.integration.test.ts":
    "Launches Node, npm, Bun and pnpm against a loopback registry for install coverage.",
  "test/tools/release/platform-packages.integration.test.ts":
    "Launches the platform release tool with stubbed npm against a loopback registry.",
  "test/tools/release/install-native.integration.test.ts":
    "Launches the installer copy through the current runtime for retarget coverage.",
  "test/tools/release/readback.integration.test.ts":
    "Conservatively retains npm-shaped Node shim fixtures for activation proof.",
  "test/tools/release/journeys.integration.test.ts":
    "Launches selected Node and real Bun tests to refuse missing, failed and skipped release journeys.",
  "test/tools/source-selection.test.ts":
    "Conservatively retains synthetic Node-launch guard fixtures.",
  "test/tools/windows-trace.test.ts":
    "Imports the Windows trace sampler, which counts node.exe processes.",
  "test/version/lazy-assembly.integration.test.ts":
    "Launches selected Node for lazy assembly coverage.",
};
