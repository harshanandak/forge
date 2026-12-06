# Forge cloud for teams: hosting comparison

Decisions needed: none for this research. **Recommendation: retain Workers Paid and reduce writes**, because the modeled cost is low at small scale and avoids making each team's availability depend on a member's machine; revisit restore amplification before scaling.

Research date: 17 November 2026. Evidence level: vendor documentation and repository inspection (source-level, not a deployed benchmark). Prices are illustrative USD/month, excluding taxes and unspecified operational costs. They are not quotes or tested capacity guarantees.

## Assumptions supplied by the requester

- Forge currently runs Workers Paid and SQLite-backed Durable Objects, one project object per team; requests and rows written drive most of the bill.
- A practice tracker restore of 8,066 records took 6 seconds; a four-row fixture measured about 131 writes per record. Status and export write zero rows. These are stated assumptions, not independently verified.
- Each team has 50 active days per month, 200 commands per active day, 20 row writes and 50 reads per command, 2 GB-seconds per 1,000 commands, and one 8,000-record restore per quarter. The 20 writes is the assumed _post-reduction_ number, not a measured outcome. The restore still uses 131 writes/record; no restore optimization is assumed.
- Fractional quarterly restores are averaged across months; synchronized restore months can cost more. Costs assume one shared Cloudflare account with unused included allowances, not separate subscriptions per team.

## Monthly comparison

| Option                               | 10 teams | 100 teams | 1,000 teams | Verdict                                                                                    |
| ------------------------------------ | -------: | --------: | ----------: | ------------------------------------------------------------------------------------------ |
| Workers Paid + Durable Objects       |    $5.00 |    $10.00 |     $506.50 | Best managed starting point; restore writes dominate at scale.                             |
| OpenTunnel, self-hosted relay        |   $7.09* |    $7.09* |     $14.18* | Low illustrative infrastructure cost; capacity, availability, and operations are unproven. |
| Tailscale Standard, private tailnets |     $240 |    $2,400 |     $24,000 | Strong private-access model, but seat costs scale with people.                             |

*OpenTunnel is an infrastructure scenario, not an all-in or vendor-hosted relay quote. Real traffic, database durability, DNS, certificates, monitoring, backups and operations can increase it; no high availability is included. Tailscale cost is total paid by all teams, not necessarily Forge's invoice. All scenarios exclude team machine, electricity, internet, staff and application implementation costs. They do not provide equivalent availability or security.

## Arithmetic and primary sources

### Workers Paid + Durable Objects

Per team: 50 × 200 = 10,000 commands; 10,000 × 20 = 200,000 command writes; 8,000 × 131 / 3 = 349,333.33 restore writes; total **549,333.33 writes**, plus 500,000 command reads and 20 GB-s. Assume one billed Worker request and one billed Durable Object request per command, restore requests already included within those counts, no extra restore reads/compute, no background usage, Worker CPU within included quota, and total stored SQL data at most 5 GB. Unknowns are deliberately excluded; these figures are a modeled lower estimate, not a complete bill.

