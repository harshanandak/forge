# Forge Daily X Playbook: Build in Public Without Interrupting Lanes

Date: 2026-12-11
Status: Draft for owner review. Companion to [rfc.md](rfc.md).
External facts were read from primary sources by a research worker on 2026-12-11 (rung 1-2); re-check prices before turning on paid posting.

## 1. Goal

One credible post per weekday and one thread per week, made from real merged work, with zero tokens spent while nothing happened, one LLM call when something did, and a 30-second person approval before anything goes out. Build lanes are never paused or asked for input.

## 2. Pipeline

```text
09:00 IST cron (owner tooling, not Forge core)
  1. collect   deterministic, 0 tokens
               git log origin/main --since=24h on PUBLIC repos only (visibility checked via gh api)
               + closed issues + receipt/CI gate status + bench JSON if present
  2. redact    classify() at the `public` sink; v0 uses src/blocks/report/redact.ts as is
               anything above `public`, or from a project with egressCeiling < public, is dropped
  3. digest    forge-digest/1 JSON, ≤ 4 KB, sorted, capped lists
               skip the day if < 3 merged PRs or no highlight
  4. draft     ONE LLM call: 1-3 post variants + alt text
               reject any variant containing a number that is not in the digest
  5. card      Satori (JSX → SVG) + resvg-wasm → PNG 1200×675
  6. approve   Chat SDK card (Telegram or Slack DM) or Hark push: [Approve] [Edit] [Skip]
               approval is recorded as a receipt (who, when, which variant, digest hash)
  7. post      X API POST /2/tweets with media, or Typefully v2 draft → schedule
```

Where it lives: the owner's automation tooling repo, not the Forge npm package. It is the first real user of the Automation primitive and of the `public` sink, so it later moves onto Forge Automations without changing shape.

## 3. Digest schema (`forge-digest/1`)

```json
{
  "schema": "forge-digest/1",
  "date": "2026-12-11",
  "window_hours": 24,
  "repos": ["harshanandak/forge"],
  "prs_merged": 22,
  "prs_by_type": { "feat": 9, "fix": 8, "test": 3, "ci": 2 },
  "prs_by_scope_top": [
    { "scope": "cloud", "n": 6 },
    { "scope": "report", "n": 2 }
  ],
  "median_files": 5,
  "median_churn": 385,
  "highlights": [
    {
      "pr": 1266,
      "type": "feat",
      "scope": "report",
      "title": "rank field-report fingerprints"
    }
  ],
  "issues_closed": [{ "id": "forge-2692", "title": "..." }],
  "ci": { "gate": "PASS", "receipts_ok": true },
  "bench": { "issue_show_median_ms": null, "delta_pct": null },
  "release": { "version": null, "milestone": "Release B W2" },
  "counts_7d": [143, 253, 144, 164, 157, 134, 22],
  "label": "public",
  "digest_sha256": "..."
}
```

Rules: `highlights` max 5, ordered feat > perf > fix; `issues_closed` max 5; every string has passed the `public` sink; `digest_sha256` is what the approval receipt binds to.

## 4. Redaction checklist (enforced by code, shown on the approval card)

- [ ] Source repo is public, and its project `egressCeiling` is `public`. Client and employer projects never qualify.
- [ ] No people names or emails, no author handles unless the person has opted in.
- [ ] No client, customer or employer names; no private repo names, paths, hostnames, IPs or branch names.
- [ ] No credential-shaped strings (engine `secret-denied` detectors); the line is dropped, not masked.
- [ ] No local filesystem paths, device names or state file contents.
- [ ] Every number in the post appears in the digest.
- [ ] Alt text is present and derived from the card's numbers.

## 5. Post formats (rotate)

