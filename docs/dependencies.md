# Dependency ledger

A dependency is acceptable when it adds real value we would otherwise build and maintain, its project is active and well run, and it fits the Bun-first build without forcing a user's toolchain. There is no numeric ceiling. Every dependency has an entry below, and every runtime dependency sits behind exactly one adapter in `src/adapters/<name>/` (declared in that folder's `adapter.json`). `test/structure/dependency-ledger.test.ts` and `test/structure/dependency-boundary.test.ts` fail on a dependency with no entry, no adapter, or an import outside its adapter.

Each entry is a `### <package>` heading with these fields: **Saves** (what we would otherwise build), **Maintenance**, **Transitive packages**, **Fit** (Node 24/26 and Bun), **Licence**, **Trust**, **Swap proof**, and for runtime dependencies **Adapter**. Every `overrides` entry gets a `### override: <package>` entry with **Issue** and **Expires** (`YYYY-MM-DD`); an expired override fails the test.

Entries above `## Cloud dependencies` belong to root `package.json`. The Cloud dependencies and Hub dependencies sections belong to `cloud/package.json` and `hub/package.json` respectively. All three packages use the same required fields, stale-entry refusals and override rules. Cloud runtime packages have exactly one adapter under `cloud/src/adapters/<name>/`; only that folder imports them. Core `src/` and `bin/` cannot import cloud-only packages or cloud code. Cloud code reaches root runtime packages through their root adapters under the existing ownership rules. Cloud manifests may not declare `imports`, and cloud files may not use `#` import aliases. Relative imports from `cloud/src/` into other `cloud/` directories are refused; imports into root `src/` retain their existing checks. Hub files use their own package declarations and keep relative imports within `hub/`.

