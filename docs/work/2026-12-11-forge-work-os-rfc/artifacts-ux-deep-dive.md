# Cloud Artifacts UX Deep Dive

- Status: draft by a Muse Ember 1.1 research worker; three repo citations spot-checked by the lead against `origin/main` (`cloud/src/tokens.ts:1-3`, `docs/reference/cloud.md:247`, `src/adapters/mcp-transport/index.ts:30-34`). External facts are as cited by the worker on 2026-12-11 and not re-fetched.

- Date: 2026-12-11. Companion to the Forge Work-OS RFC §5 (Cloud Artifacts) and
  `redaction-and-coherence.md`, on branch `docs/forge-work-os-rfc`. Repo facts below are on
  `origin/main` `adbd7807`; RFC facts are cited as `RFC §x` to that branch.
- Framing: an artifact is not only a static blob. One kind renders Markdown in several
  views; another is a rich HTML app an agent builds for a person — a Q&A form, a decision
  canvas, a live chart or diff explorer, a custom tool — that exchanges **structured**
  information with Forge. The person drives the app; Forge keeps all authority.
- Grounding in one paragraph: today R2 is only a `put`/`get`-only wrapper for v3 portable
  backups (`cloud/src/portable-object-store.ts:3-6`, `cloud/src/portable-object-store.ts:19-28`),
  bound as `FORGE_V3_PORTABLE_R2` (`cloud/wrangler.example.jsonc:44-47`); receipts therefore
  reference evidence by digest in a side namespace (`cloud/src/receipt-admission.ts:175-177`);
  MCP resources today serve `skill://` as `text` or base64 `blob` with `cacheScope: "private"`
  and `ttlMs: 0` (`src/adapters/mcp-transport/index.ts:30-34`,
  `src/adapters/mcp-transport/index.ts:89-102`); the existing redactor is best-effort
  regex masking around credential patterns (`src/blocks/report/redact.ts:1-10`).
- The RFC design this document extends (RFC §5.2): OCI descriptor verbatim
  (`{mediaType, digest, size, artifactType, annotations}`), a new private bucket bound as
  `FORGE_ARTIFACTS_R2` with no public domain, key `p/<project>/sha256/<aa>/<hex>`, one
  ~200-byte DO row per artifact (`pending→verified→gc-pending`), HTML/SVG only from a
  separate cookieless origin with CSP `sandbox`, and `forge-artifact://sha256/<hex>` via
  MCP `resources/read`. Classification labels are `public`, `team`, `internal`,
  `secret-denied`, default `internal`, enforced by one pure `classify()` engine at every
  sink (RFC §4; `redaction-and-coherence.md` §3–§5).

## 1. Interaction modes

### 1a. Static, multi-view Markdown

The shell — never the artifact bytes — owns view switching. Given one immutable digest it
can offer, with no extra upload:

| View     | Produced by                                                                                                        | Notes                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Rendered | Shell-side Markdown→HTML (sanitised, Trusted Types on shell pages)                                                 | Default. No script from the artifact runs.                                                          |
| Raw      | Descriptor `text` straight from `resources/read`, as MCP does today (`src/adapters/mcp-transport/index.ts:94-100`) | Copy/download must be byte-identical to the digest.                                                 |
| Diff     | Shell diffs this digest against the previous version of the same logical artifact (§2)                             | Line diff for text kinds only; binary kinds show metadata diff.                                     |
| Outline  | Headings extracted in the shell                                                                                    | Deep-links to `#heading-slug`; slugs derive from heading text only, then `classify()`-checked (§2). |

Failure mode to design for: a rendered view that silently differs from raw (extension
executing raw HTML, image beacons to third parties). Rule: rendered view allows **no**
artifact-supplied HTML, scripts, or subresources — images only if already separate
digests in the same project, loaded through the shell proxy. If that cannot be honoured,
the shell shows Raw plus an explanation, never a degraded render.

### 1b. Agent-generated interactive HTML apps