| Format                 | When                                         | Example shape                                                                                                                         |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Numbers                | default weekday                              | "22 PRs merged yesterday. Median PR: 5 files. Biggest push: cloud." + 7-day sparkline card                                            |
| Before / after         | a `perf` PR with bench numbers on both sides | "`issue show`: 41 ms → 6 ms" + bar card                                                                                               |
| One highlight          | a user-visible `feat`                        | plain-language sentence, no internal jargon, optional demo GIF a person attached                                                      |
| Weekly thread (Friday) | always                                       | week totals, top 5 features, one lesson, what's next (tied to the Release B/C week table in [rfc.md §9.3](rfc.md#93-lanes-and-weeks)) |
| Release thread         | release day                                  | changelog grouped like git-cliff / release-please (feat, fix, perf), 3-5 posts                                                        |

## 6. Posting channel

| Option           | Facts (2026-12-11)                                                                                                                                                                                                                                      | Use                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| X API v2 direct  | `POST /2/tweets`, `POST /2/media/upload`; OAuth 2.0 PKCE with `tweet.write`, `media`, `offline.access`; pay-per-usage, about $0.015 per post and about $0.20 when the post contains a URL ([pricing](https://docs.x.com/x-api/getting-started/pricing)) | Default: cheapest, no extra vendor. Put links in a reply to avoid the URL price |
| Typefully API v2 | Create/update/delete drafts, media upload, queue scheduling ([typefully.com/docs/api](https://typefully.com/docs/api))                                                                                                                                  | If a human-editable draft queue and analytics are wanted                        |
| Buffer GraphQL   | `createPost` with `saveToDraft`, scheduling, threads ([developers.buffer.com](https://developers.buffer.com/guides/posts-and-scheduling.html))                                                                                                          | Equivalent alternative; pick one, not both                                      |
| Hypefury         | No public API found                                                                                                                                                                                                                                     | Skip                                                                            |

Credentials: X and Typefully tokens live in `~/.agent-secrets/.env` by variable name only and are loaded inside the posting process. Never on a command line or in a log.

## 7. Approval UX

- **Default:** Vercel Chat SDK card in a Telegram or Slack DM. `requestApproval` posts Approve/Deny, waits, and edits the card in place on decision ([chat-sdk.dev/docs/approvals](https://chat-sdk.dev/docs/approvals)). One code path covers Slack, Teams, Discord and Telegram.
- **Later:** Hark/sidetone push to the phone with the same three buttons, once the owner approval layer (`forge-1662`) exists.
- No approval within 4 hours ⇒ the draft expires; nothing auto-posts, ever.

## 8. Weekly cadence aligned to releases

| Day         | Post                                                                           |
| ----------- | ------------------------------------------------------------------------------ |
| Mon-Thu     | Daily numbers or highlight                                                     |
| Fri         | Weekly thread: what shipped against the Release B/C week plan, one honest miss |
| Release day | Release thread from the changelog                                              |
| Weekend     | Nothing                                                                        |

Milestone posts to plan around (from [rfc.md §9.3](rfc.md#93-lanes-and-weeks)): first labelled record and classification engine (W1-W2), `issue orient` under 5 ms (W2), first artifact round trip on Cloud v3 (W3), first direct-to-trunk landing with an in-toto receipt (W5), first automatic revert on red (W6).

## 9. Metrics and kill switch

Collected for free by the pipeline: posts drafted, approved, edited, skipped; approval latency; variant chosen unchanged. From X (owned reads): impressions, profile clicks, follows, replies.

Kill switch: if fewer than 10% of drafts are approved within 2 hours for two weeks, drop to three posts a week and change the format mix. If any post is ever found to carry non-public data, the pipeline stops until the redaction test that should have caught it exists and passes.

## 10. Build order

1. **v0 (W1):** collector + digest + `redact.ts` + one LLM call + Telegram approval + direct X post. No card image.
2. **v1 (W2):** Satori card, weekly thread, approval receipts.
3. **v2 (after B1):** swap `redact.ts` for `classify()` at the `public` sink and read `egressCeiling` from project config.
4. **v3 (after C3):** runs as a Forge Automation record; Hark approvals.
