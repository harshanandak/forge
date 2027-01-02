# Dependency ledger

A dependency is acceptable when it adds real value we would otherwise build and maintain, its project is active and well run, and it fits the Bun-first build without forcing a user's toolchain. There is no numeric ceiling. Every dependency has an entry below, and every runtime dependency sits behind exactly one adapter in `src/adapters/<name>/` (declared in that folder's `adapter.json`). `test/structure/dependency-ledger.test.ts` and `test/structure/dependency-boundary.test.ts` fail on a dependency with no entry, no adapter, or an import outside its adapter. Packing adds exactly pinned optional platform packages to the released manifest, and `tools/release/packed-manifest.ts` checks them. Packing also adds one postinstall script, `node dist/bin/install-native.js`. When npm runs the install lifecycle, it copies the exactly matching platform binary into `dist/bin`, verifies its version, and repoints only stock npm-shaped `forge` entries, leaving the Node entry unchanged whenever those checks do not pass.

Each entry is a `### <package>` heading with these fields: **Saves** (what we would otherwise build), **Maintenance**, **Transitive packages**, **Fit** (Node 24/26 and Bun), **Licence**, **Trust**, **Swap proof**, and for runtime dependencies **Adapter**. Every `overrides` entry gets a `### override: <package>` entry with **Issue** and **Expires** (`YYYY-MM-DD`); an expired override fails the test.

Entries above `## Cloud dependencies` belong to root `package.json`. The Cloud dependencies section belongs to `cloud/package.json`. Both packages use the same required fields, stale-entry refusals and override rules. Cloud runtime packages have exactly one adapter under `cloud/src/adapters/<name>/`; only that folder imports them. Core `src/` and `bin/` cannot import cloud-only packages or cloud code. Cloud code reaches root runtime packages through their root adapters under the existing ownership rules. Cloud manifests may not declare `imports`, and cloud files may not use `#` import aliases. Relative imports from `cloud/src/` into other `cloud/` directories are refused; imports into root `src/` retain their existing checks.

A `## Native dependencies` section is added only when `native/*/Cargo.toml` manifests declare crates; it belongs to those direct Rust dependencies, all non-runtime, so crate entries use the same required fields without **Adapter**.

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
- **Maintenance:** official TypeScript SDK maintained at [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk); stable v2 implements the 2026-07-28 specification. Version 2.6.0 (published 2026-12-17) is pinned exactly; upgrades need review because the 2.3.0 API changes include per-request serving and redirect handling (plan section 6.2).
- **Transitive packages:** three distinct runtime packages: `@modelcontextprotocol/core` 2.6.0, `zod ^4.2.0` (core depends on the same range) and `@opentelemetry/api ~1.9.0` (Apache-2.0, no dependencies, no install scripts; tracing stays off unless a caller turns it on, and Forge does not). Verified from registry metadata on 2027-01-02. No client package is needed.
- **Fit:** isolated installation succeeds with Node 24.18.0, Node 26.12.0 and Bun 1.4.3. The local adapter wire suite passes legacy `2025-11-25` initialize and modern `2026-07-28` metadata/discovery, tool listing/calls/errors and idempotent close. The artifact fixture is `test/surface/fixtures/artifact.mjs`; runtime results are recorded in the PR. The SDK declares Node >=20. No install scripts or user toolchain assumptions are added.
- **Licence:** Apache-2.0 (published package metadata and LICENSE).
- **Trust:** official scoped registry package; runtime declaration is exact `2.6.0` in `package.json`, with resolved versions and integrity hashes pinned in `bun.lock`. The dependency ships with the package so clean consumers can load the adapter without a separate SDK install.
- **Swap proof:** `McpTransportPort` is the only caller-facing interface. The same generated `McpHandlers` serve both eras through the adapter. The wire contract suite exercises discovery, structured/text envelope parity, protocol versus operation errors and owned-handle cleanup; the catalog is a fake and imports no runtime implementation.
- **Adapter:** `src/adapters/mcp-transport/` implements `src/ports/mcp-transport.ts`.
- **Conformance shortfall:** the official `@modelcontextprotocol/conformance` 0.1.16 runner's `server --help` accepts only `--url`, with no stdio transport option. `list --server --spec-version 2026-07-28` exits 1: `Unknown spec version: 2026-07-28` (valid date versions stop at 2025-11-25). Consequently official conformance is **not proven on either era** for this stdio adapter. Local wire journeys are narrower evidence, not certification. No HTTP transport, substitute SDK, or custom protocol implementation was added to hide this gap. Host interoperability remains an integration acceptance item. [SDK stdio documentation](https://ts.sdk.modelcontextprotocol.io/v2/api/%40modelcontextprotocol/server/stdio/) describes the factory's dual-era selection.

