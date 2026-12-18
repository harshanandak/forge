# Agent block

`forge route get <role> --project <project> [--size small|normal|hard] --json` uses the running Node executable with an absolute routing catalog path from `FORGE_MODELS_MJS` (Windows default `E:/Personal-Projects/tools/automation/models.mjs`) as an argument-array subprocess through the process port. The external executables are `node` and that configured catalog script. Forge passes through the catalog's JSON target; catalog failure is closed and never falls back to a default route.
