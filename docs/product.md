# Forge product

Generated from `docs/product.json` by `bun tools/product/render.ts`.

## Definition

Forge is a vendor-agnostic authority layer for coding agents and their owners. It checks claims and leases, approvals, gates and merge receipts across harnesses.

## Positioning

Forge is a vendor-agnostic authority layer for coding agents and their owners. It checks claims and leases, approvals, gates and merge receipts across harnesses. Its product record states the supported status of self-hosting, MCP and HTTP access, phone approvals and field reports. Chat transport is thin glue behind ChatPort.

- Vendor choice: `forge.catalog`
- Self-hosting: `forge.self-hosting`
- MCP and HTTP: `forge.catalog`, `forge.cloud-http`
- Phone approval: `forge.phone-approval`
- Merge receipts: `forge.merge-receipts`

## Release and support

Version `0.0.18`.

v0.0.17 (npm latest) supports local project storage only. Cloud projects and the paused Hub are outside this support boundary; commands marked unreleased on main are not in v0.0.17.

## Beta

### GitHub account binding

Plan and record an approved repository account binding and check outgoing commit identities.

- ID `forge.accounts`
- Support limitation: Outside the supported release.
- Main witness `6f712deb514027cb625befa7ef8776db38b8d912` · source `src/blocks/accounts/entry.cts` · tests `test/blocks/accounts/messages.test.ts`
- Docs `src/blocks/accounts/README.md`
- `forge/accounts` / `accounts.check` · CLI `forge accounts check` · MCP conditional `accounts_check`
- `forge/accounts` / `accounts.decline` · CLI `forge accounts decline` · MCP conditional `accounts_decline`
- `forge/accounts` / `accounts.plan` · CLI `forge accounts plan` · MCP conditional `accounts_plan`
- `forge/accounts` / `accounts.use` · CLI `forge accounts use` · MCP conditional `accounts_use`

### Agent configuration

Check one folder of agent instructions, skills and MCP servers, and compare it with the files each agent has. Run forge setup pull --preview to inspect upstream changes without updating the checkout.

- ID `forge.agent-config`
- Support limitation: Opt-in block. Outside the supported release.
- Main witness `94b93fdbf4607183611efdc18fb6a6e92b7efa33` · source `src/blocks/agent-config/index.ts` · tests `test/blocks/agent-config/bundle.test.ts`
- Docs `src/blocks/agent-config/README.md`
- `forge/agent-config` / `hook.post-tool-use` · CLI `forge hook post-tool-use` · MCP human-only
- `forge/agent-config` / `hook.pre-tool-use` · CLI `forge hook pre-tool-use` · MCP human-only
- `forge/agent-config` / `hook.session-start` · CLI `forge hook session-start` · MCP human-only
- `forge/agent-config` / `hook.stop` · CLI `forge hook stop` · MCP human-only
- `forge/agent-config` / `setup.apply` · CLI `forge setup apply` · MCP human-only
- `forge/agent-config` / `setup.backup-delete` · CLI `forge setup backup-delete` · MCP human-only
- `forge/agent-config` / `setup.check` · CLI `forge setup check` · MCP human-only
- `forge/agent-config` / `setup.init` · CLI `forge setup init` · MCP human-only
- `forge/agent-config` / `setup.migrate` · CLI `forge setup migrate` · MCP human-only
- `forge/agent-config` / `setup.pull` · CLI `forge setup pull` · MCP human-only
- `forge/agent-config` / `setup.push` · CLI `forge setup push` · MCP human-only
- `forge/agent-config` / `setup.rollback` · CLI `forge setup rollback` · MCP human-only
- `forge/agent-config` / `setup.route` · CLI `forge setup route` · MCP human-only
- `forge/agent-config` / `setup.trust` · CLI `forge setup trust` · MCP human-only

### Board foreground command

Run the foreground Board command when the Board block is enabled.