### koffi

- **Saves:** maintained native FFI bindings for Windows Job Objects. Node child-process APIs cannot attach a child to a job or retain ownership after its parent exits; this avoids maintaining a native addon and compiler toolchain.
- **Maintenance:** maintained Koffi 3.x project; exact 3.5.1 released 2026-12-17. [Official documentation](https://koffi.dev/) and [changelog](https://koffi.dev/changelog).
- **Transitive packages:** no ordinary runtime dependencies; optional prebuilt native packages select the current platform and architecture. No additional package is installed for another platform by a normal install.
- **Fit:** lazy-loaded only inside the process adapter on Windows (Job Objects). Supported Node 24/26 and Bun use the prebuilt native module; no compiler or service is required. Only synchronous FFI calls are used; bounded polling uses the existing event loop, with no FFI worker pool. The adapter starts each Windows command directly inside its own Job Object with one `CreateProcessW` call, so no helper process exists; at most one command and one device tunnel run at a time and each job is released after every command.
- **Licence:** MIT.
- **Trust:** exact version and registry integrity pinned in bun.lock. Main package registry size is about 1.73 MB compressed; a platform binary is additionally installed. The package can build from source through an install script when a prebuilt binary is absent; Forge neither invokes a compiler nor enables blocked install scripts. An unavailable native module causes typed containment refusal before command spawning.
- **Swap proof:** only src/adapters/process/ loads Koffi, behind ProcessPort. The Windows native integration and packed detached-descendant journey exercise lifetime, typed refusal and confirmed cleanup. Another Job Object binding changes only this adapter.
- **Adapter:** src/adapters/process/ implements src/ports/process.ts. Linux and macOS end process groups with Node built-ins and load no FFI library.

### ws

- **Saves:** a WebSocket server for `forge serve`: the RFC 6455 handshake, framing, masking, fragmentation, ping/pong and the close handshake, plus turning HTTP upgrades into framed sockets. Node ships a WebSocket client only; a correct server implementation is a large, subtle piece of protocol code we would otherwise write and keep up.
- **Maintenance:** maintained at [websockets/ws](https://github.com/websockets/ws); exact 8.23.4 published 2026-12-18 (verified from npm registry metadata). The 8.x line is the long-lived stable series.
- **Transitive packages:** 0 runtime dependencies; the optional peers `bufferutil` and `utf-8-validate` are not installed, so frame handling stays in pure JavaScript.
- **Fit:** pure JavaScript with no install scripts; `engines` `node >=10.0.0`, covering the supported Node 24/26 floor. Used only behind the serve adapter on Node; not loaded by the Worker.
- **Licence:** MIT.
- **Trust:** widely deployed registry package from its long-standing maintainers; exact version and integrity hash pinned in `bun.lock`. About 151 kB unpacked.
- **Swap proof:** only `src/adapters/ws-server/` imports `ws`, behind `WsServerPort` (`src/ports/ws-server.ts`). The serve sync tests drive the port end to end over real sockets, and the frame logic in `src/serve/sync.ts` is exercised against the port without naming the package.
- **Adapter:** `src/adapters/ws-server/` (`WsServerPort`).

## Development dependencies

### @arethetypeswrong/cli

- **Saves:** checking the packed tarball's TypeScript resolution across module systems without maintaining our own resolution checker.
- **Maintenance:** maintained in the [Are the Types Wrong? repository](https://github.com/arethetypeswrong/arethetypeswrong.github.io). Version 0.18.6 was published on 2026-12-12. [Registry history](https://registry.npmjs.org/@arethetypeswrong%2fcli)
- **Transitive packages:** seven direct dependencies, including `@arethetypeswrong/core` 0.18.5, with the full graph recorded in `bun.lock`. [Pinned manifest](https://registry.npmjs.org/@arethetypeswrong%2fcli/0.18.6)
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

### board-claims

- **Saves:** exercises real local SQLite claims without reproducing Board's lease protocol.
- **Maintenance:** Vercel maintains @vercel/board. This test alias pins 0.87.1 independently of the conformance kit.
- **Transitive packages:** @vercel/oidc, jose and zod, with the full graph in bun.lock.
- **Fit:** Node >=22.18 runs each agent under Bun's test runner.
- **Licence:** Apache-2.0.
- **Trust:** exact npm alias with registry integrity in bun.lock, used only in tests.
- **Swap proof:** remove the claim test and alias together without changing the 0.64.0 conformance suite.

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
- **Maintenance:** released in step with Bun (1.5.0 published 2026-12-19); lives in DefinitelyTyped.
- **Transitive packages:** 2 (`bun-types`, `undici-types`), plus the shared `@types/node`.
- **Fit:** only `tsconfig.json` (tests and tools) loads it; `tsconfig.build.json` loads Node types only, so Bun APIs cannot compile into the published package.
- **Licence:** MIT.
- **Trust:** DefinitelyTyped publish pipeline; version and integrity pinned in `bun.lock`.
- **Swap proof:** removing it only affects test files; the package build does not reference it.

### @types/node

- **Saves:** type definitions for the Node 24 APIs the shipped code uses.
- **Maintenance:** DefinitelyTyped; 26.6.12 published 2026-12-10.
- **Transitive packages:** 1 (`undici-types`).
- **Fit:** pinned to the 24 line, the Node floor; no runtime code.
- **Licence:** MIT.
- **Trust:** DefinitelyTyped publish pipeline; version and integrity pinned in `bun.lock`.
- **Swap proof:** types only; the compiled output is identical without it, only the type check changes.

### @types/ws

- **Saves:** TypeScript declarations for the `ws` package's server and socket surface, which the package does not ship; hand-writing and maintaining that surface ourselves would drift from the library.
- **Maintenance:** DefinitelyTyped; 8.18.2 published 2026-10-04 (verified from npm registry metadata).
- **Transitive packages:** 1 (`@types/node`, already a development dependency).
- **Fit:** only `tsconfig.json` and the build load it; absent from the runtime dependency graph, no install scripts.
- **Licence:** MIT.
- **Trust:** DefinitelyTyped publish pipeline; exact version and registry integrity pinned in `bun.lock`.
- **Swap proof:** types only; removing it only affects the type check of `src/adapters/ws-server/`, and the compiled output is identical without it.

### fast-check

- **Saves:** random test input with automatic shrinking to the shortest failing case and replay from a printed seed. We would otherwise write generators and a shrinker for every store we test for ordering and recovery faults.
- **Maintenance:** actively maintained by Nicolas Dubien; 5.0.1 published 2026-12-17 (verified from npm registry metadata).
- **Transitive packages:** 1 (`pure-rand`).
- **Fit:** ES module, `engines` `node >= 22.12.0`, no install scripts. Used only in tests under Bun and Node 24/26; absent from the published package.
- **Licence:** MIT.
- **Trust:** exact version and registry integrity pinned in `bun.lock`. About 476 kB unpacked.
- **Swap proof:** only test files import it; removing it removes property tests and changes nothing in the compiled output.

### @anomaly/tear

- **Saves:** a model-based test runner: random action sequences across concurrent hosts, shrinking to a minimal failing sequence, replay tokens and known-bug masks. Writing and keeping our own shrinker and scheduler would be a project of its own.
- **Maintenance:** maintained at [anomalyco/tear](https://github.com/anomalyco/tear); 0.4.0 published 2026-12-16, first release 2026-12-01 (verified from npm registry metadata). Young 0.x line, so upgrades need review.
- **Transitive packages:** 0 ordinary dependencies; 6 optional platform binaries (`@anomaly/tear-cli-<os>-<cpu>`), one installed per machine. Its peer dependencies (jest, vitest, effect, typescript) are all optional and not installed.
- **Fit:** declares Node >=18; the CLI runs each `*.tear.ts` host as a Bun process. Used only by `test/tear/` and the `test:tear` script, absent from the runtime dependency graph, no install scripts.
- **Licence:** MIT.
- **Trust:** single maintainer on npm; about 2.5 MB unpacked plus one platform binary. Exact version and registry integrity pinned in `bun.lock`.
- **Swap proof:** only `test/tear/*.tear.ts` import `@anomaly/tear/mbt`, and `test/tear/tear-models.integration.test.ts` is the only invocation. Removing it deletes that folder and the script; product code is unaffected.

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

## Native dependencies

### serde_json

- **Saves:** exact JSON serialization and parsing for the daemon's framed protocol, including escaped Unicode output, without maintaining a JSON implementation.
- **Maintenance:** maintained by the Serde project and pinned exactly at 1.0.157; the lockfile records its integrity.
- **Transitive packages:** `itoa`, `memchr`, `serde`, `serde_core` and `zmij`; the locked serde chain also uses `serde_derive`, `proc-macro2`, `quote`, `syn` and `unicode-ident` at build time.
- **Fit:** pure Rust used by the native client daemon protocol; it is not installed or loaded by the Node package.
- **Licence:** MIT OR Apache-2.0.
- **Trust:** widely deployed Rust JSON implementation from its long-standing project, with exact versions and checksums in `native/client/Cargo.lock`.
- **Swap proof:** `native/client/tests/daemon.rs` drives valid, invalid and oversized JSON protocol cases against a real Unix socket; a replacement must pass the same contract.

### hmac

- **Saves:** the HMAC construction over SHA-256 used for daemon proof verification, security-critical code we should not assemble by hand.
- **Maintenance:** maintained in the RustCrypto project and pinned exactly at 0.12.1; the lockfile records its integrity.
- **Transitive packages:** `digest`, with the shared `block-buffer`, `crypto-common`, `generic-array`, `typenum`, `version_check` and `subtle` graph in `native/client/Cargo.lock`.
- **Fit:** pure Rust used by the native client daemon protocol; it is not installed or loaded by the Node package.
- **Licence:** MIT OR Apache-2.0.
- **Trust:** RustCrypto's long-standing authentication crate, with exact versions and checksums in `native/client/Cargo.lock`.
- **Swap proof:** wrong-proof and uppercase-proof integration tests prove authentication failure, while the done and decline cases prove the exact HMAC wire contract.

### sha2

- **Saves:** the SHA-256 endpoint fingerprint and HMAC digest primitive without maintaining a hash implementation.
- **Maintenance:** maintained in the RustCrypto project and pinned exactly at 0.10.9; the lockfile records its integrity.
- **Transitive packages:** `cfg-if`, `cpufeatures` and `digest`, plus the shared `block-buffer`, `crypto-common`, `generic-array`, `typenum`, `version_check` and `subtle` graph in `native/client/Cargo.lock`.
- **Fit:** pure Rust with platform acceleration selected at compile or runtime; used by the native client daemon protocol.
- **Licence:** MIT OR Apache-2.0.
- **Trust:** RustCrypto's long-standing hash crate, with exact versions and checksums in `native/client/Cargo.lock`.
- **Swap proof:** every fake-daemon integration case connects at the hash-derived endpoint, and the parity script proves the endpoint matches the real Node daemon on Linux and macOS.

### libc

- **Saves:** exact Unix flag, ownership and identity constants for the private-key check without maintaining per-platform FFI declarations.
- **Maintenance:** maintained by the Rust libc project and pinned exactly at 0.2.191; the lockfile records its integrity.
- **Transitive packages:** none as a direct leaf; `cpufeatures` also uses it in the locked SHA-2 graph.
- **Fit:** Unix-only target dependency matching the native client's Linux and macOS scope; it is not installed or loaded by the Node package.
- **Licence:** MIT OR Apache-2.0.
- **Trust:** the Rust project's canonical libc binding, with exact versions and checksums in `native/client/Cargo.lock`.
- **Swap proof:** key mode, folder mode, ownership, link-count and symlink integration tests exercise the same file metadata contract the binding exposes.

### windows-sys

- **Saves:** the console-control, process, thread, job-object, named-pipe, randomness and security FFI declarations needed for the Windows launcher and daemon call, without maintaining those definitions by hand.
- **Maintenance:** maintained by Microsoft in the windows-rs project and pinned exactly at 0.61.2; the lockfile records its integrity.
- **Transitive packages:** `windows-link`, recorded with its checksum in `native/client/Cargo.lock`.
- **Fit:** Windows-only target dependency used only by the native client; it is not installed or loaded by the Node package.
- **Licence:** MIT OR Apache-2.0.
- **Trust:** Microsoft's canonical Rust Windows API binding, with exact versions and checksums in `native/client/Cargo.lock`.
- **Swap proof:** Windows integration tests run the real launcher against real Node for argument passing, stream inheritance, exit codes, console control, job cleanup, detached breakaway and missing-program cases.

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

### aws4fetch

- **Saves:** AWS Signature Version 4 request signing with WebCrypto in the Worker. Node and Workers provide fetch and crypto primitives, not SigV4 canonicalization, signing-key derivation or authorization headers.
- **Maintenance:** small single-maintainer package at [mhart/aws4fetch](https://github.com/mhart/aws4fetch); exact 1.0.20 is its last release and was published in August 2024, so the maintenance risk is explicit and upstream inactivity must be reconsidered before wider AWS use.
- **Transitive packages:** 0 runtime dependencies in the pinned package.
- **Fit:** pure JavaScript using fetch and WebCrypto, matching Cloudflare Workers and Node 24/26. It declares no preinstall, install or postinstall script; its development `prepare` script does not run for the pinned registry dependency. The adapter uses `AwsClient.sign` only and sends the signed request through the injected fetcher with the operation timeout owned by `cloud/src/customer-key-wrap.ts`.
- **Licence:** MIT.
- **Trust:** long-standing AWS signing package by Michael Hart, exact version and integrity pinned in `cloud/bun.lock`; about 64 KiB unpacked, with the stale August 2024 release state disclosed above.
- **Swap proof:** only `cloud/src/adapters/aws-kms/` imports it. That adapter supplies a signer factory to the provider-neutral `projectKeyWrap`; tests drive KMS through a fake fetcher with no network, so another signer replaces only that adapter folder.
- **Adapter:** `cloud/src/adapters/aws-kms/` (`cloud/src/v3-dek.ts#KeyWrapPort`).

### wrangler

- **Saves:** Cloudflare Worker bundling, local runtime orchestration and deployment tooling that Node built-ins do not provide. This is cloud development tooling, not a CLI runtime dependency.
- **Maintenance:** Cloudflare's [workers-sdk repository](https://github.com/cloudflare/workers-sdk); pinned 4.152.0 published 2026-10-22T14:43:55.410Z, verified from [npm registry metadata](https://registry.npmjs.org/wrangler) on 2026-11-10.
- **Transitive packages:** [4.152.0 metadata](https://registry.npmjs.org/wrangler/4.152.0) declares 8 direct dependencies: `@cloudflare/kv-asset-handler`, `@cloudflare/unenv-preset`, `blake3-wasm`, `esbuild`, `miniflare`, `path-to-regexp`, `unenv` and `workerd`; optional `fsevents`. The existing cloud lockfile contains 90 other package records, including optional platform binaries; this is not an installed-package count.
- **Fit:** declares Node >=22.0.0, covering Forge's Node 24/26 floor. Confined to cloud development tooling and the cloud lockfile; no Wrangler command or deployment was run for this guard change. [Official installation documentation](https://developers.cloudflare.com/workers/wrangler/install-and-update/).
- **Licence:** MIT OR Apache-2.0, as declared by the pinned registry package and upstream repository.
- **Trust:** official Cloudflare tool, with exact version and integrity recorded in `cloud/bun.lock`. This change adds no package and executes no install scripts.
- **Swap proof:** replacing the cloud bundling/deployment tool changes cloud tooling and configuration; the published CLI does not depend on Wrangler. Live deployment interoperability is not verified by these structure checks.

### @clerk/backend

- **Saves:** Clerk OAuth access-token verification with audience checking (`authenticateRequest` with `acceptsToken: 'oauth_token'`), JWK resolution and opaque-token verification. Hand-rolling JWT verification and Clerk's verification endpoint is security-critical code we would otherwise maintain.
- **Maintenance:** Clerk's official backend SDK, maintained in the clerk/javascript repository; exact 3.37.0 is the npm `latest` release (2026-12-08) and satisfies the >= 3.19.0 minimum the Clerk MCP guide requires for audience checks.
- **Transitive packages:** direct dependencies `@clerk/shared` ^4.53.0 (resolved 4.53.0) and `standardwebhooks` ^1.0.0 (resolved 1.4.2), recorded with integrity hashes in `cloud/bun.lock`; `@clerk/shared` brings `@tanstack/query-core`, `dequal`, `glob-to-regexp` and `js-cookie`.
- **Fit:** the package maps its `#crypto` import to a browser/worker build under the `worker` condition, so it runs in workerd; its tests run under edge-runtime. It declares no install scripts. Used only in the Cloudflare Worker, never in the published Node CLI package.
- **Licence:** MIT, declared by the pinned package.
- **Trust:** official Clerk scoped package; exact 3.37.0 pinned in `cloud/package.json` with integrity in `cloud/bun.lock`.
- **Swap proof:** only `cloud/src/adapters/clerk-mcp/` imports `@clerk/backend`, behind the `ClerkMcpPort` declared in `cloud/src/clerk-mcp.ts`. Route tests mock that port and the adapter maps injected authenticate results without network calls, so another verifier replaces only that folder.
- **Adapter:** `cloud/src/adapters/clerk-mcp/` (`ClerkMcpPort`).
