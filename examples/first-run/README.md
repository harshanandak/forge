# First-run demo

An isolated, reproducible version of the README first run. It creates a
temporary directory, runs `git init`, scaffolds a tiny npm project with a test
script, imports the delivery template with the built Forge CLI, then creates,
claims and comments on an issue, records a passing check and closes the issue.
Every command's JSON result is printed.

No network is needed: the npm project has no dependencies, and npm is run with
audits and scripts disabled for the lockfile step. `HOME`, `FORGE_HOME` and
`FORGE_DEVICE_ROOT` all point into the temporary directory, `FORGE_SESSION` is
set to a fixed demo name, and Git identity is passed inline, so nothing reads
or writes your real home directory configuration.

## Run it

From a Forge checkout, build first, then run the script with Node.js:

```sh
bun run build
node examples/first-run/run.mjs
```

The script expects the built CLI at `dist/bin/forge.js` and stops with that
message if it is missing. Set `FORGE_FIRST_RUN_DEMO_KEEP=1` to keep the
temporary directory for inspection instead of deleting it.

Expected proof lines in the output:

- `issue id (result.id): demo-1`
- a `check run` result containing `"status":"PASS"`
- `first-run demo complete: demo-1 closed after a PASS check`