- ID `forge.board`
- Support limitation: Opt-in block. The command requires a human caller and is outside the supported release.
- Main witness `164fd7b59ec6143a5d203435d56cfcedc0a3f4ef` · source `src/blocks/board/forge.block.json` · tests `test/assembly/command-graph.integration.test.ts`
- Docs `src/blocks/board/README.md`
- `forge/board` / `board.serve` · CLI `forge board serve` · MCP human-only
- `forge/board` / `board.token-create` · CLI `forge board token create` · MCP human-only
- `forge/board` / `board.token-list` · CLI `forge board token list` · MCP human-only
- `forge/board` / `board.token-revoke` · CLI `forge board token revoke` · MCP human-only

### Catalog and MCP

Discover block operations over the CLI, expose them to MCP clients over stdio, and generate agent skills.

- ID `forge.catalog`
- Support limitation: Outside the supported release.
- Main witness `57f825a3ffb4e6778f43d2277fe4df31b2771091` · source `src/assembly/mcp.ts` · tests `test/assembly/first-run/mcp.test.ts`
- Docs `README.md`
- `forge/core` / `catalog.batch` · CLI `forge catalog batch` · MCP conditional `catalog_batch`
- `forge/core` / `catalog.call` · CLI `forge catalog call` · MCP tool `catalog_call`
- `forge/core` / `catalog.describe` · CLI `forge catalog describe` · MCP tool `catalog_describe`
- `forge/core` / `catalog.list` · CLI `forge catalog list` · MCP tool `catalog_list`
- `forge/core` / `catalog.search` · CLI `forge catalog search` · MCP conditional `catalog_search`
- `forge/core` / `mcp.install` · CLI `forge mcp install` · MCP human-only
- `forge/core` / `skills.sync` · CLI `forge skills sync` · MCP conditional `skills_sync`

### Cloud HTTP access

Use the cloud Worker’s authenticated HTTP routes for project commands and permitted state namespaces.

- ID `forge.cloud-http`
- Support limitation: Cloud access is outside local project support. State routes require a configured namespace allowlist.
- Main witness `1e8d9bb79058f14fc897b40dbe917d072e281975` · source `cloud/src/worker.ts` · tests `test/cloud/issue-commands.test.ts`
- Docs `docs/reference/cloud.md`

### Cloud sign-in

Bind or unbind a local checkout using the cloud sign-in flow.

- ID `forge.cloud-sign-in`
- Support limitation: Cloud projects are outside the local release support boundary. Sign-in and sign-out require a human caller.
- Main witness `0f96618aecff033b590fb2b108405e589d1a430f` · source `src/blocks/cloud/entry.cts` · tests `test/assembly/cloud-logout.test.ts`, `test/assembly/remote-connect.test.ts`, `test/blocks/cloud/catalog.test.ts`
- Docs `docs/reference/cloud.md`
- `forge/cloud` / `cloud.block-invoke` · CLI `forge cloud block-invoke` · MCP conditional `cloud_block-invoke`
- `forge/cloud` / `cloud.block-list` · CLI `forge cloud block-list` · MCP conditional `cloud_block-list`
- `forge/cloud` / `cloud.block-register` · CLI `forge cloud block-register` · MCP conditional `cloud_block-register`
- `forge/cloud` / `cloud.block-show` · CLI `forge cloud block-show` · MCP conditional `cloud_block-show`
- `forge/cloud` / `cloud.decision-show` · CLI `forge cloud decision-show` · MCP conditional `cloud_decision-show`
- `forge/cloud` / `cloud.head-show` · CLI `forge cloud head-show` · MCP conditional `cloud_head-show`
- `forge/cloud` / `cloud.head-write` · CLI `forge cloud head-write` · MCP conditional `cloud_head-write`
- `forge/cloud` / `cloud.login` · CLI `forge auth login` · MCP human-only
- `forge/cloud` / `cloud.logout` · CLI `forge auth logout` · MCP human-only
- `forge/cloud` / `cloud.memory-list` · CLI `forge cloud memory-list` · MCP conditional `cloud_memory-list`
- `forge/cloud` / `cloud.orient-and-claim` · CLI `forge cloud orient-and-claim` · MCP conditional `cloud_orient-and-claim`
- `forge/cloud` / `cloud.remote-connect` · CLI `forge remote connect` · MCP human-only
- `forge/cloud` / `cloud.remote-disconnect` · CLI `forge remote disconnect` · MCP human-only
- `forge/cloud` / `cloud.remote-dump` · CLI `forge remote dump` · MCP human-only
- `forge/cloud` / `cloud.remote-edits` · CLI `forge remote edits` · MCP human-only
- `forge/cloud` / `cloud.remote-hold` · CLI `forge remote hold` · MCP human-only
- `forge/cloud` / `cloud.remote-migrate` · CLI `forge remote migrate` · MCP human-only
- `forge/cloud` / `cloud.remote-provision` · CLI `forge remote provision` · MCP human-only
- `forge/cloud` / `cloud.remote-restore` · CLI `forge remote restore` · MCP human-only
- `forge/cloud` / `cloud.remote-revoke` · CLI `forge remote revoke` · MCP human-only
- `forge/cloud` / `cloud.remote-status` · CLI `forge remote status` · MCP human-only

