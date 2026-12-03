# CI tiers

## Main failure reporter

The owner or lead first confirms the reporter can create and read back one issue on the approved test authority and that a repeat creates no second issue. For production, issue a dedicated sessionless CI device credential on the existing tracker project via the admin `devices` route in [Cloud routes](cloud.md#routes). Set the Actions variables `FORGE_CI_CLOUD_URL` to the HTTPS authority origin and `FORGE_CI_CLOUD_PROJECT` to the project name. Add the issued bearer value as the Actions secret `FORGE_CI_DEVICE_TOKEN` last. Remove that secret and revoke the device by ID to deactivate.

Triage a `ci-main-breakage` issue within one day using the recorded run attempt and job outcomes. Keep its `ci-main-run:<run>:<attempt>` label through closure and credential rotation. If the reporter fails, check its Actions log and rerun it after fixing the cause. Reconciliation covers the preceding 24 hours, searching 32 days of runs to include attempts from GitHub's 30-day rerun window.
