# Agent block

`forge route get <role> --project <project> [--size small|normal|hard] --json` runs `node` with the routing catalog at `FORGE_MODELS_MJS` (default `E:/Personal-Projects/tools/automation/models.mjs`) as an argument-array subprocess through the process port. The external executables are `node` and that configured catalog script. Forge passes through the catalog's JSON target; catalog failure is closed and never falls back to a default route.