### Project configuration

Inspect and edit block settings, check configured laws, and import templates.

- ID `forge.configuration`
- Support limitation: Outside the supported release.
- Main witness `8aa0e9281ebf6e27ee67d077b2b8014387bec2b1` · source `src/core/config/operations.json` · tests `test/core/l4-config/operations.test.ts`
- Docs `docs/writing-a-block.md`
- `forge/core` / `config.apply` · CLI `forge config apply` · MCP conditional `config_apply`
- `forge/core` / `config.detect` · CLI `forge config detect` · MCP conditional `config_detect`
- `forge/core` / `config.explain` · CLI `forge config explain` · MCP conditional `config_explain`
- `forge/core` / `config.preview` · CLI `forge config preview` · MCP conditional `config_preview`
- `forge/core` / `config.show` · CLI `forge config show` · MCP conditional `config_show`
- `forge/core` / `doctor.run` · CLI `forge doctor` · MCP human-only
- `forge/core` / `laws.check` · CLI `forge laws check` · MCP conditional `laws_check`
- `forge/core` / `template.import` · CLI `forge template import` · MCP conditional `template_import`
- `forge/core` / `template.list` · CLI `forge template list` · MCP conditional `template_list`
- `forge/core` / `template.remove` · CLI `forge template remove` · MCP conditional `template_remove`
- `forge/core` / `template.show` · CLI `forge template show` · MCP conditional `template_show`

### Field reports

Record and inspect device reports, preview shared content, and manage outbound sharing.

- ID `forge.field-reports`
- Support limitation: Sharing requires attended owner consent. The report block is outside the supported release.
- Main witness `a791533d1af418a30e2e8b8242f47dbcc0589b71` · source `src/assembly/report-sharing.ts` · tests `test/blocks/report/sharing.integration.test.ts`
- Docs `src/blocks/report/README.md`
- `forge/report` / `report.configure` · CLI `forge report configure` · MCP conditional `report_configure`
- `forge/report` / `report.create` · CLI `forge report create` · MCP tool `report_create`
- `forge/report` / `report.preview` · CLI `forge report preview` · MCP conditional `report_preview`
- `forge/report` / `report.promote` · CLI `forge report promote` · MCP conditional `report_promote`
- `forge/report` / `report.share` · CLI `forge report share` · MCP conditional `report_share`
- `forge/report` / `report.sharing` · CLI `forge report sharing` · MCP conditional `report_sharing`
- `forge/report` / `report.show` · CLI `forge report show` · MCP conditional `report_show`
- `forge/report` / `report.top` · CLI `forge report top` · MCP conditional `report_top`