Kind `explainer` (RFC §5.2 caps it at 10 MiB): a single HTML file, served only from the
sandbox render origin, inside `<iframe sandbox="allow-scripts">` — **without**
`allow-same-origin`. Without `allow-same-origin` the document has an opaque origin and
its `Origin` is the string `"null"`; it cannot read cookies or `localStorage` of any
real origin ([MDN CSP `sandbox`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox)).
That is deliberately stricter than MCP Apps, whose spec requires the iframe to carry
both `allow-scripts` and `allow-same-origin`
([SEP-1865 spec, ext-apps](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx)).
Forge can afford the stricter setting because the iframe never calls Forge directly:
all authority flows through the shell (§1c). The cost — no storage, no cookies, no
credentialed fetch inside the artifact — is the point.

### 1c. Two-way structured Q&A / action return (exact protocol)

One question per artifact version. The agent declares the answer shape at upload:
a JSON Schema stored as its own digest (`kind: answer-schema`), referenced from the
artifact descriptor annotations (RFC §5.2 puts Forge fields in `annotations`).
At question time Forge creates a `Question` record in the DO row namespace:
`{questionId, project, artifactDigest, schemaDigest, boundPrincipal?, expiresAt,
tokenHash, state: open|consumed|expired}`. The token itself is a random 128-bit value;
only its SHA-256 is stored — the same pattern as device tokens today, where the secret
is shown once and only its hash is kept (`cloud/src/tokens.ts:1-3`,
`docs/reference/cloud.md:170`). Lifetime: 10 minutes by default.

```text
Shell                                        Iframe (opaque origin)
  |  forge-artifact/init  {version, nonce,      |
  |    questionId, artifactDigest,              |
  |    schema (UX copy only), hostContext}      |
  |-------------------------------------------->|
  |  forge-artifact/ready {version, nonce}      |
  |<--------------------------------------------|
  |  forge-artifact/answer {version, nonce,     |
  |    questionId, artifactDigest, answer:{…}}  |
  |<--------------------------------------------|
```

1. **Mint.** An authenticated agent/tool call asks Forge to open a question on an exact
   digest. Forge runs `classify()` over the question prompt and schema, applies the
   project `egressCeiling`, stores the record above, and returns the descriptor to the
   **shell only**. The token never enters the iframe, the URL, or any attribute.
2. **Init.** The shell creates the iframe, generates a random `nonce`, and posts
   `forge-artifact/init` to that frame's `contentWindow`. Because the origin is opaque
   (`"null"`), `targetOrigin` must be `"*"` — MDN notes opaque-origin contexts require
   `"*"` ([MDN `postMessage`](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)).
   This is safe only because the payload carries no secret and is addressed to the one
   `contentWindow` the shell created. The schema copy is for in-frame UX hints; the
   shell keeps its own copy from Forge and trusts only that one.
3. **Ready.** The app must reply `forge-artifact/ready` echoing `nonce` within a timeout
   (default 3 s). No ready ⇒ shell error boundary (§2): spinner ends, source view offered.
4. **Answer.** The iframe posts `forge-artifact/answer` echoing the same `nonce`, with
   `answer` matching the declared schema. The shell then, in order:
   `event.source === iframe.contentWindow` check → envelope type/version check → nonce
   check → JSON-Schema validation against the shell's copy → size/depth budget
   (today's cloud adapter already imposes 1 MiB and JSON depth/node budgets,
   `docs/reference/cloud.md:174-175`) → `classify()` over the serialised answer →
   submit to Forge with the shell session credential **plus** the callback token and a
   per-attempt `requestId`. MDN is blunt that any window can post a message and the
   receiver must verify `origin` and possibly `source`, then still validate syntax
   ([MDN `postMessage`](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage));
   here `origin` is useless (`"null"` for every sandboxed frame), so `source` identity
   plus the nonce is the authentication, and schema validation is the syntax check.
5. **Forge admission.** In one DO transaction, mirroring today's command receipts —
   same `requestId` + same input returns the original result, changed input conflicts
   (`docs/reference/cloud.md:239`, `docs/reference/cloud.md:247`) — Forge checks: token
   signature/hash, not expired, not consumed, `questionId`/`schemaDigest`/`artifactDigest`
   all match the mint, shell principal is authorised for the project, and re-validates
   the answer against the stored schema. It then atomically consumes the token and
   appends the answer as an **issue comment plus a Claim/Receipt-grade event** linked to
   the question and digest. Today's `issue.comment` is exactly this shape: comment,
   event, and receipt commit in one transaction, numbered by the server
   (`docs/reference/cloud.md:247`). **The artifact never writes anything itself**; there
   is no endpoint reachable from the opaque origin (`connect-src 'none'`, §3).

