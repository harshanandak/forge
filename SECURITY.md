# Security policy

## Supported versions

Support starts at Forge 0.0.11. Upgrade to the latest stable release for fixes.
npm removed versions 0.0.2 through 0.0.10 and the earlier 0.1.0 prereleases.

## Report a vulnerability privately

Use [GitHub private vulnerability reporting](https://github.com/harshanandak/forge/security/advisories/new).
Keep the report and any follow-up in the private advisory.

Include the output of `forge --version`, your OS and Node version, the affected
command, the smallest steps that reproduce the problem, and what an attacker
could access or change. Use a sample project. Remove passwords, tokens, private
source, project data and personal information from logs and attachments.

The maintainer aims to acknowledge reports within 7 days and provide an initial
assessment or status update within 30 days. Coordinate disclosure in the advisory.

## Local trust and storage

Forge 0.0.11 runs on your machine and stores project and device state there.
Cloud projects are outside the supported release. Protect the stores and their
backups with OS permissions. Only admit blocks and run project checks you trust.
Owner approval records consent. Processes running as your OS user can still
access files that user can access. See [owner approval](README.md#owner-approval)
and [install and network](README.md#install-and-network).

### Windows device records

The default device directory is `%USERPROFILE%\.forge`. When you set
`FORGE_DEVICE_ROOT`, use a local path whose ancestor directories grant write,
delete and permission changes only to your user, `SYSTEM` and
`BUILTIN\Administrators`. Forge refuses an unsafe ancestor before creating the
store and reports its location relative to the device root. The standard
volume-root permission to create a new subdirectory is
accepted when the next directory already exists and passes the checks.

Forge accepts a device record store owned by `BUILTIN\Administrators` only for
an elevated token whose default owner is that group. Another elevated local
administrator is trusted and can take ownership of local files.

## Official sources

The only official sources are [@southbrick/forge on npm](https://www.npmjs.com/package/@southbrick/forge)
— including its five `@southbrick/forge-<platform>-<arch>` platform packages
(`@southbrick/forge-linux-x64`, `@southbrick/forge-linux-arm64`,
`@southbrick/forge-darwin-arm64`, `@southbrick/forge-darwin-x64`,
`@southbrick/forge-win32-x64`), which npm installs as optional dependencies —
and the [Forge repository on GitHub](https://github.com/harshanandak/forge).
Older `forge-workflow` releases predate the rename; do not install copies of
Forge from anywhere else.