### Harness guidance

Supply guarded hook advice, memory guidance, and wait operations.

- ID `forge.harness`
- Support limitation: Outside the supported release.
- Main witness `c3a3511ea1e39fb5c62f67de8b0dbc16799a1c65` · source `src/blocks/agent/entry.cts` · tests `test/blocks/agent/wait-guard.test.ts`
- Docs `templates/delivery/harness/output-guard.md`
- `forge/agent` / `agent.guard` · CLI `forge agent guard` · MCP conditional `agent_guard`
- `forge/agent` / `agent.wait` · CLI `forge agent wait` · MCP conditional `agent_wait`
- `forge/agent` / `route.get` · CLI `forge route get` · MCP tool `route_get`

### Project identity and local storage

Initialize a project identity and recover a missing local store with owner approval.

- ID `forge.local-store`
- Support limitation: Outside the supported release.
- Main witness `89bbe02e4b5ca702904d92e28cd113bbcf2e741b` · source `src/core/state/operations.ts` · tests `test/assembly/project-manifest.test.ts`
- Docs `docs/reference/project-manifest.md`
- `forge/core` / `project.init` · CLI `forge project init` · MCP human-only
- `forge/core` / `project.status` · CLI `forge project status` · MCP conditional `project_status`
- `forge/core` / `project.up` · CLI `forge up` · MCP human-only
- `forge/core` / `store.reinit` · CLI `forge store reinit` · MCP human-only

### Memory and decisions

Record and search scoped notes, review proposed changes, and adopt decisions.

- ID `forge.memory`
- Support limitation: Outside the supported release.
- Main witness `1e2d07dd40ddda4a21e8da17bdec3bd360704adf` · source `src/blocks/memory/index.cts` · tests `test/blocks/memory/conflict-check.test.ts`
- Docs `README.md`
- `forge/memory` / `decision.adopt` · CLI `forge decision adopt` · MCP tool `decision_adopt`
- `forge/memory` / `decision.doc-sync` · CLI `forge decision doc-sync` · MCP conditional `decision_doc-sync`
- `forge/memory` / `decision.list` · CLI `forge decision list` · MCP tool `decision_list`
- `forge/memory` / `decision.propose` · CLI `forge decision propose` · MCP tool `decision_propose`
- `forge/memory` / `decision.show` · CLI `forge decision show` · MCP tool `decision_show`
- `forge/memory` / `decision.supersede` · CLI `forge decision supersede` · MCP conditional `decision_supersede`
- `forge/memory` / `memory.accept` · CLI `forge memory accept` · MCP tool `memory_accept`
- `forge/memory` / `memory.add` · CLI `forge memory add` · MCP tool `memory_add`
- `forge/memory` / `memory.attach` · CLI `forge memory attach` · MCP tool `memory_attach`
- `forge/memory` / `memory.blame` · CLI `forge memory blame` · MCP tool `memory_blame`
- `forge/memory` / `memory.convert` · CLI `forge memory convert` · MCP tool `memory_convert`
- `forge/memory` / `memory.diff` · CLI `forge memory diff` · MCP tool `memory_diff`
- `forge/memory` / `memory.export` · CLI `forge memory export` · MCP tool `memory_export`
- `forge/memory` / `memory.forget` · CLI `forge memory forget` · MCP tool `memory_forget`
- `forge/memory` / `memory.list` · CLI `forge memory list` · MCP tool `memory_list`
- `forge/memory` / `memory.move` · CLI `forge memory move` · MCP tool `memory_move`
- `forge/memory` / `memory.projects` · CLI `forge memory projects` · MCP tool `memory_projects`
- `forge/memory` / `memory.proposals` · CLI `forge memory proposals` · MCP tool `memory_proposals`
- `forge/memory` / `memory.propose-forget` · CLI `forge memory propose-forget` · MCP tool `memory_propose-forget`
- `forge/memory` / `memory.reject` · CLI `forge memory reject` · MCP tool `memory_reject`
- `forge/memory` / `memory.restore` · CLI `forge memory restore` · MCP tool `memory_restore`
- `forge/memory` / `memory.rules` · CLI `forge memory rules` · MCP tool `memory_rules`
- `forge/memory` / `memory.scope` · CLI `forge memory scope` · MCP tool `memory_scope`
- `forge/memory` / `memory.search` · CLI `forge memory search` · MCP tool `memory_search`
- `forge/memory` / `memory.show` · CLI `forge memory show` · MCP tool `memory_show`
- `forge/memory` / `memory.withdraw` · CLI `forge memory withdraw` · MCP tool `memory_withdraw`