| Failure                                               | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Replay (same answer, same `requestId`, lost response) | Return the original `commentId`, no second comment — today's replay rule (`docs/reference/cloud.md:247`).                                                                                                                                                                                                                                                                                                                                                                |
| Replay (token reused under a new `requestId`)         | Refused: token already consumed. Consumption and comment commit atomically, so there is no window to double-spend.                                                                                                                                                                                                                                                                                                                                                       |
| Forged sender (other frame posts to shell)            | `event.source !== iframe.contentWindow` ⇒ dropped silently, logged as a count only. A frame nested _inside_ the artifact also fails the `source` check. Residual risk: script already running in the shell origin could forge — that is shell XSS, a separate incident class; v1 mitigates by showing the exact answer payload summary in the shell before first submit per question.                                                                                    |
| Schema mismatch (iframe swapped/buggy schema)         | Shell validation refuses before submit and renders field errors **in the shell**, not the iframe. Forge re-validates anyway; mismatch ⇒ refusal receipt, question stays open until expiry. Schema authority is the stored `schemaDigest`, never the iframe copy.                                                                                                                                                                                                         |
| Double submit (double-click, two tabs)                | Shell disables its submit affordance and generates one `requestId` per question attempt; two tabs race the atomic consume — exactly one comment lands, the loser gets the original result or `QUESTION_CONSUMED`.                                                                                                                                                                                                                                                        |
| Expired token                                         | `QUESTION_EXPIRED`. The draft survives in the shell (not submitted); shell offers "ask for a fresh question". Short-lived single-use codes are already the house pattern for approvals (`docs/reference/cloud.md:348`, `docs/reference/cloud.md:359`).                                                                                                                                                                                                                   |
| Who is the actor?                                     | The authenticated person in the shell at submit time — device tokens act only as their own device (`docs/reference/cloud.md:453`), and the token table binds device/session/agent/harness (`cloud/src/tokens.ts:12`). The agent is the proposer recorded on the Question; the artifact author is recorded on the descriptor. All three are distinct fields on the comment event. If the question was bound to a named principal, a different shell principal is refused. |
| Classification of the answer                          | `max(artifact label, question label, classify() result over the answer, project egressCeiling floor)`. Any `secret-denied` span ⇒ refuse the whole submission (never store-then-scrub for Q&A). The comment inherits this label; the shell badges it (§3 sinks).                                                                                                                                                                                                         |
| Answer bigger than a comment                          | `issue.comment` body is bounded today (`docs/reference/cloud.md:247`: 1–65,536 chars). Oversize structured answers in v1 are refused with a pointer to upload as a new artifact instead — no silent truncation.                                                                                                                                                                                                                                                          |

### Prior art: what to reuse verbatim, what to refuse