[Cloudflare pricing](https://developers.cloudflare.com/workers/platform/pricing/) specifies a $5 Paid subscription, 10 million Worker requests, 1 million DO requests, 400,000 DO GB-s, 25 billion SQL reads, 50 million writes and 5 GB-month SQL storage included; DO requests above the allowance cost $0.15/million and writes $1/million. Cloudflare states excess DO metered usage is rounded up to the next billing unit. Worker requests and CPU have separate allowances and rates; DO duration is wall-clock while active or unable to hibernate, so the supplied GB-s must cover non-hibernating time.

| Teams |    Writes/month | DO requests | Calculation (rounded excess units)                    |   Total |
| ----: | --------------: | ----------: | ----------------------------------------------------- | ------: |
|    10 |   5.493 million |     100,000 | $5 + $0 writes + $0 requests                          |   $5.00 |
|   100 |  54.933 million |   1,000,000 | $5 + ceil(4.933 million / million) × $1               |  $10.00 |
| 1,000 | 549.333 million |  10,000,000 | $5 + ceil(499.333 million / million) × $1 + 9 × $0.15 | $506.50 |

Reads are 5 million / 50 million / 500 million and duration is 200 / 2,000 / 20,000 GB-s respectively, all within the assumed shared allowances. Actual restore requests, Worker CPU, storage beyond 5 GB, logs, backups, and other account usage can add charges. The reported six seconds is not a complete billing measurement.

Team operation: run Forge clients; Cloudflare hosts the object and storage. Offline: a team member's machine being offline does not by itself stop other members accessing the cloud object, although that machine cannot run commands. Security: a cloud-hosted API and stored data require strong team authorization and proper credential handling; the storage boundary is the provider ([DO overview](https://developers.cloudflare.com/durable-objects/)).

### OpenTunnel

The requested [anomalyco/opentunnel repository](https://github.com/anomalyco/opentunnel) describes a blind TLS tunnel: TLS terminates on the local client, while a public server routes encrypted traffic. It is MIT licensed; its README says the hosted service runs on Fly.io and uses PlanetScale MySQL, and a server may be self-hosted. The [server documentation](https://github.com/anomalyco/opentunnel/blob/master/docs/server.md) describes production multi-region operation and a rough 700–1,000 bridge CPU baseline on its 1 GB shared Fly machine, scaling around 800; that observation does not establish capacity for this workload. Repository has tests, releases and documented deployment; no independent audit or uptime commitment was established, and it does not accept outside pull requests. The hosted service's customer pricing, usage limits and commercial availability are **unknown**; the hosted site could not be fetched. Do not treat its relay as free.

Illustrative self-hosted setup: assume one Germany/Finland Hetzner CX23 with local MySQL, DNS and certificate setup, one tunnel per team, 0–500 teams per server and adequate network allowance; at 1,000 assume two servers. These are **unvalidated capacity and implementation assumptions**, with no redundancy and no cost assigned to domain, backups or traffic beyond allowance. Hetzner lists [CX23 at $6.49/month excluding IPv4](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/) and [primary IPv4 at $0.60/month](https://docs.hetzner.com/cloud/servers/primary-ips/overview/), excluding VAT.

| Teams | Calculation         | Monthly infrastructure estimate |
| ----: | ------------------- | ------------------------------: |
|    10 | 1 × ($6.49 + $0.60) |          $7.09 + unpriced items |
|   100 | 1 × ($6.49 + $0.60) |          $7.09 + unpriced items |
| 1,000 | 2 × ($6.49 + $0.60) |         $14.18 + unpriced items |

Team operation: keep the stateful Forge service and OpenTunnel client running on a reachable team-owned machine; Forge or another operator runs and maintains the relay, database, DNS and certificate infrastructure in this scenario. Offline: that team's remote state and commands are unavailable until its host returns; relay failure affects every attached team. Security: local TLS hides HTTP plaintext from the relay, but the route is internet-reachable and a random URL is not authentication; protect the application itself ([repository](https://github.com/anomalyco/opentunnel)). Windows prebuilt support is not established by the README, which lists Linux and macOS binaries.

### Tailscale

Use a separate private tailnet for each team, with three paid Standard seats per team, each member running Tailscale, and a team-owned machine running the Forge service. This is a sizing assumption: the user gave no team-member count. The [pricing page](https://tailscale.com/pricing) lists Standard at $8 per user/month, with 50 tagged resources included per tailnet; assume one tagged host per team and no other paid add-ons. No Personal plan is assumed for organizational use. Shared-tailnet seats, existing subscriptions, team sizes, and billing ownership change the total.

| Teams | Calculation    | Total across teams |
| ----: | -------------- | -----------------: |
|    10 | 10 × 3 × $8    |               $240 |
|   100 | 100 × 3 × $8   |             $2,400 |
| 1,000 | 1,000 × 3 × $8 |            $24,000 |

Team operation: run and administer Tailscale clients and access policies, plus the Forge state host; Tailscale operates its connectivity service. Offline: that team's shared state cannot be reached while its host is down. Security: private tailnet access depends on identity, device and access policies; exposing the service via [Funnel](https://tailscale.com/docs/features/tailscale-funnel) instead makes it public and requires application authentication, with non-configurable bandwidth limits. Funnel is not used in the priced scenario.

## Alternative: 20 active days per calendar month

Fifty distinct active days cannot fit in a calendar month; retain the requested 50 above as workload units, and show 20 days as a separate sensitivity. At 20 × 200 = 4,000 commands, each team has 80,000 command writes + 349,333.33 restore writes = 429,333.33 monthly writes, 200,000 reads and 8 GB-s. Other assumptions are unchanged.

| Option                 | 10 teams | 100 teams | 1,000 teams | Calculation                                                             |
| ---------------------- | -------: | --------: | ----------: | ----------------------------------------------------------------------- |
| Workers + DO           |    $5.00 |     $5.00 |     $385.90 | At 1,000: $5 + ceil((429.333m − 50m)/1m) × $1 + (4m − 1m)/1m × $0.15.   |
| OpenTunnel self-hosted |   $7.09* |    $7.09* |     $14.18* | Same assumed server count and price; traffic/capacity still unverified. |
| Tailscale Standard     |     $240 |    $2,400 |     $24,000 | Same three seats/team; not command-metered.                             |

Coverage: three options × three team sizes = 9 cost cells; three additional option lines cover offline behavior and security. **COVERED 12 OF 12**