### Check receipts and merge gates

Record check results against a commit. The merge gate requires the newest verified passing receipt for the current PR head and checks the configured merge requirements.

- ID `forge.merge-receipts`
- Support limitation: Outside the supported release.
- Main witness `077bf2b9aa6d2cd9b8c6bde198fe86c5afaa5c47` · source `src/blocks/check/entry.cts` · tests `test/blocks/l9-check/gate.test.ts`
- Docs `src/blocks/check/README.md`
- `forge/check` / `check.gate` · CLI `forge check gate` · MCP conditional `check_gate`
- `forge/check` / `check.list` · CLI `forge check list` · MCP conditional `check_list`
- `forge/check` / `check.run` · CLI `forge check run` · MCP conditional `check_run`
- `forge/check` / `check.show` · CLI `forge check show` · MCP conditional `check_show`
- `forge/check` / `pr.merge` · CLI `forge pr merge` · MCP conditional `pr_merge`
- `forge/check` / `pr.state` · CLI `forge pr state` · MCP conditional `pr_state`

### Direct device commands

Check all trusted devices and sharing with forge mesh status, or name one device to see its load. Listen and copy offered files directly.

- ID `forge.mesh`
- Support limitation: The commands require a human caller and are outside the supported release.
- Main witness `6c7a7bdbac7f5c4f32bd074bb87172ac184f69be` · source `src/assembly/mesh-node.ts` · tests `test/assembly/mesh-node.integration.test.ts`
- Docs `docs/mesh.md`
- `forge/mesh` / `mesh.enroll` · CLI `forge mesh enroll` · MCP human-only
- `forge/mesh` / `mesh.files` · CLI `forge mesh files` · MCP human-only
- `forge/mesh` / `mesh.guard-check` · CLI `forge mesh guard check` · MCP human-only
- `forge/mesh` / `mesh.guard-set` · CLI `forge mesh guard set` · MCP human-only
- `forge/mesh` / `mesh.invite` · CLI `forge mesh invite` · MCP human-only
- `forge/mesh` / `mesh.join` · CLI `forge join` · MCP human-only
- `forge/mesh` / `mesh.key` · CLI `forge mesh key` · MCP human-only
- `forge/mesh` / `mesh.list` · CLI `forge mesh list` · MCP human-only
- `forge/mesh` / `mesh.listen` · CLI `forge mesh listen` · MCP human-only
- `forge/mesh` / `mesh.settings` · CLI `forge mesh settings` · MCP human-only
- `forge/mesh` / `mesh.status` · CLI `forge mesh status` · MCP human-only
- `forge/mesh` / `mesh.tools-add` · CLI `forge mesh tools add` · MCP human-only
- `forge/mesh` / `mesh.tools-call` · CLI `forge mesh tools call` · MCP human-only
- `forge/mesh` / `mesh.tools-list` · CLI `forge mesh tools list` · MCP human-only
- `forge/mesh` / `mesh.tools-off` · CLI `forge mesh tools off` · MCP human-only
- `forge/mesh` / `mesh.tools-on` · CLI `forge mesh tools on` · MCP human-only
- `forge/mesh` / `mesh.trust` · CLI `forge mesh trust` · MCP human-only
- `forge/mesh` / `mesh.untrust` · CLI `forge mesh untrust` · MCP human-only