| Prior art                         | Verified fact (primary source)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Reuse verbatim in Forge                                                                                                                                                                                                                                                                                                                                       | Refuse / diverge                                                                                                                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP Apps (SEP-1865)               | Predeclared `ui://` resources of type `text/html;profile=mcp-app`, tools linked via `_meta.ui.resourceUri`, JSON-RPC 2.0 over `postMessage`, mandatory sandboxed iframe, host `ui.csp` domain declarations, `ui/initialize` handshake with `hostContext` (theme, displayMode, containerDimensions, platform) ([SEP-1865](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/1865); [ext-apps spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx)); MCP core resources support `text`/`blob` contents and optional subscribe/update notifications ([MCP resources spec](https://modelcontextprotocol.io/specification/2025-11-25/server/resources)) | The shape, not the transport: predeclared digest-addressed resources (`forge-artifact://`), tool→UI linkage metadata, `connectDomains`/`resourceDomains`-style CSP declarations mapped from descriptor annotations, the initialize handshake idea (our `init`/`ready` above), `hostContext`-style theme/display-mode/dimension hints for responsive rendering | Its `allow-scripts allow-same-origin` iframe requirement (above); its server-mediated tool calls from inside the UI — Forge answers become comments/events, not tool invocations                                                                                          |
| MCP-UI                            | Now standardised into MCP Apps; packages implement the spec, "all remote code executes in sandboxed iframes", legacy hosts supported via an adapter ([mcpui.dev](https://mcpui.dev/))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | If Forge later speaks MCP Apps to external hosts, use these client/server SDKs first — do not hand-roll the bridge                                                                                                                                                                                                                                            | Its legacy custom message types (`tool`, `intent`, `prompt`) — the SEP explicitly unified these into JSON-RPC (SEP-1865, Rationale §2)                                                                                                                                    |
| OpenAI Apps SDK / `window.openai` | Current vendor guidance: prefer MCP Apps fields/methods (`tools/call`, `ui/message`, `ui/notifications/tool-result`); `window.openai` (`callTool`, `sendFollowUpMessage`, `toolOutput`, `widgetState`/`setWidgetState`) is a legacy compatibility alias for capabilities the standard does not cover ([chatgpt-ui guide](https://developers.openai.com/plugins/build/chatgpt-ui.md); [bridge reference](https://developers.openai.com/plugins/reference.md)). Hosts now derive a deterministic per-server widget subdomain from a SHA-256 of the MCP server URL ([widget-origin migration](https://developers.openai.com/plugins/guides/widget-origin-migration.md))                                         | The decoupled data-tool/render-tool split (fetch data, then render once with final data); the widget-state lesson — ephemeral UI state lives in the UI, authoritative data on the server, durable state in server storage                                                                                                                                     | Injected host globals as the API of record (the SEP rejected a "global API object" because it needs host-specific injection, SEP-1865 Rationale §2); deriving Forge render origins from server URLs — Forge origins derive from project+digest (RFC §5.2), opaque iframed |
| Claude artifacts                  | An artifact is a self-contained, editable, shareable unit beside the conversation; edits save new versions; a "Try fixing with Claude" affordance copies the error into chat; legacy artifacts expose code/copy/download controls; storage can be personal or shared, decided by the builder ([Claude Help Center](https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them)); Claude Code can publish session output as a live page that "updates in place as your session continues" (same source)                                                                                                                                                                         | The UX bar: side-by-side panel, version-on-edit, one-click source view, an error affordance that hands the _exact_ error to the agent, private-by-default with explicit share/publish as separate acts, builder-declared personal-vs-shared data scope (maps to answer classification + bound principal)                                                      | Host-provided storage APIs inside the artifact — Forge's only return path is the §1c envelope; no artifact-side database                                                                                                                                                  |
| Vercel v0 blocks/previews         | v0 API offers agent app generation with "secure live previews"; embedding requires a backend proxy on a preview-only origin on a _different registrable domain_ than the host app, trusted-host registration, a short-lived preview token held by the backend (browsers cannot send it as a header on iframe load), and a loading/retry route ([v0 API overview](https://v0.app/docs/api); [accessing previews](https://v0.app/docs/api/v2/guides/accessing-previews))                                                                                                                                                                                                                                       | The proxy pattern almost whole: authenticated backend holds the short-lived token (our §1c callback token), isolated preview origin, trusted-host allowlist (= the one render origin), loading route while a version is being verified                                                                                                                        | v0's iframe **must** carry `allow-scripts allow-same-origin` because previews need HMR, cookies and storage (same source) — Forge artifacts must not, hence no live-reload dev server inside artifacts                                                                    |
| Observable                        | Observable Framework is "a static site generator for data apps… data loaders that precompute static snapshots of data at build time" ([observablehq/framework README](https://raw.githubusercontent.com/observablehq/framework/main/README.md)). The reactive-cell model's specifics are **UNVERIFIED** — observablehq.com returned HTTP 429 on 2026-12-11                                                                                                                                                                                                                                                                                                                                                   | Snapshot-at-build: compute/embed data at upload; the artifact renders a fixed snapshot and re-renders only on a new digest (fits `connect-src 'none'`)                                                                                                                                                                                                        | Live reactive re-execution against changing data inside a v1 artifact                                                                                                                                                                                                     |
| Val Town                          | A _val_ is a versioned, deployed folder of runnable JS (HTTP/cron/email triggers, SQLite, blob storage); docs state the service shuts down 2027-01-10 ([docs.val.town](https://docs.val.town/vals))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Only the expectation-setting: instant versioning and rollback feel is what users now assume                                                                                                                                                                                                                                                                   | Running server code endpoints from artifacts — Forge artifacts are immutable bytes (RFC §3), never executed server-side; and no dependency on a host slated for shutdown                                                                                                  |

## 2. Edge cases that make the UX feel magical

Ranges below are proposals for owner review (§5), not shipped constants.

**Live streaming / versioned updates while an agent works.** Every version is a new
immutable digest (deduped by the project-scoped key, RFC §5.2); a mutable `head` pointer
per logical artifact lives in the DO (`{logicalId, headDigest, version, expectRevision}`
CAS — the same `owner.put(..., {expectRevision})` discipline as
`cloud/src/receipt-admission.ts:175-177`). The shell learns of a new head by polling
`head` every few seconds in v1 (MCP `resources/subscribe` +
`notifications/resources/updated` is the standards-shaped upgrade path
([MCP resources](https://modelcontextprotocol.io/specification/2025-11-25/server/resources));
Durable Objects WebSocket Hibernation is the later push option
([DO websockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)).
The viewer shows "v3 of 5", never swaps content under a reader silently, and never
swaps it at all while a Q&A form is dirty — it queues a "v6 available" chip. Failure
mode: superseded-question answer. The token binds `artifactDigest`, so an answer to v3
either lands labelled as answering v3 or the shell warns before submit; it never lands
mislabelled as v6.

**Responsive rendering (panel / desktop browser / phone).** The shell passes
`hostContext`-style hints (platform, theme, container size, safe-area insets — borrowed
from MCP Apps, §1) at `init`; the artifact must be fluid (viewport meta, no fixed-px
canvas assumptions, touch targets, tables scroll horizontally, charts degrade to a
data table). The §2 headless check renders at desktop **and** ~390 px widths; a blank
mobile render fails verification. Failure mode: hover-only interactions on the phone
approval view — the phone view is title + summary + Approve/Deny (the existing approval
pattern, `docs/reference/cloud.md:347-348`), never the full interactive artifact.

**Deep links + hash state.** Canonical link: project + logical id + version/digest in
the path or query; all interactive state (selected tab, chart range, form progress) in
the URL **fragment** (`#s=…`, size-capped, base64url JSON). Fragments are never sent to
the server, so the token rule is absolute: **state may live in the fragment, secrets and
tokens never do** — the §1c token exists only in shell memory and is re-minted/refetched
on reload. Failure modes: a shared link whose fragment contains PII (shell runs
`classify()` over the fragment before enabling "copy link", redacted ⇒ strip + warn);
a stale fragment against a newer head (shell keeps the state, applies it best-effort,
says so).

**Offline / local fallback.** Artifacts are content-addressed, so the local store is a
valid cache: when cloud is unreachable the shell serves the local CAS copy after
re-hashing (mismatch ⇒ refuse and show Raw metadata), queues Q&A submissions locally
with their original `requestId`, and submits on reconnect. Failure mode: the callback
token expires while offline — submit fails closed with `QUESTION_EXPIRED`, draft kept,
fresh question requested; the answer is never smuggled in under a new token silently.

**Deterministic secret/PII redaction inside HTML/JS/Markdown before upload.** `classify()`
(the RFC's pure, no-I/O engine; today `src/blocks/report/redact.ts:1-10` is its
best-effort ancestor) runs at ingest on the **parsed** document, not raw text: text
nodes; attribute values (`href`, `src`, `title`, `alt`, `data-*`); inline `<script>`
string/template literals and JSON script blocks; CSS `url()`/`@import`; comments;
filenames and descriptor annotations; and `data:` URIs, decoded (including base64)
and re-classified recursively. Policy: a `secret-denied` span ⇒ **refuse the upload**
with detector + location, never mangle code by splicing `[redacted]` into a script
literal (that breaks the app and still leaks length/shape); a span above the artifact's
declared label but below `secret-denied` ⇒ downgrade is refused by default (§5 Q5) or
the whole value is replaced only where replacement is syntax-safe (whole text node /
whole attribute). When the parser is unsure (malformed HTML, nested encoding), refuse.
Failure mode: false confidence from regex-over-bytes — e.g. a secret split by an HTML
entity or unicode escape; normalisation (NFKC + escape decoding) precedes detection,
per `redaction-and-coherence.md` §4.2. The engine re-runs at **read** sinks too, because
denylists change (RFC §4).

**Broken-JS / blank-page guardrails.** Three layers. (1) Upload-time headless render
check (desktop + mobile widths): console errors, timeout, empty root, or near-zero
rendered text ⇒ row stays `pending` (RFC §5.2 state machine), agent gets the captured
error — the "Try fixing" loop Claude normalised (§1). (2) Shell error boundary: if no
`ready` within timeout, or the frame fails to load, the shell replaces the iframe with
an error card + **Source** view + the upload-check evidence; it never shows a silent
white panel. (3) A tiny Forge-injected error shim is prepended at ingest (bytes are
hashed _after_ injection, so the digest always matches what is served) that catches
early script errors and posts a `forge-artifact/error` envelope the shell can display —
untrusted content, rendered as text only. Failure mode: app reports "ready" then dies
on interaction — the shell keeps the last good frame and offers reload-at-same-digest
plus source; it does not auto-retry submits.

**Asset/font/chart bundling policy (recommended: single-file, inline-everything).**
V1 rule: the served HTML must be fully self-contained under the kind cap (explainer
10 MiB, RFC §5.2) — JS/CSS inlined (with `</script` escaped in string literals, the
standard bundler-to-inline step OpenAI's own examples perform
([chatgpt-ui guide](https://developers.openai.com/plugins/build/chatgpt-ui.md))),
fonts subsetted to `data:` woff2 counted against the cap, chart data embedded as a
snapshot (§1, Observable row). Ingest **refuses** external `src`/`href`/`url()`/
`@import` references rather than rewriting them. Trade-offs, honestly: inline-everything
costs size and forbids CDN caching/convenience (a chart library is paid for per
artifact, and duplicates across versions do not dedupe _within_ the single file —
though identical whole files dedupe by digest); an allowlisted-CDN + Subresource
Integrity policy ([MDN SRI](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Subresource_Integrity))
saves bytes but adds a supply-chain and SRI-rotation burden, breaks offline (§2), and
leaks viewer IPs to the CDN. Recommendation: single-file in v1; revisit only with §5 Q2.

**Cleanup / expiry UX.** TTL by kind (proposal): trace/bundle 7 d; screenshot/log/diff
30 d; report/explainer 365 d; pinned artifacts never expire while pinned. R2 lifecycle
moves objects to Infrequent Access after 30 d and aborts incomplete multiparts at 7 d
(RFC §5.2, citing [R2 lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/));
deletion itself is DO-driven: refcount drops to 0 (receipts, comments, questions, pins
each hold a reference by digest — receipts already reference by digest only,
`cloud/src/receipt-admission.ts:175-177`), grace period passes, then GC.
`secret-denied` artifacts are descriptor-only from birth and never rendered or copied.
Failure mode: deleting bytes a receipt points at — prevented by refcount-from-receipts;
the user-visible result of any expiry is a **tombstone page** on the render origin
(digest, kind, label, expired date, "superseded by vN" if a head exists) with HTTP 410,
never a bare 404 and never the bytes.

## 3. Security model

| Threat                                                           | Control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Standard / source                                                                                                                                                                                                                 |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Artifact script runs in a Forge (API/shell) origin               | Separate cookieless render origin; never served from the API origin (RFC §5.2); `Content-Security-Policy: sandbox allow-scripts` + iframe `sandbox="allow-scripts"` (no `allow-same-origin`, no `allow-top-navigation`, no `allow-popups`, no `allow-forms` unless kind declares)                                                                                                                                                                                                                                                                                                                                                    | [MDN CSP `sandbox`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox); [MDN iframe](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe)               |
| Artifact makes credentialed calls / exfiltrates                  | Opaque origin ⇒ no cookies/storage; deny-by-default CSP on the render response: `default-src 'none'`, `script-src 'unsafe-inline'`, `style-src 'unsafe-inline'`, `img-src data: blob:`, `font-src data:`, `connect-src 'none'`, `object-src 'none'`, `form-action 'none'`, `navigate-to 'none'` where supported, plus sandbox without `allow-top-navigation` (runtime-constructed URLs such as `new Image().src` are blocked by this policy, not by ingest-time URL checks, which cannot see them; the inline assets above still work); declared-domain CSP only via descriptor annotations, host-constructed (MCP Apps pattern, §1) | [MCP Apps spec host behaviour](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx)                                                                                                           |
| MIME-sniffing turns a blob into HTML                             | `X-Content-Type-Options: nosniff` + strict mediaType allowlist per kind; non-HTML kinds served `Content-Disposition: attachment`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | [MDN `nosniff`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Content-Type-Options); [MDN `Content-Disposition`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Disposition) |
| Other sites embed/hotlink artifact bytes                         | Render origin responses themselves carry `frame-ancestors` naming only the shell origin (the shell's own directive does not protect the artifact page) plus `Cross-Origin-Resource-Policy: same-origin`; shell pages keep their separate `frame-ancestors` naming only the shell origin; `Cross-Origin-Opener-Policy: same-origin` on shell pages (no `COEP` requirement — Forge does not need cross-origin isolation/`SharedArrayBuffer`)                                                                                                                                                                                           | [MDN CORP](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Resource-Policy); [MDN COOP](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Opener-Policy)          |
| Camera/mic/geo/clipboard abuse from artifact                     | `Permissions-Policy: camera=(), microphone=(), geolocation=(), clipboard-write=(), payment=()` on render origin + empty iframe `allow=""` (MCP Apps maps the same four features, §1)                                                                                                                                                                                                                                                                                                                                                                                                                                                 | [MDN Permissions-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Permissions-Policy)                                                                                                                  |
| Forged `postMessage` drives a submit                             | `event.source` identity + per-frame nonce + typed envelope + JSON-Schema + `classify()` (§1c); token never in the iframe                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | [MDN `postMessage` security](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)                                                                                                                                 |
| Token/answer leaks via referrer, logs, URLs                      | Token in shell memory only; `Referrer-Policy: no-referrer` on shell + render; only token hashes stored/logged (house pattern: only hashes stored, `cloud/src/tokens.ts:1-3`); URLs carry digests and labels, never secrets                                                                                                                                                                                                                                                                                                                                                                                                           | [Cloudflare device-code page precedent](https://developers.cloudflare.com/); in-repo: `docs/reference/cloud.md:348` (`Referrer-Policy: same-origin` on approval page)                                                             |
| DOM XSS in shell-rendered views (Markdown render, diff, outline) | Shell pages: `require-trusted-types-for 'script'` + a `trusted-types` policy for shell-generated HTML; artifact HTML itself is never injected into the shell DOM                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | [MDN Trusted Types](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/require-trusted-types-for)                                                                                        |
| Digest existence oracle across projects                          | Project-scoped keys; existence checks never answer for another project (RFC §5.2; `redaction-and-coherence.md` §4.3.4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | RFC §5.2                                                                                                                                                                                                                          |
| Public-link leakage of client data                               | Every read rechecks the DO row label, denylist and project `egressCeiling` server-side through a checked proxy, so a label change or revocation takes effect on the next read; presigned GETs are the exception only for `public` (short-lived, minutes to ≤1 h) and carry an explicit revocation delay equal to their TTL, because R2 serves them without another Forge check until expiry, `team` ⇒ authenticated proxy reads (or a short presign inside that stated window), `internal` ⇒ principals only no shareable URL, `secret-denied` ⇒ descriptor only (RFC §5.2; `redaction-and-coherence.md` §5)                         | [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/); [OCI descriptor](https://github.com/opencontainers/image-spec/blob/main/descriptor.md)                                                          |
| Upload lies about digest/size                                    | Client hashes → Worker `head` dedup → streamed `put` with `sha256` + `onlyIf` → `head` verify → DO row `verified` (RFC §5.2 failure table)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)                                                                                                                                         |

## 4. Minimal v1 cut (B2 first)

Ships first, in order:

- **Storage core**: private `FORGE_ARTIFACTS_R2` bucket, OCI descriptor + DO row per
  artifact, project-scoped content keys, verified-upload state machine (RFC §5.2) —
  extending today's `put`/`get` portable store (`cloud/src/portable-object-store.ts:3-28`)
  and the existing one-project Worker admission (`docs/reference/cloud.md:44`).
- **Static + multi-view Markdown and single-file HTML explainers** from the sandbox
  render origin (§1a–§1b), with `classify()` at ingest and read, `egressCeiling`
  enforced, and `secret-denied` descriptor-only. No external subresources (§2).
- **Read paths**: labelled server-side reads (RFC §5.2 table), `forge-artifact://`
  MCP resources (`text`/`blob`, `resource_link`), following today's private-resource
  posture (`src/adapters/mcp-transport/index.ts:30-34`, `:89-102`).
- **Head pointer + version UI** ("vN of M", diff/outline views, tombstones) with a
  simple head-poll; push transport waits (§5 Q3).

Waits (explicitly not v1): the §1c Q&A return path beyond a design-compatible stub
(one authenticated question endpoint lands second, once the shell token flow is proven);
allowlisted-CDN assets with SRI; WebSocket/SSE live push; double-iframe shim rendering;
offline CAS sync UI (local fallback is read-only in v1); pinning UI beyond a boolean
flag; any server-executed artifact code.

## 5. Open questions for the owner

1. **Who may answer a question?**
   A) Token bound to one named principal; only that shell session may submit (recommended
   default when a question targets a person).
   B) Any authenticated project principal; the actual submitter is recorded as actor.
   C) A plus B by label: A for `internal`, B for `team`/`public`.
   Recommended: **C**, implemented as A unless the mint explicitly opens it.
2. **External assets in artifacts.** A) Single-file inline-only v1, external refs refused
   at ingest (recommended default — deterministic, offline-safe, no CDN leakage).
   B) Allowlisted CDN hosts with pinned SRI hashes in annotations.
   C) MCP-Apps-style per-artifact declared domains (`connectDomains`/`resourceDomains`)
   honoured by the shell-built CSP.
   Recommended: **A**; B is the upgrade path if explainer size bites.
3. **Live-update transport.** A) Shell polls the DO `head` row every ~5 s while open
   (recommended default for v1).
   B) Server-Sent Events from the shell backend.
   C) Durable Objects WebSocket Hibernation push
   ([DO websockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)).
   Recommended: **A** now, C when a push consumer beyond artifacts exists.
4. **Render architecture.** A) Single opaque-origin iframe from the cookieless render
   origin (recommended default; RFC §5.2).
   B) MCP-Apps single-iframe variant: trusted shim document + `blob:` navigation.
   C) Double-sandboxed iframe (outer host shim, inner artifact frame).
   Recommended: **A**; B/C only if a future need (storage, OAuth callbacks) appears —
   both weaken the opaque-origin property §1b relies on.
5. **Redaction failure posture at ingest.** A) Refuse upload on any `secret-denied` span;
   refuse (not mask) when unsure whether a span is whole-value replaceable (recommended
   default).
   B) Mask whole text nodes/attributes above the declared label, refuse only
   `secret-denied`.
   C) Quarantine: store descriptor-only, bytes held `pending` for a person's decision.
   Recommended: **A**, with C as the appeal path for false positives.
6. **Answer landing shape.** A) Issue comment (human-readable rendering + JSON block)
   plus a linked event (recommended default; reuses `issue.comment` atomicity,
   `docs/reference/cloud.md:247`).
   B) Structured Claim/Receipt event only, comment generated as a stub link.
   C) Both as separate visible records.
   Recommended: **A**.

UNVERIFIED: Observable reactive-cell specifics (§1) — site returned HTTP 429; only the
Framework README snapshot claim is verified. Everything else above cites a primary
source opened 2026-12-11 or an `origin/main` line checked directly.
