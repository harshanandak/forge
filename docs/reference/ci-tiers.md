# CI tiers

## Main failure reporter

The owner provisions a Forge service-device token for the tracker project and saves it as the Actions secret `FORGE_CI_DEVICE_TOKEN`. Set the Actions variables `FORGE_CI_CLOUD_URL` to the HTTPS authority origin and `FORGE_CI_CLOUD_PROJECT` to its project name. Confirm create and readback against a test authority before activation.

Triage a `ci-main-breakage` issue within one day using the recorded run attempt and job outcomes. Keep its `ci-main-run:<run>:<attempt>` label through closure and credential rotation. If the reporter fails, check its Actions log and rerun the reporter after fixing the cause. Scheduled reconciliation covers the preceding 24 hours.