Not npm dependencies, so not entries here: Bun itself is pinned by `packageManager` (`bun fmt` is stable in 1.4.4; CI's static job keeps canary for `bun lint`; the scripts fail fast on a Bun without the built-in), and `git` is the only external tool the shipped package may require.

## Runtime dependencies

Each one gets an entry here and an adapter in the same pull request.

### yaml

- **Saves:** a YAML 1.2 parser and serializer for `.forge/config.yaml` (settled decision 5): strict parsing with duplicate-key, alias and custom-tag refusal, line-numbered errors, and output that reads back to the same value. A correct YAML 1.2 implementation is a large, subtle piece of code we would otherwise write and keep up.
- **Maintenance:** actively maintained by Eemeli Aro, also a YAML spec contributor; 2.9.1 published 2026-09-11, a 3.0 line in prerelease alongside.
- **Transitive packages:** 0.
- **Fit:** pure JavaScript with no install scripts; `engines` `node >= 14.6`. Used by the published package on Node 24/26 and by our tests under Bun 1.4.3 (the codec contract suite in `test/adapters/l4-config/` runs against it). Strict settings: `version: "1.2"`, core schema, `strict`, `uniqueKeys`, `merge: false`, aliases refused (`maxAliasCount: 0`), and parse budgets enforced around it.
- **Licence:** ISC.
- **Trust:** published to npm by its single long-standing maintainer; the exact version and integrity hash are pinned in `bun.lock`. About 686 kB unpacked.
- **Swap proof:** only `src/adapters/config-yaml/` imports it, behind `ConfigCodecPort`; the codec contract suite passes for this adapter and for an in-memory JSON fake, so another YAML library (or the 3.x line) replaces it by changing that one folder.
- **Adapter:** `src/adapters/config-yaml/` (`ConfigCodecPort`).

### @modelcontextprotocol/server

- **Saves:** MCP framing, protocol negotiation, era-specific wire codecs, stdio lifecycle, protocol errors and notifications. Node built-ins supply streams, not an MCP implementation. The adapter uses the SDK's `serveStdio` factory entry to serve both protocol eras without a protocol implementation of our own.
- **Maintenance:** official TypeScript SDK maintained at [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk); stable v2 implements the 2026-07-28 specification. Version 2.3.1 is pinned by owner decision; upgrades need review because the 2.3.0 API changes include per-request serving and redirect handling (plan section 6.2).
- **Transitive packages:** two distinct runtime packages: `@modelcontextprotocol/core` 2.3.1 and `zod ^4.2.0`; core depends on the same zod range. Verified from registry metadata and isolated installs on 2026-10-18. No client package is needed.
- **Fit:** isolated installation succeeds with Node 24.18.0, Node 26.12.0 and Bun 1.4.3. The local adapter wire suite passes legacy `2025-11-25` initialize and modern `2026-07-28` metadata/discovery, tool listing/calls/errors and idempotent close. The artifact fixture is `test/surface/fixtures/artifact.mjs`; runtime results are recorded in the PR. The SDK declares Node >=20. No install scripts or user toolchain assumptions are added.
- **Licence:** Apache-2.0 (published package metadata and LICENSE).
- **Trust:** official scoped registry package; runtime declaration is exact `2.3.1` in `package.json`, with resolved versions and integrity hashes pinned in `bun.lock`. The dependency ships with the package so clean consumers can load the adapter without a separate SDK install.
- **Swap proof:** `McpTransportPort` is the only caller-facing interface. The same generated `McpHandlers` serve both eras through the adapter. The wire contract suite exercises discovery, structured/text envelope parity, protocol versus operation errors and owned-handle cleanup; the catalog is a fake and imports no runtime implementation.
- **Adapter:** `src/adapters/mcp-transport/` implements `src/ports/mcp-transport.ts`.
- **Conformance shortfall:** the official `@modelcontextprotocol/conformance` 0.1.16 runner's `server --help` accepts only `--url`, with no stdio transport option. `list --server --spec-version 2026-07-28` exits 1: `Unknown spec version: 2026-07-28` (valid date versions stop at 2025-11-25). Consequently official conformance is **not proven on either era** for this stdio adapter. Local wire journeys are narrower evidence, not certification. No HTTP transport, substitute SDK, or custom protocol implementation was added to hide this gap. Host interoperability remains an integration acceptance item. [SDK stdio documentation](https://ts.sdk.modelcontextprotocol.io/v2/api/%40modelcontextprotocol/server/stdio/) describes the factory's dual-era selection.

### koffi

- **Saves:** maintained native FFI bindings for Windows Job Objects. Node child-process APIs cannot attach a child to a job or retain ownership after its parent exits; this avoids maintaining a native addon and compiler toolchain.
- **Maintenance:** maintained Koffi 3.x project; exact 3.3.3 released 2026-10-10. [Official documentation](https://koffi.dev/) and [changelog](https://koffi.dev/changelog).
- **Transitive packages:** no ordinary runtime dependencies; optional prebuilt native packages select the current platform and architecture. No additional package is installed for another platform by a normal install.
- **Fit:** lazy-loaded only inside the process adapter on Windows (Job Objects). Supported Node 24/26 and Bun use the prebuilt native module; no compiler or service is required. Only synchronous FFI calls are used; bounded polling uses the existing event loop, with no FFI worker pool. The adapter starts each Windows command directly inside its own Job Object with one `CreateProcessW` call, so no helper process exists; at most one command runs at a time and its job is released after every command.
- **Licence:** MIT.
- **Trust:** exact version and registry integrity pinned in bun.lock. Main package registry size is about 1.73 MB compressed; a platform binary is additionally installed. The package can build from source through an install script when a prebuilt binary is absent; Forge neither invokes a compiler nor enables blocked install scripts. An unavailable native module causes typed containment refusal before command spawning.
- **Swap proof:** only src/adapters/process/ loads Koffi, behind ProcessPort. The Windows native integration and packed detached-descendant journey exercise lifetime, typed refusal and confirmed cleanup. Another Job Object binding changes only this adapter.
- **Adapter:** src/adapters/process/ implements src/ports/process.ts. Linux and macOS end process groups with Node built-ins and load no FFI library.

## Development dependencies

### @arethetypeswrong/cli

- **Saves:** checking the packed tarball's TypeScript resolution across module systems without maintaining our own resolution checker.
- **Maintenance:** maintained in the [Are the Types Wrong? repository](https://github.com/arethetypeswrong/arethetypeswrong.github.io). Version 0.18.5 was published on 2026-07-09. [Registry history](https://registry.npmjs.org/@arethetypeswrong%2fcli)
- **Transitive packages:** seven direct dependencies, including `@arethetypeswrong/core` 0.18.5, with the full graph recorded in `bun.lock`. [Pinned manifest](https://registry.npmjs.org/@arethetypeswrong%2fcli/0.18.5)
- **Fit:** declares Node >=20. Bun installs the tool for development, and the Pack job calls its local `attw` binary on Node 24. The package has no install script.
- **Licence:** MIT.
- **Trust:** the upstream scoped npm package was already used by Pack. The exact version and integrity now live in `bun.lock`.
- **Swap proof:** `check:attw` is the sole invocation. A replacement must check the same tarball and report the same Node 16 resolution failures.

### @vercel/board

- **Saves:** an independent Board protocol client for discovery conformance and SDK and CLI tests.
- **Maintenance:** Vercel maintains the Board SDK. Forge pins 0.64.0 for the wire contract.
- **Transitive packages:** direct dependencies are `@vercel/oidc`, `jose`, and `zod`; see `bun.lock` for their graph.
- **Fit:** declares Node >=22.18. Installed by Bun for tests and absent from the runtime dependency graph.
- **Licence:** Apache-2.0.
- **Trust:** Vercel's scoped npm package, pinned by exact version and registry integrity.
- **Swap proof:** the conformance inventory and report comparator use its pinned report contract. Changing the kit only affects tests.

### typescript

- **Saves:** the emit of the published `dist/**/*.js` and `.d.ts` files, which Bun cannot produce; type checking itself is `bun check`.
- **Maintenance:** Microsoft's native compiler line; 7.0.2 published 2026-10-16 on the 7.x line.
- **Transitive packages:** 0 JavaScript packages; 20 optional platform binaries (`@typescript/typescript-<os>-<cpu>`), of which one is installed per machine.
- **Fit:** runs as a native binary under Node 24/26 and Bun alike; it only runs in our build, never in the published package. Verified locally with Bun 1.4.3 on Windows; CI covers Linux, Windows and macOS (macOS on Node 24 only) and Node 26 on Linux and Windows.
- **Licence:** Apache-2.0.
- **Trust:** published to npm by the TypeScript team; the exact version and integrity hash are pinned in `bun.lock`.
- **Swap proof:** `tsconfig.build.json` is plain `tsc` options; any emitter that produces the same `dist/` layout passes `tools/pack-smoke`.

### @types/bun

- **Saves:** type definitions for `bun:test` and `Bun.*` used by tests and structure guards, so `bun check` covers them.
- **Maintenance:** released in step with Bun (1.4.4 published 2026-10-23); lives in DefinitelyTyped.
- **Transitive packages:** 2 (`bun-types`, `undici-types`), plus the shared `@types/node`.
- **Fit:** only `tsconfig.json` (tests and tools) loads it; `tsconfig.build.json` loads Node types only, so Bun APIs cannot compile into the published package.
- **Licence:** MIT.
- **Trust:** DefinitelyTyped publish pipeline; version and integrity pinned in `bun.lock`.
- **Swap proof:** removing it only affects test files; the package build does not reference it.

### @types/node

- **Saves:** type definitions for the Node 24 APIs the shipped code uses.
- **Maintenance:** DefinitelyTyped; 24.19.2 published 2026-10-09.
- **Transitive packages:** 1 (`undici-types`).
- **Fit:** pinned to the 24 line, the Node floor; no runtime code.
- **Licence:** MIT.
- **Trust:** DefinitelyTyped publish pipeline; version and integrity pinned in `bun.lock`.
- **Swap proof:** types only; the compiled output is identical without it, only the type check changes.

## Platform adapters

#### Node filesystem capture

- **Saves:** platform file descriptors, canonical paths and regular-file identity checks.
- **Maintenance:** built into the supported Node runtime.
- **Transitive packages:** 0.
- **Fit:** Node 24/26; no additional executable or package.
- **Licence:** Node runtime licence.
- **Trust:** the same runtime already required by the package.
- **Swap proof:** injected capture test reproduces the exact byte digest.
- **Adapter:** src/adapters/node-runtime/, using catalog-local FileCapturePort and L1 borrowed handle. The manifest names the Node runtime; it spawns no process.

#### Node bounded evaluation

- **Saves:** execution deadlines, isolated evaluation contexts and bounded microtask pumping.
- **Maintenance:** built into the supported Node runtime.
- **Transitive packages:** 0.
- **Fit:** Node 24/26; trusted value-or-Promise blocks only, not a security sandbox.
- **Licence:** Node runtime licence.
- **Trust:** the same runtime already required by the package.
- **Swap proof:** runtime acceptance injects the evaluator through L1 LifetimeProvider; admission, output limits and owned-service cleanup stay in core.
- **Adapter:** src/adapters/node-runtime/ implements runtime-local RunIsolationPort using src/ports/lifetime.ts; no L1 contract change.

## Cloud dependencies

### @cloudflare/workers-oauth-provider

- **Saves:** OAuth 2.1 authorization codes, PKCE S256, redirect validation, consent and browser-bound upstream state, token exchange and resource validation. Platform HTTP and crypto APIs do not implement this protocol.
- **Maintenance:** Cloudflare's [provider repository](https://github.com/cloudflare/workers-oauth-provider); exact 1.2.4 published 2026-10-22T15:02:21.640Z, verified from [registry metadata](https://registry.npmjs.org/@cloudflare%2fworkers-oauth-provider) on 2026-11-10, more than 14 days before selection.
- **Transitive packages:** 0 runtime, optional or peer dependencies in [1.2.4 metadata](https://registry.npmjs.org/@cloudflare%2fworkers-oauth-provider/1.2.4).
- **Fit:** Worker runtime package using Web Crypto and the `cloudflare:workers` host module. This foundation imports only provider types; the shared harness supplies a fake upstream, in-memory storage and an injected clock without loading the host module. Node 24/26 CLI distribution does not import it. No install scripts run.
- **Licence:** MIT, declared by the pinned package and its [upstream manifest](https://github.com/cloudflare/workers-oauth-provider/blob/b4cec3173079b42e3df2cb9f16a8ff13653709d0/package.json).
- **Trust:** official Cloudflare package, pinned exactly in `cloud/package.json` with integrity in `cloud/bun.lock`. Source inspected at registry gitHead `b4cec3173079b42e3df2cb9f16a8ff13653709d0`; protocol behavior and registration policy remain forge-1105 work.
- **Swap proof:** `OAuthAdapter` and `OAuthOptions` describe the request/response boundary. The adapter's type-only provider import derives the string token/resource parameters from `validateToken`; callers import only the adapter surface. Structure guards verify package ownership in this foundation. Protocol implementation and the fake-upstream flow contract are deferred to forge-1105; no runtime swap or OAuth behavior is proven here.
- **Adapter:** `cloud/src/adapters/workers-oauth/`, declaring its provider-neutral `OAuthAdapter` surface. Only that folder imports the provider.

### wrangler

- **Saves:** Cloudflare Worker bundling, local runtime orchestration and deployment tooling that Node built-ins do not provide. This is cloud development tooling, not a CLI runtime dependency.
- **Maintenance:** Cloudflare's [workers-sdk repository](https://github.com/cloudflare/workers-sdk); pinned 4.152.0 published 2026-10-22T14:43:55.410Z, verified from [npm registry metadata](https://registry.npmjs.org/wrangler) on 2026-11-10.
- **Transitive packages:** [4.152.0 metadata](https://registry.npmjs.org/wrangler/4.152.0) declares 8 direct dependencies: `@cloudflare/kv-asset-handler`, `@cloudflare/unenv-preset`, `blake3-wasm`, `esbuild`, `miniflare`, `path-to-regexp`, `unenv` and `workerd`; optional `fsevents`. The existing cloud lockfile contains 90 other package records, including optional platform binaries; this is not an installed-package count.
- **Fit:** declares Node >=22.0.0, covering Forge's Node 24/26 floor. Confined to cloud development tooling and the cloud lockfile; no Wrangler command or deployment was run for this guard change. [Official installation documentation](https://developers.cloudflare.com/workers/wrangler/install-and-update/).
- **Licence:** MIT OR Apache-2.0, as declared by the pinned registry package and upstream repository.
- **Trust:** official Cloudflare tool, with exact version and integrity recorded in `cloud/bun.lock`. This change adds no package and executes no install scripts.
- **Swap proof:** replacing the cloud bundling/deployment tool changes cloud tooling and configuration; the published CLI does not depend on Wrangler. Live deployment interoperability is not verified by these structure checks.

## Hub dependencies

### koffi

- **Saves:** direct Win32 calls from Node and Bun without maintaining a native addon.
- **Maintenance:** maintained Koffi 3.x project. [Official changelog](https://koffi.dev/changelog)
- **Transitive packages:** no required JavaScript dependencies. Optional `@koromix/koffi-*` packages carry platform-specific native binaries.
- **Fit:** the standalone hub bundles the native prebuild for the pack runner. The Windows x64 CI job checks both script-disabled and normal offline installs and exercises Win32 under Node 24 and Bun 1.4.4.
- **Licence:** MIT, from the pinned package's `LICENSE.txt` and the prebuild manifests.
- **Trust:** exact 3.3.3 pin in `hub/package.json` with integrity for the package and its native closure in `hub/bun.lock`.
- **Swap proof:** only the hosted hub proof imports the dependency in this change. The pack and runtime checks would have to pass for a replacement.
- **Adapter:** `hub/test/koffi-load.fixture.ts` owns the Koffi load and Win32 bindings for the hosted proof. The hub has no production Koffi adapter in this PR.

### chat

- **Saves:** message and action routing, conversation state and portable card building.
- **Maintenance:** 4.45.0 was published on 2026-11-13, 11 days before selection. [Registry release history](https://registry.npmjs.org/chat)
- **Transitive packages:** `@chat-adapter/catalog`, `@workflow/serde`, `mdast-util-to-string`, `remark-gfm`, `remark-parse`, `remark-stringify`, `remend` and `unified`. Optional peers are `ai`, `workflow` and `zod`. [Pinned manifest](https://registry.npmjs.org/chat/4.45.0)
- **Fit:** declares Node >=20 and no install scripts. The hub installs it with scripts disabled under Bun and targets Node 24 or later. [Pinned manifest](https://registry.npmjs.org/chat/4.45.0)
- **Licence:** MIT in the pinned manifest and installed licence.
- **Trust:** exact npm pin in `hub/package.json` with integrity in `hub/bun.lock`.
- **Swap proof:** the structure check enforces hub ownership. Chat behavior will be exercised through the hub's chat interface.
- **Adapter:** the hub has no adapter folders. The planned importer is `hub/src/chat/`.

### @chat-adapter/slack

- **Saves:** Slack Web API and Socket Mode transport wiring, webhook verification and card rendering.
- **Maintenance:** 4.45.0 was published on 2026-11-13, 11 days before selection. [Registry release history](https://registry.npmjs.org/@chat-adapter/slack)
- **Transitive packages:** `@chat-adapter/shared`, `@slack/socket-mode`, `@slack/web-api` and `chat`. [Pinned manifest](https://registry.npmjs.org/@chat-adapter/slack/4.45.0)
- **Fit:** declares Node >=20 and no install scripts. The hub installs it with scripts disabled under Bun and targets Node 24 or later. [Pinned manifest](https://registry.npmjs.org/@chat-adapter/slack/4.45.0)
- **Licence:** MIT in the pinned manifest and installed licence.
- **Trust:** exact npm pin in `hub/package.json` with integrity in `hub/bun.lock`.
- **Swap proof:** the structure check enforces hub ownership. Slack transport will be exercised through the hub's chat interface.
- **Adapter:** the hub has no adapter folders. The planned importer is `hub/src/chat/`.

### @modelcontextprotocol/server

- **Saves:** Forge MCP server dispatch, protocol error handling and HTTP request handling.
- **Maintenance:** 2.3.1 was published on 2026-10-05. [Registry release history](https://registry.npmjs.org/@modelcontextprotocol/server)
- **Transitive packages:** `@modelcontextprotocol/core` and `zod`. [Pinned manifest](https://registry.npmjs.org/@modelcontextprotocol/server/2.3.1)
- **Fit:** declares Node >=20 and no install scripts. The hub installs it with scripts disabled under Bun and targets Node 24 or later. [Pinned manifest](https://registry.npmjs.org/@modelcontextprotocol/server/2.3.1)
- **Licence:** Apache-2.0 in the pinned manifest and installed licence.
- **Trust:** exact npm pin in `hub/package.json` with integrity in `hub/bun.lock`.
- **Swap proof:** the structure check enforces hub ownership. Forge MCP protocol behavior will be exercised through its public interface.
- **Adapter:** the hub has no adapter folders. The planned importer is `hub/src/remote/`.

### @modelcontextprotocol/node

- **Saves:** conversion of Node HTTP requests to web requests for Forge MCP.
- **Maintenance:** 2.1.1 was published on 2026-10-02. [Registry release history](https://registry.npmjs.org/@modelcontextprotocol/node)
- **Transitive packages:** `@hono/node-server` and `hono`. Its required peer `@modelcontextprotocol/server` uses the range `^2.3.0`. [Pinned manifest](https://registry.npmjs.org/@modelcontextprotocol/node/2.1.1)
- **Fit:** declares Node >=20 and no install scripts. The hub installs it with scripts disabled under Bun and targets Node 24 or later. [Pinned manifest](https://registry.npmjs.org/@modelcontextprotocol/node/2.1.1)
- **Licence:** Apache-2.0 in the pinned manifest and installed licence.
- **Trust:** exact npm pin in `hub/package.json` with integrity in `hub/bun.lock`.
- **Swap proof:** the structure check enforces hub ownership. Node HTTP conversion will be exercised through the hub's public Forge MCP interface.
- **Adapter:** the hub has no adapter folders. The planned importer is `hub/src/remote/`.