### Block admission and approvals

Check and add blocks, manage admission and grants, and set the owner approval policy.

- ID `forge.owner-approval`
- Support limitation: Outside the supported release.
- Main witness `a3c3434bf932b3b802163ce375a2eb9e5ec8f4ef` · source `src/assembly/approval.ts` · tests `test/surface/owner-policy.test.ts`
- Docs `docs/writing-a-block.md`
- `forge/core` / `block.add` · CLI `forge block add` · MCP tool `block_add`
- `forge/core` / `block.admit` · CLI `forge block admit` · MCP human-only
- `forge/core` / `block.check` · CLI `forge block check` · MCP tool `block_check`
- `forge/core` / `block.dev` · CLI `forge block dev` · MCP human-only
- `forge/core` / `block.enroll` · CLI `forge block enroll` · MCP human-only
- `forge/core` / `block.new` · CLI `forge block new` · MCP conditional `block_new`
- `forge/core` / `block.reconcile` · CLI `forge block reconcile` · MCP human-only
- `forge/core` / `block.remove` · CLI `forge block remove` · MCP conditional `block_remove`
- `forge/core` / `block.revoke` · CLI `forge block revoke` · MCP human-only
- `forge/core` / `block.withdraw` · CLI `forge block withdraw` · MCP human-only
- `forge/core` / `config.grant` · CLI `forge config grant` · MCP human-only
- `forge/core` / `owner.policy` · CLI `forge owner policy` · MCP human-only

### Policy commands

Record cooldowns or verify local team policies and audit logs without changing access.

- ID `forge.policy`
- Support limitation: Opt-in block. Commands require a human caller and are outside the supported release.
- Main witness `4d8ed5db7dfd46e5b25b37940b99f8ffc0295d81` · source `src/blocks/policy/store.ts` · tests `test/blocks/policy/store.test.ts`
- Docs `src/blocks/policy/docs.json`
- `forge/policy` / `policy.audit-verify` · CLI `forge policy audit-verify` · MCP human-only
- `forge/policy` / `policy.cool` · CLI `forge policy cool` · MCP human-only
- `forge/policy` / `policy.lock` · CLI `forge policy lock` · MCP human-only
- `forge/policy` / `policy.show` · CLI `forge policy show` · MCP human-only
- `forge/policy` / `policy.team-verify` · CLI `forge policy team-verify` · MCP human-only

### Project capability detection

Read project configuration to detect tools and project capabilities.

- ID `forge.project-detection`
- Support limitation: The source declaration is outside the built-in and delivery runtime catalogs.
- Main witness `9efcd38b5e0329563a826ebf36ea053586982b96` · source `src/blocks/project/operations.ts` · tests `test/project/block.test.ts`
- Docs `src/blocks/project/README.md`
- `forge/project` / `project.detect` · CLI source-only · MCP not-applicable

### Cloud pilot deployment

Deploy a Forge Worker using the documented pilot configuration.

- ID `forge.self-hosting`
- Support limitation: Pilot Worker deployment with its documented identity configuration. The supported release covers local project storage only.
- Main witness `e53aa1d3c92200e39a08468e91a24ef647e94509` · source `cloud/src/worker.ts` · tests `test/cloud/auth/wiring.test.ts`
- Docs `docs/reference/cloud.md`

### Serve foreground commands

Run the foreground Forge serve commands when the serve block is enabled. Use serve start with --device-requests PROJECT to accept device requests for one project.

