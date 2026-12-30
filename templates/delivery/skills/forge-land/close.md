# Closing after merge

Claim before closing: `forge issue claim <slice>`. Run `forge issue links <slice>`; if the newest `delivers` link is not the PR being landed (or none exists), add the current PR URL first with `forge issue link <slice> --relation delivers --url "<pr url>"` while holding the claim.

- For a local PASS, run `forge lane close <slice> --pr <n> --receipt <id>` with the gate's receipt or a `check run` receipt at the merge commit. Without a lane, run `forge issue close <slice> --reason "merged in <sha>" --receipt <id>`.
- A `github-actions:` ID cannot be used with `--receipt`. In harshanandak/forge run `forge lane close <slice> --pr <n> --hosted-evidence` to recheck CI Gate on the merged PR head. Other repositories need local proof for lane close.
- Without a lane, use `forge issue close <slice> --pr <n>` only on a cloud-bound project with a GitHub App verifier, admitted repository, server policy, held lease and matching newest delivery link. Cloud rejects local receipts. Locally obtain a PASS on the final head or merge commit. For an explicit exemption only, run `forge issue close <slice> --without-receipt "<reason>"`.

Exit 2 (`LANE_CLEANUP_INCOMPLETE`): closed; check `result.leftover`. On `RECEIPT_HEAD_MISMATCH` or `PR_NOT_MERGED`, stop; never switch to `withoutReceipt`. On `UNAVAILABLE`, retry.
