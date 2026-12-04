// Reviewed source inventory: direct launches, shell/npm entry points and local helpers.
// Conservative guard-fixture entries retain coverage without interpreting embedded programs.
export const nodeSensitive: Readonly<Record<string, string>> = {
  "test/adapters/l5-state/authority-lock.integration.test.ts":
    "Launches selected Node to verify authority exclusion and zero-byte lock identity.",
  "test/blocks/l7-work/lane-release.test.ts":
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
  "test/cloud/import-current.integration.test.ts":
    "Launches selected Node to verify offline bundle admission before capacity measurement.",
  "test/adapters/l5-state/durability-pragmas.integration.test.ts":
    "Launches selected Node for durability pragmas coverage.",
  "test/adapters/l5-state/filesystem-warning.integration.test.ts":
    "Launches selected Node for filesystem warning coverage.",
  "test/adapters/l5-state/restore-writer.integration.test.ts":
    "Launches selected Node for restore writer coverage.",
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
  "test/assembly/board/board-http.integration.test.ts":
    "Launches selected Node to verify Board HTTP ingress and pipelined cancellation.",
  "test/assembly/board/board-serve.integration.test.ts":
    "Launches selected Node to verify the built Board command and SDK.",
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
  "test/assembly/cloud-login.integration.test.ts":
    "Launches selected Node for installed cloud login coverage.",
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
  "test/assembly/device-store.integration.test.ts":
    "Launches selected Node for device record permission and path checks.",
  "test/assembly/first-run/stateless.integration.test.ts":
    "Launches selected Node for stateless coverage.",
  "test/assembly/l7-prereqs/leased.integration.test.ts":
    "Launches selected Node for leased coverage.",
  "test/assembly/memory-recovery.integration.test.ts":
    "Launches selected Node for memory recovery coverage.",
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
  "test/assembly/report-sender-launch.integration.test.ts":
    "Verifies sender runtime environment filtering and Windows job admission.",
  "test/assembly/shared-store/shared-store.integration.test.ts":
    "Launches selected Node for shared store coverage.",
  "test/assembly/state-root.integration.test.ts":
    "Launches selected Node for state root coverage.",
  "test/blocks/agent/memory.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/blocks/agent/wait-guard.test.ts":
    "Conservatively retains Node command/configuration literals.",
  "test/blocks/l7-work/autopilot-guard.integration.test.ts":
    "Launches selected Node for autopilot guard coverage.",
  "test/blocks/l7-work/autopilot-restart.integration.test.ts":
    "Launches selected Node for autopilot restart coverage.",
  "test/blocks/l7-work/claim-advisory.integration.test.ts":
    "Launches the built CLI to check claim replies against an injected advisory deadline.",
  "test/blocks/l7-work/file-overlap.integration.test.ts":
    "Uses the built CLI and real Git for local claim and lane overlap coverage.",
  "test/blocks/l7-work/lane-attempt-close.integration.test.ts":
    "Launches selected Node for competing-attempt cleanup and cap coverage.",
  "test/blocks/l7-work/lane-attempt.integration.test.ts":
    "Launches selected Node for attempt lanes and registry recovery coverage.",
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
  "test/blocks/memory/move-scope.integration.test.ts":
    "Launches selected Node for move scope coverage.",
  "test/blocks/memory/moved.integration.test.ts":
    "Launches selected Node for moved coverage.",
  "test/blocks/memory/recipes.integration.test.ts":
    "Launches selected Node for recipes coverage.",
  "test/blocks/memory/write-readback.integration.test.ts":
    "Launches selected Node for write readback coverage.",
  "test/blocks/report/debug-bundle.integration.test.ts":
    "Checks the diagnostic bundle against the host Node version.",
  "test/blocks/report/handler.integration.test.ts":
    "Reopens real device state through the platform-specific SQLite and ACL providers.",
  "test/blocks/report/reservation.integration.test.ts":
    "Launches the built CLI on selected Node to verify the unavailable report command diagnostic.",
  "test/core/async-handlers/footprint.integration.test.ts":
    "Launches selected Node for footprint coverage.",
  "test/core/async-handlers/journey-exit.integration.test.ts":
    "Launches selected Node for journey exit coverage.",
  "test/core/async-handlers/windows-job.integration.test.ts":
    "Launches selected Node for windows job coverage.",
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
  "test/integration/agent/memory.integration.test.ts":
    "Launches selected Node for memory coverage.",
  "test/integration/agent/route.integration.test.ts":
    "Launches selected Node for route coverage.",
  "test/integration/fixtures/run.test.ts":
    "Runs fixture commands through the selected Node leader on Windows.",
  "test/integration/pr-state/pr-state.integration.test.ts":
    "Launches selected Node for pr state coverage.",
  "test/node-fixtures/async-handlers/cleanup.integration.test.ts":
    "Launches selected Node for cleanup coverage.",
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
  "test/spawn-budget.test.ts":
    "Conservatively retains Node command literals passed to a fake spawn.",
  "test/structure/ci-selection.integration.test.ts":
    "Conservatively retains synthetic Node subprocess fixtures.",
  "test/structure/dependency-boundary.integration.test.ts":
    "Conservatively retains synthetic Node-launch guard fixtures.",
  "test/structure/node-sensitive.integration.test.ts":
    "Conservatively retains synthetic npm/npx-launch guard fixtures.",
  "test/structure/process-lane.integration.test.ts":
    "Conservatively retains synthetic Node-launch guard fixtures.",
  "test/structure/team-boundary.integration.test.ts":
    "Launches selected Node to resolve effective compiler configs for the team-removal smoke.",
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
  "test/tools/lane-run.integration.test.ts":
    "Launches selected Node for lane run coverage.",
  "test/tools/lane-consumer.integration.test.ts":
    "Prepares a recorded lane through the built Forge CLI on selected Node.",
  "test/tools/lane-evidence.integration.test.ts":
    "Reserves lane evidence through the built Forge CLI on selected Node.",
  "test/tools/lane-evidence-consumer.integration.test.ts":
    "Exercises lane evidence consumers against a store prepared on selected Node.",
  "test/tools/lane-evidence-gate.integration.test.ts":
    "Exercises lane gate evidence against a store prepared on selected Node.",
  "test/tools/lane-evidence-reserve-fix.integration.test.ts":
    "Exercises fix reservations against a store prepared on selected Node.",
  "test/tools/lane-step.integration.test.ts":
    "Prepares a recorded lane through the built Forge CLI on selected Node.",
  "test/tools/lane.integration.test.ts":
    "Launches selected Node for lane coverage.",
  "test/tools/pack-smoke/bounded.integration.test.ts":
    "Launches selected Node for bounded coverage.",
  "test/tools/pack-smoke/environment.integration.test.ts":
    "Launches selected Node for environment coverage.",
  "test/tools/pack-smoke/pinned-artifact.integration.test.ts":
    "Launches the real smoke runner to prove both digest refusals precede npm install.",
  "test/tools/pack-smoke/signals.integration.test.ts":
    "Launches selected Node for signals coverage.",
  "test/structure/release.test.ts":
    "Pins the exact Node release gate command so shell comments or swallowed failures are refused.",
  "test/tools/release/journeys.integration.test.ts":
    "Launches selected Node and real Bun tests to refuse missing, failed and skipped release journeys.",
  "test/tools/source-selection.test.ts":
    "Conservatively retains synthetic Node-launch guard fixtures.",
  "test/version/lazy-assembly.integration.test.ts":
    "Launches selected Node for lazy assembly coverage.",
  "hub/test/remote/gate-command.integration.test.ts":
    "Launches selected Node to check hub config selection and credential export.",
  "hub/test/core/replies.test.ts":
    "Uses the Hub SQLite fixture for T3 reply recovery and authorization.",
  "hub/test/remote/t3.test.ts":
    "Reads the T3 wire fixture and exercises the Hub WebSocket client.",
  "hub/test/remote/hook-serve.integration.test.ts":
    "Launches the built hub on selected Node to provision credentials and exercise hooks and MCP.",
  "hub/test/remote/pre-tool.integration.test.ts":
    "Exercises the shipped Node pre-tool launcher and Windows paths.",
  "hub/test/remote/session-start.integration.test.ts":
    "Exercises the shipped Node session-start launcher.",
  "hub/test/remote/docs.test.ts":
    "Checks guide examples containing the Node launcher commands.",
  "hub/test/remote/hook-shared.test.ts":
    "Conservatively follows the shared Node client fixture for its loopback helpers.",
  "hub/test/remote/hook-launchers.integration.test.ts":
    "Exercises launchers and emitted modules with selected Node.",
  "hub/test/remote/hook-clients.integration.test.ts":
    "Exercises real hooks and messages with the shipped Node clients.",
  "hub/test/scaffold.integration.test.ts":
    "Launches selected Node and npm on the built hub package.",
  "hub/test/node-entry.integration.test.ts":
    "Launches selected Node on the built hub entry.",
  "hub/test/main/control.test.ts":
    "Checks the hub entry's Node version gate before argument access.",
  "hub/test/main/import-purity.integration.test.ts":
    "Launches selected Node to check the hub source entry for import-time process and HTTP effects.",
  "hub/test/core/windows-security-helper.integration.test.ts":
    "Launches selected Node on the built Windows ACL helper entry.",
  "hub/test/core/protect-helper.integration.test.ts":
    "Launches selected Node on hub path protection to time each helper launch.",
  "hub/test/core/node-sqlite.integration.test.ts":
    "Launches selected Node on the built hub store to verify SQLite and answer locking.",
  "hub/test/core/holds.test.ts":
    "Exercises persistent hold recovery through the Node SQLite adapter.",
  "hub/test/core/hold-reads.test.ts":
    "Exercises held-item visibility through the Node SQLite adapter.",
  "hub/test/core/answers.test.ts":
    "Launches two selected Node contenders to verify concurrent hub answer locking.",
  "hub/test/service/serve.integration.test.ts":
    "Launches selected Node on the hub service to observe startup, shutdown and the fixed header limit.",
};