- ID `forge.serve`
- Support limitation: Opt-in block. The command requires a human caller and is outside the supported release.
- Main witness `2ff4bda11da3e301ef53d16358b14b3ea0a3f103` · source `src/blocks/serve/forge.block.json` · tests `test/serve/server.test.ts`
- Docs `src/blocks/serve/README.md`
- `forge/serve` / `serve.backup` · CLI `forge serve backup` · MCP human-only
- `forge/serve` / `serve.device-approve` · CLI `forge serve device approve` · MCP human-only
- `forge/serve` / `serve.device-deny` · CLI `forge serve device deny` · MCP human-only
- `forge/serve` / `serve.device-list` · CLI `forge serve device list` · MCP human-only
- `forge/serve` / `serve.device-mint` · CLI `forge serve device mint` · MCP human-only
- `forge/serve` / `serve.device-requests` · CLI `forge serve device requests` · MCP human-only
- `forge/serve` / `serve.device-revoke` · CLI `forge serve device revoke` · MCP human-only
- `forge/serve` / `serve.device-ticket-cancel` · CLI `forge serve device ticket-cancel` · MCP human-only
- `forge/serve` / `serve.device-ticket` · CLI `forge serve device ticket` · MCP human-only
- `forge/serve` / `serve.init` · CLI `forge serve init` · MCP human-only
- `forge/serve` / `serve.register` · CLI `forge serve register` · MCP human-only
- `forge/serve` / `serve.restore` · CLI `forge serve restore` · MCP human-only
- `forge/serve` / `serve.start` · CLI `forge serve start` · MCP human-only
- `forge/serve` / `serve.status` · CLI `forge serve status` · MCP human-only
- `forge/serve` / `serve.stop` · CLI `forge serve stop` · MCP human-only
- `forge/serve` / `serve.up` · CLI `forge serve up` · MCP human-only

### Local store export

Export an established local store for a verified backup.

- ID `forge.store-export`
- Support limitation: Outside the supported release.
- Main witness `89a202f3735e05568e8cd78d9cdb1e91b406234b` · source `src/assembly/store-export.ts` · tests `test/assembly/store-export.test.ts`
- Docs `docs/reference/store-export.md`
- `forge/core` / `store.export` · CLI `forge store export` · MCP human-only

### Work, claims and lanes

Track issues, acquire and renew leases, and record delivery lane progress and attempt evidence.

