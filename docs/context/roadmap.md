---
id: roadmap
kind: decision
title: Roadmap
status: active
classification: public
links: [start-here, decision-log, discovery-standard, doc-manifest]
updated: 2026-12-13
---

# Roadmap

Owner direction, 2026-12-13. This page says what Forge does now and in
what order. It is not a promise of dates. Feature status lives in
`docs/product.json`; anything here that ships moves there.

## Continue

- **Maintenance and critical regressions first**, including keeping `main`
  green.
- **The Forge Cloud workflows the owner uses stay supported**, with
  ordinary maintenance and fixes: `forge.self-hosting` (cloud pilot
  deployment), `forge.cloud-sign-in` and `forge.cloud-http`. Pausing cloud
  expansion does not freeze or retire these.
- **Forge serve** (`forge.serve`) and the local-first core stay supported.
- **Every existing hard check** (tests, structure guards, CI Gate, review
  gates) stays enforced.
- **Open pull requests are kept**, not abandoned; they resume one at a time.

## Stop starting

These are paused unless a specific case is justified on its issue:

- Generic app, automation or tracker features.
- Optional integrations, including the Hub's Slack and Telegram work
  (`forge.phone-approval` is already `planned`).
- Work-OS, cloud and analytics expansion beyond what Next needs.
- An organization platform rewrite.

## Now: coherence

Make Forge easy to read and search: [start here](start-here.md), the
[doc manifest](doc-manifest.md), the
[knowledge workflow](knowledge/README.md) and the
[discovery standard](discovery-standard.md).

## Next: cloud security baseline

Write down what is true today before adding anything:

1. **Inventory trust boundaries:** client, device, transport, Worker,
   storage, backups, logs, third-party identity.
2. **Inventory the data:** what lands in logs, storage and backups, and for
   how long.
3. **Compare controls:** transport and at-rest protection that exist today
   versus genuine end-to-end encryption, where only user or device keys can
   read the data.
4. **Map what the cloud must read to operate** (leases, ordering,
   authorization), because that bounds what can ever be end-to-end
   encrypted.
5. **Threat model** covering tenant isolation, access and revocation,
   device and key recovery, migration and rollback, and how each control
   is verified.

Rules: no custom cryptography; use maintained, reviewed libraries and
protocols. Never describe the current cloud as end-to-end encrypted without
evidence. Inputs: [cloud reference](../reference/cloud.md), the
[cloud v3 contract](../work/2026-11-23-cloud-v3-contract/contract.md) and
the [redaction draft](../work/2026-12-11-forge-work-os-rfc/redaction-and-coherence.md).

## Later: one collaboration slice

Organizations and teams stay on the roadmap. After the security baseline,
specify **one** narrow, real collaboration slice and the evidence that
unlocks it (for example: two people on one project, with a named threat
model row satisfied). Not an organization platform. The
[teams phase 1 plan](../work/2026-11-10-teams-phase1/plan.md) is input,
not a commitment.

## Reuse order

For any capability, stop at the first option that fits, and record why the
earlier ones did not:

1. Use an existing tool as-is.
2. Configure it.
3. Integrate it.
4. Adopt a maintained library or protocol.
5. Adapt its code, only when the license, notice and redistribution terms
   and a security review allow.
6. Build only the missing part.

Record tested fit (run against a real scenario), maintenance burden and
license for each option. Stars and downloads are not adoption. The
[discovery standard](discovery-standard.md) has the evidence template.