- ID `forge.work`
- Support limitation: Local project storage is the release support boundary. Cloud-backed work remains outside it.
- Main witness `3d9270cb5c8a3e617d985832daa3b4cf4939bd9d` · source `src/blocks/work/entry.cts` · tests `test/blocks/work/lane-evidence.test.ts`
- Docs `src/blocks/work/README.md`
- `forge/work` / `attempt.evidence` · CLI `forge attempt evidence` · MCP conditional `attempt_evidence`
- `forge/work` / `attempt.note` · CLI `forge attempt note` · MCP conditional `attempt_note`
- `forge/work` / `attempt.release` · CLI `forge attempt release` · MCP conditional `attempt_release`
- `forge/work` / `attempt.reserve` · CLI `forge attempt reserve` · MCP conditional `attempt_reserve`
- `forge/work` / `attempt.select` · CLI `forge attempt select` · MCP conditional `attempt_select`
- `forge/work` / `attempt.slots` · CLI `forge attempt slots` · MCP conditional `attempt_slots`
- `forge/work` / `issue.blocked` · CLI `forge issue blocked` · MCP conditional `issue_blocked`
- `forge/work` / `issue.board` · CLI `forge issue board` · MCP conditional `issue_board`
- `forge/work` / `issue.call` · CLI `forge issue call` · MCP conditional `issue_call`
- `forge/work` / `issue.checkpoint` · CLI `forge issue checkpoint` · MCP conditional `issue_checkpoint`
- `forge/work` / `issue.claim` · CLI `forge issue claim` · MCP conditional `issue_claim`
- `forge/work` / `issue.close` · CLI `forge issue close` · MCP conditional `issue_close`
- `forge/work` / `issue.comment` · CLI `forge issue comment` · MCP conditional `issue_comment`
- `forge/work` / `issue.comments` · CLI `forge issue comments` · MCP conditional `issue_comments`
- `forge/work` / `issue.create` · CLI `forge issue create` · MCP conditional `issue_create`
- `forge/work` / `issue.dep` · CLI `forge issue dep` · MCP conditional `issue_dep`
- `forge/work` / `issue.events` · CLI `forge issue events` · MCP conditional `issue_events`
- `forge/work` / `issue.invite` · CLI `forge issue invite` · MCP conditional `issue_invite`
- `forge/work` / `issue.join` · CLI `forge issue join` · MCP conditional `issue_join`
- `forge/work` / `issue.leave` · CLI `forge issue leave` · MCP conditional `issue_leave`
- `forge/work` / `issue.link` · CLI `forge issue link` · MCP conditional `issue_link`
- `forge/work` / `issue.links` · CLI `forge issue links` · MCP conditional `issue_links`
- `forge/work` / `issue.lint` · CLI `forge issue lint` · MCP conditional `issue_lint`
- `forge/work` / `issue.list` · CLI `forge issue list` · MCP conditional `issue_list`
- `forge/work` / `issue.orient` · CLI `forge issue orient` · MCP conditional `issue_orient`
- `forge/work` / `issue.preflight` · CLI `forge preflight` · MCP conditional `issue_preflight`
- `forge/work` / `issue.ready` · CLI `forge issue ready` · MCP conditional `issue_ready`
- `forge/work` / `issue.release` · CLI `forge issue release` · MCP conditional `issue_release`
- `forge/work` / `issue.renew` · CLI `forge issue renew` · MCP conditional `issue_renew`
- `forge/work` / `issue.resume` · CLI `forge issue resume` · MCP conditional `issue_resume`
- `forge/work` / `issue.show` · CLI `forge issue show` · MCP conditional `issue_show`
- `forge/work` / `issue.stale` · CLI `forge issue stale` · MCP conditional `issue_stale`
- `forge/work` / `issue.tree` · CLI `forge issue tree` · MCP conditional `issue_tree`
- `forge/work` / `issue.update` · CLI `forge issue update` · MCP conditional `issue_update`
- `forge/work` / `issue.why` · CLI `forge why` · MCP conditional `issue_why`
- `forge/work` / `lane.attempt` · CLI `forge lane attempt` · MCP conditional `lane_attempt`
- `forge/work` / `lane.close` · CLI `forge lane close` · MCP conditional `lane_close`
- `forge/work` / `lane.control` · CLI `forge lane control` · MCP conditional `lane_control`
- `forge/work` / `lane.dispatch` · CLI `forge lane dispatch` · MCP conditional `lane_dispatch`
- `forge/work` / `lane.evidence` · CLI `forge lane evidence` · MCP conditional `lane_evidence`
- `forge/work` / `lane.freeze` · CLI `forge lane freeze` · MCP conditional `lane_freeze`
- `forge/work` / `lane.next` · CLI `forge lane next` · MCP conditional `lane_next`
- `forge/work` / `lane.record` · CLI `forge lane record` · MCP conditional `lane_record`
- `forge/work` / `lane.release` · CLI `forge lane release` · MCP conditional `lane_release`
- `forge/work` / `lane.resume` · CLI `forge lane resume` · MCP conditional `lane_resume`
- `forge/work` / `lane.show` · CLI `forge lane show` · MCP conditional `lane_show`
- `forge/work` / `lane.start` · CLI `forge lane start` · MCP conditional `lane_start`
- `forge/work` / `lane.status` · CLI `forge lane status` · MCP conditional `lane_status`
- `forge/work` / `lane.stop` · CLI `forge lane stop` · MCP conditional `lane_stop`
- `forge/work` / `lane.unfreeze` · CLI `forge lane unfreeze` · MCP conditional `lane_unfreeze`

## Planned

### Phone approvals through the Hub

The Hub, including its Slack, Telegram, and T3 reply work, is paused until after the cloud launch.

- ID `forge.phone-approval`
- Issue `forge-1901`
- Target release `R2`
